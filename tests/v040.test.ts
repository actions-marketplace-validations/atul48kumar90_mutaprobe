import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runInit } from '../src/cli.js';
import { sliceGitDiff } from '../src/diff.js';
import { readFileNoFollow, resolveContainedPath, resolveSafeGitDir, writeFileAtomicNoFollow } from '../src/exec.js';
import { controlFacts, testSpans } from '../src/facts.js';
import { pairFingerprintStatus, parseFingerprint, sourceHash } from '../src/guard.js';
import { handleMcpRequest } from '../src/mcp.js';
import { emitSchemataForFile, planMutantsForFile } from '../src/mutants.js';
import { diffLineSets, failureKind, testsOwningLines } from '../src/prove-red.js';
import { worktreeDigest } from '../src/stamp.js';
import {
  auditPythonTestFile,
  auditTestFile,
  buildLegacyVitestExclude,
  CONTROL_MUTANT_ID,
  classifyProveCase,
  confirmKill,
  detectPrebuiltSelfImport,
  detectProveRunner,
  judgeScopedTests,
  diffCoverage,
  diffCoverageBlocks,
  isSnapshotArtifact,
  isSupportedCodeFile,
  isTestExcluded,
  isTestFile,
  jestFailedFile,
  formatHtml,
  formatReport,
  integrityVoid,
  loadScopes,
  lostFingerprints,
  mutantFingerprint,
  parseKillerName,
  parseUnifiedDiff,
  readBaselineSnapshot,
  repoRelativePath,
  resolvePythonBin,
  runCheck,
  runProveRed,
  scopeScore,
  stampMatchesHead,
  titlesOwningAddedLines,
  writeBaselineSnapshot,
  writeFileNoFollow,
  writeRunStamp,
} from '../src/index.js';
import { EXIT_CODES, type MutantOutcome, type MutantSite, type RunnerAdapter } from '../src/types.js';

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

function commitAll(dir: string, message: string): string {
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', message], { cwd: dir, stdio: 'ignore' });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function site(over: Partial<MutantSite> = {}): MutantSite {
  return {
    id: 1,
    operatorId: 'GUARD_FORCE_TRUE',
    tier: 'CRITICAL',
    kind: 'expr',
    absPath: '/tmp/src/a.ts',
    relPath: 'src/a.ts',
    line: 2,
    column: 4,
    start: 0,
    end: 1,
    originalText: 'n > 0',
    mutatedText: 'n >= 0',
    isTopLevel: false,
    fixHint: 'assert the boundary',
    ...over,
  };
}

function outcome(status: MutantOutcome['status'], name = 'boundary'): MutantOutcome {
  return {
    mutant: site(),
    status,
    coveringTests: [],
    durationMs: 1,
    killedBy: { file: 'test/a.test.js', name },
  };
}

describe('v0.4 integrity and gates', () => {
  it('confirms a kill only when the same test fails twice', () => {
    const first = outcome('KILLED', 'boundary');
    expect(confirmKill(first, outcome('KILLED', 'boundary')).status).toBe('KILLED');
    expect(confirmKill(first, outcome('SURVIVED', 'boundary')).status).toBe('FLAKY_KILL');
    expect(confirmKill(first, outcome('KILLED', 'other')).status).toBe('FLAKY_KILL');
    expect(confirmKill(outcome('KILLED_TIMEOUT', 'boundary'), outcome('KILLED_TIMEOUT', 'boundary')).status).toBe('KILLED_TIMEOUT');
    expect(confirmKill(first, { ...outcome('KILLED', 'boundary'), killedBy: undefined }).status).toBe('FLAKY_KILL');
    expect(confirmKill(first, { ...outcome('KILLED', 'other'), killedBy: { file: 'other.test.js', name: 'other' } }).status).toBe('FLAKY_KILL');
  });

  it('voids only a control failure, not a suite whose one test kills every mutant', () => {
    expect(integrityVoid({ control: outcome('KILLED') }).void).toBe(true);
    expect(integrityVoid({ control: outcome('SURVIVED') }).void).toBe(false);
    expect(integrityVoid({ control: outcome('KILLED_TIMEOUT') }).reason).toMatch(/no mutation active/);
  });

  it('blocks mutation only when every changed executable line is uncovered', () => {
    const plan = { mutants: [site({ id: 1, line: 2 }), site({ id: 2, line: 3, relPath: 'src/b.ts' })], filesByAbsPath: new Map() };
    const changed = new Map<string, Set<number>>([
      ['src/a.ts', new Set([2])],
      ['src/b.ts', new Set([3])],
    ]);
    const none = diffCoverage(plan, new Map(), changed);
    expect(diffCoverageBlocks(none)).toBe(true);
    const some = diffCoverage(plan, new Map([[1, [{ file: 't', name: 't' }]]]), changed);
    expect(diffCoverageBlocks(some)).toBe(false);
    expect(some.uncovered).toEqual(['src/b.ts:3']);
  });

  it('judges each runner-reported test, and a file that never loads is not a catch', () => {
    const head = { points: [{ name: 'boundary', passed: true }, { name: 'old', passed: true }], loadError: false, timedOut: false, text: '' };
    const reverted = { points: [{ name: 'boundary', passed: true }, { name: 'old', passed: false }], loadError: false, timedOut: false, text: '' };
    const judged = judgeScopedTests({ file: 't.js', titles: ['boundary'], head, reverted });
    expect(judged.map((item) => item.verdict)).toEqual(['not-differential']);
    const caught = judgeScopedTests({
      file: 't.js',
      titles: ['boundary'],
      head,
      reverted: {
        points: [
          { name: 'boundary', passed: false, kind: 'assertion' },
          { name: 'old', passed: false, kind: 'assertion' },
        ],
        loadError: false,
        timedOut: false,
        text: '',
      },
    });
    expect(caught.map((item) => item.verdict)).toEqual(['catches']);
    const rows = judgeScopedTests({
      file: 't.js',
      titles: ['adds'],
      head: { points: [{ name: 'adds[1]', passed: true }, { name: 'adds[2]', passed: true }], loadError: false, timedOut: false, text: '' },
      reverted: {
        points: [
          { name: 'adds[1]', passed: false, kind: 'assertion' },
          { name: 'adds[2]', passed: true },
        ],
        loadError: false,
        timedOut: false,
        text: '',
      },
    });
    expect(rows.map((item) => item.verdict)).toEqual(['catches']);
    const table = judgeScopedTests({
      file: 't.js',
      titles: [],
      tables: ['adds'],
      head: { points: [], loadError: false, timedOut: false, text: '' },
      reverted: { points: [], loadError: false, timedOut: false, text: '' },
    });
    expect(table.map((item) => item.verdict)).toEqual(['not-run']);
    const load = judgeScopedTests({
      file: 't.js',
      titles: ['boundary'],
      head,
      reverted: { points: [], loadError: true, timedOut: false, text: '' },
    });
    expect(load.map((item) => item.verdict)).toEqual(['build-only']);
  });

  it('classifies prove-red results from the runner error type', () => {
    const head = { points: [{ name: 'a', passed: true }], loadError: false, timedOut: false, text: '' };
    const judged = (kind: 'assertion' | 'load' | 'unknown') =>
      judgeScopedTests({
        file: 't.js',
        titles: ['a'],
        head,
        reverted: { points: [{ name: 'a', passed: false, kind }], loadError: false, timedOut: false, text: '' },
      })[0].verdict;
    expect(judged('assertion')).toBe('catches');
    expect(judged('load')).toBe('build-only');
    expect(judged('unknown')).toBe('not-run');
    expect(classifyProveCase({ testFile: 't.js', testName: 'a', headCode: 0, revertedCode: 0, revertedText: '' }).verdict).toBe('not-differential');
    expect(classifyProveCase({ testFile: 't.js', testName: 'a', headCode: 0, revertedCode: 1, revertedText: '', revertedTimedOut: true }).verdict).toBe('not-run');
    expect(classifyProveCase({ testFile: 't.js', testName: 'a', headCode: 1, revertedCode: 1, revertedText: '' }).verdict).toBe('broken');
  });

  it('reports lost fingerprints and ignores version-1 baselines that have none', () => {
    const fp = mutantFingerprint(site());
    expect(lostFingerprints([fp], [outcome('SURVIVED')])).toEqual([fp]);
    expect(lostFingerprints([fp], [outcome('KILLED')])).toEqual([]);
    const earlier = outcome('KILLED');
    earlier.mutant = site({ line: 5, originalText: 'a > 0' });
    const kept = outcome('SURVIVED');
    kept.mutant = site({ line: 20, originalText: 'b > 0' });
    const oldKept = mutantFingerprint(site({ line: 20, originalText: 'b > 0' }));
    expect(lostFingerprints([oldKept], [earlier, kept])).toEqual([oldKept]);
    const moved = outcome('KILLED');
    moved.mutant = site({ line: 22, originalText: 'n > 0' });
    expect(lostFingerprints([fp], [moved])).toEqual([]);
    expect(sourceHash('n > 0')).toBe(sourceHash('n > 0'));
    const dir = makeTempDir('mp-base-');
    const file = path.join(dir, 'base.json');
    fs.writeFileSync(file, JSON.stringify({ version: 1, truthScore: 80, mutantsGenerated: 1, mutantsKilled: 1, theaterCount: 0, updatedAt: 't' }));
    expect(readBaselineSnapshot(file)?.killedFingerprints).toBeUndefined();
    expect(readBaselineSnapshot(file)?.truthScore).toBe(80);
  });

  it('scores only the files in a scope', () => {
    const dir = makeTempDir('mp-scope-');
    fs.writeFileSync(path.join(dir, '.mutaprobe.json'), JSON.stringify({ scopes: [{ include: 'src/auth.ts', minScore: 90 }] }));
    const loaded = loadScopes(dir);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    const outcomes = [
      outcome('SURVIVED'),
      { ...outcome('KILLED'), mutant: site({ relPath: 'src/auth.ts' }) },
      { ...outcome('SURVIVED'), mutant: site({ relPath: 'src/other.ts', id: 2 }) },
    ];
    expect(scopeScore(loaded.rules[0], outcomes)).toBe(100);
    expect(loadScopes(makeTempDir('mp-noscope-')).ok && loadScopes(dir).ok).toBe(true);
  });

  it('escapes html and hides a void score', () => {
    const html = formatHtml({
      verdict: 'FAIL',
      exitCode: 1,
      truthScore: 0,
      mode: 'working',
      filesScanned: 1,
      mutantsGenerated: 1,
      mutantsTested: 1,
      elapsedMs: 1,
      theaterFindings: [],
      outcomes: [outcome('SURVIVED')],
      summary: { killed: 0, timeout: 0, survived: 1, noCoverage: 0, inconclusive: 0, criticalBlocking: 1 },
    });
    const poisoned = formatHtml({
      verdict: 'FAIL',
      exitCode: 1,
      truthScore: 0,
      mode: 'working',
      filesScanned: 1,
      mutantsGenerated: 1,
      mutantsTested: 1,
      elapsedMs: 1,
      theaterFindings: [],
      outcomes: [{ ...outcome('SURVIVED'), mutant: site({ originalText: '<script>' }) }],
      summary: { killed: 0, timeout: 0, survived: 1, noCoverage: 0, inconclusive: 0, criticalBlocking: 1 },
    });
    expect(poisoned).toContain('&lt;script&gt;');
    expect(poisoned).not.toMatch(/https?:/);
    expect(html).toContain('GUARD_FORCE_TRUE');
    expect(formatReport({
      verdict: 'VOID',
      exitCode: EXIT_CODES.VOID,
      truthScore: 100,
      mode: 'working',
      filesScanned: 1,
      mutantsGenerated: 1,
      mutantsTested: 1,
      elapsedMs: 1,
      theaterFindings: [],
      outcomes: [],
      summary: { killed: 1, timeout: 0, survived: 0, noCoverage: 0, inconclusive: 0, criticalBlocking: 0 },
      voidReason: 'control failed',
    }, 'text')).toMatch(/^mutaprobe VOID/);
    expect(formatReport({
      verdict: 'VOID',
      exitCode: EXIT_CODES.VOID,
      truthScore: 100,
      mode: 'working',
      filesScanned: 1,
      mutantsGenerated: 1,
      mutantsTested: 1,
      elapsedMs: 1,
      theaterFindings: [],
      outcomes: [],
      summary: { killed: 1, timeout: 0, survived: 0, noCoverage: 0, inconclusive: 0, criticalBlocking: 0 },
      voidReason: 'control failed',
    }, 'text')).not.toContain('score=');
  });

  it('parses killer names from runner output', () => {
    expect(parseKillerName('node', '✖ keeps the boundary (1.2ms)')).toBe('keeps the boundary');
    expect(parseKillerName('jest', '  ● pricing › boundary')).toBe('pricing › boundary');
    expect(parseKillerName('python', 'FAILED tests/test_pricing.py::test_boundary')).toBe('tests/test_pricing.py::test_boundary');
    expect(parseKillerName('bun', '(fail) boundary [0.1ms]')).toBe('boundary');
    expect(jestFailedFile('PASS tests/a.test.ts\nFAIL tests/b.test.ts\n  ● pricing › boundary', ['tests/a.test.ts', 'tests/b.test.ts'])).toBe('tests/b.test.ts');
  });

  it('flags removed tests, wider timeouts, retries, and xfail', () => {
    const content = [
      "import { it } from 'node:test';",
      "it('stays', () => {});",
      'it.retry(2);',
      'jest.setTimeout(500);',
      'it.failing("later", () => {});',
    ].join('\n');
    const findings = auditTestFile({
      relPath: 'test/a.test.js',
      content,
      addedLines: new Set([2, 3, 4, 5]),
      removedLines: ["it('gone', () => {});", 'jest.setTimeout(100);'],
    });
    const ids = findings.map((f) => f.ruleId);
    expect(ids).toContain('TEST_NODE_REMOVED_IN_DIFF');
    expect(ids).toContain('TIMEOUT_WIDENED_IN_DIFF');
    expect(ids).toContain('RETRY_ADDED_IN_DIFF');
    expect(ids).toContain('XFAIL_ADDED_IN_DIFF');

    const quiet = auditTestFile({
      relPath: 'test/a.test.js',
      content: 'jest.setTimeout(100);\n',
      addedLines: new Set([1]),
      removedLines: ['jest.setTimeout(100);'],
    });
    expect(quiet.some((f) => f.ruleId === 'TIMEOUT_WIDENED_IN_DIFF')).toBe(false);
    const timer = auditTestFile({
      relPath: 'test/a.test.js',
      content: 'await retry(fn);\nsetTimeout(50);\n',
      addedLines: new Set([1, 2]),
      removedLines: ['setTimeout(10);'],
    });
    expect(timer.some((f) => f.ruleId === 'RETRY_ADDED_IN_DIFF' || f.ruleId === 'TIMEOUT_WIDENED_IN_DIFF')).toBe(false);
    const split = auditTestFile({
      relPath: 'test/a.test.js',
      content: "it('token', () => {});\n",
      addedLines: new Set([1]),
      removedLines: ["value.split(',');"],
    });
    expect(split.some((f) => f.ruleId === 'TEST_NODE_REMOVED_IN_DIFF')).toBe(false);
    const hidden = auditTestFile({
      relPath: 'test/a.test.js',
      content: "split('token');\nxit('token', () => {});\n",
      addedLines: new Set([1, 2]),
      removedLines: ["it('token', () => {});"],
    });
    expect(hidden.some((f) => f.ruleId === 'TEST_NODE_REMOVED_IN_DIFF')).toBe(true);

    const py = auditPythonTestFile({
      relPath: 'tests/test_a.py',
      content: 'import pytest\n@pytest.mark.timeout(10)\n@pytest.mark.xfail\ndef test_keep():\n    assert True\n',
      addedLines: new Set([2, 3]),
      removedLines: ['def test_gone():', '@pytest.mark.timeout(2)'],
    });
    const pyIds = py.map((f) => f.ruleId);
    expect(pyIds).toContain('TEST_NODE_REMOVED_IN_DIFF');
    expect(pyIds).toContain('TIMEOUT_WIDENED_IN_DIFF');
    expect(pyIds).toContain('XFAIL_ADDED_IN_DIFF');
  });

  it('writes a stamp that must match HEAD', () => {
    const dir = makeTempDir('mp-stamp-');
    initGitRepo(dir);
    fs.writeFileSync(path.join(dir, 'a.txt'), 'a');
    const sha = commitAll(dir, 'init');
    const report = {
      verdict: 'PASS' as const,
      exitCode: EXIT_CODES.PASS,
      truthScore: 100,
      mode: 'working' as const,
      filesScanned: 0,
      mutantsGenerated: 0,
      mutantsTested: 0,
      elapsedMs: 1,
      theaterFindings: [],
      outcomes: [],
      summary: { killed: 0, timeout: 0, survived: 0, noCoverage: 0, inconclusive: 0, criticalBlocking: 0 },
    };
    writeRunStamp(dir, report);
    expect(stampMatchesHead(dir, sha)).toBe(true);
    expect(stampMatchesHead(dir, 'a'.repeat(40))).toBe(false);
    const baselineFile = path.join(dir, 'base.json');
    writeBaselineSnapshot(baselineFile, { ...report, outcomes: [outcome('KILLED')] });
    expect(readBaselineSnapshot(baselineFile)?.killedFingerprints).toEqual([mutantFingerprint(site())]);
  });

  it('attributes an assertion edit to the test that owns the line', () => {
    const content = "test('kept', () => {\n  assert.equal(discount(10), 0);\n});\ntest('other', () => {\n  assert.equal(1, 1);\n});\n";
    expect(titlesOwningAddedLines(content, new Set([2]), false)).toEqual(['kept']);
    const wrapped = "test('old', () => {\n  assert.equal(1, 1);\n});\ntest(\n  'boundary',\n  () => {\n    assert.equal(discount(10), 0);\n  },\n);\n";
    expect(titlesOwningAddedLines(wrapped, new Set([6]), false)).toEqual(['boundary']);
    const skipped = "test('old', () => {\n  assert.equal(1, 1);\n});\ntest.skip(\n  // renamed\n  'boundary',\n  () => {\n    assert.equal(discount(10), 0);\n  },\n);\n";
    expect(titlesOwningAddedLines(skipped, new Set([7]), false)).toEqual(['boundary']);
    expect(titlesOwningAddedLines('async def test_boundary():\n    assert True\n', new Set([2]), true)).toEqual(['test_boundary']);
    const each = "it.each([\n  [1],\n])('adds', (n) => {\n  assert.equal(n, 1);\n});\n";
    expect(testsOwningLines(each, new Set([2]), false)).toEqual([{ name: 'adds', table: true }]);
    expect(testsOwningLines(each, new Set([4]), false)).toEqual([{ name: 'adds', table: false }]);
    const diff = '@@ -1,3 +1,3 @@\n test("a", () => {\n-  assert.equal(1, 1);\n+  assert.equal(1, 2);\n });\n';
    expect([...diffLineSets(diff).removed]).toEqual([2]);
    expect([...diffLineSets(diff).added]).toEqual([2]);
    expect(failureKind({ name: 'ResolveMessage' })).toBe('load');
    expect(failureKind({ name: 'AssertionError' })).toBe('assertion');
    const widened = auditTestFile({
      relPath: 't.test.js',
      content: "it('slow', () => {}, 5000);\n",
      addedLines: new Set([1]),
      removedLines: ["it('slow', () => {}, 1000);"],
    });
    expect(widened.some((finding) => finding.ruleId === 'TIMEOUT_WIDENED_IN_DIFF')).toBe(true);
  });

  it('does not follow a baseline symlink or a symlinked git dir', async () => {
    const dir = makeTempDir('mp-link-');
    const outside = path.join(dir, 'outside.txt');
    fs.writeFileSync(outside, 'keep');
    const link = path.join(dir, 'base.json');
    fs.symlinkSync(outside, link);
    const report = {
      verdict: 'PASS' as const,
      exitCode: EXIT_CODES.PASS,
      truthScore: 100,
      mode: 'working' as const,
      filesScanned: 0,
      mutantsGenerated: 0,
      mutantsTested: 0,
      elapsedMs: 1,
      theaterFindings: [],
      outcomes: [],
      summary: { killed: 0, timeout: 0, survived: 0, noCoverage: 0, inconclusive: 0, criticalBlocking: 0 },
    };
    expect(writeBaselineSnapshot(link, report, dir)).toBeNull();
    expect(fs.readFileSync(outside, 'utf8')).toBe('keep');
    expect(writeFileNoFollow(link, 'nope\n')).toBe(false);
    const nodeRepo = makeTempDir('mp-node-py-');
    fs.writeFileSync(path.join(nodeRepo, 'pyproject.toml'), '[project]\nname = "x"\n');
    fs.writeFileSync(path.join(nodeRepo, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
    expect(await detectProveRunner(nodeRepo)).toBe('node');
    const jestCjs = makeTempDir('mp-jest-cjs-');
    fs.writeFileSync(path.join(jestCjs, 'jest.config.cjs'), 'module.exports = {};\n');
    expect(await detectProveRunner(jestCjs)).toBe('jest');
    const vitestMjs = makeTempDir('mp-vitest-mjs-');
    fs.writeFileSync(path.join(vitestMjs, 'vitest.config.mjs'), 'export default {};\n');
    expect(await detectProveRunner(vitestMjs)).toBe('vitest');

    const real = makeTempDir('mp-real-git-');
    const evil = makeTempDir('mp-evil-git-');
    initGitRepo(real);
    fs.writeFileSync(path.join(real, 'a.txt'), 'a');
    commitAll(real, 'init');
    initGitRepo(evil);
    fs.renameSync(path.join(evil, '.git'), path.join(evil, '.git-bak'));
    fs.symlinkSync(path.join(real, '.git'), path.join(evil, '.git'));
    writeRunStamp(evil, report);
    expect(fs.existsSync(path.join(real, '.git', 'mutaprobe-stamp.json'))).toBe(false);
    const realSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: real, encoding: 'utf8' }).trim();
    writeRunStamp(real, report);
    const stampFile = path.join(real, '.git', 'mutaprobe-stamp.json');
    const stampBody = fs.readFileSync(stampFile, 'utf8');
    fs.rmSync(stampFile);
    const elsewhere = path.join(real, 'other-stamp.json');
    fs.writeFileSync(elsewhere, stampBody);
    fs.symlinkSync(elsewhere, stampFile);
    expect(stampMatchesHead(real, realSha)).toBe(false);
  });
});

