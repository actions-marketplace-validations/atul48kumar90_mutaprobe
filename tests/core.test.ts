import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { auditTestFile } from '../src/audit.js';
import { isSupportedCodeFile, isTestFile, parseUnifiedDiff, sliceGitDiff } from '../src/diff.js';
import { computeTruthScore, EXIT_CODES } from '../src/types.js';

function allLines(code: string): Set<number> {
  return new Set(Array.from({ length: code.split(/\r?\n/).length }, (_, i) => i + 1));
}

function makeTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mutaprobe-diff-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  return dir;
}

describe('types & scoring', () => {
  it('returns 100 when zero mutants and zero theater findings', () => {
    expect(computeTruthScore({ total: 0, killed: 0, timeout: 0, theaterFindings: 0 })).toBe(100);
  });

  it('returns 0 when zero mutants but theater findings exist', () => {
    expect(computeTruthScore({ total: 0, killed: 0, timeout: 0, theaterFindings: 2 })).toBe(0);
  });

  it('floors percentage of killed + timeout over total', () => {
    expect(computeTruthScore({ total: 3, killed: 2, timeout: 0, theaterFindings: 0 })).toBe(66);
    expect(computeTruthScore({ total: 4, killed: 2, timeout: 1, theaterFindings: 0 })).toBe(75);
  });

  it('exports stable exit codes', () => {
    expect(EXIT_CODES).toEqual({
      PASS: 0,
      FAIL: 1,
      HOOK_BLOCK: 2,
      BASELINE_FAILED: 3,
      CONFIG_ERROR: 4,
      VOID: 5,
    });
  });
});

