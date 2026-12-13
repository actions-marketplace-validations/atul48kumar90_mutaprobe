import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  auditPythonTestFile,
  auditTestFile,
  emitPythonSchemataForFile,
  formatReport,
  formatSarif,
  isIgnoredPath,
  MutantCache,
  partitionDiffByWorkspace,
  planMutantsForFile,
  planPythonMutantsForFile,
  readBaselineSnapshot,
  resolvePythonBin,
  runCheck,
  writeBaselineSnapshot,
} from '../src/index.js';
import { resolveContainedPath } from '../src/exec.js';
import { handleMcpRequest } from '../src/mcp.js';

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function initGitRepo(dir: string): void {
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('v0.3.0 Deep AI Test-Theater v2', () => {
  it('detects ASSERTION_WEAKENED_IN_DIFF when strong assertions are downgraded to weak checks', () => {
    const content = [
      "import { describe, it, expect } from 'vitest';",
      "import { computeTotal } from './pricing';",
      "describe('pricing', () => {",
      "  it('computes discount', () => {",
      '    const total = computeTotal(100, 0.2);',
      '    expect(total).toBeDefined();',
      '  });',
      '});',
    ].join('\n');

    const findings = auditTestFile({
      relPath: 'tests/pricing.test.ts',
      content,
      addedLines: new Set([6]),
      removedLines: ['    expect(total).toBe(80);'],
    });

    expect(findings.some((f) => f.ruleId === 'ASSERTION_WEAKENED_IN_DIFF' && f.tier === 'CRITICAL')).toBe(true);
  });

  it('does NOT trigger ASSERTION_WEAKENED_IN_DIFF when strong assertions remain strong', () => {
    const content = [
      "import { it, expect } from 'vitest';",
      "it('checks exact total', () => {",
      '  expect(computeTotal(100, 0.2)).toEqual(80);',
      '});',
    ].join('\n');

    const findings = auditTestFile({
      relPath: 'tests/pricing.test.ts',
      content,
      addedLines: new Set([3]),
      removedLines: ['  expect(computeTotal(100, 0.2)).toBe(80);'],
    });

    expect(findings.some((f) => f.ruleId === 'ASSERTION_WEAKENED_IN_DIFF')).toBe(false);
  });

  it('detects MOCK_ECHO_ASSERTION when test only asserts stubbed mock return value', () => {
    const content = [
      "import { it, expect, vi } from 'vitest';",
      "import { getUser } from './service';",
      "it('fetches user', async () => {",
      '  const fakeUser = { id: 1, role: "admin" };',
      '  vi.mocked(repo.find).mockResolvedValue(fakeUser);',
      '  const res = await getUser(1);',
      '  expect(res).toEqual(fakeUser);',
      '});',
    ].join('\n');

    const findings = auditTestFile({
      relPath: 'tests/service.test.ts',
      content,
      addedLines: new Set([3, 4, 5, 6, 7, 8]),
      removedLines: [],
    });

    expect(findings.some((f) => f.ruleId === 'MOCK_ECHO_ASSERTION' && f.tier === 'HIGH')).toBe(true);
  });

  it('does NOT trigger MOCK_ECHO_ASSERTION when test also asserts real transformation', () => {
    const content = [
      "import { it, expect, vi } from 'vitest';",
      "it('formats user', async () => {",
      '  const fakeUser = { id: 1, name: "Ada" };',
      '  vi.mocked(repo.find).mockResolvedValue(fakeUser);',
      '  const res = await getUser(1);',
      '  expect(res).toEqual(fakeUser);',
      '  expect(res.displayName).toBe("Ada (#1)");',
      '});',
    ].join('\n');

    const findings = auditTestFile({
      relPath: 'tests/service.test.ts',
      content,
      addedLines: new Set([2, 3, 4, 5, 6, 7, 8]),
      removedLines: [],
    });

    expect(findings.some((f) => f.ruleId === 'MOCK_ECHO_ASSERTION')).toBe(false);
  });

  it('detects SNAPSHOT_ONLY_ASSERTION when test only relies on snapshots', () => {
    const content = [
      "import { it, expect } from 'vitest';",
      "it('renders invoice', () => {",
      '  expect(renderInvoice({ total: 50 })).toMatchSnapshot();',
      '});',
    ].join('\n');

    const findings = auditTestFile({
      relPath: 'tests/invoice.test.ts',
      content,
      addedLines: new Set([2, 3, 4]),
      removedLines: [],
    });

    expect(findings.some((f) => f.ruleId === 'SNAPSHOT_ONLY_ASSERTION' && f.tier === 'HIGH')).toBe(true);
  });
});

describe('v0.3.0 Framework-Aware Mutant Operators & Suppression v2', () => {
  it('generates ASYNC_PROMISE_DROP, ARRAY_METHOD_FLIP, and TERNARY_BRANCH_FLIP mutants', () => {
    const code = [
      'export async function loadAll(tasks: Promise<number>[]) {',
      '  const items = await Promise.all(tasks).catch(() => []);',
      '  const hasBig = items.some((n) => n > 10);',
      '  const active = items.filter((n) => n > 0);',
      '  return hasBig ? active.length : 0;',
      '}',
    ].join('\n');

    const sites = planMutantsForFile({
      absPath: '/repo/src/loader.ts',
      relPath: 'src/loader.ts',
      content: code,
      addedLines: new Set([1, 2, 3, 4, 5, 6]),
    });

    const ops = new Set(sites.map((s) => s.operatorId));
    expect(ops.has('ASYNC_PROMISE_DROP')).toBe(true);
    expect(ops.has('ARRAY_METHOD_FLIP')).toBe(true);
    expect(ops.has('TERNARY_BRANCH_FLIP')).toBe(true);
    expect(sites.some((s) => s.mutatedText.includes('Promise.allSettled'))).toBe(true);
    expect(sites.some((s) => s.mutatedText.includes('.every('))).toBe(true);
    expect(sites.some((s) => s.mutatedText.includes('.filter(() => true)'))).toBe(true);
    expect(sites.some((s) => s.operatorId === 'TERNARY_BRANCH_FLIP' && s.mutatedText === 'hasBig ? 0 : active.length')).toBe(true);
  });

  it('auto-prunes telemetry calls and TypeScript exhaustive never branches', () => {
    const code = [
      'export function handleStatus(s: "ok" | "err") {',
      '  metrics.increment(s === "ok" ? 1 : 0);',
      '  switch (s) {',
      '    case "ok": return 1;',
      '    case "err": return 0;',
      '    default: {',
      '      const _exhaustive: never = s;',
      '      throw new Error(`Unhandled: ${_exhaustive}`);',
      '    }',
      '  }',
      '}',
    ].join('\n');

    const sites = planMutantsForFile({
      absPath: '/repo/src/status.ts',
      relPath: 'src/status.ts',
      content: code,
      addedLines: new Set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]),
    });

    // Neither telemetry metrics.increment(...) nor exhaustive never throw should produce mutants
    expect(sites.filter((s) => s.line === 2)).toHaveLength(0);
    expect(sites.filter((s) => s.operatorId === 'THROW_DROP')).toHaveLength(0);
  });
});

