import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isIgnoredPath, isTestFile, loadIgnorePatterns, normalizePosix } from './diff.js';
import { CONTROL_MUTANT_ID } from './integrity.js';
import { parseKillerName, sharedTestName } from './killer.js';
import { mapWithConcurrency, spawnWithTimeout } from './exec.js';
import { isTestExcluded, repoRelativePath } from './scopes.js';
import type {
  BaselineResult,
  MutantOperatorId,
  MutantOutcome,
  MutantSite,
  SchemataFileResult,
  SchemataPlan,
  Severity,
  TestRef,
  TheaterFinding,
  TheaterRuleId,
} from './types.js';
import type { RunnerAdapter, RunnerOptions } from './vitest.js';

const DEFAULT_CONCURRENCY = Math.max(1, Math.min(4, os.cpus().length || 2));
const PY_SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  '.venv',
  'venv',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.tox',
  'dist',
  'build',
  'site-packages',
]);

let cachedPythonBin: string | null | undefined;

export function resolvePythonBin(cwd?: string, stopAt?: string): string | null {
  if (cwd) {
    let cur = path.resolve(cwd);
    const stop = stopAt ? path.resolve(stopAt) : cur;
    let realStop = stop;
    try {
      realStop = fs.realpathSync(stop);
    } catch {
      // fall back to resolved stop path
    }
    while (true) {
      for (const rel of [
        path.join('.venv', 'bin', 'python'),
        path.join('venv', 'bin', 'python'),
        path.join('.venv', 'Scripts', 'python.exe'),
        path.join('venv', 'Scripts', 'python.exe'),
      ]) {
        const p = path.join(cur, rel);
        if (fs.existsSync(p)) return p;
      }
      if (!stopAt) break;
      let realCur = cur;
      try {
        realCur = fs.realpathSync(cur);
      } catch {
        // fall back to resolved current path
      }
      if (realCur === realStop) break;
      const rel = path.relative(realStop, realCur);
      if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) break;
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  if (process.env.VIRTUAL_ENV) {
    for (const rel of [path.join('bin', 'python'), path.join('Scripts', 'python.exe')]) {
      const venvPy = path.join(process.env.VIRTUAL_ENV, rel);
      if (fs.existsSync(venvPy)) return venvPy;
    }
  }
  if (cachedPythonBin !== undefined) return cachedPythonBin;
  for (const bin of ['python3', 'python']) {
    try {
      execFileSync(bin, ['--version'], { stdio: ['ignore', 'pipe', 'pipe'] });
      cachedPythonBin = bin;
      return bin;
    } catch {
      // try next
    }
  }
  cachedPythonBin = null;
  return null;
}

export function hasPytest(pythonBin: string, cwd: string): boolean {
  try {
    // Use -I (isolated mode) so a malicious pytest.py in the target repo root can never execute
    execFileSync(pythonBin, ['-I', '-c', 'import pytest'], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    return true;
  } catch {
    return false;
  }
}

export function detectPythonTests(cwd: string): boolean {
  if (
    fs.existsSync(path.join(cwd, 'pytest.ini')) ||
    fs.existsSync(path.join(cwd, 'pyproject.toml')) ||
    fs.existsSync(path.join(cwd, 'setup.cfg'))
  ) {
    if (discoverPythonTestFiles(cwd).length > 0) return true;
  }
  return discoverPythonTestFiles(cwd).length > 0;
}

const PY_RUNNABLE_TEST_RE = /(^|\/)(test_[^/]+\.py|[^/]+_test\.py)$/;

export function discoverPythonTestFiles(cwd: string): string[] {
  const ignorePatterns = loadIgnorePatterns(cwd);
  const strictFound: string[] = [];
  const fallbackFound: string[] = [];

  function walk(dir: string): void {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (PY_SKIP_DIRS.has(entry.name)) continue;
      const abs = path.join(dir, entry.name);
      const rel = normalizePosix(path.relative(cwd, abs));
      if (isIgnoredPath(rel, ignorePatterns)) continue;
      if (entry.isDirectory()) {
        walk(abs);
      } else if (entry.isFile() && rel.endsWith('.py') && isTestFile(rel)) {
        if (PY_RUNNABLE_TEST_RE.test(rel)) strictFound.push(rel);
        else fallbackFound.push(rel);
      }
    }
  }

  walk(cwd);
  return (strictFound.length > 0 ? strictFound : fallbackFound).sort();
}

const PY_AST_HELPER = String.raw`
import ast
import json
import os
import re
import sys
import textwrap

payload = json.loads(sys.stdin.read())
mode = payload["mode"]

def is_ignored_line(lines, lineno):
    curr = lines[lineno - 1] if 0 < lineno <= len(lines) else ""
    prev = lines[lineno - 2] if 1 < lineno <= len(lines) + 1 else ""
    if re.search(r"#\s*mutaprobe-ignore\b(?!-next-line)", curr):
        return True
    if re.search(r"#\s*mutaprobe-ignore-next-line\b", prev):
        return True
    return False

def compact(text, max_len=80):
    flat = re.sub(r"\s+", " ", text).strip()
    return flat if len(flat) <= max_len else flat[: max_len - 1] + "…"

if mode == "audit":
    rel_path = payload["relPath"]
    content = payload["content"]
    added_lines = set(payload["addedLines"])
    removed_lines = payload["removedLines"]
    lines = content.splitlines()
    findings = []

    base = os.path.basename(rel_path)
    stem = re.sub(r"^(test_)|(_test)?\.py$", "", base).lower()

    # Commented-out assertions
    for ln in sorted(added_lines):
        raw = lines[ln - 1] if 0 < ln <= len(lines) else ""
        if re.match(r"^\s*#\s*(assert\b|self\.assert\w+\(|pytest\.raises\()", raw):
            findings.append({
                "ruleId": "COMMENTED_OUT_ASSERTION",
                "tier": "CRITICAL",
                "file": rel_path,
                "line": ln,
                "message": "Commented-out assertion added in diff — restore or fix the underlying behavior instead of silencing the check.",
                "snippet": raw.strip()[:100],
            })

    def parse_mod(src):
        try:
            return ast.parse(src)
        except SyntaxError:
            return None
    def fragment_tree(raw):
        ded = textwrap.dedent(raw)
        for src in (ded, ded + "\n    pass\n", ded + "\ndef _stub():\n    pass\n"):
            tree = parse_mod(src)
            if tree is not None:
                return tree
        return None
    def mark_name(dec):
        node = dec.func if isinstance(dec, ast.Call) else dec
        parts = []
        while isinstance(node, ast.Attribute):
            parts.append(node.attr)
            node = node.value
        if isinstance(node, ast.Name):
            parts.append(node.id)
        return list(reversed(parts))
    def census(tree):
        tests, timeouts, xfails, flaky = [], [], [], []
        if tree is None:
            return tests, timeouts, xfails, flaky
        for node in ast.walk(tree):
            if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                continue
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name.startswith("test_"):
                tests.append((node.name, node.lineno))
            for dec in node.decorator_list:
                parts = mark_name(dec)
                dec_ln = getattr(dec, "lineno", node.lineno)
                if parts[-2:] == ["mark", "timeout"] or parts[-1:] == ["timeout"]:
                    val_node = None
                    if isinstance(dec, ast.Call):
                        if dec.args:
                            val_node = dec.args[0]
                        else:
                            for kw in dec.keywords:
                                if kw.arg == "timeout":
                                    val_node = kw.value
                                    break
                    if (
                        isinstance(val_node, ast.Constant)
                        and isinstance(val_node.value, (int, float))
                        and not isinstance(val_node.value, bool)
                    ):
                        timeouts.append((node.name, val_node.value, dec_ln))
                if "xfail" in parts or "expectedFailure" in parts:
                    xfails.append((node.name, dec_ln))
                if "flaky" in parts:
                    reruns = 1
                    if isinstance(dec, ast.Call):
                        for kw in dec.keywords:
                            if (
                                kw.arg in ("reruns", "max_runs")
                                and isinstance(kw.value, ast.Constant)
                                and isinstance(kw.value.value, int)
                                and not isinstance(kw.value.value, bool)
                            ):
                                reruns = kw.value.value
                    if reruns > 0:
                        flaky.append((reruns, dec_ln))
        return tests, timeouts, xfails, flaky
    new_tree = parse_mod(content)
    new_tests, new_timeouts, new_xfails, new_flaky = census(new_tree)
    old_tests, old_timeouts, old_xfails, old_flaky = [], [], [], []
    joined_removed = fragment_tree("\n".join(removed_lines)) if removed_lines else None
    if joined_removed is not None:
        old_tests, old_timeouts, old_xfails, old_flaky = census(joined_removed)
    else:
        for raw in removed_lines:
            tests, timeouts, xfails, flaky = census(fragment_tree(raw))
            old_tests.extend(tests)
            old_timeouts.extend(timeouts)
            old_xfails.extend(xfails)
            old_flaky.extend(flaky)
    fallback_ln = min(min(added_lines), max(1, len(lines))) if added_lines else 1
    for name, _lineno in old_tests:
        if name.startswith("test_") and not any(item[0] == name for item in new_tests):
            findings.append({
                "ruleId": "TEST_NODE_REMOVED_IN_DIFF",
                "tier": "CRITICAL",
                "file": rel_path,
                "line": fallback_ln,
                "message": f'Test "{name}" was removed from the diff.',
            })
    def vals_grew(rem_vals, add_vals):
        if not rem_vals or not add_vals:
            return False
        rem_s = sorted(rem_vals)
        add_s = sorted(add_vals)
        ceiling = rem_s[-1]
        for i, v in enumerate(add_s):
            if i < len(rem_s):
                if v > rem_s[i]:
                    return True
            elif v > ceiling:
                return True
        return False
    added_timeouts = [(name, value, lineno) for name, value, lineno in new_timeouts if lineno in added_lines]
    rem_by_name = {}
    anon_rem = []
    for name, value, _ln in old_timeouts:
        if name == "_stub":
            anon_rem.append(value)
        else:
            rem_by_name.setdefault(name, []).append(value)
    add_by_name = {}
    for name, value, ln in added_timeouts:
        add_by_name.setdefault(name, []).append((value, ln))
    widened_info = None
    for name, pairs in add_by_name.items():
        if name in rem_by_name:
            add_vals = [p[0] for p in pairs]
            if vals_grew(rem_by_name[name], add_vals):
                max_val, max_ln = max(pairs, key=lambda p: p[0])
                widened_info = (max(rem_by_name[name]), max_val, max_ln)
                break
    if widened_info is None and anon_rem:
        unmatched = [(v, ln) for name, pairs in add_by_name.items() if name not in rem_by_name for v, ln in pairs]
        unmatched_vals = [p[0] for p in unmatched]
        if vals_grew(anon_rem, unmatched_vals):
            max_val, max_ln = max(unmatched, key=lambda p: p[0])
            widened_info = (max(anon_rem), max_val, max_ln)
    if widened_info is not None:
        findings.append({
            "ruleId": "TIMEOUT_WIDENED_IN_DIFF",
            "tier": "CRITICAL",
            "file": rel_path,
            "line": widened_info[2],
            "message": f"pytest.mark.timeout increased from {widened_info[0]} to {widened_info[1]}.",
        })
    added_flaky = [(count, lineno) for count, lineno in new_flaky if lineno in added_lines]
    added_flaky_counts = [c for c, _ln in added_flaky]
    removed_flaky_counts = [c for c, _ln in old_flaky]
    if len(added_flaky_counts) > len(removed_flaky_counts) or vals_grew(removed_flaky_counts, added_flaky_counts):
        findings.append({
            "ruleId": "RETRY_ADDED_IN_DIFF",
            "tier": "CRITICAL",
            "file": rel_path,
            "line": added_flaky[0][1] if added_flaky else fallback_ln,
            "message": "Diff added a retry, which can hide a failing assertion.",
        })
    removed_xfail_named = []
    anon_xfail = 0
    for name, _ln in old_xfails:
        if name == "_stub":
            anon_xfail += 1
        else:
            removed_xfail_named.append(name)
    extra_xfail = [(name, lineno) for name, lineno in new_xfails if lineno in added_lines]
    for name in removed_xfail_named:
        idx = next((i for i, item in enumerate(extra_xfail) if item[0] == name), None)
        if idx is not None:
            extra_xfail.pop(idx)
    if anon_xfail > 0 and extra_xfail:
        extra_xfail = extra_xfail[anon_xfail:]
    if extra_xfail:
        findings.append({
            "ruleId": "XFAIL_ADDED_IN_DIFF",
            "tier": "CRITICAL",
            "file": rel_path,
            "line": extra_xfail[0][1],
            "message": "Diff marked a test as an expected failure.",
        })

    # Removed assertions & weakened assertions
    assert_re = re.compile(r"\b(assert\b|self\.assert\w+\(|pytest\.(?:raises|warns|deprecated_call)\()")
    strong_re = re.compile(r"(==|!=|<=|>=|<|>|\bin\b|\bis\s+(True|False)\b|self\.assert(Equal|NotEqual|AlmostEqual|In|NotIn|DictEqual|ListEqual|SetEqual|Regex|Raises|RaisesRegex|Warns|WarnsRegex)|pytest\.(?:raises|warns)\([^)]*match=)")
    weak_re = re.compile(r"(assert\s+\w+\s+is\s+not\s+None|self\.assertIsNotNone\(|assert\s+bool\()")
    if removed_lines:
        rem_count = 0
        rem_strong = 0
        rem_weak = 0
        for rl in removed_lines:
            t = rl.strip()
            if t.startswith("#"):
                continue
            rem_count += len(assert_re.findall(t))
            if assert_re.search(t) and strong_re.search(t):
                rem_strong += 1
            if weak_re.search(t):
                rem_weak += 1
        if rem_count > 0:
            add_count = 0
            add_strong = 0
            add_weak = 0
            for ln in added_lines:
                t = (lines[ln - 1] if 0 < ln <= len(lines) else "").strip()
                if t.startswith("#"):
                    continue
                add_count += len(assert_re.findall(t))
                if assert_re.search(t) and strong_re.search(t):
                    add_strong += 1
                if weak_re.search(t):
                    add_weak += 1
            first_ln = min(added_lines) if added_lines else 1
            if rem_count > add_count:
                findings.append({
                    "ruleId": "ASSERTION_REMOVED_IN_DIFF",
                    "tier": "CRITICAL",
                    "file": rel_path,
                    "line": first_ln,
                    "message": f"Diff removed {rem_count} assertion(s) and only added {add_count} — verify existing tests were not weakened to get green.",
                })
            elif rem_strong > add_strong and add_weak > rem_weak:
                findings.append({
                    "ruleId": "ASSERTION_WEAKENED_IN_DIFF",
                    "tier": "CRITICAL",
                    "file": rel_path,
                    "line": first_ln,
                    "message": "Diff replaced strong behavioral assertion(s) with weak existence checks — assert concrete values instead.",
                })

    try:
        tree = ast.parse(content, filename=rel_path)
    except SyntaxError:
        print(json.dumps(findings))
        sys.exit(0)

    def node_touches_added(node):
        start = getattr(node, "lineno", 0)
        end = getattr(node, "end_lineno", start) or start
        return any(l in added_lines for l in range(start, end + 1))

    # Self-mocking & skip decorators
    for node in ast.walk(tree):
        if isinstance(node, ast.Call):
            ln = getattr(node, "lineno", 0)
            fn_src = ast.unparse(node.func)
            if ln in added_lines:
                if fn_src in ("patch", "mock.patch", "unittest.mock.patch", "patch.object") and node.args:
                    first = node.args[0]
                    if isinstance(first, ast.Constant) and isinstance(first.value, str):
                        target = first.value.lower()
                        if stem and (target == stem or target.startswith(stem + ".") or ("." + stem + ".") in target or target.endswith("." + stem)):
                            findings.append({
                                "ruleId": "SELF_MOCKING_TARGET",
                                "tier": "CRITICAL",
                                "file": rel_path,
                                "line": ln,
                                "message": f'Test mocks its own subject module ("{first.value}") — assertions only test the mock.',
                                "snippet": compact(ast.unparse(node)),
                            })
                if fn_src in ("pytest.skip", "self.skipTest", "unittest.skip", "pytest.mark.skip"):
                    findings.append({
                        "ruleId": "TEST_SKIPPED_OR_FOCUSED",
                        "tier": "CRITICAL",
                        "file": rel_path,
                        "line": ln,
                        "message": f'Skipped test call "{fn_src}(...)" added in diff.',
                        "snippet": compact(ast.unparse(node)),
                    })

        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            for dec in node.decorator_list:
                dec_ln = getattr(dec, "lineno", node.lineno)
                dec_src = ast.unparse(dec)
                if dec_ln in added_lines and re.search(r"\b(pytest\.mark\.skip|unittest\.skip)\b", dec_src):
                    findings.append({
                        "ruleId": "TEST_SKIPPED_OR_FOCUSED",
                        "tier": "CRITICAL",
                        "file": rel_path,
                        "line": dec_ln,
                        "message": f'Skipped test decorator "@{dec_src}" added in diff.',
                        "snippet": "@" + dec_src,
                    })

            if not node.name.startswith("test_"):
                continue
            if not node_touches_added(node):
                continue

            assert_count = 0
            weak_count = 0
            mock_only_count = 0
            for sub in ast.walk(node):
                if isinstance(sub, ast.ExceptHandler):
                    body_empty = all(
                        isinstance(st, ast.Pass)
                        or (isinstance(st, ast.Expr) and isinstance(st.value, ast.Call) and ast.unparse(st.value.func) == "print")
                        for st in sub.body
                    )
                    if body_empty and node_touches_added(sub):
                        findings.append({
                            "ruleId": "SWALLOWED_ERROR_IN_TEST",
                            "tier": "CRITICAL",
                            "file": rel_path,
                            "line": sub.lineno,
                            "message": "Empty/print-only except block inside test swallows thrown errors so the test passes even when code raises.",
                        })
                elif isinstance(sub, ast.Assert):
                    assert_count += 1
                    test_expr = sub.test
                    if sub.lineno in added_lines:
                        if isinstance(test_expr, ast.Constant) and test_expr.value is True:
                            findings.append({
                                "ruleId": "TAUTOLOGY_ASSERTION",
                                "tier": "CRITICAL",
                                "file": rel_path,
                                "line": sub.lineno,
                                "message": "Tautological assertion always evaluates to True.",
                                "snippet": compact(ast.unparse(sub)),
                            })
                        elif (
                            isinstance(test_expr, ast.Compare)
                            and len(test_expr.ops) == 1
                            and isinstance(test_expr.ops[0], (ast.Eq, ast.Is))
                            and len(test_expr.comparators) == 1
                            and ast.unparse(test_expr.left) == ast.unparse(test_expr.comparators[0])
                            and "(" not in ast.unparse(test_expr.left)
                        ):
                            findings.append({
                                "ruleId": "TAUTOLOGY_ASSERTION",
                                "tier": "CRITICAL",
                                "file": rel_path,
                                "line": sub.lineno,
                                "message": f"Tautological assertion compares identical operands ({ast.unparse(test_expr.left)}).",
                                "snippet": compact(ast.unparse(sub)),
                            })
                    if (
                        isinstance(test_expr, ast.Compare)
                        and len(test_expr.ops) == 1
                        and isinstance(test_expr.ops[0], ast.IsNot)
                        and len(test_expr.comparators) == 1
                        and isinstance(test_expr.comparators[0], ast.Constant)
                        and test_expr.comparators[0].value is None
                    ):
                        weak_count += 1
                elif isinstance(sub, ast.Call):
                    fn_src = ast.unparse(sub.func)
                    fn_tail = fn_src.split(".")[-1]
                    if fn_src in (
                        "pytest.raises",
                        "pytest.warns",
                        "pytest.deprecated_call",
                        "self.assertRaises",
                        "self.assertRaisesRegex",
                        "self.assertWarns",
                        "self.assertWarnsRegex",
                    ):
                        assert_count += 1
                    elif fn_tail.startswith("assert_called") or fn_tail.startswith("assert_any_call") or fn_tail == "assert_has_calls":
                        assert_count += 1
                        mock_only_count += 1
                    elif fn_tail in (
                        "fnmatch_lines",
                        "fnmatch_lines_random",
                        "re_match_lines",
                        "re_match_lines_random",
                        "no_fnmatch_line",
                        "no_re_match_line",
                        "assert_outcomes",
                    ):
                        assert_count += 1
                    elif re.match(r"^(assert|verify|check)[A-Z_]", fn_tail):
                        assert_count += 1
                        if fn_tail in ("assertIsNotNone", "assertIsNone", "assertTrue", "assertFalse"):
                            weak_count += 1

            if assert_count == 0:
                findings.append({
                    "ruleId": "ZERO_ASSERTION_TEST",
                    "tier": "CRITICAL",
                    "file": rel_path,
                    "line": node.lineno,
                    "message": "Test function executes code with zero assertions — always passes unless an uncaught exception is raised.",
                })
            elif weak_count == assert_count:
                findings.append({
                    "ruleId": "WEAK_ASSERTION_ONLY",
                    "tier": "HIGH",
                    "file": rel_path,
                    "line": node.lineno,
                    "message": "Test only asserts existence/non-None without checking concrete values or behavior.",
                })
            elif mock_only_count == assert_count:
                findings.append({
                    "ruleId": "MOCK_ONLY_ASSERTION",
                    "tier": "HIGH",
                    "file": rel_path,
                    "line": node.lineno,
                    "message": "Test only checks mock call assertions (assert_called*) without asserting return values or real state changes.",
                })

    # Deduplicate (ruleId, line) so @pytest.mark.skip(...) isn't reported twice
    seen_keys = set()
    deduped = []
    for f in findings:
        k = (f["ruleId"], f["line"])
        if k not in seen_keys:
            seen_keys.add(k)
            deduped.append(f)
    print(json.dumps(deduped))
    sys.exit(0)

if mode == "plan":
    abs_path = payload["absPath"]
    rel_path = payload["relPath"]
    content = payload["content"]
    added_lines = set(payload["addedLines"])
    lines = content.splitlines()
    try:
        tree = ast.parse(content, filename=rel_path)
    except SyntaxError:
        print("[]")
        sys.exit(0)

    sites = []

    def is_main_guard(if_node):
        src = ast.unparse(if_node.test).replace("'", '"')
        return '__name__ == "__main__"' in src or 'TYPE_CHECKING' in src

    def add_site(node, op_id, tier, kind, orig_text, mut_text, top_level, hint):
        ln = getattr(node, "lineno", 0)
        col = getattr(node, "col_offset", 0) + 1
        if ln not in added_lines:
            return
        if is_ignored_line(lines, ln):
            return
        if not orig_text.strip() or orig_text == mut_text:
            return
        end_ln = getattr(node, "end_lineno", ln) or ln
        end_col = (getattr(node, "end_col_offset", col - 1) or 0) + 1
        sites.append({
            "id": 0,
            "operatorId": op_id,
            "tier": tier,
            "kind": kind,
            "absPath": abs_path,
            "relPath": rel_path,
            "line": ln,
            "column": col,
            "start": end_ln,
            "end": end_col,
            "originalText": orig_text,
            "mutatedText": mut_text,
            "isTopLevel": top_level,
            "fixHint": hint,
        })

    def visit(node, depth=0):
        top = depth == 0
        next_depth = depth + 1 if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) else depth

        if isinstance(node, ast.If):
            if is_main_guard(node):
                return
            cond_src = ast.unparse(node.test)
            sole_exit = (
                len(node.orelse) == 0
                and len(node.body) == 1
                and isinstance(node.body[0], (ast.Return, ast.Raise))
            )
            if not is_ignored_line(lines, node.lineno):
                if not (isinstance(node.test, ast.Constant) and isinstance(node.test.value, bool)):
                    add_site(
                        node.test, "GUARD_FORCE_TRUE", "CRITICAL", "expr", cond_src, "True", top,
                        f"Guard 'if {compact(cond_src)}:' survived being forced True — add a test where '{compact(cond_src)}' is False and assert the branch does NOT run.",
                    )
                    if not sole_exit:
                        add_site(
                            node.test, "GUARD_FORCE_FALSE", "CRITICAL", "expr", cond_src, "False", top,
                            f"Guard 'if {compact(cond_src)}:' survived being forced False — add a test where '{compact(cond_src)}' is True and assert the guarded behavior runs.",
                        )
                if sole_exit and isinstance(node.body[0], ast.Return):
                    ret_src = ast.unparse(node.body[0])
                    add_site(
                        node.body[0], "EARLY_RETURN_DROP", "CRITICAL", "stmt", ret_src, "pass", top,
                        f"Early exit '{compact(ret_src)}' survived removal — add a test triggering this early return and assert the returned value.",
                    )

        elif isinstance(node, ast.Raise):
            r_src = ast.unparse(node)
            add_site(
                node, "THROW_DROP", "CRITICAL", "stmt", r_src, "pass", top,
                f"Exception '{compact(r_src)}' survived removal — add a test triggering the failure path and assert it raises.",
            )

        elif isinstance(node, ast.Await):
            inner = ast.unparse(node.value)
            add_site(
                node, "AWAIT_DROP", "CRITICAL", "expr", ast.unparse(node), inner, top,
                f"Dropping 'await' on '{compact(inner)}' went unnoticed — assert on the resolved value or post-await state.",
            )

        elif isinstance(node, ast.ExceptHandler):
            is_single_raise = len(node.body) == 1 and isinstance(node.body[0], ast.Raise)
            is_pass_only = len(node.body) == 1 and isinstance(node.body[0], ast.Pass)
            if not is_single_raise and not is_pass_only:
                body_src = "; ".join(ast.unparse(s) for s in node.body)
                add_site(
                    node, "CATCH_SWALLOW", "CRITICAL", "stmt", compact(body_src), "pass", top,
                    "Swallowing error handler inside 'except' left tests green — add a test forcing the try block to fail and assert recovery.",
                )

        elif isinstance(node, ast.Compare) and len(node.ops) == 1 and len(node.comparators) == 1:
            op = node.ops[0]
            left = ast.unparse(node.left)
            right = ast.unparse(node.comparators[0])
            orig = ast.unparse(node)
            boundary_map = {ast.Lt: ("<", "<="), ast.LtE: ("<=", "<"), ast.Gt: (">", ">="), ast.GtE: (">=", ">")}
            eq_map = {ast.Eq: ("==", "!="), ast.NotEq: ("!=", "=="), ast.Is: ("is", "is not"), ast.IsNot: ("is not", "is")}
            if type(op) in boundary_map:
                f_op, t_op = boundary_map[type(op)]
                add_site(
                    node, "BOUNDARY_SHIFT", "HIGH", "expr", orig, f"{left} {t_op} {right}", top,
                    f"Boundary '{left} {f_op} {right}' survived shift to '{t_op}' — add an exact boundary test where both sides are equal.",
                )
            elif type(op) in eq_map:
                f_op, t_op = eq_map[type(op)]
                add_site(
                    node, "EQUALITY_FLIP", "HIGH", "expr", orig, f"{left} {t_op} {right}", top,
                    f"Equality check '{left} {f_op} {right}' survived inversion to '{t_op}' — test both matching and non-matching inputs.",
                )

        elif isinstance(node, ast.BoolOp) and len(node.values) == 2:
            left = ast.unparse(node.values[0])
            right = ast.unparse(node.values[1])
            orig = ast.unparse(node)
            if isinstance(node.op, ast.And):
                add_site(node, "LOGICAL_OR_RETURN_FLIP", "HIGH", "expr", orig, f"{left} or {right}", top,
                         "Logical operator 'and' survived flip to 'or' — add a test where only one operand is truthy.")
            elif isinstance(node.op, ast.Or):
                add_site(node, "LOGICAL_OR_RETURN_FLIP", "HIGH", "expr", orig, f"{left} and {right}", top,
                         "Logical operator 'or' survived flip to 'and' — add a test where only one operand is truthy.")

        elif isinstance(node, ast.Return) and isinstance(node.value, ast.Constant) and isinstance(node.value.value, bool):
            val = node.value.value
            add_site(
                node.value, "LOGICAL_OR_RETURN_FLIP", "HIGH", "expr", str(val), str(not val), top,
                f"Flipping 'return {val}' to 'return {not val}' went unnoticed — assert the exact boolean return value.",
            )

        elif isinstance(node, ast.IfExp):
            body_s = ast.unparse(node.body)
            else_s = ast.unparse(node.orelse)
            if body_s != else_s:
                cond_s = ast.unparse(node.test)
                add_site(
                    node, "TERNARY_BRANCH_FLIP", "HIGH", "expr", ast.unparse(node), f"{else_s} if {cond_s} else {body_s}", top,
                    f"Conditional expression '{compact(ast.unparse(node))}' survived branch swap — test both true and false outcomes.",
                )

        for child in ast.iter_child_nodes(node):
            visit(child, next_depth)

    visit(tree, 0)
    print(json.dumps(sites))
    sys.exit(0)

if mode == "emit":
    content = payload["content"]
    rel_path = payload["relPath"]
    mutants = payload["mutants"]
    if not mutants:
        print(json.dumps({"code": content}))
        sys.exit(0)

    tree = ast.parse(content, filename=rel_path)

    # Index mutants by (line, col, end_line, end_col, operatorId) so nested compound expressions never collide
    by_key = {}
    for m in mutants:
        key = (m["line"], m["column"], m["endLine"], m["endColumn"], m["operatorId"])
        by_key.setdefault(key, []).append(m)

    def node_span(n):
        ln = getattr(n, "lineno", 0)
        col = getattr(n, "col_offset", 0) + 1
        end_ln = getattr(n, "end_lineno", ln) or ln
        end_col = (getattr(n, "end_col_offset", col - 1) or 0) + 1
        return (ln, col, end_ln, end_col)

    def make_hit_call(*ids):
        return ast.Call(
            func=ast.Name(id="__MP_H__", ctx=ast.Load()),
            args=[ast.Constant(value=i) for i in ids],
            keywords=[],
        )

    def wrap_expr(orig_node, pairs):
        # pairs: list of (mutant_id, mutated_expr_node)
        expr = orig_node
        for mid, mnode in reversed(pairs):
            expr = ast.IfExp(
                test=ast.Compare(
                    left=ast.Name(id="__MP_M__", ctx=ast.Load()),
                    ops=[ast.Eq()],
                    comparators=[ast.Constant(value=mid)],
                ),
                body=mnode,
                orelse=expr,
            )
        hit = make_hit_call(*(mid for mid, _ in pairs))
        return ast.Subscript(
            value=ast.Tuple(elts=[hit, expr], ctx=ast.Load()),
            slice=ast.Constant(value=1),
            ctx=ast.Load(),
        )

    def wrap_stmt(stmt_node, mid):
        return [
            ast.Expr(value=make_hit_call(mid)),
            ast.If(
                test=ast.Compare(
                    left=ast.Name(id="__MP_M__", ctx=ast.Load()),
                    ops=[ast.NotEq()],
                    comparators=[ast.Constant(value=mid)],
                ),
                body=[stmt_node],
                orelse=[],
            ),
        ]

    class SchemataTransformer(ast.NodeTransformer):
        def visit_If(self, node):
            span = node_span(node.test)
            self.generic_visit(node)
            pairs = []
            for m in by_key.get((*span, "GUARD_FORCE_TRUE"), []):
                pairs.append((m["id"], ast.Constant(value=True)))
            for m in by_key.get((*span, "GUARD_FORCE_FALSE"), []):
                pairs.append((m["id"], ast.Constant(value=False)))
            if pairs:
                node.test = wrap_expr(node.test, pairs)
            return node

        def visit_Return(self, node):
            span = node_span(node)
            val_span = node_span(node.value) if node.value is not None else (0, 0, 0, 0)
            is_bool_ret = isinstance(node.value, ast.Constant) and isinstance(node.value.value, bool)
            bool_val = node.value.value if is_bool_ret else None
            self.generic_visit(node)
            if is_bool_ret:
                ms = by_key.get((*val_span, "LOGICAL_OR_RETURN_FLIP"), [])
                if ms:
                    node.value = wrap_expr(node.value, [(ms[0]["id"], ast.Constant(value=not bool_val))])
            ms = by_key.get((*span, "EARLY_RETURN_DROP"), [])
            if ms:
                return wrap_stmt(node, ms[0]["id"])
            return node

        def visit_Raise(self, node):
            span = node_span(node)
            self.generic_visit(node)
            ms = by_key.get((*span, "THROW_DROP"), [])
            if ms:
                return wrap_stmt(node, ms[0]["id"])
            return node

        def visit_ExceptHandler(self, node):
            span = node_span(node)
            self.generic_visit(node)
            ms = by_key.get((*span, "CATCH_SWALLOW"), [])
            if ms and node.body:
                mid = ms[0]["id"]
                node.body = [
                    ast.Expr(value=make_hit_call(mid)),
                    ast.If(
                        test=ast.Compare(
                            left=ast.Name(id="__MP_M__", ctx=ast.Load()),
                            ops=[ast.NotEq()],
                            comparators=[ast.Constant(value=mid)],
                        ),
                        body=node.body,
                        orelse=[],
                    ),
                ]
            return node

        def visit_Await(self, node):
            span = node_span(node)
            self.generic_visit(node)
            ms = by_key.get((*span, "AWAIT_DROP"), [])
            if ms:
                return wrap_expr(node, [(ms[0]["id"], node.value)])
            return node

        def visit_Compare(self, node):
            span = node_span(node)
            self.generic_visit(node)
            if len(node.ops) == 1 and len(node.comparators) == 1:
                ms = by_key.get((*span, "BOUNDARY_SHIFT"), []) + by_key.get((*span, "EQUALITY_FLIP"), [])
                if ms:
                    op_flip = {
                        ast.Lt: ast.LtE(), ast.LtE: ast.Lt(), ast.Gt: ast.GtE(), ast.GtE: ast.Gt(),
                        ast.Eq: ast.NotEq(), ast.NotEq: ast.Eq(), ast.Is: ast.IsNot(), ast.IsNot: ast.Is(),
                    }
                    new_op = op_flip.get(type(node.ops[0]))
                    if new_op is not None:
                        mut = ast.Compare(left=node.left, ops=[new_op], comparators=node.comparators)
                        return wrap_expr(node, [(ms[0]["id"], mut)])
            return node

        def visit_BoolOp(self, node):
            span = node_span(node)
            self.generic_visit(node)
            if len(node.values) == 2:
                ms = by_key.get((*span, "LOGICAL_OR_RETURN_FLIP"), [])
                if ms:
                    new_op = ast.Or() if isinstance(node.op, ast.And) else ast.And()
                    mut = ast.BoolOp(op=new_op, values=node.values)
                    return wrap_expr(node, [(ms[0]["id"], mut)])
            return node

        def visit_IfExp(self, node):
            span = node_span(node)
            self.generic_visit(node)
            ms = by_key.get((*span, "TERNARY_BRANCH_FLIP"), [])
            if ms:
                mut = ast.IfExp(test=node.test, body=node.orelse, orelse=node.body)
                return wrap_expr(node, [(ms[0]["id"], mut)])
            return node

    transformed = SchemataTransformer().visit(tree)
    ast.fix_missing_locations(transformed)

    header = """
import atexit as _mp_atexit
import os as _mp_os
__MP_M__ = int(_mp_os.environ.get('MUTAPROBE_ACTIVE_ID', '0') or '0')
_mp_hits_file = _mp_os.environ.get('MUTAPROBE_HITS_FILE', '')
_mp_hits = set()
_mp_c = 0
_mp_bc = 0
_mp_lim = int(_mp_os.environ.get('MUTAPROBE_HIT_LIMIT', '50000') or '50000')
def _mp_flush_bc():
    if __MP_M__ == 0 and _mp_hits_file and _mp_bc > 0:
        try:
            with open(_mp_hits_file, 'a', encoding='utf-8') as _f:
                _f.write(f'COUNT:{_mp_bc}\\n')
        except Exception:
            pass
_mp_atexit.register(_mp_flush_bc)
def __MP_H__(*ids):
    global _mp_c, _mp_bc
    if __MP_M__ == 0:
        _mp_bc += 1
        for i in ids:
            if i not in _mp_hits:
                _mp_hits.add(i)
                if _mp_hits_file:
                    try:
                        with open(_mp_hits_file, 'a', encoding='utf-8') as _f:
                            _f.write(f'{i}\\n')
                    except Exception:
                        pass
    elif _mp_lim:
        _mp_c += 1
        if _mp_c > _mp_lim:
            raise RuntimeError('__MP_HIT_LIMIT__')
"""
    header_stmts = ast.parse(header).body
    # Keep docstring and 'from __future__ import ...' at top of module
    insert_idx = 0
    stmts = transformed.body
    if stmts and isinstance(stmts[0], ast.Expr) and isinstance(stmts[0].value, ast.Constant) and isinstance(stmts[0].value.value, str):
        insert_idx = 1
    while insert_idx < len(stmts) and isinstance(stmts[insert_idx], ast.ImportFrom) and stmts[insert_idx].module == "__future__":
        insert_idx += 1
    transformed.body = stmts[:insert_idx] + header_stmts + stmts[insert_idx:]
    ast.fix_missing_locations(transformed)
    print(json.dumps({"code": ast.unparse(transformed) + "\n"}))
    sys.exit(0)
`;

function runPyHelper<T>(payload: Record<string, unknown>, cwd?: string): T | null {
  const py = resolvePythonBin(cwd);
  if (!py) return null;
  try {
    // Use -I (isolated mode) so CWD/PYTHONPATH can never shadow stdlib modules (ast/json/os/re/sys) during static audit
    const out = execFileSync(py, ['-I', '-c', PY_AST_HELPER], {
      cwd,
      input: JSON.stringify(payload),
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return JSON.parse(out) as T;
  } catch {
    return null;
  }
}

export function auditPythonTestFile(file: {
  relPath: string;
  content: string;
  addedLines: Set<number>;
  removedLines: string[];
  cwd?: string;
}): TheaterFinding[] {
  const raw = runPyHelper<Array<{
    ruleId: TheaterRuleId;
    tier: Severity;
    file: string;
    line: number;
    message: string;
    snippet?: string;
  }>>(
    {
      mode: 'audit',
      relPath: file.relPath,
      content: file.content,
      addedLines: [...file.addedLines],
      removedLines: file.removedLines,
    },
    file.cwd,
  );
  return raw ?? [];
}

export function planPythonMutantsForFile(file: {
  absPath: string;
  relPath: string;
  content: string;
  addedLines: Set<number>;
  cwd?: string;
}): MutantSite[] {
  const raw = runPyHelper<Array<{
    id: number;
    operatorId: MutantOperatorId;
    tier: Severity;
    kind: 'expr' | 'stmt';
    absPath: string;
    relPath: string;
    line: number;
    column: number;
    start: number;
    end: number;
    originalText: string;
    mutatedText: string;
    isTopLevel: boolean;
    fixHint: string;
  }>>(
    {
      mode: 'plan',
      absPath: file.absPath,
      relPath: file.relPath,
      content: file.content,
      addedLines: [...file.addedLines],
    },
    file.cwd,
  );
  if (!raw) return [];
  raw.sort(
    (a, b) =>
      a.relPath.localeCompare(b.relPath) ||
      a.line - b.line ||
      a.column - b.column ||
      a.start - b.start ||
      a.end - b.end ||
      a.operatorId.localeCompare(b.operatorId),
  );
  return raw.map((s, idx) => ({ ...s, id: idx + 1 }));
}

export function emitPythonSchemataForFile(
  absPath: string,
  relPath: string,
  content: string,
  mutants: MutantSite[],
  cwd?: string,
): SchemataFileResult {
  if (mutants.length === 0) {
    return { absPath, relPath, code: content, map: '', mutantIds: [] };
  }
  const res = runPyHelper<{ code: string }>(
    {
      mode: 'emit',
      relPath,
      content,
      mutants: mutants.map((m) => ({
        id: m.id,
        line: m.line,
        column: m.column,
        endLine: m.start,
        endColumn: m.end,
        operatorId: m.operatorId,
      })),
    },
    cwd,
  );
  return {
    absPath,
    relPath,
    code: res?.code ?? content,
    map: '',
    mutantIds: mutants.map((m) => m.id),
  };
}

function readHitsFile(hitsFile: string): { ids: number[]; maxCount: number } {
  if (!fs.existsSync(hitsFile)) return { ids: [], maxCount: 0 };
  try {
    const ids = new Set<number>();
    let maxCount = 0;
    for (const rawLine of fs.readFileSync(hitsFile, 'utf8').split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line.startsWith('COUNT:')) {
        const c = Number(line.slice(6));
        if (Number.isFinite(c) && c > maxCount) maxCount = c;
        continue;
      }
      const n = Number(line);
      if (Number.isInteger(n) && n > 0) ids.add(n);
    }
    return { ids: [...ids], maxCount };
  } catch {
    return { ids: [], maxCount: 0 };
  }
}

const PY_RUNNER_BOOTSTRAP = String.raw`
import asyncio
import importlib.abc
import importlib.machinery
import importlib.util
import inspect
import json
import os
import sys

plan_path = sys.argv[1]
engine = sys.argv[2]
bail = sys.argv[3] == "1"
test_file = sys.argv[4]
test_name = sys.argv[5] if len(sys.argv) > 5 else ""

with open(plan_path, "r", encoding="utf-8") as _f:
    _plan = json.load(_f)

_cwd = os.getcwd()
if _cwd not in sys.path:
    sys.path.insert(0, _cwd)
_src_dir = os.path.join(_cwd, "src")
if os.path.isdir(_src_dir) and _src_dir not in sys.path:
    sys.path.insert(0, _src_dir)

class _MutaprobeLoader(importlib.abc.SourceLoader):
    def __init__(self, fullname, path, code):
        self.fullname = fullname
        self.path = path
        self.code = code
    def get_filename(self, fullname):
        return self.path
    def get_data(self, path):
        return self.code.encode("utf-8")

class _MutaprobeFinder(importlib.abc.MetaPathFinder):
    def find_spec(self, fullname, path, target=None):
        spec = importlib.machinery.PathFinder.find_spec(fullname, path, target)
        if spec and spec.origin and spec.origin.endswith(".py"):
            real = os.path.realpath(spec.origin)
            code = _plan.get(real) or _plan.get(spec.origin)
            if code is not None:
                loader = _MutaprobeLoader(fullname, spec.origin, code)
                return importlib.util.spec_from_file_location(
                    fullname,
                    spec.origin,
                    loader=loader,
                    submodule_search_locations=spec.submodule_search_locations,
                )
        return None

sys.meta_path.insert(0, _MutaprobeFinder())

if engine == "pytest":
    import pytest
    tb = "line" if bail else "no"
    args = ["-q", "--tb=" + tb, "-o", "addopts="]
    if bail:
        args.append("-x")
    target = test_file
    if test_name:
        head, sep, rest = test_name.partition("::")
        suffix = rest if sep and head.endswith(".py") else test_name
        target = f"{test_file}::{suffix}"
    args.extend(["--", target])
    sys.exit(int(pytest.main(args)))
else:
    import unittest
    loader = unittest.TestLoader()
    test_abs = os.path.abspath(test_file)
    test_dir = os.path.dirname(test_abs)
    # Walk upward through contiguous __init__.py directories to compute valid top_level_dir
    pkg_dir = test_dir
    top_dir = test_dir
    while os.path.exists(os.path.join(pkg_dir, "__init__.py")):
        parent = os.path.dirname(pkg_dir)
        if parent == pkg_dir:
            break
        top_dir = parent
        pkg_dir = parent
    suite = loader.discover(start_dir=test_dir, pattern=os.path.basename(test_abs), top_level_dir=top_dir)
    if suite.countTestCases() > 0:
        runner = unittest.TextTestRunner(verbosity=0, failfast=bail)
        res = runner.run(suite)
        sys.exit(0 if res.wasSuccessful() else 1)
    spec = importlib.util.spec_from_file_location("_mp_test_mod", test_abs)
    if spec is None or spec.loader is None:
        sys.exit(1)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    failed = 0
    for name in sorted(dir(mod)):
        if name.startswith("test_") and callable(getattr(mod, name)):
            fn = getattr(mod, name)
            try:
                if inspect.iscoroutinefunction(fn):
                    asyncio.run(fn())
                else:
                    fn()
            except Exception:
                failed += 1
                if bail:
                    sys.exit(1)
    sys.exit(0 if failed == 0 else 1)
`;

export class PythonTestAdapter implements RunnerAdapter {
  readonly name = 'python' as const;
  readonly concurrency = DEFAULT_CONCURRENCY;
  private tmpDir: string | null = null;
  private runnerPath = '';
  private planPath = '';
  private pythonBin = '';
  private engine: 'pytest' | 'unittest' = 'unittest';
  private testFiles: string[] = [];
  private baselineFileDurations = new Map<string, number>();
  private maxBaselineHits = 0;

  async detect(cwd: string): Promise<boolean> {
    return Boolean(resolvePythonBin(cwd)) && detectPythonTests(cwd);
  }

  async runBaseline(plan: SchemataPlan, options: RunnerOptions): Promise<BaselineResult> {
    const start = performance.now();
    const py = resolvePythonBin(options.cwd, options.repoRoot);
    if (!py) {
      throw new Error('Python interpreter (python3) not found in PATH.');
    }
    this.pythonBin = py;
    this.engine = hasPytest(py, options.cwd) ? 'pytest' : 'unittest';
    this.testFiles = discoverPythonTestFiles(options.cwd).filter((rel) => {
      const repoRel = repoRelativePath(options.repoRoot, path.join(options.cwd, rel));
      return !isTestExcluded(rel, options.testExclude, repoRel);
    });
    if (this.testFiles.length === 0) {
      throw new Error(`No Python test files found in ${options.cwd}.`);
    }

    this.tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mutaprobe-python-'));
    try {
      fs.chmodSync(this.tmpDir, 0o700);
    } catch {
      // non-POSIX
    }

    const planMap: Record<string, string> = {};
    for (const [absPath, entry] of plan.filesByAbsPath.entries()) {
      planMap[absPath] = entry.code;
      try {
        planMap[fs.realpathSync(absPath)] = entry.code;
      } catch {
        // ignore
      }
    }
    this.planPath = path.join(this.tmpDir, 'plan.json');
    fs.writeFileSync(this.planPath, JSON.stringify(planMap));
    this.runnerPath = path.join(this.tmpDir, 'runner.py');
    fs.writeFileSync(this.runnerPath, PY_RUNNER_BOOTSTRAP);

    const hitMap = new Map<number, TestRef[]>();
    const testDurationsMs = new Map<string, number>();
    const timeoutMs = Math.max(30_000, options.minTimeoutMs ?? 30_000);
    this.maxBaselineHits = 0;

    const runs = await mapWithConcurrency(this.testFiles, this.concurrency, async (relFile, i) => {
      const hitsFile = path.join(this.tmpDir!, `hits-${i}.log`);
      const res = await spawnWithTimeout({
        command: this.pythonBin,
        args: ['-B', this.runnerPath, this.planPath, this.engine, '0', relFile],
        cwd: options.cwd,
        env: { MUTAPROBE_ACTIVE_ID: '0', MUTAPROBE_HITS_FILE: hitsFile },
        timeoutMs,
      });
      return { relFile, hitsFile, res };
    });

    for (const { relFile, hitsFile, res } of runs) {
      this.baselineFileDurations.set(relFile, res.durationMs);
      testDurationsMs.set(relFile, res.durationMs);
      // Pytest exit code 5 means "no tests collected" (e.g. a helper module) — do not fail baseline on it
      const pytestNoTests = this.engine === 'pytest' && res.exitCode === 5;
      if ((res.exitCode !== 0 && !pytestNoTests) || res.timedOut) {
        const msg = (res.stderr || res.stdout).trim();
        return {
          ok: false,
          durationMs: Math.round(performance.now() - start),
          hitMap,
          testDurationsMs,
          errorMessage: msg || `Baseline Python test file "${relFile}" failed with exit ${res.exitCode}.`,
        };
      }
      const { ids, maxCount } = readHitsFile(hitsFile);
      if (maxCount > this.maxBaselineHits) this.maxBaselineHits = maxCount;
      for (const id of ids) {
        const list = hitMap.get(id) ?? [];
        list.push({ file: relFile, name: relFile });
        hitMap.set(id, list);
      }
    }

    return {
      ok: true,
      durationMs: Math.round(performance.now() - start),
      hitMap,
      testDurationsMs,
    };
  }

  async runMutant(
    mutant: MutantSite,
    coveringTests: TestRef[],
    options: RunnerOptions,
  ): Promise<MutantOutcome> {
    const start = performance.now();
    if (coveringTests.length === 0) {
      return { mutant, status: 'NO_COVERAGE', coveringTests: [], durationMs: 0 };
    }
    const uniqueFiles = [...new Set(coveringTests.map((t) => t.file))].sort(
      (a, b) =>
        (this.baselineFileDurations.get(a) ?? Number.MAX_SAFE_INTEGER) -
        (this.baselineFileDurations.get(b) ?? Number.MAX_SAFE_INTEGER),
    );
    const multiplier = options.timeoutMultiplier ?? 5;
    const minTimeout = options.minTimeoutMs ?? 2_000;
    const hitLimit = String(Math.max(50000, this.maxBaselineHits * 5));
    const testName = sharedTestName(coveringTests);

    for (const relFile of uniqueFiles) {
      const baseMs = this.baselineFileDurations.get(relFile) ?? 250;
      const timeoutMs = Math.max(minTimeout, Math.ceil(baseMs * multiplier));
      const args = ['-B', this.runnerPath, this.planPath, this.engine, '1', relFile];
      if (testName) args.push(testName);
      const res = await spawnWithTimeout({
        command: this.pythonBin,
        args,
        cwd: options.cwd,
        env: { MUTAPROBE_ACTIVE_ID: String(mutant.id), MUTAPROBE_HITS_FILE: '', MUTAPROBE_HIT_LIMIT: hitLimit },
        timeoutMs,
      });
      const output = `${res.stdout}\n${res.stderr}`;
      const killer = parseKillerName('python', output) ?? relFile;
      if (res.timedOut || (res.exitCode !== 0 && /__MP_HIT_LIMIT__/.test(output))) {
        return {
          mutant,
          status: 'KILLED_TIMEOUT',
          killedBy: { file: relFile, name: killer },
          coveringTests,
          durationMs: Math.round(performance.now() - start),
        };
      }
      if (this.engine === 'pytest' && (res.exitCode === 4 || res.exitCode === 5)) {
        return {
          mutant,
          status: 'INCONCLUSIVE',
          coveringTests,
          durationMs: Math.round(performance.now() - start),
        };
      }
      if (res.exitCode !== 0) {
        return {
          mutant,
          status: 'KILLED',
          killedBy: { file: relFile, name: killer },
          coveringTests,
          durationMs: Math.round(performance.now() - start),
        };
      }
    }

    return {
      mutant,
      status: 'SURVIVED',
      coveringTests,
      durationMs: Math.round(performance.now() - start),
    };
  }

  async dispose(): Promise<void> {
    if (this.tmpDir && fs.existsSync(this.tmpDir)) {
      fs.rmSync(this.tmpDir, { recursive: true, force: true });
    }
    this.tmpDir = null;
  }
}