describe('diff-slicer', () => {
  it('classifies test files vs source files and ignores unsupported extensions', () => {
    expect(isTestFile('src/auth.test.ts')).toBe(true);
    expect(isTestFile('src/__tests__/cart.tsx')).toBe(true);
    expect(isTestFile('src/pricing.spec.js')).toBe(true);
    expect(isTestFile('tests/checkout.e2e.ts')).toBe(true);
    expect(isTestFile('tests/api.integration.ts')).toBe(true);
    expect(isTestFile('src/auth.ts')).toBe(false);

    expect(isSupportedCodeFile('src/auth.ts')).toBe(true);
    expect(isSupportedCodeFile('src/types.d.ts')).toBe(false);
    expect(isSupportedCodeFile('dist/auth.js')).toBe(false);
    expect(isSupportedCodeFile('README.md')).toBe(false);
  });

  it('parses unified -U0 hunks into added line numbers and removed lines', () => {
    const raw = [
      'diff --git a/src/pricing.ts b/src/pricing.ts',
      'index 111..222 100644',
      '--- a/src/pricing.ts',
      '+++ b/src/pricing.ts',
      '@@ -10,1 +10,3 @@ export function discount() {',
      '-  return price;',
      '+  if (price >= 100) {',
      '+    return price * 0.9;',
      '+  }',
      'diff --git a/src/pricing.test.ts b/src/pricing.test.ts',
      'index 333..444 100644',
      '--- a/src/pricing.test.ts',
      '+++ b/src/pricing.test.ts',
      '@@ -5,2 +5,1 @@ it("works", () => {',
      '-  expect(discount(100)).toBe(90);',
      '-  expect(discount(50)).toBe(50);',
      '+  expect(discount(100)).toBeDefined();',
    ].join('\n');

    const slice = parseUnifiedDiff(raw, '/repo', 'working');
    expect(slice.sourceFiles).toHaveLength(1);
    expect(slice.sourceFiles[0].relPath).toBe('src/pricing.ts');
    expect([...slice.sourceFiles[0].addedLines]).toEqual([10, 11, 12]);

    expect(slice.testFiles).toHaveLength(1);
    expect(slice.testFiles[0].relPath).toBe('src/pricing.test.ts');
    expect([...slice.testFiles[0].addedLines]).toEqual([5]);
    expect(slice.testFiles[0].removedLines).toEqual([
      '  expect(discount(100)).toBe(90);',
      '  expect(discount(50)).toBe(50);',
    ]);
  });

  it('ignores deleted files (/dev/null) and handles multiple file hunks cleanly', () => {
    const raw = [
      'diff --git a/src/old.ts b/src/old.ts',
      'deleted file mode 100644',
      '--- a/src/old.ts',
      '+++ /dev/null',
      '@@ -1,2 +0,0 @@',
      '-export const dead = 1;',
      'diff --git a/src/live.ts b/src/live.ts',
      '--- a/src/live.ts',
      '+++ b/src/live.ts',
      '@@ -1,0 +1,1 @@',
      '+export const live = 2;',
    ].join('\n');
    const slice = parseUnifiedDiff(raw, '/repo', 'working');
    expect(slice.sourceFiles.map((f) => f.relPath)).toEqual(['src/live.ts']);
  });

  it('rejects dash-prefixed git baseRef values to prevent git argument injection', async () => {
    await expect(
      sliceGitDiff({ cwd: process.cwd(), mode: 'range', baseRef: '--output=/tmp/pwn' }),
    ).rejects.toThrow(/Invalid git base ref/);
  });

  it('slices working, staged, untracked, and range diffs in a real git repo', async () => {
    const dir = makeTempRepo();
    try {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src/a.ts'), 'export const a = 1;\n');
      fs.writeFileSync(path.join(dir, 'README.md'), '# hello\n');
      execFileSync('git', ['add', '.'], { cwd: dir });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });

      fs.writeFileSync(path.join(dir, 'src/a.ts'), 'export const a = 2;\nexport const b = 3;\n');
      fs.writeFileSync(path.join(dir, 'src/a.test.ts'), 'it("ok", () => {});\n');

      const working = await sliceGitDiff({ cwd: dir, mode: 'working' });
      expect(working.sourceFiles.map((f) => f.relPath)).toEqual(['src/a.ts']);
      expect(working.testFiles.map((f) => f.relPath)).toEqual(['src/a.test.ts']);
      expect([...working.testFiles[0].addedLines]).toEqual([1]);

      execFileSync('git', ['add', 'src/a.ts'], { cwd: dir });
      const staged = await sliceGitDiff({ cwd: dir, mode: 'staged' });
      expect(staged.sourceFiles.map((f) => f.relPath)).toEqual(['src/a.ts']);
      expect(staged.testFiles).toHaveLength(0);

      execFileSync('git', ['add', '.'], { cwd: dir });
      execFileSync('git', ['commit', '-m', 'second'], { cwd: dir });
      const ranged = await sliceGitDiff({ cwd: dir, mode: 'range', baseRef: 'HEAD~1' });
      expect(ranged.sourceFiles.map((f) => f.relPath)).toEqual(['src/a.ts']);
      expect(ranged.testFiles.map((f) => f.relPath)).toEqual(['src/a.test.ts']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('theater-auditor', () => {
  it('flags SELF_MOCKING_TARGET when test mocks its own subject module, not dependencies', () => {
    const bad = [
      `import { vi, it, expect } from 'vitest';`,
      `import { login } from './auth.js';`,
      `vi.mock('./auth.js', () => ({ login: vi.fn(() => true) }));`,
      `it('logs in', () => { expect(login()).toBe(true); });`,
    ].join('\n');

    expect(
      auditTestFile({ relPath: 'tests/auth.test.ts', content: bad, addedLines: allLines(bad), removedLines: [] })
        .some((f) => f.ruleId === 'SELF_MOCKING_TARGET' && f.tier === 'CRITICAL'),
    ).toBe(true);

    const good = [
      `import { vi, it, expect } from 'vitest';`,
      `import { login } from './auth.js';`,
      `vi.mock('./logger.js', () => ({ log: vi.fn() }));`,
      `it('logs in', () => { expect(login('a', 'b')).toEqual({ ok: true }); });`,
    ].join('\n');

    expect(
      auditTestFile({ relPath: 'tests/auth.test.ts', content: good, addedLines: allLines(good), removedLines: [] }),
    ).toEqual([]);
  });

  it('flags ZERO_ASSERTION_TEST but respects custom assert/verify helpers', () => {
    const bad = `it('runs without checking anything', () => { const x = 1 + 1; console.log(x); });`;
    expect(
      auditTestFile({ relPath: 'tests/math.test.ts', content: bad, addedLines: allLines(bad), removedLines: [] })
        .some((f) => f.ruleId === 'ZERO_ASSERTION_TEST' && f.tier === 'CRITICAL'),
    ).toBe(true);

    const good = `it('uses helper', () => { assertValidOrder({ id: 1 }); });`;
    expect(
      auditTestFile({ relPath: 'tests/order.test.ts', content: good, addedLines: allLines(good), removedLines: [] }),
    ).toEqual([]);

    const nodeAssert = [
      `import { equal, ok } from 'node:assert';`,
      `test('uses named node:assert imports', () => { equal(1 + 1, 2); ok(true); });`,
    ].join('\n');
    expect(
      auditTestFile({
        relPath: 'tests/nanoid.test.ts',
        content: nodeAssert,
        addedLines: allLines(nodeAssert),
        removedLines: [],
      }),
    ).toEqual([]);

    const avaAndSoft = [
      `test('ava style', (t) => { t.is(1 + 1, 2); });`,
      `test('node:test t.assert', (t) => { t.assert.strictEqual(2, 2); });`,
      `it('vitest expect.soft', () => { expect.soft(1 + 1).toBe(2); });`,
    ].join('\n');
    expect(
      auditTestFile({
        relPath: 'tests/multi.test.ts',
        content: avaAndSoft,
        addedLines: allLines(avaAndSoft),
        removedLines: [],
      }),
    ).toEqual([]);
  });

  it('flags ASSERTION_REMOVED_IN_DIFF when net assertions drop', () => {
    const content = `it('pricing', () => {\n  expect(calc(100)).toBe(90);\n});`;
    const findings = auditTestFile({
      relPath: 'tests/pricing.test.ts',
      content,
      addedLines: new Set([2]),
      removedLines: ['  expect(calc(100)).toBe(90);', '  expect(calc(50)).toBe(50);'],
    });
    expect(findings.some((f) => f.ruleId === 'ASSERTION_REMOVED_IN_DIFF' && f.tier === 'CRITICAL')).toBe(true);
  });

  it('flags TEST_SKIPPED_OR_FOCUSED on changed lines', () => {
    const code = [
      `it.skip('broken test', () => { expect(1).toBe(2); });`,
      `test.only('focused', () => { expect(2).toBe(2); });`,
      `xit('legacy skip', () => {});`,
    ].join('\n');
    const findings = auditTestFile({
      relPath: 'tests/a.test.ts',
      content: code,
      addedLines: allLines(code),
      removedLines: [],
    });
    expect(findings.filter((f) => f.ruleId === 'TEST_SKIPPED_OR_FOCUSED')).toHaveLength(3);
  });

  it('flags TAUTOLOGY_ASSERTION without false-flagging normal expectations', () => {
    const code = [
      `it('tautologies', () => {`,
      `  expect(true).toBe(true);`,
      `  expect(result).toEqual(result);`,
      `  expect(result).toBe(expected);`,
      `});`,
    ].join('\n');
    const findings = auditTestFile({
      relPath: 'tests/t.test.ts',
      content: code,
      addedLines: allLines(code),
      removedLines: [],
    });
    expect(findings.filter((f) => f.ruleId === 'TAUTOLOGY_ASSERTION')).toHaveLength(2);
  });

  it('ignores unchanged test blocks outside addedLines and handles .resolves chains without flipping negation', () => {
    const code = [
      `it('old unchanged empty test', () => { const a = 1; });`,
      `it('async resolves check', async () => {`,
      `  await expect(Promise.resolve(42)).resolves.toBe(42);`,
      `});`,
    ].join('\n');
    // Only lines 2-4 are in the diff; line 1 is untouched legacy code
    const findings = auditTestFile({
      relPath: 'tests/async.test.ts',
      content: code,
      addedLines: new Set([2, 3, 4]),
      removedLines: [],
    });
    expect(findings).toEqual([]);
  });

  it('flags WEAK_ASSERTION_ONLY as HIGH when a test only checks existence/not.toThrow', () => {
    const weak = [
      `it('hollow check', () => {`,
      `  const res = run();`,
      `  expect(res).toBeDefined();`,
      `  expect(() => run()).not.toThrow();`,
      `});`,
    ].join('\n');
    expect(
      auditTestFile({ relPath: 'tests/w.test.ts', content: weak, addedLines: allLines(weak), removedLines: [] })
        .some((f) => f.ruleId === 'WEAK_ASSERTION_ONLY' && f.tier === 'HIGH'),
    ).toBe(true);

    const strong = [
      `it('real check', () => {`,
      `  const res = run();`,
      `  expect(res).toBeDefined();`,
      `  expect(res.status).toBe(200);`,
      `});`,
    ].join('\n');
    expect(
      auditTestFile({ relPath: 'tests/w.test.ts', content: strong, addedLines: allLines(strong), removedLines: [] }),
    ).toEqual([]);
  });

  it('flags COMMENTED_OUT_ASSERTION on newly added comment lines', () => {
    const code = [
      `it('silenced check', () => {`,
      `  const total = calc(100);`,
      `  // expect(total).toBe(90);`,
      `  expect(total).toBeGreaterThan(0);`,
      `});`,
    ].join('\n');
    const findings = auditTestFile({
      relPath: 'tests/c.test.ts',
      content: code,
      addedLines: allLines(code),
      removedLines: [],
    });
    expect(findings.some((f) => f.ruleId === 'COMMENTED_OUT_ASSERTION' && f.tier === 'CRITICAL')).toBe(true);
  });

  it('flags SWALLOWED_ERROR_IN_TEST on empty or console-only catch blocks, not catch blocks with assertions', () => {
    const bad = [
      `it('swallows failure', () => {`,
      `  try { risky(); } catch (e) { console.log(e); }`,
      `  expect(1).toBe(1 + 0);`,
      `});`,
    ].join('\n');
    const badFindings = auditTestFile({
      relPath: 'tests/s.test.ts',
      content: bad,
      addedLines: allLines(bad),
      removedLines: [],
    });
    expect(badFindings.some((f) => f.ruleId === 'SWALLOWED_ERROR_IN_TEST' && f.tier === 'CRITICAL')).toBe(true);

    const good = [
      `it('asserts caught error', () => {`,
      `  try { risky(); } catch (e: any) { expect(e.message).toBe('boom'); }`,
      `});`,
    ].join('\n');
    expect(
      auditTestFile({ relPath: 'tests/s.test.ts', content: good, addedLines: allLines(good), removedLines: [] }),
    ).toEqual([]);
  });

  it('flags MOCK_ONLY_ASSERTION as HIGH unless paired with value/state assertions', () => {
    const mockOnly = [
      `it('only checks mock', () => {`,
      `  run(spy);`,
      `  expect(spy).toHaveBeenCalledTimes(1);`,
      `  expect(spy).toHaveBeenCalledWith('x');`,
      `});`,
    ].join('\n');
    const mockFindings = auditTestFile({
      relPath: 'tests/m.test.ts',
      content: mockOnly,
      addedLines: allLines(mockOnly),
      removedLines: [],
    });
    expect(mockFindings.some((f) => f.ruleId === 'MOCK_ONLY_ASSERTION' && f.tier === 'HIGH')).toBe(true);

    const mixed = [
      `it('checks mock and result', () => {`,
      `  const out = run(spy);`,
      `  expect(spy).toHaveBeenCalledTimes(1);`,
      `  expect(out.status).toBe('ok');`,
      `});`,
    ].join('\n');
    expect(
      auditTestFile({ relPath: 'tests/m.test.ts', content: mixed, addedLines: allLines(mixed), removedLines: [] }),
    ).toEqual([]);
  });

  it('does not mistake verify*/check* functions imported from production modules for custom assertion helpers', () => {
    const code = [
      `import { verifyWebhookToken } from '../src/auth.js';`,
      `it('calls verifyWebhookToken with only weak assertion', () => {`,
      `  const res = verifyWebhookToken('a', 'a');`,
      `  expect(res).toBeDefined();`,
      `});`,
    ].join('\n');
    const findings = auditTestFile({
      relPath: 'tests/auth.test.ts',
      content: code,
      addedLines: allLines(code),
      removedLines: [],
    });
    expect(findings.some((f) => f.ruleId === 'WEAK_ASSERTION_ONLY')).toBe(true);
  });

  it('recognizes Supertest fluent .expect(200) and Playwright web-first assertions without false positives', () => {
    const code = [
      `it('supertest status and playwright locator', async () => {`,
      `  await request(app).get('/health').expect(200);`,
      `  await expect(page).toHaveURL('/dashboard');`,
      `  await expect(page.getByText('Welcome')).toBeVisible();`,
      `});`,
    ].join('\n');
    expect(
      auditTestFile({
        relPath: 'tests/api.e2e.ts',
        content: code,
        addedLines: allLines(code),
        removedLines: [],
      }),
    ).toEqual([]);
  });

  it('filters files matching .mutaprobeignore (including leading-slash rules) and --ignore patterns in sliceGitDiff', async () => {
    const dir = makeTempRepo();
    try {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.mutaprobeignore'), '# ignore CLI entry\n/src/cli.ts\nscripts/**\n');
      fs.writeFileSync(path.join(dir, 'src/cli.ts'), 'export const cli = () => true;\n');
      fs.writeFileSync(path.join(dir, 'scripts/gen.ts'), 'export const gen = () => true;\n');
      fs.writeFileSync(path.join(dir, 'src/core.ts'), 'export const core = (x: number) => x > 0;\n');
      fs.writeFileSync(path.join(dir, 'src/extra.ts'), 'export const extra = (x: number) => x > 0;\n');

      const sliced = await sliceGitDiff({
        cwd: dir,
        mode: 'working',
        ignore: ['src/extra.ts'],
      });
      expect(sliced.sourceFiles.map((f) => f.relPath)).toEqual(['src/core.ts']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('catches Bun mock.module and .e2e.ts self-mocking in SELF_MOCKING_TARGET', () => {
    const code = [
      `import { mock, it, expect } from 'bun:test';`,
      `import { login } from '../src/auth.ts';`,
      `mock.module('../src/auth.ts', () => ({ login: () => true }));`,
      `it('logs in', () => { expect(login()).toBe(true); });`,
    ].join('\n');
    const findings = auditTestFile({
      relPath: 'tests/auth.e2e.ts',
      content: code,
      addedLines: allLines(code),
      removedLines: [],
    });
    expect(findings.some((f) => f.ruleId === 'SELF_MOCKING_TARGET' && f.tier === 'CRITICAL')).toBe(true);
  });
});