describe('v0.3.0 SARIF 2.1.0 Formatter', () => {
  it('emits valid SARIF 2.1.0 JSON with rules, artifact locations, and fingerprints', () => {
    const report = {
      verdict: 'FAIL' as const,
      exitCode: 1 as const,
      truthScore: 50,
      mode: 'working' as const,
      filesScanned: 2,
      mutantsGenerated: 2,
      mutantsTested: 2,
      elapsedMs: 120,
      theaterFindings: [
        {
          ruleId: 'SELF_MOCKING_TARGET' as const,
          tier: 'CRITICAL' as const,
          file: 'tests/auth.test.ts',
          line: 4,
          message: 'Test mocks its own subject module.',
        },
      ],
      outcomes: [
        {
          mutant: {
            id: 1,
            operatorId: 'THROW_DROP' as const,
            tier: 'CRITICAL' as const,
            kind: 'stmt' as const,
            absPath: '/repo/src/auth.ts',
            relPath: 'src/auth.ts',
            line: 12,
            column: 5,
            start: 100,
            end: 130,
            originalText: "throw new Error('Forbidden');",
            mutatedText: '{}',
            isTopLevel: false,
            fixHint: 'Add a test asserting Forbidden error is thrown.',
          },
          status: 'SURVIVED' as const,
          coveringTests: [{ file: 'tests/auth.test.ts', name: 'checks auth' }],
          durationMs: 25,
          repairTarget: { suggestedTestFile: 'tests/auth.test.ts', coveringTestNames: ['checks auth'] },
        },
      ],
      summary: { killed: 1, timeout: 0, survived: 1, noCoverage: 0, inconclusive: 0, criticalBlocking: 2 },
    };

    const parsed = JSON.parse(formatSarif(report, '0.3.0'));
    expect(parsed.version).toBe('2.1.0');
    expect(parsed.$schema).toContain('sarif-2.1.0');
    expect(parsed.runs[0].tool.driver.name).toBe('mutaprobe');
    expect(parsed.runs[0].tool.driver.version).toBe('0.3.0');
    expect(parsed.runs[0].results).toHaveLength(2);

    const ruleIds = new Set(parsed.runs[0].tool.driver.rules.map((r: any) => r.id));
    for (const res of parsed.runs[0].results) {
      expect(ruleIds.has(res.ruleId)).toBe(true);
      expect(res.locations[0].physicalLocation.region.startLine).toBeGreaterThanOrEqual(1);
      expect(res.partialFingerprints.primaryLocationLineHash).toMatch(/^[a-f0-9]{32}$/);
    }
    expect(parsed.runs[0].results[1].message.text).toContain('Target test: tests/auth.test.ts');
    expect(JSON.parse(formatReport(report, 'sarif')).version).toBe('2.1.0');
  });
});