describe('v0.4 prove-red on node:test', () => {
  function repoWith(baseTest: string, headTest: string, nextSource: string): { dir: string; base: string } {
    const dir = makeTempDir('mp-red-');
    initGitRepo(dir);
    fs.mkdirSync(path.join(dir, 'src'));
    fs.mkdirSync(path.join(dir, 'test'));
    const wrap = (body: string) =>
      `const { discount } = require('../src/pricing.js');\nconst test = require('node:test');\nconst assert = require('node:assert/strict');\n${body}\n`;
    fs.writeFileSync(path.join(dir, 'src', 'pricing.js'), 'function discount(n) { return n > 10 ? n : n; }\nmodule.exports = { discount };\n');
    fs.writeFileSync(path.join(dir, 'test', 'pricing.test.js'), wrap(baseTest));
    const base = commitAll(dir, 'base');
    fs.writeFileSync(path.join(dir, 'src', 'pricing.js'), nextSource);
    fs.writeFileSync(path.join(dir, 'test', 'pricing.test.js'), wrap(headTest));
    commitAll(dir, 'head');
    return { dir, base };
  }

  it('catches a test that fails on the old boundary', async () => {
    const { dir, base } = repoWith(
      "test('boundary', () => { assert.equal(discount(10), 10); });",
      "test('boundary', () => { assert.equal(discount(10), 0); });",
      'function discount(n) { return n >= 10 ? 0 : n; }\nmodule.exports = { discount };\n',
    );
    const report = await runProveRed({ cwd: dir, baseRef: base, runner: 'node' });
    expect(report.error).toBeUndefined();
    expect(report.cases.map((c) => c.verdict)).toContain('catches');
    expect(report.ok).toBe(true);
  });

  it('fails when the new test passes on the old code', async () => {
    const { dir, base } = repoWith(
      "test('zero', () => { assert.equal(discount(0), 0); });",
      "test('zero', () => { assert.equal(discount(0), 0); }); // still true on the old code",
      'function discount(n) { return n >= 10 ? n : n; }\nmodule.exports = { discount };\n',
    );
    const report = await runProveRed({ cwd: dir, baseRef: base, runner: 'node' });
    expect(report.notDifferential).toBeGreaterThan(0);
    expect(report.ok).toBe(false);
  });
});