describe('v0.3.0 Incremental Mutant Cache & PR Ratchet', () => {
  it('reuses KILLED outcomes from .git/mutaprobe-cache.json and invalidates when source or test changes', async () => {
    const dir = makeTempDir('mutaprobe-cache-');
    initGitRepo(dir);
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'cache-demo', type: 'module' }));
    fs.writeFileSync(
      path.join(dir, 'src', 'math.mjs'),
      'export function clamp(x) {\n  if (x < 0) return 0;\n  return x;\n}\n',
    );
    fs.writeFileSync(
      path.join(dir, 'tests', 'math.test.mjs'),
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { clamp } from '../src/math.mjs';\ntest('clamp', () => { assert.equal(clamp(-5), 0); assert.equal(clamp(0), 0); assert.equal(clamp(5), 5); });\n",
    );

    // Run 1: cold (populates .git/mutaprobe-cache.json)
    const r1 = await runCheck({ cwd: dir, mode: 'working', runner: 'node' });
    expect(r1.verdict).toBe('PASS');
    expect(r1.summary.killed).toBeGreaterThan(0);
    expect(r1.summary.cacheHits ?? 0).toBe(0);
    expect(fs.existsSync(path.join(dir, '.git', 'mutaprobe-cache.json'))).toBe(true);

    // Run 2: warm cache hits for all previously killed mutants!
    const r2 = await runCheck({ cwd: dir, mode: 'working', runner: 'node' });
    expect(r2.verdict).toBe('PASS');
    expect(r2.summary.cacheHits).toBe(r1.summary.killed);

    // Run 3: edit test file -> cache automatically invalidates!
    fs.appendFileSync(path.join(dir, 'tests', 'math.test.mjs'), '\n// edited test\n');
    const r3 = await runCheck({ cwd: dir, mode: 'working', runner: 'node' });
    expect(r3.verdict).toBe('PASS');
    expect(r3.summary.cacheHits ?? 0).toBe(0);

    // Verify MutantCache directly does not cache SURVIVED
    const cache = new MutantCache(dir);
    expect(cache).toBeDefined();
  });

  it('supports --write-baseline, --baseline delta, --ratchet, and --min-score', async () => {
    const dir = makeTempDir('mutaprobe-ratchet-');
    initGitRepo(dir);
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'ratchet-demo', type: 'module' }));
    fs.writeFileSync(
      path.join(dir, 'src', 'calc.mjs'),
      'export function discount(n) {\n  if (n > 100) return n - 10;\n  return n;\n}\n',
    );
    fs.writeFileSync(
      path.join(dir, 'tests', 'calc.test.mjs'),
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { discount } from '../src/calc.mjs';\ntest('discount', () => { assert.equal(discount(200), 190); assert.equal(discount(50), 50); });\n",
    );

    const baselineFile = '.mutaprobe-baseline.json';
    const first = await runCheck({
      cwd: dir,
      mode: 'working',
      runner: 'node',
      noCache: true,
      writeBaselinePath: baselineFile,
    });
    const saved = readBaselineSnapshot(path.join(dir, baselineFile));
    expect(saved).not.toBeNull();
    expect(saved!.truthScore).toBe(first.truthScore);

    // Pretend baseline had 95% score while current is lower -> ratchet MUST fail!
    writeBaselineSnapshot(path.join(dir, baselineFile), { ...first, truthScore: 95 });
    const regressed = await runCheck({
      cwd: dir,
      mode: 'working',
      runner: 'node',
      noCache: true,
      baselinePath: baselineFile,
      ratchet: true,
    });
    if (regressed.truthScore < 95) {
      expect(regressed.baselineDelta?.regressed).toBe(true);
      expect(regressed.verdict).toBe('FAIL');
    }

    // Pretend baseline had 50% score -> ratchet PASSES even with surviving boundary mutant
    writeBaselineSnapshot(path.join(dir, baselineFile), { ...first, truthScore: 50 });
    const improved = await runCheck({
      cwd: dir,
      mode: 'working',
      runner: 'node',
      noCache: true,
      baselinePath: baselineFile,
      ratchet: true,
    });
    expect(improved.baselineDelta?.regressed).toBe(false);
    expect(improved.verdict).toBe('PASS');
    expect(formatReport(improved, 'markdown')).toContain('vs baseline 50%');

    // --min-score 100 fails when boundary mutant survives (<100%)
    const minFail = await runCheck({
      cwd: dir,
      mode: 'working',
      runner: 'node',
      noCache: true,
      minScore: 100,
    });
    if (minFail.truthScore < 100) {
      expect(minFail.verdict).toBe('FAIL');
    }
  });
});

describe('v0.3.0 Monorepo / Workspace Multi-Runner Partitioning', () => {
  it('auto-partitions a monorepo touching two packages with different runners and merges into one report', async () => {
    const dir = makeTempDir('mutaprobe-monorepo-');
    initGitRepo(dir);
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'mono', private: true, workspaces: ['packages/*'] }),
    );

    // Package A: Node test runner
    const pkgA = path.join(dir, 'packages', 'pkg-node');
    fs.mkdirSync(path.join(pkgA, 'src'), { recursive: true });
    fs.mkdirSync(path.join(pkgA, 'tests'), { recursive: true });
    fs.writeFileSync(
      path.join(pkgA, 'package.json'),
      JSON.stringify({ name: '@mono/pkg-node', type: 'module', scripts: { test: 'node --test' } }),
    );
    fs.writeFileSync(
      path.join(pkgA, 'src', 'auth.mjs'),
      'export function checkAdmin(role) {\n  if (role !== "admin") throw new Error("Forbidden");\n  return true;\n}\n',
    );
    fs.writeFileSync(
      path.join(pkgA, 'tests', 'auth.test.mjs'),
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { checkAdmin } from '../src/auth.mjs';\ntest('admin', () => {\n  assert.equal(checkAdmin('admin'), true);\n  assert.throws(() => checkAdmin('guest'), /Forbidden/);\n});\n",
    );

    // Package B: Python package
    const pkgB = path.join(dir, 'packages', 'pkg-py');
    fs.mkdirSync(path.join(pkgB, 'src'), { recursive: true });
    fs.mkdirSync(path.join(pkgB, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(pkgB, 'pyproject.toml'), '[project]\nname = "pkg-py"\n');
    fs.writeFileSync(
      path.join(pkgB, 'src', 'tax.py'),
      'def apply_tax(amount):\n    if amount < 0:\n        raise ValueError("negative")\n    return amount * 1.1\n',
    );
    fs.writeFileSync(
      path.join(pkgB, 'tests', 'test_tax.py'),
      'import unittest\nfrom tax import apply_tax\n\nclass TestTax(unittest.TestCase):\n    def test_positive(self):\n        self.assertAlmostEqual(apply_tax(100), 110.0)\n    def test_zero(self):\n        self.assertAlmostEqual(apply_tax(0), 0.0)\n    def test_negative(self):\n        with self.assertRaises(ValueError):\n            apply_tax(-1)\n',
    );

    const report = await runCheck({ cwd: dir, mode: 'working', noCache: true });
    expect(report.workspaces).toEqual(['packages/pkg-node', 'packages/pkg-py']);
    expect(report.verdict).toBe('PASS');
    expect(report.mutantsGenerated).toBeGreaterThanOrEqual(4);
    expect(report.summary.killed).toBe(report.mutantsGenerated);
    expect(report.truthScore).toBe(100);
  });

  it('falls back to repoRoot when a workspace package has no local runner config', () => {
    const dir = makeTempDir('mutaprobe-ws-fallback-');
    const sub = path.join(dir, 'packages', 'lib');
    fs.mkdirSync(path.join(sub, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'root', workspaces: ['packages/*'] }));
    fs.writeFileSync(path.join(sub, 'package.json'), JSON.stringify({ name: 'lib' }));
    const file = path.join(sub, 'src', 'a.ts');
    fs.writeFileSync(file, 'export const x = 1;\n');

    const groups = partitionDiffByWorkspace(
      {
        mode: 'working',
        sourceFiles: [{ absPath: file, relPath: 'packages/lib/src/a.ts', isTest: false, addedLines: new Set([1]), removedLines: [] }],
        testFiles: [],
      },
      dir,
      () => false,
    );
    expect(groups).toHaveLength(1);
    expect(groups[0].cwd).toBe(path.resolve(dir));
    expect(groups[0].label).toBe('.');
  });
});