describe('v0.4 check wiring', () => {
  it('voids the run when the control mutant dies', async () => {
    const dir = makeTempDir('mp-void-');
    initGitRepo(dir);
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(path.join(dir, 'src', 'auth.ts'), 'export function allow(n: number) {\n  if (n > 0) return true;\n  return false;\n}\n');
    commitAll(dir, 'base');
    fs.writeFileSync(path.join(dir, 'src', 'auth.ts'), 'export function allow(n: number) {\n  if (n >= 0) return true;\n  return false;\n}\n');
    const adapter = (): RunnerAdapter => ({
      name: 'node',
      async detect() { return true; },
      async runBaseline() {
        return { ok: true, durationMs: 1, hitMap: new Map([[1, [{ file: 'src/auth.ts', name: 'src/auth.ts' }]]]), testDurationsMs: new Map() };
      },
      async runMutant(mutant) {
        return { mutant, status: mutant.id === CONTROL_MUTANT_ID ? 'KILLED' : 'SURVIVED', coveringTests: [], durationMs: 1, killedBy: { file: 'src/auth.ts', name: 'src/auth.ts' } };
      },
      async dispose() {},
    });
    const report = await runCheck({ cwd: dir, confirmKills: false }, adapter);
    expect(report.verdict).toBe('VOID');
    expect(report.exitCode).toBe(EXIT_CODES.VOID);
    expect(report.truthScore).toBe(0);
  });

  it('fails before mutants when no test hits the change', async () => {
    const dir = makeTempDir('mp-cov-');
    initGitRepo(dir);
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(path.join(dir, 'src', 'auth.ts'), 'export function allow(n: number) {\n  if (n > 0) return true;\n  return false;\n}\n');
    commitAll(dir, 'base');
    fs.writeFileSync(path.join(dir, 'src', 'auth.ts'), 'export function allow(n: number) {\n  if (n >= 0) return true;\n  return false;\n}\n');
    let mutantRuns = 0;
    const adapter = (): RunnerAdapter => ({
      name: 'node',
      async detect() { return true; },
      async runBaseline() {
        return { ok: true, durationMs: 1, hitMap: new Map(), testDurationsMs: new Map() };
      },
      async runMutant(mutant) {
        mutantRuns += 1;
        return { mutant, status: 'SURVIVED', coveringTests: [], durationMs: 1 };
      },
      async dispose() {},
    });
    const report = await runCheck({ cwd: dir, confirmKills: false }, adapter);
    expect(report.verdict).toBe('FAIL');
    expect(report.mutantsTested).toBe(0);
    expect(report.summary.noCoverage).toBeGreaterThan(0);
    expect(mutantRuns).toBe(0);
  });
});