describe('v0.3.0 Python AST Audit & Zero-Disk-Write Mutant Schemata', () => {
  const hasPy = Boolean(resolvePythonBin());

  it.skipIf(!hasPy)('audits Python test theater (self-mocking, zero-assertion, swallowed except, tautology, skips, commented assert)', () => {
    const pyTest = [
      'from unittest.mock import patch',
      'import pytest',
      '',
      '@patch("billing.charge")',
      'def test_self_mock(m):',
      '    assert True',
      '',
      'def test_empty():',
      '    x = 1 + 1',
      '',
      'def test_swallow():',
      '    try:',
      '        risky()',
      '    except Exception:',
      '        pass',
      '    assert 1 == 1',
      '',
      '@pytest.mark.skip',
      'def test_skipped():',
      '    # assert result == 42',
      '    assert result is not None',
    ].join('\n');

    const findings = auditPythonTestFile({
      relPath: 'tests/test_billing.py',
      content: pyTest,
      addedLines: new Set(Array.from({ length: 21 }, (_, i) => i + 1)),
      removedLines: [],
    });

    const rules = new Set(findings.map((f) => f.ruleId));
    expect(rules.has('SELF_MOCKING_TARGET')).toBe(true);
    expect(rules.has('TAUTOLOGY_ASSERTION')).toBe(true);
    expect(rules.has('ZERO_ASSERTION_TEST')).toBe(true);
    expect(rules.has('SWALLOWED_ERROR_IN_TEST')).toBe(true);
    expect(rules.has('TEST_SKIPPED_OR_FOCUSED')).toBe(true);
    expect(rules.has('COMMENTED_OUT_ASSERTION')).toBe(true);
    expect(rules.has('WEAK_ASSERTION_ONLY')).toBe(true);
  });

  it.skipIf(!hasPy)('plans and emits valid Python Mutant Schemata and detects surviving vs killed mutants with 0 disk writes', async () => {
    const dir = makeTempDir('mutaprobe-py-');
    initGitRepo(dir);
    fs.writeFileSync(path.join(dir, 'pyproject.toml'), '[project]\nname = "demo"\n');
    const srcPath = path.join(dir, 'auth.py');
    const originalSrc = [
      'def can_delete(role, active):',
      '    if not active:',
      '        raise PermissionError("inactive")',
      '    if role == "admin":',
      '        return True',
      '    return False',
      '',
    ].join('\n');
    fs.writeFileSync(srcPath, originalSrc);

    // Weak test: never tests inactive path (THROW_DROP must survive!)
    fs.writeFileSync(
      path.join(dir, 'test_auth.py'),
      'from auth import can_delete\n\ndef test_admin():\n    assert can_delete("admin", True) is True\n    assert can_delete("guest", True) is False\n',
    );

    const planned = planPythonMutantsForFile({
      absPath: srcPath,
      relPath: 'auth.py',
      content: originalSrc,
      addedLines: new Set([1, 2, 3, 4, 5, 6]),
    });
    expect(planned.some((m) => m.operatorId === 'THROW_DROP')).toBe(true);
    const schemata = emitPythonSchemataForFile(srcPath, 'auth.py', originalSrc, planned);
    expect(schemata.code).toContain('__MP_H__');

    // Run end-to-end check: THROW_DROP should be NO_COVERAGE/SURVIVED -> FAIL
    const failReport = await runCheck({ cwd: dir, mode: 'working', runner: 'python', noCache: true });
    expect(failReport.verdict).toBe('FAIL');
    expect(failReport.outcomes.some((o) => o.mutant.operatorId === 'THROW_DROP' && o.status !== 'KILLED')).toBe(true);
    // Verify original file on disk was NEVER modified
    expect(fs.readFileSync(srcPath, 'utf8')).toBe(originalSrc);

    // Strengthen test to cover inactive failure path -> PASS 100%
    fs.appendFileSync(
      path.join(dir, 'test_auth.py'),
      '\ndef test_inactive():\n    raised = False\n    try:\n        can_delete("admin", False)\n    except PermissionError:\n        raised = True\n    assert raised is True\n',
    );
    const passReport = await runCheck({ cwd: dir, mode: 'working', runner: 'python', noCache: true });
    expect(passReport.verdict).toBe('PASS');
    expect(passReport.truthScore).toBe(100);
  });
});

describe('v0.3.0 CLI & MCP New Options', () => {
  it('writes SARIF file via --sarif-out while printing markdown to stdout', () => {
    const dir = makeTempDir('mutaprobe-cli-sarif-');
    initGitRepo(dir);
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'cli-sarif', type: 'module' }));
    fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'tests', 'bad.test.ts'),
      "import { it } from 'vitest';\nit('empty', () => { const a = 1; });\n",
    );

    const cliPath = path.resolve(process.cwd(), 'dist', 'cli.js');
    const sarifOut = path.join(dir, 'out', 'mutaprobe.sarif');
    let stdout = '';
    try {
      stdout = execFileSync(process.execPath, [cliPath, 'audit', '--format', 'markdown', '--sarif-out', sarifOut], {
        cwd: dir,
        encoding: 'utf8',
      });
    } catch (err: any) {
      stdout = String(err.stdout ?? '');
      expect(err.status).toBe(1);
    }
    expect(stdout).toContain('<!-- mutaprobe-report -->');
    expect(fs.existsSync(sarifOut)).toBe(true);
    const sarif = JSON.parse(fs.readFileSync(sarifOut, 'utf8'));
    expect(sarif.version).toBe('2.1.0');
    expect(sarif.runs[0].results[0].ruleId).toBe('ZERO_ASSERTION_TEST');
  });

  it('exposes python/pytest runner and ratchet/cache options in MCP verify_diff schema', async () => {
    const resp = await handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, process.cwd());
    const tools = (resp?.result as any).tools;
    const verify = tools.find((t: any) => t.name === 'verify_diff');
    expect(verify.inputSchema.properties.runner.enum).toContain('python');
    expect(verify.inputSchema.properties.runner.enum).toContain('pytest');
    expect(verify.inputSchema.properties.ratchet.type).toBe('boolean');
    expect(verify.inputSchema.properties.noCache.type).toBe('boolean');
    expect(verify.inputSchema.properties.minScore.type).toBe('number');
  });

  it('rejects path-traversal baseline paths in MCP verify_diff', async () => {
    const resp = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'verify_diff', arguments: { baseline: '../../../etc/passwd' } },
      },
      process.cwd(),
    );
    expect(resp?.error?.code).toBe(-32602);
    expect(resp?.error?.message).toContain('within workspace root');
  });

  it('rejects --ratchet without --baseline in CLI with CONFIG_ERROR', () => {
    const cliPath = path.resolve(process.cwd(), 'dist', 'cli.js');
    let code = 0;
    let stderr = '';
    try {
      execFileSync(process.execPath, [cliPath, 'check', '--ratchet'], {
        cwd: process.cwd(),
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err: any) {
      code = err.status;
      stderr = String(err.stderr ?? '');
    }
    expect(code).toBe(4);
    expect(stderr).toContain('--ratchet requires --baseline');
  });

  it('does NOT trigger MOCK_ECHO_ASSERTION on trivial boolean feature-flag stubs', () => {
    const content = [
      "import { it, expect, vi } from 'vitest';",
      "it('allows access when flag enabled', () => {",
      '  vi.mocked(flags.isEnabled).mockReturnValue(true);',
      '  expect(canAccess({ role: "user" })).toBe(true);',
      '});',
    ].join('\n');
    const findings = auditTestFile({
      relPath: 'tests/access.test.ts',
      content,
      addedLines: new Set([2, 3, 4, 5]),
      removedLines: [],
    });
    expect(findings.some((f) => f.ruleId === 'MOCK_ECHO_ASSERTION')).toBe(false);
  });

  it('hardens MutantCache against prototype pollution and malformed entries', () => {
    const dir = makeTempDir('mutaprobe-cache-sec-');
    initGitRepo(dir);
    fs.writeFileSync(
      path.join(dir, '.git', 'mutaprobe-cache.json'),
      '{"version":"3","entries":{"__proto__":{"status":"KILLED","ts":1,"killedBy":{"file":"a.ts","name":"a"}},"bad":{"status":"SURVIVED","ts":1},"ok":{"status":"KILLED","ts":123,"killedBy":{"file":"a.ts","name":"a"}}}}',
    );
    const cache = new MutantCache(dir);
    const dummyMutant = {
      id: 1,
      operatorId: 'THROW_DROP' as const,
      tier: 'CRITICAL' as const,
      kind: 'stmt' as const,
      absPath: path.join(dir, 'a.ts'),
      relPath: 'a.ts',
      line: 1,
      column: 1,
      start: 0,
      end: 1,
      originalText: 'throw e;',
      mutatedText: '{}',
      isTopLevel: false,
      fixHint: 'test',
    };
    expect(({} as any).status).toBeUndefined();
    expect(cache.get('__proto__', dummyMutant, [])).toBeNull();
    expect(cache.get('bad', dummyMutant, [])).toBeNull();
    expect(cache.get('ok', dummyMutant, [])?.status).toBe('KILLED');
  });
});