describe('v0.4 Bugbot & cross-runner hardening regressions', () => {
  it('strips ANSI, preserves parens in node titles, and captures pytest parametrized names with spaces', () => {
    expect(parseKillerName('jest', '\x1b[31m  ● pricing › boundary\x1b[39m')).toBe('pricing › boundary');
    expect(jestFailedFile('\x1b[31mFAIL\x1b[39m tests/a.test.ts', ['tests/a.test.ts'])).toBe('tests/a.test.ts');
    expect(parseKillerName('node', '✖ handles discount(10) edge case (1.2ms)')).toBe('handles discount(10) edge case');
    expect(parseKillerName('node', 'x = 1')).toBeNull();
    expect(parseKillerName('python', 'FAILED tests/test_p.py::test_fn[a b] - AssertionError: 1 != 2')).toBe(
      'tests/test_p.py::test_fn[a b]',
    );
  });

  it('confirms coarse same-file timeouts without false FLAKY_KILL', () => {
    const first = { ...outcome('KILLED_TIMEOUT', 'test/a.test.js'), killedBy: { file: 'test/a.test.js', name: 'suite > t' } };
    const second = { ...outcome('KILLED_TIMEOUT', 'test/a.test.js'), killedBy: { file: 'test/a.test.js', name: 'test/a.test.js' } };
    expect(confirmKill(first, second).status).toBe('KILLED_TIMEOUT');
  });

  it('avoids false positives on new const timeouts, reordered timeouts/retries, client.retries, and catches Vitest retry & Python unittest removal', () => {
    const clean = auditTestFile({
      relPath: 'tests/a.test.ts',
      content: [
        'const SLOW = 5000;',
        "it('new slow', () => { expect(1).toBe(1); }, { timeout: SLOW });",
        "it('second', () => { expect(1).toBe(1); }, 2000);",
        "it('first', () => { expect(1).toBe(1); }, 1000);",
        'client.retries(3);',
      ].join('\n'),
      addedLines: new Set([1, 2, 3, 4, 5]),
      removedLines: [
        "it('first', () => { expect(1).toBe(1); }, 1000);",
        "it('second', () => { expect(1).toBe(1); }, 2000);",
      ],
    });
    expect(clean.some((f) => f.ruleId === 'TIMEOUT_WIDENED_IN_DIFF' || f.ruleId === 'RETRY_ADDED_IN_DIFF')).toBe(false);

    const swappedWidened = auditTestFile({
      relPath: 'tests/a.test.ts',
      content: [
        "it('first', () => { expect(1).toBe(1); }, 2000);",
        "it('second', () => { expect(1).toBe(1); }, 1000);",
      ].join('\n'),
      addedLines: new Set([1, 2]),
      removedLines: [
        "it('first', () => { expect(1).toBe(1); }, 1000);",
        "it('second', () => { expect(1).toBe(1); }, 2000);",
      ],
    });
    expect(swappedWidened.some((f) => f.ruleId === 'TIMEOUT_WIDENED_IN_DIFF')).toBe(true);

    const vitestRetry = auditTestFile({
      relPath: 'tests/b.test.ts',
      content: "test('flaky', { retry: 2 }, () => { expect(1).toBe(1); });\n",
      addedLines: new Set([1]),
      removedLines: [],
    });
    expect(vitestRetry.some((f) => f.ruleId === 'RETRY_ADDED_IN_DIFF')).toBe(true);

    const pyRemovedMethod = auditPythonTestFile({
      relPath: 'tests/test_u.py',
      content: 'import unittest\nclass TestU(unittest.TestCase):\n    def test_keep(self):\n        self.assertEqual(1, 1)\n',
      addedLines: new Set([3, 4]),
      removedLines: ['    def test_removed(self):', '        self.assertEqual(1, 1)'],
    });
    expect(pyRemovedMethod.some((f) => f.ruleId === 'TEST_NODE_REMOVED_IN_DIFF')).toBe(true);
  });

  it('rejects FAIL/VOID stamps in stampMatchesHead, rejects symlinked .mutaprobe.json, and formats VOID markdown safely', () => {
    const dir = makeTempDir('mp-stamp-void-');
    initGitRepo(dir);
    fs.writeFileSync(path.join(dir, 'a.txt'), 'a');
    const sha = commitAll(dir, 'init');
    const voidReport = {
      verdict: 'VOID' as const,
      exitCode: EXIT_CODES.VOID,
      truthScore: 0,
      mode: 'working' as const,
      filesScanned: 1,
      mutantsGenerated: 1,
      mutantsTested: 0,
      elapsedMs: 1,
      theaterFindings: [],
      outcomes: [],
      summary: { killed: 0, timeout: 0, survived: 0, noCoverage: 0, inconclusive: 0, criticalBlocking: 0 },
      voidReason: 'control failed',
    };
    writeRunStamp(dir, voidReport);
    expect(stampMatchesHead(dir, sha)).toBe(false);

    const md = formatReport(voidReport, 'markdown');
    expect(md).toContain('<!-- mutaprobe-report -->');
    expect(md).toContain('VOID');
    expect(md).not.toContain('Test Truth Score:');

    const outside = makeTempDir('mp-outside-scope-');
    const secret = path.join(outside, 's.json');
    fs.writeFileSync(secret, JSON.stringify({ scopes: [{ include: 'src/a.ts', minScore: 90 }] }));
    fs.symlinkSync(secret, path.join(dir, '.mutaprobe.json'));
    expect(loadScopes(dir).ok).toBe(false);
  });

  it('treats CJS MODULE_NOT_FOUND as build-only and unrun head tests as not-run in prove-red', async () => {
    const unrun = judgeScopedTests({
      file: 't.js',
      titles: ['missing-test'],
      head: { points: [{ name: 'other', passed: true }], loadError: false, timedOut: false, text: '' },
      reverted: { points: [{ name: 'other', passed: true }], loadError: false, timedOut: false, text: '' },
    });
    expect(unrun[0].verdict).toBe('not-run');

    const dir = makeTempDir('mp-red-cjs-');
    initGitRepo(dir);
    fs.mkdirSync(path.join(dir, 'src'));
    fs.mkdirSync(path.join(dir, 'test'));
    fs.writeFileSync(path.join(dir, 'src', 'a.js'), 'exports.a = () => 1;\n');
    fs.writeFileSync(
      path.join(dir, 'test', 'a.test.js'),
      "const test = require('node:test');\nconst assert = require('node:assert/strict');\nconst { a } = require('../src/a.js');\ntest('a', () => { assert.equal(a(), 1); });\n",
    );
    const base = commitAll(dir, 'base');
    fs.writeFileSync(path.join(dir, 'src', 'b.js'), 'exports.b = () => 2;\n');
    fs.writeFileSync(
      path.join(dir, 'test', 'a.test.js'),
      "const test = require('node:test');\nconst assert = require('node:assert/strict');\nconst { a } = require('../src/a.js');\ntest('a', () => { assert.equal(a(), 1); });\ntest('b', () => { const { b } = require('../src/b.js'); assert.equal(b(), 2); });\n",
    );
    commitAll(dir, 'head');
    const report = await runProveRed({ cwd: dir, baseRef: base, runner: 'node' });
    expect(report.buildOnly).toBe(1);
    expect(report.ok).toBe(false);
  });

  it('runs prove-red on TypeScript ESM node:test projects with .js import specifiers', async () => {
    const dir = makeTempDir('mp-red-ts-');
    initGitRepo(dir);
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'ts-node', type: 'module' }));
    fs.mkdirSync(path.join(dir, 'src'));
    fs.mkdirSync(path.join(dir, 'test'));
    fs.writeFileSync(path.join(dir, 'src', 'calc.ts'), 'export function ok(n: number): boolean { return n > 5; }\n');
    fs.writeFileSync(
      path.join(dir, 'test', 'calc.test.ts'),
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { ok } from '../src/calc.js';\ntest('gt', () => { assert.equal(ok(6), true); });\n",
    );
    const base = commitAll(dir, 'base');
    fs.writeFileSync(path.join(dir, 'src', 'calc.ts'), 'export function ok(n: number): boolean { return n >= 5; }\n');
    fs.writeFileSync(
      path.join(dir, 'test', 'calc.test.ts'),
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { ok } from '../src/calc.js';\ntest('gt', () => { assert.equal(ok(6), true); });\ntest('eq5', () => { assert.equal(ok(5), true); });\n",
    );
    commitAll(dir, 'head');
    const report = await runProveRed({ cwd: dir, baseRef: base, runner: 'node' });
    expect(report.error).toBeUndefined();
    expect(report.catches).toBe(1);
    expect(report.ok).toBe(true);
  });

  it('keeps --guard passing when guarded lines shift in a later edit and fails when protection is lost', async () => {
    const dir = makeTempDir('mp-guard-e2e-');
    initGitRepo(dir);
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'g', type: 'module', scripts: { test: 'node --test' } }));
    fs.mkdirSync(path.join(dir, 'src'));
    fs.mkdirSync(path.join(dir, 'test'));
    fs.writeFileSync(path.join(dir, 'src', 'a.ts'), 'export function pos(n: number): boolean {\n  if (n > 0) return true;\n  return false;\n}\n');
    fs.writeFileSync(
      path.join(dir, 'test', 'a.test.ts'),
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { pos } from '../src/a.js';\ntest('pos', () => { assert.equal(pos(1), true); assert.equal(pos(0), false); });\n",
    );
    commitAll(dir, 'base');
    fs.writeFileSync(path.join(dir, 'src', 'a.ts'), 'export function pos(n: number): boolean {\n  if (n > 0) {\n    return true;\n  }\n  return false;\n}\n');
    const baseFile = path.join(dir, '.mutaprobe-baseline.json');
    const initial = await runCheck({ cwd: dir, writeBaselinePath: '.mutaprobe-baseline.json', confirmKills: false });
    expect(initial.verdict).toBe('PASS');
    commitAll(dir, 'v1');

    // Shift lines down by inserting comment lines at top of src/a.ts
    fs.writeFileSync(
      path.join(dir, 'src', 'a.ts'),
      '// line 1\n// line 2\n// line 3\nexport function pos(n: number): boolean {\n  if (n > 0) {\n    return true;\n  }\n  return false;\n}\n',
    );
    const shifted = await runCheck({ cwd: dir, baselinePath: baseFile, guard: true, confirmKills: false });
    expect(shifted.verdict).toBe('PASS');

    // Now weaken the test so the guarded mutant survives -> guard must FAIL
    fs.writeFileSync(
      path.join(dir, 'test', 'a.test.ts'),
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { pos } from '../src/a.js';\ntest('pos', () => { assert.equal(pos(1), true); });\n",
    );
    const regressed = await runCheck({ cwd: dir, baselinePath: baseFile, guard: true, confirmKills: false });
    expect(regressed.verdict).toBe('FAIL');
    expect(regressed.errorMessage).toContain('Lost protection');
  });

  it('validates proveRed and guard preconditions in MCP verify_diff', async () => {
    const r1 = await handleMcpRequest(
      { jsonrpc: '2.0', id: 21, method: 'tools/call', params: { name: 'verify_diff', arguments: { proveRed: true } } },
      process.cwd(),
    );
    expect(r1?.error?.code).toBe(-32602);
    const r2 = await handleMcpRequest(
      { jsonrpc: '2.0', id: 22, method: 'tools/call', params: { name: 'verify_diff', arguments: { guard: true } } },
      process.cwd(),
    );
    expect(r2?.error?.code).toBe(-32602);
  });

  it('handles this.timeout, folded expressions, retry 0, it->test refactor, and valid removed-node line numbers', () => {
    const mocha = auditTestFile({
      relPath: 'test/mocha.test.js',
      content: 'function suite() {\n  this.timeout(500);\n  this.retries(2);\n}\n',
      addedLines: new Set([2, 3]),
      removedLines: ['  this.timeout(100);'],
    });
    expect(mocha.some((f) => f.ruleId === 'TIMEOUT_WIDENED_IN_DIFF')).toBe(true);
    expect(mocha.some((f) => f.ruleId === 'RETRY_ADDED_IN_DIFF')).toBe(true);

    const folded = auditTestFile({
      relPath: 'test/fold.test.js',
      content: 'jest.setTimeout(60 * 1000);\n',
      addedLines: new Set([1]),
      removedLines: ['jest.setTimeout(1000);'],
    });
    expect(folded.some((f) => f.ruleId === 'TIMEOUT_WIDENED_IN_DIFF')).toBe(true);

    const zeroRetry = auditTestFile({
      relPath: 'test/zero.test.js',
      content: "jest.retryTimes(0);\ntest('ok', { retry: 0 }, () => { expect(1).toBe(1); });\n",
      addedLines: new Set([1, 2]),
      removedLines: [],
    });
    expect(zeroRetry.some((f) => f.ruleId === 'RETRY_ADDED_IN_DIFF')).toBe(false);

    const renamedRoot = auditTestFile({
      relPath: 'test/rename.test.js',
      content: "test('keeps behavior', () => { expect(1).toBe(1); });\n",
      addedLines: new Set([1]),
      removedLines: ["it('keeps behavior', () => { expect(1).toBe(1); });"],
    });
    expect(renamedRoot.some((f) => f.ruleId === 'TEST_NODE_REMOVED_IN_DIFF')).toBe(false);

    const removedNode = auditTestFile({
      relPath: 'test/rem.test.js',
      content: "it('stays', () => { expect(1).toBe(1); });\n",
      addedLines: new Set([1]),
      removedLines: ['// line 1', '// line 2', '// line 3', "it('gone', () => {});"],
    });
    const remFinding = removedNode.find((f) => f.ruleId === 'TEST_NODE_REMOVED_IN_DIFF');
    expect(remFinding?.line).toBe(1);
  });

  it('handles Python reordered/float/kwarg timeouts, class xfail, max_runs, and parametrize span detection', () => {
    const reordered = auditPythonTestFile({
      relPath: 'tests/test_py.py',
      content: [
        'import pytest',
        '@pytest.mark.timeout(2)',
        'def test_a():',
        '    assert 1 == 1',
        '@pytest.mark.timeout(10)',
        'def test_b():',
        '    assert 2 == 2',
      ].join('\n'),
      addedLines: new Set([2, 5]),
      removedLines: [
        '@pytest.mark.timeout(10)',
        'def test_b():',
        '@pytest.mark.timeout(2)',
        'def test_a():',
      ],
    });
    expect(reordered.some((f) => f.ruleId === 'TIMEOUT_WIDENED_IN_DIFF')).toBe(false);

    const pyFlags = auditPythonTestFile({
      relPath: 'tests/test_py2.py',
      content: [
        'import pytest',
        '@pytest.mark.timeout(timeout=2.5)',
        '@pytest.mark.flaky(max_runs=3)',
        '@pytest.mark.xfail',
        'class TestSuite:',
        '    def test_one(self):',
        '        assert 1 == 1',
      ].join('\n'),
      addedLines: new Set([2, 3, 4]),
      removedLines: ['@pytest.mark.timeout(timeout=1.5)'],
    });
    expect(pyFlags.find((f) => f.ruleId === 'TIMEOUT_WIDENED_IN_DIFF')?.line).toBe(2);
    expect(pyFlags.find((f) => f.ruleId === 'RETRY_ADDED_IN_DIFF')?.line).toBe(3);
    expect(pyFlags.find((f) => f.ruleId === 'XFAIL_ADDED_IN_DIFF')?.line).toBe(4);

    const pySource = [
      'import pytest',
      '@pytest.mark.parametrize("x", [1, 2])',
      '@pytest.mark.parametrize("y", [3, 4])',
      'def test_grid(x, y):',
      '    assert x < y',
    ].join('\n');
    expect(testsOwningLines(pySource, new Set([2]), true)).toEqual([{ name: 'test_grid', table: true }]);
  });

  it('runs prove-red end-to-end on Vitest and handles describe edits, deleted tests, and parser edge cases', async () => {
    const dir = makeTempDir('mp-red-vitest-');
    initGitRepo(dir);
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'v', type: 'module' }));
    fs.symlinkSync(path.resolve(process.cwd(), 'node_modules'), path.join(dir, 'node_modules'), 'dir');
    fs.mkdirSync(path.join(dir, 'src'));
    fs.mkdirSync(path.join(dir, 'tests'));
    fs.writeFileSync(path.join(dir, 'src', 'math.ts'), 'export function gt10(n: number): boolean { return n > 10; }\n');
    fs.writeFileSync(
      path.join(dir, 'tests', 'math.test.ts'),
      "import { describe, expect, it } from 'vitest';\nimport { gt10 } from '../src/math.js';\ndescribe('math', () => {\n  it('gt', () => { expect(gt10(11)).toBe(true); });\n});\n",
    );
    const base = commitAll(dir, 'base');
    fs.writeFileSync(path.join(dir, 'src', 'math.ts'), 'export function gt10(n: number): boolean { return n >= 10; }\n');
    fs.writeFileSync(
      path.join(dir, 'tests', 'math.test.ts'),
      "import { describe, expect, it } from 'vitest';\nimport { gt10 } from '../src/math.js';\ndescribe('math', () => {\n  const expected = true;\n  it('gt', () => { expect(gt10(11)).toBe(true); });\n  it('eq10', () => { expect(gt10(10)).toBe(expected); });\n});\n",
    );
    commitAll(dir, 'head');
    const report = await runProveRed({ cwd: dir, baseRef: base, runner: 'vitest' });
    expect(report.error).toBeUndefined();
    expect(report.catches).toBe(1);
    expect(report.ok).toBe(true);

    // Deleted test file alongside edited test file must still fail prove-red
    fs.writeFileSync(
      path.join(dir, 'tests', 'other.test.ts'),
      "import { expect, it } from 'vitest';\nit('other', () => { expect(1).toBe(1); });\n",
    );
    const base2 = commitAll(dir, 'add-other');
    fs.rmSync(path.join(dir, 'tests', 'other.test.ts'));
    fs.writeFileSync(
      path.join(dir, 'tests', 'math.test.ts'),
      "import { describe, expect, it } from 'vitest';\nimport { gt10 } from '../src/math.js';\ndescribe('math', () => {\n  it('gt', () => { expect(gt10(11)).toBe(true); });\n  it('eq10', () => { expect(gt10(10)).toBe(true); });\n  it('gt12', () => { expect(gt10(12)).toBe(true); });\n});\n",
    );
    commitAll(dir, 'del-other');
    const withDel = await runProveRed({ cwd: dir, baseRef: base2, runner: 'vitest' });
    expect(withDel.ok).toBe(false);
    expect(withDel.error).toContain('other.test.ts');

    // Filename with '..' inside segment and skipped tests in judgeScopedTests
    const dotDir = makeTempDir('mp-red-dots-');
    initGitRepo(dotDir);
    fs.mkdirSync(path.join(dotDir, 'src'));
    fs.mkdirSync(path.join(dotDir, 'test'));
    fs.writeFileSync(path.join(dotDir, 'src', 'foo..bar.js'), 'exports.ok = (n) => n > 5;\n');
    fs.writeFileSync(
      path.join(dotDir, 'test', 'foo..bar.test.js'),
      "const test = require('node:test');\nconst assert = require('node:assert/strict');\nconst { ok } = require('../src/foo..bar.js');\ntest('gt', () => { assert.equal(ok(6), true); });\n",
    );
    const dotBase = commitAll(dotDir, 'base');
    fs.writeFileSync(path.join(dotDir, 'src', 'foo..bar.js'), 'exports.ok = (n) => n >= 5;\n');
    fs.writeFileSync(
      path.join(dotDir, 'test', 'foo..bar.test.js'),
      "const test = require('node:test');\nconst assert = require('node:assert/strict');\nconst { ok } = require('../src/foo..bar.js');\ntest('gt', () => { assert.equal(ok(6), true); });\ntest('eq', () => { assert.equal(ok(5), true); });\n",
    );
    commitAll(dotDir, 'head');
    const dotReport = await runProveRed({ cwd: dotDir, baseRef: dotBase, runner: 'node' });
    expect(dotReport.ok).toBe(true);
    expect(dotReport.catches).toBe(1);

    const skippedJudged = judgeScopedTests({
      file: 't.js',
      titles: ['skip_me'],
      head: { points: [{ name: 'skip_me', passed: false, skipped: true }], loadError: false, timedOut: false, text: '' },
      reverted: { points: [{ name: 'skip_me', passed: false, skipped: true }], loadError: false, timedOut: false, text: '' },
    });
    expect(skippedJudged[0].verdict).toBe('not-run');
  });

  it('hardens guard against path traversal, zero-diff deletions, duplicate shifted expressions, and duplicate baseline writes', async () => {
    const dir = makeTempDir('mp-guard-sec-');
    initGitRepo(dir);
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'gs', type: 'module', scripts: { test: 'node --test' } }));
    fs.mkdirSync(path.join(dir, 'src'));
    fs.mkdirSync(path.join(dir, 'test'));
    fs.writeFileSync(path.join(dir, 'src', 'a.ts'), 'export function f(n: number) {\n  if (n > 0) return 1;\n  return 0;\n}\n');
    fs.writeFileSync(
      path.join(dir, 'test', 'a.test.ts'),
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { f } from '../src/a.js';\ntest('f', () => { assert.equal(f(1), 1); assert.equal(f(0), 0); });\n",
    );
    commitAll(dir, 'init');

    // 1. Path traversal inside baseline killedFingerprints must not read outside files and must fail guard
    const evilBase = path.join(dir, 'evil-base.json');
    fs.writeFileSync(
      evilBase,
      JSON.stringify({
        version: 1,
        truthScore: 100,
        mutantsGenerated: 1,
        mutantsKilled: 1,
        theaterCount: 0,
        updatedAt: 't',
        killedFingerprints: ['../outside.ts:1:1:THROW_DROP#1234'],
      }),
    );
    const evilRes = await runCheck({ cwd: dir, baselinePath: evilBase, guard: true, confirmKills: false });
    expect(evilRes.verdict).toBe('FAIL');
    expect(evilRes.errorMessage).toContain('Lost protection');

    // 2. Duplicate identical expressions in same file: if the second survives, lostFingerprints reports only the second
    const dup1 = site({ id: 1, line: 5, column: 3, originalText: 'n > 0' });
    const dup2 = site({ id: 2, line: 15, column: 3, originalText: 'n > 0' });
    const fp1 = mutantFingerprint(dup1);
    const fp2 = mutantFingerprint(dup2);
    const out1: MutantOutcome = { mutant: { ...dup1, line: 8 }, status: 'KILLED', coveringTests: [], durationMs: 1 };
    const out2: MutantOutcome = { mutant: { ...dup2, line: 18 }, status: 'SURVIVED', coveringTests: [], durationMs: 1 };
    expect(lostFingerprints([fp1, fp2], [out1, out2])).toEqual([fp2]);

    // 3. writeBaselineSnapshot does not duplicate shifted fingerprints on PASS
    const baseFile = path.join(dir, 'base.json');
    const passReport = {
      verdict: 'PASS' as const,
      exitCode: EXIT_CODES.PASS,
      truthScore: 100,
      mode: 'working' as const,
      filesScanned: 1,
      mutantsGenerated: 1,
      mutantsTested: 1,
      elapsedMs: 1,
      theaterFindings: [],
      outcomes: [out1],
      summary: { killed: 1, timeout: 0, survived: 0, noCoverage: 0, inconclusive: 0, criticalBlocking: 0 },
    };
    const snap = writeBaselineSnapshot(baseFile, passReport, dir, [fp1]);
    expect(snap?.killedFingerprints).toEqual([mutantFingerprint(out1.mutant)]);
  });

  it('rejects stamp on files mode, avoids untracked hash collisions, parses complex killer outputs, and ignores dist test deletions', () => {
    const dir = makeTempDir('mp-stamp-hard-');
    initGitRepo(dir);
    fs.writeFileSync(path.join(dir, 'a.txt'), 'a');
    commitAll(dir, 'init');

    expect(worktreeDigest(dir, 'files')).toBeNull();

    // Verify collision-free untracked file hashing: ("ab" + "c") vs ("a" + "bc")
    fs.writeFileSync(path.join(dir, 'ab'), 'c');
    const d1 = worktreeDigest(dir, 'working');
    fs.rmSync(path.join(dir, 'ab'));
    fs.writeFileSync(path.join(dir, 'a'), 'bc');
    const d2 = worktreeDigest(dir, 'working');
    expect(d1).toBeTruthy();
    expect(d2).toBeTruthy();
    expect(d1).not.toBe(d2);

    expect(parseKillerName('python', 'FAILED tests/test_p.py::test_fn[a - b] - AssertionError: 1 - 2')).toBe(
      'tests/test_p.py::test_fn[a - b]',
    );
    expect(parseKillerName('jest', '  ● Console\n  ● suite › case')).toBe('suite › case');
    expect(parseKillerName('node', '✖ failing tests:\n✖ real failure (1.0ms)')).toBe('real failure');
    expect(jestFailedFile('FAIL proj tests/b.test.ts (1.2 s)', ['tests/b.test.ts'])).toBe('tests/b.test.ts');

    expect(isSnapshotArtifact('dist/tests/__snapshots__/a.test.js.snap')).toBe(false);
    const diff = parseUnifiedDiff(
      [
        'diff --git a/dist/tests/a.test.js b/dist/tests/a.test.js',
        'deleted file mode 100644',
        '--- a/dist/tests/a.test.js',
        '+++ /dev/null',
        '@@ -1 +0,0 @@',
        "-it('x', () => {});",
      ].join('\n'),
      dir,
      'working',
    );
    expect(diff.testFiles).toHaveLength(0);
  });

  it('catches test.setTimeout, tagged-template it.each spans, it->test timeout widening, and # in fingerprints', () => {
    const pw = auditTestFile({
      relPath: 'tests/pw.test.ts',
      content: 'test.setTimeout(500);\n',
      addedLines: new Set([1]),
      removedLines: ['test.setTimeout(100);'],
    });
    expect(pw.some((f) => f.ruleId === 'TIMEOUT_WIDENED_IN_DIFF')).toBe(true);

    const tpl = 'it.each`\n  a | b\n  ${1} | ${2}\n`(\'adds\', ({ a, b }) => {\n  expect(a).toBe(b);\n});\n';
    expect(testsOwningLines(tpl, new Set([3]), false)).toEqual([{ name: 'adds', table: true }]);

    const normalized = auditTestFile({
      relPath: 'tests/norm.test.ts',
      content: "test('s', () => { expect(1).toBe(1); }, 5000);\n",
      addedLines: new Set([1]),
      removedLines: ["it('s', () => { expect(1).toBe(1); }, 1000);"],
    });
    expect(normalized.some((f) => f.ruleId === 'TIMEOUT_WIDENED_IN_DIFF')).toBe(true);

    expect(parseFingerprint('src/c#1/a.ts:10:4:THROW_DROP')).toEqual({
      file: 'src/c#1/a.ts',
      line: 10,
      column: 4,
      operator: 'THROW_DROP',
    });
  });

  it('hashes untracked symlinks safely and hardens proveRed/baseline/FLAKY_KILL edge cases in runCheck', async () => {
    const dir = makeTempDir('mp-second-pass-');
    initGitRepo(dir);
    fs.writeFileSync(path.join(dir, 'a.txt'), 'a');
    commitAll(dir, 'init');

    // Untracked symlinks (both inside-repo and outside-repo) change worktreeDigest safely
    const outside = makeTempDir('mp-outside-sym-');
    const outsideTarget = path.join(outside, 'secret.txt');
    fs.writeFileSync(outsideTarget, 'secret');
    const d0 = worktreeDigest(dir, 'working');
    fs.symlinkSync(outsideTarget, path.join(dir, 'out-link'));
    const d1 = worktreeDigest(dir, 'working');
    fs.symlinkSync('a.txt', path.join(dir, 'in-link'));
    const d2 = worktreeDigest(dir, 'working');
    expect(d1).toBeTruthy();
    expect(d2).toBeTruthy();
    expect(d1).not.toBe(d0);
    expect(d2).not.toBe(d1);
    fs.rmSync(path.join(dir, 'out-link'));
    fs.rmSync(path.join(dir, 'in-link'));

    // proveRed without baseRef on a clean repo must return CONFIG_ERROR
    const cleanProve = await runCheck({ cwd: dir, proveRed: true });
    expect(cleanProve.verdict).toBe('CONFIG_ERROR');
    expect(cleanProve.errorMessage).toContain('--prove-red requires --base');

    // Symlinked guarded file inside cwd must be rejected (Lost protection)
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(path.join(dir, 'src', 'real.ts'), 'export function x(n: number) { if (n > 0) return 1; return 0; }\n');
    fs.symlinkSync('real.ts', path.join(dir, 'src', 'alias.ts'));
    commitAll(dir, 'add-symlink');
    const symBase = path.join(dir, 'sym-base.json');
    fs.writeFileSync(
      symBase,
      JSON.stringify({
        version: 1,
        truthScore: 100,
        mutantsGenerated: 1,
        mutantsKilled: 1,
        theaterCount: 0,
        updatedAt: 't',
        killedFingerprints: ['src/alias.ts:1:32:GUARD_FORCE_TRUE'],
      }),
    );
    const symGuard = await runCheck({ cwd: dir, baselinePath: symBase, guard: true, confirmKills: false });
    expect(symGuard.verdict).toBe('FAIL');
    expect(symGuard.errorMessage).toContain('Lost protection');

    // Non-guard --baseline with 0 mutants must NOT emit Lost protection
    fs.rmSync(path.join(dir, 'src', 'alias.ts'));
    fs.writeFileSync(path.join(dir, 'src', 'comment.ts'), '// comment only\n');
    const nonGuard = await runCheck({ cwd: dir, files: ['src/comment.ts'], baselinePath: symBase });
    expect(nonGuard.verdict).toBe('NO_EXECUTABLE_CHANGES');
    expect(nonGuard.errorMessage).toBeUndefined();

    // FLAKY_KILL gets a populated repairTarget
    fs.writeFileSync(path.join(dir, 'src', 'flaky.ts'), 'export function f(n: number) {\n  if (n > 0) return 1;\n  return 0;\n}\n');
    let call = 0;
    const flakyAdapter = (): RunnerAdapter => ({
      name: 'node',
      async detect() { return true; },
      async runBaseline() {
        return { ok: true, durationMs: 1, hitMap: new Map([[1, [{ file: 'tests/flaky.test.ts', name: 'flaky' }]]]), testDurationsMs: new Map() };
      },
      async runMutant(mutant, coveringTests) {
        if (mutant.id === CONTROL_MUTANT_ID) {
          return { mutant, status: 'SURVIVED', coveringTests, durationMs: 1 };
        }
        call += 1;
        return call === 1
          ? { mutant, status: 'KILLED', coveringTests, durationMs: 1, killedBy: { file: 'tests/flaky.test.ts', name: 'flaky' } }
          : { mutant, status: 'SURVIVED', coveringTests, durationMs: 1 };
      },
      async dispose() {},
    });
    const flakyRes = await runCheck({ cwd: dir, files: ['src/flaky.ts'], confirmKills: true }, flakyAdapter);
    const flakyOut = flakyRes.outcomes.find((o) => o.status === 'FLAKY_KILL');
    expect(flakyOut).toBeDefined();
    expect(flakyOut?.repairTarget?.suggestedTestFile).toBe('tests/flaky.test.ts');
  });

  it('hardens containment, broken symlinks, baseline reading, stamp index divergence, and MCP/CLI validation', async () => {
    const dir = makeTempDir('mp-sec-remediation-');
    initGitRepo(dir);
    fs.writeFileSync(path.join(dir, 'tracked.txt'), 'v1\n');
    commitAll(dir, 'init');

    // Broken symlink is rejected by resolveContainedPath and loadScopes
    fs.symlinkSync(path.join(dir, 'nonexistent-target'), path.join(dir, 'broken.json'));
    expect(resolveContainedPath(dir, 'broken.json')).toBeNull();
    expect(resolveContainedPath(dir, 'broken.json/nested.txt')).toBeNull();

    fs.symlinkSync(path.join(dir, 'missing-scopes.json'), path.join(dir, '.mutaprobe.json'));
    expect(loadScopes(dir).ok).toBe(false);
    fs.rmSync(path.join(dir, '.mutaprobe.json'));

    // writeFileNoFollow rejects intermediate symlinked directory inside baseDir
    const outsideDir = makeTempDir('mp-outside-dir-');
    fs.symlinkSync(outsideDir, path.join(dir, 'linked-sub'));
    expect(writeFileNoFollow(path.join(dir, 'linked-sub', 'out.txt'), 'secret', dir)).toBe(false);
    expect(fs.existsSync(path.join(outsideDir, 'out.txt'))).toBe(false);

    // readBaselineSnapshot rejects symlinks and non-finite/out-of-range scores
    const goodBase = path.join(dir, 'good-base.json');
    fs.writeFileSync(goodBase, JSON.stringify({ version: 1, truthScore: 85 }));
    expect(readBaselineSnapshot(goodBase)?.truthScore).toBe(85);
    const linkBase = path.join(dir, 'link-base.json');
    fs.symlinkSync(goodBase, linkBase);
    expect(readBaselineSnapshot(linkBase)).toBeNull();
    const badScoreBase = path.join(dir, 'bad-score.json');
    fs.writeFileSync(badScoreBase, JSON.stringify({ version: 1, truthScore: 150 }));
    expect(readBaselineSnapshot(badScoreBase)).toBeNull();

    // worktreeDigest rejects index/worktree divergence (MM) and includes index state
    fs.writeFileSync(path.join(dir, 'tracked.txt'), 'staged\n');
    execFileSync('git', ['add', 'tracked.txt'], { cwd: dir });
    const dStaged = worktreeDigest(dir, 'working');
    expect(dStaged).toBeTruthy();
    fs.writeFileSync(path.join(dir, 'tracked.txt'), 'unstaged-override\n');
    expect(worktreeDigest(dir, 'working')).toBeNull();
    execFileSync('git', ['checkout', '--', 'tracked.txt'], { cwd: dir });
    execFileSync('git', ['reset', 'HEAD', '--', 'tracked.txt'], { cwd: dir });

    // MCP validates booleans and ignore array strictly with -32602
    const badBoolRes = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'audit_tests', arguments: { staged: 'yes' } },
    }, dir);
    expect(badBoolRes?.error?.code).toBe(-32602);
    const badIgnoreRes = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'audit_tests', arguments: { ignore: ['ok', 'bad\nline'] } },
    }, dir);
    expect(badIgnoreRes?.error?.code).toBe(-32602);

    // runInit gha workflow includes set +e so exit_code is captured, and blocks symlinked workspace subdirs
    const written = await runInit({ cwd: dir, gha: true });
    expect(written).toContain('.github/workflows/mutaprobe.yml');
    const yml = fs.readFileSync(path.join(dir, '.github/workflows/mutaprobe.yml'), 'utf8');
    expect(yml).toContain('set +e');
    expect(yml).toContain('EXIT_CODE=$?');

    const cliDist = path.resolve(process.cwd(), 'dist', 'cli.js');
    if (fs.existsSync(cliDist)) {
      const emptyMax = spawnSync(process.execPath, [cliDist, 'check', '--max-mutants', ''], { cwd: dir, encoding: 'utf8' });
      expect(emptyMax.status).toBe(EXIT_CODES.CONFIG_ERROR);
      const wsScore = spawnSync(process.execPath, [cliDist, 'check', '--min-score', '   '], { cwd: dir, encoding: 'utf8' });
      expect(wsScore.status).toBe(EXIT_CODES.CONFIG_ERROR);
    }
  });

  it('preserves exact-location hashed fingerprints, TS/audit options forms, diff context lines, python venv walk, and bun killer timings', async () => {
    // pairFingerprintStatus keeps exact (line, column, operator, hash) before shift fallback
    const h = sourceHash('x > 0');
    const fpLine2 = `src/a.ts:2:5:COMPARISON_FLIP#${h}`;
    const fpLine10 = `src/a.ts:10:5:COMPARISON_FLIP#${h}`;
    const mkOutcome = (line: number, status: 'KILLED' | 'SURVIVED'): MutantOutcome => ({
      mutant: {
        id: line,
        operatorId: 'COMPARISON_FLIP',
        tier: 'CRITICAL',
        kind: 'expr',
        absPath: '/repo/src/a.ts',
        relPath: 'src/a.ts',
        line,
        column: 5,
        startOffset: 0,
        endOffset: 5,
        originalText: 'x > 0',
        mutatedText: 'x >= 0',
        functionName: 'f',
      },
      status,
      coveringTests: [],
      durationMs: 1,
    });
    const paired = pairFingerprintStatus([fpLine2, fpLine10], [mkOutcome(10, 'SURVIVED')]);
    expect(paired.get(fpLine10)).toBe('SURVIVED');
    expect(paired.get(fpLine2)).toBe('missing');

    // controlFacts: .fails -> failing, xtest -> skipped & not failing, .ts angle brackets & 3-arg test options
    const tsFacts = controlFacts(
      [
        'const n = <number>rawVal;',
        'xtest("skipped only", () => { expect(1).toBe(1); });',
        'test.fails("expected failure", () => { expect(1).toBe(2); });',
        'it("helper ref", { retry: 2 }, myNamedFn);',
      ].join('\n'),
      'tests/sample.test.ts',
    );
    const xtestFact = tsFacts.find((f) => f.kind === 'test' && f.name === 'skipped only');
    const failsFact = tsFacts.find((f) => f.kind === 'test' && f.name === 'expected failure');
    expect(xtestFact?.kind === 'test' && xtestFact.skipped).toBe(true);
    expect(xtestFact?.kind === 'test' && xtestFact.failing).toBe(false);
    expect(failsFact?.kind === 'test' && failsFact.failing).toBe(true);
    expect(tsFacts.filter((f) => f.kind === 'timeout')).toHaveLength(0);
    expect(testSpans('const x = <string>v;\ntest("after cast", () => {});', 'sample.ts').map((s) => s.name)).toEqual([
      'after cast',
    ]);

    // auditTestFile inspects 3-arg test(name, options, cb)
    const dir = makeTempDir('mp-core-remediation-');
    fs.mkdirSync(path.join(dir, 'tests'));
    const emptyOptSrc = 'test("with opts", { timeout: 5000 }, () => {});\n';
    const optFindings = auditTestFile({
      relPath: 'tests/opt.test.ts',
      content: emptyOptSrc,
      addedLines: new Set([1]),
      removedLines: [],
      cwd: dir,
    });
    expect(optFindings.some((f) => f.ruleId === 'ZERO_ASSERTION_TEST')).toBe(true);

    // parseUnifiedDiff advances nextNewLine on context lines and catches test->non-test rename
    const udiff = [
      'diff --git a/tests/old.test.ts b/src/moved.ts',
      'similarity index 100%',
      'rename from tests/old.test.ts',
      'rename to src/moved.ts',
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,3 +1,4 @@',
      ' const a = 1;',
      '+const b = 2;',
      ' const c = 3;',
    ].join('\n');
    const parsedDiff = parseUnifiedDiff(udiff, dir, 'working');
    expect(parsedDiff.sourceFiles.find((f) => f.relPath === 'src/a.ts')?.addedLines).toEqual(new Set([2]));
    expect(parsedDiff.testFiles.some((f) => f.relPath === 'tests/old.test.ts')).toBe(true);

    // resolvePythonBin walks ancestors up to stopAt
    const pyBinRel = path.join('.venv', 'bin', 'python');
    fs.mkdirSync(path.join(dir, '.venv', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(dir, pyBinRel), '#!/bin/sh\n');
    const subPkg = path.join(dir, 'packages', 'py-api');
    fs.mkdirSync(subPkg, { recursive: true });
    expect(resolvePythonBin(subPkg, dir)).toBe(path.join(dir, pyBinRel));

    // parseKillerName('bun', ...) strips s, ms, and us/µs timings
    expect(parseKillerName('bun', '(fail) handles timeout [1.25s]')).toBe('handles timeout');
    expect(parseKillerName('bun', '(fail) fast check [420µs]')).toBe('fast check');

    // writeFileNoFollow without baseDir allows /tmp on darwin while still rejecting non-system symlinks
    if (process.platform === 'darwin') {
      const tmpProbe = `/tmp/mutaprobe-nofollow-probe-${process.pid}-${Date.now()}.txt`;
      try {
        expect(writeFileNoFollow(tmpProbe, 'ok\n')).toBe(true);
        expect(fs.readFileSync(tmpProbe, 'utf8')).toBe('ok\n');
      } finally {
        fs.rmSync(tmpProbe, { force: true });
      }
      const symlinkedSub = makeTempDir('mp-tmp-sym-sub-');
      const targetReal = makeTempDir('mp-tmp-sym-target-');
      fs.mkdirSync(path.join(targetReal, 'existing'));
      fs.symlinkSync(targetReal, path.join(symlinkedSub, 'via-link'));
      expect(writeFileNoFollow(path.join(symlinkedSub, 'via-link', 'existing', 'escape.txt'), 'no')).toBe(false);
    }

    // prove-red treats ERR_TEST_FAILURE wrapping Cannot find module in a mixed node:test TAP run as build-only
    const tapRepo = makeTempDir('mp-tap-wrap-');
    initGitRepo(tapRepo);
    fs.mkdirSync(path.join(tapRepo, 'src'));
    fs.mkdirSync(path.join(tapRepo, 'tests'));
    fs.writeFileSync(path.join(tapRepo, 'package.json'), JSON.stringify({ name: 'tap-wrap', type: 'module' }));
    fs.writeFileSync(path.join(tapRepo, 'src', 'base.js'), 'export function base() { return 1; }\n');
    fs.writeFileSync(
      path.join(tapRepo, 'tests', 'mix.test.js'),
      [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import { base } from '../src/base.js';",
        "test('existing passes', () => { assert.equal(base(), 1); });",
      ].join('\n') + '\n',
    );
    commitAll(tapRepo, 'base');
    fs.writeFileSync(path.join(tapRepo, 'src', 'added.js'), 'export function added() { return 2; }\n');
    fs.writeFileSync(
      path.join(tapRepo, 'tests', 'mix.test.js'),
      [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import { base } from '../src/base.js';",
        "test('existing passes', () => { assert.equal(base(), 1); });",
        "test('dynamic import new module', async () => { const m = await import('../src/added.js'); assert.equal(m.added(), 2); });",
      ].join('\n') + '\n',
    );
    commitAll(tapRepo, 'add-dynamic-import');
    const tapRes = await runProveRed({ cwd: tapRepo, baseRef: 'HEAD~1', runner: 'node' });
    expect(tapRes.ok).toBe(false);
    expect(tapRes.cases.some((c) => c.testName === 'dynamic import new module' && c.verdict === 'build-only')).toBe(true);

    // classifyProveCase preserves explicit assertion kind even if assertion message mentions SyntaxError
    const toThrowCase = classifyProveCase({
      testFile: 'parser.test.ts',
      testName: 'rejects malformed input',
      headCode: 0,
      revertedCode: 1,
      revertedText: 'AssertionError: expected fn to throw SyntaxError',
      revertedKind: 'assertion',
    });
    expect(toThrowCase.reverted).toBe('fail');
    expect(toThrowCase.verdict).toBe('catches');
    expect(
      classifyProveCase({
        testFile: 'tests/math.test.ts',
        testName: 'adds numbers',
        headCode: 0,
        revertedCode: 1,
        revertedText: 'AssertionError: expected 3 to equal 4',
      }).verdict,
    ).toBe('catches');
    expect(
      classifyProveCase({
        testFile: 'tests/math.test.ts',
        testName: 'unknown kind stays not-run',
        headCode: 0,
        revertedCode: 1,
        revertedText: 'AssertionError: expected 3 to equal 4',
        revertedKind: 'unknown',
      }).verdict,
    ).toBe('not-run');

    // prove-red classifies a real assertion failure checking toThrow(SyntaxError) as catches (not build-only)
    const toThrowRepo = makeTempDir('mp-tothrow-syntax-');
    initGitRepo(toThrowRepo);
    fs.mkdirSync(path.join(toThrowRepo, 'src'));
    fs.mkdirSync(path.join(toThrowRepo, 'tests'));
    fs.writeFileSync(path.join(toThrowRepo, 'package.json'), JSON.stringify({ name: 'tothrow-syntax', type: 'module' }));
    fs.writeFileSync(path.join(toThrowRepo, 'src', 'parse.js'), 'export function parse(s) { return s; }\n');
    fs.writeFileSync(
      path.join(toThrowRepo, 'tests', 'parse.test.js'),
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { parse } from '../src/parse.js';\ntest('valid input', () => { assert.equal(parse('ok'), 'ok'); });\n",
    );
    commitAll(toThrowRepo, 'base');
    fs.writeFileSync(
      path.join(toThrowRepo, 'src', 'parse.js'),
      "export function parse(s) { if (s === '(') throw new SyntaxError('unclosed'); return s; }\n",
    );
    fs.writeFileSync(
      path.join(toThrowRepo, 'tests', 'parse.test.js'),
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { parse } from '../src/parse.js';\ntest('valid input', () => { assert.equal(parse('ok'), 'ok'); });\ntest('throws SyntaxError on invalid', () => { assert.throws(() => parse('('), SyntaxError); });\n",
    );
    commitAll(toThrowRepo, 'fix-parse');
    const toThrowRed = await runProveRed({ cwd: toThrowRepo, baseRef: 'HEAD~1', runner: 'node' });
    expect(toThrowRed.ok).toBe(true);
    expect(toThrowRed.cases.some((c) => c.testName === 'throws SyntaxError on invalid' && c.verdict === 'catches')).toBe(true);

    // prove-red handles node:test t.test subtests with subtestsFailed summary cleanly
    const subRepo = makeTempDir('mp-subtest-tap-');
    initGitRepo(subRepo);
    fs.mkdirSync(path.join(subRepo, 'src'));
    fs.mkdirSync(path.join(subRepo, 'tests'));
    fs.writeFileSync(path.join(subRepo, 'package.json'), JSON.stringify({ name: 'subtest-tap', type: 'module' }));
    fs.writeFileSync(path.join(subRepo, 'src', 'math.js'), 'export function add(a, b) { return a - b; }\n');
    fs.writeFileSync(
      path.join(subRepo, 'tests', 'math.test.js'),
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/math.js';\ntest('math', async (t) => {\n  await t.test('sub', () => { assert.equal(add(5, 3), 2); });\n});\n",
    );
    commitAll(subRepo, 'base');
    fs.writeFileSync(path.join(subRepo, 'src', 'math.js'), 'export function add(a, b) { return a + b; }\n');
    fs.writeFileSync(
      path.join(subRepo, 'tests', 'math.test.js'),
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/math.js';\ntest('math', async (t) => {\n  await t.test('adds', () => { assert.equal(add(5, 3), 8); });\n});\n",
    );
    commitAll(subRepo, 'fix-add');
    const subRed = await runProveRed({ cwd: subRepo, baseRef: 'HEAD~1', runner: 'node' });
    expect(subRed.ok).toBe(true);
    expect(subRed.cases.some((c) => c.testName === 'math' && c.verdict === 'catches')).toBe(true);

    // parseUnifiedDiff and diffLineSets handle ++ / -- hunk content lines without header confusion or offset drift
    const plusMinusDiff = [
      'diff --git a/src/calc.ts b/src/calc.ts',
      '--- a/src/calc.ts',
      '+++ b/src/calc.ts',
      '@@ -1,1 +1,5 @@',
      '--- oldFlag',
      '+const doc = `',
      '+++ header',
      '+++count;',
      '+`;',
      '+export function realLogic(x: number) { return x + 1; }',
    ].join('\n');
    const pmParsed = parseUnifiedDiff(plusMinusDiff, dir, 'working');
    const pmCalc = pmParsed.sourceFiles.find((f) => f.relPath === 'src/calc.ts');
    expect(pmCalc?.removedLines).toEqual(['-- oldFlag']);
    expect(pmCalc?.addedLines).toEqual(new Set([1, 2, 3, 4, 5]));
    const pmSets = diffLineSets(plusMinusDiff);
    expect(pmSets.removed).toEqual(new Set([1]));
    expect(pmSets.added).toEqual(new Set([1, 2, 3, 4, 5]));

    // Centralized readFileNoFollow, writeFileAtomicNoFollow, resolveSafeGitDir, and symlink-safe sliceGitDiff
    const outsideSecret = makeTempDir('mp-outside-secret-');
    const secretFile = path.join(outsideSecret, 'secret.ts');
    fs.writeFileSync(secretFile, 'export const secret = 1;\n');
    const secRepo = makeTempDir('mp-central-io-');
    initGitRepo(secRepo);
    fs.mkdirSync(path.join(secRepo, 'src'));
    fs.writeFileSync(path.join(secRepo, 'src', 'real.ts'), 'export const a = 1;\n');
    commitAll(secRepo, 'init');

    expect(readFileNoFollow(path.join(secRepo, 'src', 'real.ts'), secRepo)).toEqual({ ok: true, content: 'export const a = 1;\n' });
    expect(readFileNoFollow(path.join(secRepo, 'src', 'missing.ts'), secRepo)).toEqual({ ok: false, reason: 'missing' });
    expect(readFileNoFollow(path.join(secRepo, 'src', 'missing1', 'missing2', 'file.json'), secRepo)).toEqual({
      ok: false,
      reason: 'missing',
    });
    expect(readFileNoFollow(path.join(secRepo, 'src', 'real.ts', 'nested.txt'), secRepo)).toEqual({
      ok: false,
      reason: 'unsafe',
    });
    fs.symlinkSync(secretFile, path.join(secRepo, 'src', 'link.ts'));
    expect(readFileNoFollow(path.join(secRepo, 'src', 'link.ts'), secRepo)).toEqual({ ok: false, reason: 'unsafe' });
    expect(readFileNoFollow(secretFile, secRepo)).toEqual({ ok: false, reason: 'unsafe' });

    expect(writeFileAtomicNoFollow(path.join(secRepo, 'src', 'atomic.json'), '{"v":1}\n', secRepo)).toBe(true);
    expect(fs.readFileSync(path.join(secRepo, 'src', 'atomic.json'), 'utf8')).toBe('{"v":1}\n');
    expect(writeFileAtomicNoFollow(path.join(secRepo, 'src', 'link.ts'), '{"v":2}\n', secRepo)).toBe(false);

    // Relative baseline path resolves against explicit cwd, not process.cwd()
    const relReport = {
      verdict: 'PASS' as const,
      exitCode: EXIT_CODES.PASS,
      truthScore: 92,
      mode: 'working' as const,
      filesScanned: 1,
      mutantsGenerated: 1,
      mutantsTested: 1,
      elapsedMs: 1,
      theaterFindings: [],
      outcomes: [],
      summary: { killed: 1, timeout: 0, survived: 0, noCoverage: 0, inconclusive: 0, criticalBlocking: 0 },
    };
    const relWritten = writeBaselineSnapshot('rel-base.json', relReport, secRepo);
    expect(relWritten?.truthScore).toBe(92);
    expect(readBaselineSnapshot('rel-base.json', secRepo)?.truthScore).toBe(92);

    const gitInfo = resolveSafeGitDir(secRepo);
    expect(gitInfo?.top).toBeTruthy();
    expect(gitInfo?.gitDir).toContain('.git');

    const slice = await sliceGitDiff({ cwd: secRepo, mode: 'working' });
    expect(slice.sourceFiles.some((f) => f.relPath === 'src/link.ts')).toBe(false);

    // Top-level ESM import error in node:test is reported via structured node reporter as build-only
    const topLoadRepo = makeTempDir('mp-top-load-');
    initGitRepo(topLoadRepo);
    fs.mkdirSync(path.join(topLoadRepo, 'src'));
    fs.mkdirSync(path.join(topLoadRepo, 'tests'));
    fs.writeFileSync(path.join(topLoadRepo, 'package.json'), JSON.stringify({ name: 'top-load', type: 'module' }));
    fs.writeFileSync(path.join(topLoadRepo, 'src', 'base.js'), 'export const v = 1;\n');
    fs.writeFileSync(
      path.join(topLoadRepo, 'tests', 'entry.test.js'),
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { v } from '../src/base.js';\ntest('base', () => { assert.equal(v, 1); });\n",
    );
    commitAll(topLoadRepo, 'base');
    fs.writeFileSync(path.join(topLoadRepo, 'src', 'added-top.js'), 'export const w = 2;\n');
    fs.writeFileSync(
      path.join(topLoadRepo, 'tests', 'entry.test.js'),
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { v } from '../src/base.js';\nimport { w } from '../src/added-top.js';\ntest('base', () => { assert.equal(v, 1); });\ntest('top', () => { assert.equal(w, 2); });\n",
    );
    commitAll(topLoadRepo, 'add-top');
    const topLoadRes = await runProveRed({ cwd: topLoadRepo, baseRef: 'HEAD~1', runner: 'node' });
    expect(topLoadRes.ok).toBe(false);
    expect(topLoadRes.cases.some((c) => c.testName === 'top' && c.verdict === 'build-only')).toBe(true);

    // Missing named ESM export (SyntaxError) is also classified as build-only
    const missingExportRepo = makeTempDir('mp-missing-exp-');
    initGitRepo(missingExportRepo);
    fs.mkdirSync(path.join(missingExportRepo, 'src'));
    fs.mkdirSync(path.join(missingExportRepo, 'tests'));
    fs.writeFileSync(path.join(missingExportRepo, 'package.json'), JSON.stringify({ name: 'missing-exp', type: 'module' }));
    fs.writeFileSync(path.join(missingExportRepo, 'src', 'api.js'), 'export function a() { return 1; }\n');
    fs.writeFileSync(
      path.join(missingExportRepo, 'tests', 'api.test.js'),
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { a } from '../src/api.js';\ntest('a', () => { assert.equal(a(), 1); });\n",
    );
    commitAll(missingExportRepo, 'base');
    fs.writeFileSync(
      path.join(missingExportRepo, 'src', 'api.js'),
      'export function a() { return 1; }\nexport function b() { return 2; }\n',
    );
    fs.writeFileSync(
      path.join(missingExportRepo, 'tests', 'api.test.js'),
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { a, b } from '../src/api.js';\ntest('a', () => { assert.equal(a(), 1); });\ntest('b', () => { assert.equal(b(), 2); });\n",
    );
    commitAll(missingExportRepo, 'add-b');
    const missingExpRes = await runProveRed({ cwd: missingExportRepo, baseRef: 'HEAD~1', runner: 'node' });
    expect(missingExpRes.ok).toBe(false);
    expect(missingExpRes.cases.some((c) => c.testName === 'b' && c.verdict === 'build-only')).toBe(true);
  });

  it('handles 1-arg test/describe calls without crashing, recognizes expect.element/poll, treats toBeUndefined/toBeNull as exact assertions, and accepts space-separated --files', () => {
    // 1. 1-argument test.only / it.todo / describe calls must never crash recordCallTimeouts
    const oneArgFacts = controlFacts(
      [
        'it.todo("pending behavior");',
        'test.only("single arg");',
        'describe("empty suite");',
      ].join('\n'),
      'tests/one-arg.test.ts',
    );
    expect(oneArgFacts.filter((f) => f.kind === 'test')).toHaveLength(3);

    // 2. Vitest Browser Mode expect.element(...) and expect.poll(...) are real assertions
    const browserFindings = auditTestFile({
      relPath: 'tests/browser.test.tsx',
      content: [
        'it("renders text", async () => {',
        '  await expect.element(page.getByTestId("status")).toHaveTextContent("ok");',
        '  await expect.poll(() => getCount()).toBe(2);',
        '});',
      ].join('\n'),
      addedLines: new Set([1, 2, 3, 4]),
      removedLines: [],
    });
    expect(browserFindings).toEqual([]);

    // 3. Exact value assertions toBeUndefined() and toBeNull() are not WEAK_ASSERTION_ONLY
    const exactNullUndefFindings = auditTestFile({
      relPath: 'tests/exact.test.ts',
      content: [
        'it("returns undefined when disabled", () => {',
        '  expect(getOpts(false)).toBeUndefined();',
        '});',
        'it("returns null when missing", () => {',
        '  expect(findItem("missing")).toBeNull();',
        '});',
      ].join('\n'),
      addedLines: new Set([1, 2, 3, 4, 5, 6]),
      removedLines: [],
    });
    expect(exactNullUndefFindings).toEqual([]);

    // 4. Space-separated --files args are all forwarded instead of silently ignored
    const cliDir = makeTempDir('mp-cli-files-');
    fs.mkdirSync(path.join(cliDir, 'tests'));
    fs.writeFileSync(path.join(cliDir, 'tests', '__init__.py'), '');
    fs.writeFileSync(path.join(cliDir, 'tests', 'test_real.py'), 'def test_ok():\n    assert 1 + 1 == 2\n');
    const cliDist = path.resolve(process.cwd(), 'dist', 'cli.js');
    if (fs.existsSync(cliDist)) {
      const r = spawnSync(
        process.execPath,
        [cliDist, 'audit', '--files', 'tests/__init__.py', 'tests/test_real.py', '--format', 'json'],
        { cwd: cliDir, encoding: 'utf8' },
      );
      expect(r.status).toBe(EXIT_CODES.PASS);
      const parsed = JSON.parse(r.stdout);
      expect(parsed.filesScanned).toBe(1);
    }

    // 5. Python pytester harness assertions (fnmatch_lines / assert_outcomes) are real assertions
    const pyTesterFindings = auditPythonTestFile({
      relPath: 'tests/test_plugin.py',
      content: [
        'def test_help(testdir):',
        '    result = testdir.runpytest_subprocess("--help")',
        '    result.stdout.fnmatch_lines(["*benchmark*"])',
        'def test_run(pytester):',
        '    result = pytester.runpytest()',
        '    result.assert_outcomes(passed=1)',
      ].join('\n'),
      addedLines: new Set([1, 2, 3, 4, 5, 6]),
      removedLines: [],
    });
    expect(pyTesterFindings).toEqual([]);

    // 6. Cleanup-only try { await unlink(...) } catch {} is allowed; non-cleanup empty catch is still flagged
    const cleanupFindings = auditTestFile({
      relPath: 'tests/cleanup.test.ts',
      content: [
        'it("writes output file", async () => {',
        '  try { await unlink(outPath); } catch {}',
        '  const res = runTask(outPath);',
        '  expect(res.ok).toBe(true);',
        '});',
      ].join('\n'),
      addedLines: new Set([1, 2, 3, 4, 5]),
      removedLines: [],
    });
    expect(cleanupFindings).toEqual([]);

    const swallowedFindings = auditTestFile({
      relPath: 'tests/swallow.test.ts',
      content: [
        'it("swallows real error", async () => {',
        '  try { await runTask(outPath); } catch {}',
        '  expect(true).toBe(true);',
        '});',
      ].join('\n'),
      addedLines: new Set([1, 2, 3, 4]),
      removedLines: [],
    });
    expect(swallowedFindings.some((f) => f.ruleId === 'SWALLOWED_ERROR_IN_TEST')).toBe(true);
  });

  it('guards semicolon-less ExpressionStatements against ASI call-parsing while preserving braceless if bodies', async () => {
    // (a) Semicolon-less assignment followed by awaited ExpressionStatement (`const x = make()\n\nawait consume(x)`)
    const semiLessSrc = [
      'async function run(make, consume) {',
      '  const x = make()',
      '',
      '  await consume(x)',
      '  return x',
      '}',
      'run',
    ].join('\n');
    const semiLessMutants = planMutantsForFile({
      absPath: '/tmp/asi.js',
      relPath: 'asi.js',
      content: semiLessSrc,
      addedLines: new Set([1, 2, 3, 4, 5, 6]),
    });
    const semiLessRes = emitSchemataForFile('/tmp/asi.js', 'asi.js', semiLessSrc, semiLessMutants);
    expect(semiLessRes.code).toContain(';((__MP_H__(');

    const g = globalThis as Record<string, unknown>;
    const prevM = g.__MP_M__;
    try {
      g.__MP_M__ = 0;
      const runFn = (0, eval)(`(function(){ return ${semiLessRes.code}\n})()`) as (
        make: () => string,
        consume: (v: string) => Promise<void>,
      ) => Promise<string>;
      let seen: string | undefined;
      const ret = await runFn(
        () => 'ok-val',
        async (v) => {
          seen = v;
        },
      );
      expect(seen).toBe('ok-val');
      expect(ret).toBe('ok-val');
    } finally {
      g.__MP_M__ = prevM;
    }

    // (b) Braceless `if (cond)\n  await consume()` must NOT insert `;` before `await consume()`
    const bracelessSrc = [
      'async function guarded(cond, consume) {',
      '  if (cond)',
      '    await consume()',
      '}',
      'guarded',
    ].join('\n');
    const bracelessMutants = planMutantsForFile({
      absPath: '/tmp/braceless.js',
      relPath: 'braceless.js',
      content: bracelessSrc,
      addedLines: new Set([1, 2, 3, 4]),
    });
    const bracelessRes = emitSchemataForFile('/tmp/braceless.js', 'braceless.js', bracelessSrc, bracelessMutants);
    expect(bracelessRes.code).not.toContain(';((__MP_H__(');
    try {
      g.__MP_M__ = 0;
      const guardedFn = (0, eval)(`(function(){ return ${bracelessRes.code}\n})()`) as (
        cond: boolean,
        consume: () => Promise<void>,
      ) => Promise<void>;
      let called = false;
      await guardedFn(false, async () => {
        called = true;
      });
      expect(called).toBe(false);
    } finally {
      g.__MP_M__ = prevM;
    }

    // (c) Nested expr mutants sharing the start of an ExpressionStatement emit a single leading `;`
    const nestedSrc = [
      'function nested(a, b, run) {',
      '  const x = 1',
      '  a === b && run(x)',
      '}',
      'nested',
    ].join('\n');
    const nestedMutants = planMutantsForFile({
      absPath: '/tmp/nested.js',
      relPath: 'nested.js',
      content: nestedSrc,
      addedLines: new Set([1, 2, 3, 4]),
    });
    const nestedRes = emitSchemataForFile('/tmp/nested.js', 'nested.js', nestedSrc, nestedMutants);
    const semiMatches = nestedRes.code.match(/;\(\(__MP_H__\(/g) ?? [];
    expect(semiMatches.length).toBe(1);
    try {
      g.__MP_M__ = 0;
      const nestedFn = (0, eval)(`(function(){ return ${nestedRes.code}\n})()`) as (
        a: number,
        b: number,
        run: (v: number) => void,
      ) => void;
      let captured = 0;
      nestedFn(2, 2, (v) => {
        captured = v;
      });
      expect(captured).toBe(1);
    } finally {
      g.__MP_M__ = prevM;
    }
  });

  it('supports .mutaprobe.json testExclude, detects pre-built dist self-imports, warns on skipped --stamp, and wires action.yml v0.4.1 parity', async () => {
    // 1. loadScopes testExclude validation & isTestExcluded matching
    const scopeDir = makeTempDir('mp-scope-excl-');
    fs.writeFileSync(path.join(scopeDir, '.mutaprobe.json'), JSON.stringify({ testExclude: 'bad' }));
    expect(loadScopes(scopeDir).ok).toBe(false);
    fs.writeFileSync(path.join(scopeDir, '.mutaprobe.json'), JSON.stringify({ testExclude: ['/abs/path.test.ts'] }));
    expect(loadScopes(scopeDir).ok).toBe(false);

    expect(isTestExcluded('tests/integration/db.test.ts', ['tests/integration/**'])).toBe(true);
    expect(isTestExcluded('unit.test.ts', ['packages/app/tests/e2e/**'], 'packages/app/tests/e2e/login.test.ts')).toBe(true);
    expect(isTestExcluded('tests/unit/auth.test.ts', ['tests/integration/**'])).toBe(false);

    // End-to-end runCheck on node:test repo: broken integration test fails baseline without testExclude and passes with it
    const nodeDir = makeTempDir('mp-test-exclude-e2e-');
    initGitRepo(nodeDir);
    fs.mkdirSync(path.join(nodeDir, 'src'));
    fs.mkdirSync(path.join(nodeDir, 'test'));
    fs.writeFileSync(path.join(nodeDir, 'src', 'calc.js'), 'exports.abs = (n) => (n < 0 ? -n : n);\n');
    fs.writeFileSync(
      path.join(nodeDir, 'test', 'unit.test.js'),
      [
        "const test = require('node:test');",
        "const assert = require('node:assert/strict');",
        "const { abs } = require('../src/calc.js');",
        "test('abs handles negative, positive, and zero', () => {",
        '  assert.equal(abs(-2), 2);',
        '  assert.equal(abs(3), 3);',
        '  assert.equal(abs(0), 0);',
        '});',
      ].join('\n'),
    );
    fs.writeFileSync(
      path.join(nodeDir, 'test', 'integration.test.js'),
      "const test = require('node:test');\ntest('external service', () => { throw new Error('no external db'); });\n",
    );
    commitAll(nodeDir, 'base');
    fs.writeFileSync(path.join(nodeDir, 'src', 'calc.js'), 'exports.abs = (n) => {\n  if (n < 0) return -n;\n  return n;\n};\n');

    const failWithoutExclude = await runCheck({ cwd: nodeDir, runner: 'node', confirmKills: false });
    expect(failWithoutExclude.verdict).toBe('BASELINE_FAILED');

    fs.writeFileSync(path.join(nodeDir, '.mutaprobe.json'), JSON.stringify({ testExclude: ['test/integration.test.js'] }));
    const passWithExclude = await runCheck({ cwd: nodeDir, runner: 'node', strict: true, confirmKills: false });
    expect(passWithExclude.verdict).toBe('PASS');
    expect(passWithExclude.summary.killed).toBeGreaterThan(0);

    // 2. detectPrebuiltSelfImport detects package-name imports pointing to dist/ and returns null for src/ imports
    const distPkgDir = makeTempDir('mp-prebuilt-dist-');
    fs.mkdirSync(path.join(distPkgDir, 'src'));
    fs.mkdirSync(path.join(distPkgDir, 'test'));
    fs.writeFileSync(
      path.join(distPkgDir, 'package.json'),
      JSON.stringify({ name: 'demo-lib', type: 'module', exports: { '.': { default: './dist/index.js' } } }),
    );
    fs.writeFileSync(path.join(distPkgDir, 'test', 'index.test.ts'), "import { fn } from 'demo-lib';\nexpect(fn()).toBe(1);\n");
    expect(detectPrebuiltSelfImport(distPkgDir)).toContain('tests import "demo-lib"');

    fs.writeFileSync(path.join(distPkgDir, 'test', 'index.test.ts'), "import { fn } from '../src/index.js';\nexpect(fn()).toBe(1);\n");
    expect(detectPrebuiltSelfImport(distPkgDir)).toBeNull();

    // 2b. Edge cases for detectPrebuiltSelfImport (subpath, dynamic import, exports.types, import type, testExclude)
    const scopedDir = makeTempDir('mp-prebuilt-scoped-');
    fs.mkdirSync(path.join(scopedDir, 'test', 'e2e'), { recursive: true });
    fs.writeFileSync(
      path.join(scopedDir, 'package.json'),
      JSON.stringify({
        name: '@acme/sdk',
        type: 'module',
        exports: { '.': { types: './dist/index.d.ts', import: './src/index.ts' } },
      }),
    );
    fs.writeFileSync(
      path.join(scopedDir, 'test', 'unit.test.ts'),
      "import type { SdkConfig } from '@acme/sdk';\nimport { init } from '../src/index.js';\nexpect(init()).toBeDefined();\n",
    );
    expect(detectPrebuiltSelfImport(scopedDir)).toBeNull();

    fs.writeFileSync(
      path.join(scopedDir, 'package.json'),
      JSON.stringify({
        name: '@acme/sdk',
        type: 'module',
        main: './dist/index.js',
        exports: { '.': { types: './dist/index.d.ts' }, './client': './dist/client.js' },
      }),
    );
    fs.writeFileSync(
      path.join(scopedDir, 'test', 'e2e', 'client.test.ts'),
      [
        'import type {',
        '  ClientOptions,',
        '  SdkResponse,',
        "} from '@acme/sdk';",
        "import { type TransportConfig } from '@acme/sdk';",
        "import { init } from '../../src/index.js';",
        'expect(init()).toBeDefined();',
      ].join('\n'),
    );
    expect(detectPrebuiltSelfImport(scopedDir)).toBeNull();

    fs.writeFileSync(
      path.join(scopedDir, 'test', 'e2e', 'client.test.ts'),
      "import { type ClientOptions, createClient } from '@acme/sdk/client';\nexpect(createClient()).toBeDefined();\n",
    );
    expect(detectPrebuiltSelfImport(scopedDir, ['test/e2e/**'], scopedDir)).toBeNull();
    expect(detectPrebuiltSelfImport(scopedDir)).toContain('tests import "@acme/sdk"');

    fs.writeFileSync(
      path.join(scopedDir, 'test', 'e2e', 'client.test.ts'),
      "it('loads dynamically', async () => {\n  const m = await import('@acme/sdk');\n  expect(m).toBeDefined();\n});\n",
    );
    expect(detectPrebuiltSelfImport(scopedDir)).toContain('tests import "@acme/sdk"');

    // 2c. Legacy Vitest exclude merging + monorepo sub-package prefix stripping + repoRelativePath symlink resolution
    const legacyExcludes = buildLegacyVitestExclude(
      path.join(scopedDir, 'packages', 'app'),
      scopedDir,
      ['packages/app/tests/integration', 'tests/other/**'],
    );
    expect(legacyExcludes).toContain('**/cypress/**');
    expect(legacyExcludes).toContain('tests/integration');
    expect(legacyExcludes).toContain('tests/integration/**');
    expect(legacyExcludes).toContain('tests/other/**');

    const linkRoot = makeTempDir('mp-sym-link-');
    const realTarget = makeTempDir('mp-sym-real-');
    const symBase = path.join(linkRoot, 'workspace-link');
    fs.symlinkSync(realTarget, symBase);
    fs.mkdirSync(path.join(realTarget, 'tests'));
    const linkedTestFile = path.join(symBase, 'tests', 'a.test.ts');
    fs.writeFileSync(linkedTestFile, '');
    expect(repoRelativePath(realTarget, linkedTestFile)).toBe('tests/a.test.ts');

    // 3. CLI --stamp emits stderr notice in --files, --base dirty, and --staged dirty modes without corrupting --format json stdout
    const stampDir = makeTempDir('mp-stamp-warn-');
    initGitRepo(stampDir);
    fs.mkdirSync(path.join(stampDir, 'tests'));
    fs.writeFileSync(path.join(stampDir, 'tests', 'a.test.js'), "const assert = require('node:assert/strict');\ntest('ok', () => { assert.equal(1, 1); });\n");
    commitAll(stampDir, 'base');
    fs.writeFileSync(path.join(stampDir, 'untracked.txt'), 'dirty\n');

    const stderrChunks: string[] = [];
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      stderrChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    }) as typeof process.stderr.write);
    try {
      await runCheck({ cwd: stampDir, mode: 'files', files: ['tests/a.test.js'], stamp: true, auditOnly: false });
      await runCheck({ cwd: stampDir, mode: 'range', baseRef: 'HEAD', stamp: true, auditOnly: false });
      await runCheck({ cwd: stampDir, mode: 'staged', stamp: true, auditOnly: false });
    } finally {
      stderrSpy.mockRestore();
    }
    const combinedStderr = stderrChunks.join('');
    expect(combinedStderr).toContain('--stamp skipped in --files mode');
    expect(combinedStderr).toContain('--stamp skipped because the git worktree has uncommitted or untracked files');
    expect(combinedStderr).toContain('--stamp skipped because the git worktree has unstaged or untracked files');

    const cliDist = path.resolve(process.cwd(), 'dist', 'cli.js');
    if (fs.existsSync(cliDist)) {
      const filesStampRes = spawnSync(
        process.execPath,
        [cliDist, 'check', '--files', 'tests/a.test.js', '--stamp', '--format', 'json'],
        { cwd: stampDir, encoding: 'utf8' },
      );
      expect(filesStampRes.status).toBe(EXIT_CODES.PASS);
      expect(() => JSON.parse(filesStampRes.stdout)).not.toThrow();
      expect(filesStampRes.stderr).toContain('--stamp skipped in --files mode');

      const dirtyStampRes = spawnSync(
        process.execPath,
        [cliDist, 'check', '--base', 'HEAD', '--stamp', '--format', 'json'],
        { cwd: stampDir, encoding: 'utf8' },
      );
      expect(dirtyStampRes.status).toBe(EXIT_CODES.PASS);
      expect(() => JSON.parse(dirtyStampRes.stdout)).not.toThrow();
      expect(dirtyStampRes.stderr).toContain('--stamp skipped because the git worktree has uncommitted or untracked files');
    }

    // 4. action.yml parity check for prove-red, guard, and v0.4.1
    const actionYml = fs.readFileSync(path.resolve(process.cwd(), 'action.yml'), 'utf8');
    expect(actionYml).toContain('prove-red:');
    expect(actionYml).toContain('guard:');
    expect(actionYml).toContain('mutaprobe@0.4.1');

    // 5. Exclude test-dir dotfiles and nested test fixtures/, and treat pytest.warns / deprecated_call / assertWarns as assertions
    expect(isTestFile('test/lint/eslint/esm/.eslintrc.cjs')).toBe(false);
    expect(isSupportedCodeFile('test/lint/eslint/esm/.eslintrc.cjs')).toBe(false);
    expect(isTestFile('test/reporter-plugins/fixtures/basic.js')).toBe(false);
    expect(isSupportedCodeFile('test/reporter-plugins/fixtures/basic.js')).toBe(false);
    expect(isTestFile('tests/__fixtures__/sample.py')).toBe(false);
    expect(isSupportedCodeFile('tests/__fixtures__/sample.py')).toBe(false);

    expect(isTestFile('fixtures/vitest-app/tests/auth.test.ts')).toBe(true);
    expect(isTestFile('tests/fixtures.test.ts')).toBe(true);
    expect(isSupportedCodeFile('src/fixtures/data.ts')).toBe(true);

    const pyWarnsFindings = auditPythonTestFile({
      relPath: 'tests/test_deprecations.py',
      content: [
        'import pytest, unittest',
        'def test_warns():',
        "    with pytest.warns(DeprecationWarning, match='deprecated'):",
        '        call_old()',
        'def test_deprecated_call():',
        '    with pytest.deprecated_call():',
        '        call_legacy()',
        'class TestWarn(unittest.TestCase):',
        '    def test_u(self):',
        '        with self.assertWarns(UserWarning):',
        '            warn_user()',
      ].join('\n'),
      addedLines: new Set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]),
      removedLines: [],
    });
    expect(pyWarnsFindings).toEqual([]);
  });
});