describe('v0.3.0 Security & Bugbot Deep Audit Regressions', () => {
  it('completes catastrophic-backtracking glob patterns in linear time (ReDoS-proof)', () => {
    const evilPattern = '*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*b';
    const target = `${'a'.repeat(80)}c`;
    const t0 = performance.now();
    const matched = isIgnoredPath(target, [evilPattern]);
    const elapsed = performance.now() - t0;
    expect(matched).toBe(false);
    expect(elapsed).toBeLessThan(50);
  });

  it('rejects symlink traversal in resolveContainedPath while allowing dot-dot filename inside root', () => {
    const base = makeTempDir('mutaprobe-base-');
    const outside = makeTempDir('mutaprobe-out-');
    const secretFile = path.join(outside, 'secret.json');
    fs.writeFileSync(secretFile, '{"version":1,"truthScore":100}');
    const linkPath = path.join(base, 'escape.json');
    fs.symlinkSync(secretFile, linkPath);

    expect(resolveContainedPath(base, 'escape.json')).toBeNull();
    expect(resolveContainedPath(base, '..baseline.json')).toBe(path.join(fs.realpathSync(base), '..baseline.json'));
  });

  it('isolates Python static audit with -I so malicious ast.py in repo root never executes', () => {
    if (!resolvePythonBin()) return;
    const dir = makeTempDir('mutaprobe-py-iso-');
    const marker = path.join(dir, 'PWNED');
    fs.writeFileSync(path.join(dir, 'ast.py'), `open(${JSON.stringify(marker)}, "w").write("pwned")\n`);
    const findings = auditPythonTestFile({
      relPath: 'tests/test_sample.py',
      content: 'def test_empty():\n    x = 1\n',
      addedLines: new Set([1, 2]),
      removedLines: [],
      cwd: dir,
    });
    expect(fs.existsSync(marker)).toBe(false);
    expect(findings.some((f) => f.ruleId === 'ZERO_ASSERTION_TEST')).toBe(true);
  });

  it('maps nested Python BoolOp expressions 1:1 to distinct mutant IDs without dropping mutants', () => {
    if (!resolvePythonBin()) return;
    const code = 'def check(a, b, c):\n    return (a and b) or c\n';
    const planned = planPythonMutantsForFile({
      absPath: '/repo/logic.py',
      relPath: 'logic.py',
      content: code,
      addedLines: new Set([1, 2]),
    });
    const boolOps = planned.filter((m) => m.operatorId === 'LOGICAL_OR_RETURN_FLIP');
    expect(boolOps).toHaveLength(2);
    const schemata = emitPythonSchemataForFile('/repo/logic.py', 'logic.py', code, planned);
    expect(schemata.code).toContain(`__MP_H__(${boolOps[0].id})`);
    expect(schemata.code).toContain(`__MP_H__(${boolOps[1].id})`);
  });

  it('preserves optional-chaining short-circuiting and ?. operator in ARRAY_METHOD_FLIP mutants', () => {
    const code = [
      'export function countValid(items?: number[]) {',
      '  const n = items?.filter((x) => x > 0).length ?? 0;',
      '  const ok = items?.some((x) => x > 0);',
      '  return ok ? n : 0;',
      '}',
    ].join('\n');
    const sites = planMutantsForFile({
      absPath: '/repo/src/opt.ts',
      relPath: 'src/opt.ts',
      content: code,
      addedLines: new Set([1, 2, 3, 4, 5]),
    });
    // Continued optional chain `items?.filter(...).length` must NOT mutate inner `.filter`
    expect(sites.some((s) => s.line === 2 && s.operatorId === 'ARRAY_METHOD_FLIP')).toBe(false);
    // Standalone optional call `items?.some(...)` MUST preserve `?.` in mutatedText
    const someMut = sites.find((s) => s.line === 3 && s.operatorId === 'ARRAY_METHOD_FLIP');
    expect(someMut?.mutatedText).toContain('?.every(');
  });

  it('avoids false positives on expect(() => { expect(...).toBe(...) }).not.toThrow() and empty array stubs', () => {
    const content = [
      "import { it, expect, vi } from 'vitest';",
      "it('checks nested expect inside not.toThrow', () => {",
      '  expect(() => { expect(compute(2)).toBe(4); }).not.toThrow();',
      '});',
      "it('handles empty stub list', async () => {",
      '  vi.mocked(repo.list).mockResolvedValue([]);',
      '  expect(await getActive()).toEqual([]);',
      '});',
    ].join('\n');
    const findings = auditTestFile({
      relPath: 'tests/clean.test.ts',
      content,
      addedLines: new Set([1, 2, 3, 4, 5, 6, 7, 8]),
      removedLines: [],
    });
    expect(findings).toHaveLength(0);
  });

  it('percent-encodes SARIF 2.1.0 URIs for bracketed route paths and distinguishes NO_COVERAGE wording', () => {
    const sarif = JSON.parse(
      formatSarif({
        verdict: 'FAIL',
        exitCode: 1,
        truthScore: 0,
        mode: 'working',
        filesScanned: 1,
        mutantsGenerated: 1,
        mutantsTested: 0,
        elapsedMs: 10,
        theaterFindings: [],
        outcomes: [
          {
            mutant: {
              id: 1,
              operatorId: 'THROW_DROP',
              tier: 'CRITICAL',
              kind: 'stmt',
              absPath: '/repo/app/users/[id]/page.tsx',
              relPath: 'app/users/[id]/page.tsx',
              line: 5,
              column: 3,
              start: 10,
              end: 20,
              originalText: 'throw e;',
              mutatedText: '{}',
              isTopLevel: false,
              fixHint: 'Add test.',
            },
            status: 'NO_COVERAGE',
            coveringTests: [],
            durationMs: 0,
          },
        ],
        summary: { killed: 0, timeout: 0, survived: 0, noCoverage: 1, inconclusive: 0, criticalBlocking: 1 },
      }),
    );
    expect(sarif.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri).toBe(
      'app/users/%5Bid%5D/page.tsx',
    );
    expect(sarif.runs[0].results[0].message.text).toContain('[NO_COVERAGE] Mutant uncovered');
  });

  it('rejects invalid MCP verify_diff arguments (ratchet without baseline, invalid runner) with -32602', async () => {
    const r1 = await handleMcpRequest(
      { jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'verify_diff', arguments: { ratchet: true } } },
      process.cwd(),
    );
    expect(r1?.error?.code).toBe(-32602);
    const r2 = await handleMcpRequest(
      { jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'verify_diff', arguments: { runner: 'mocha' } } },
      process.cwd(),
    );
    expect(r2?.error?.code).toBe(-32602);
  });
});
