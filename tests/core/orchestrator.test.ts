import { describe, it, expect } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCheck, formatReport, EXIT_CODES } from '../../src/index.js';
import type { RunnerAdapter } from '../../src/runners/adapter.js';

const FIXTURE_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../fixtures/vitest-app',
);

describe('orchestrator & reporter', () => {
  it('runs end-to-end check on fixture files and blocks on CRITICAL surviving auth guard', async () => {
    const report = await runCheck({
      cwd: FIXTURE_DIR,
      mode: 'files',
      files: ['src/auth.ts', 'tests/auth.test.ts'],
    });

    expect(report.verdict).toBe('FAIL');
    expect(report.exitCode).toBe(EXIT_CODES.FAIL);
    expect(report.theaterFindings.some((f) => f.ruleId === 'WEAK_ASSERTION_ONLY')).toBe(true);
    expect(report.outcomes.some((o) => o.status === 'SURVIVED' && o.mutant.tier === 'CRITICAL')).toBe(true);
    expect(report.truthScore).toBeLessThan(100);

    const md = formatReport(report, 'markdown');
    expect(md).toContain('<!-- mutaprobe-report -->');
    expect(md).toContain('Test Truth Score');
    expect(md).toContain('`!user.isAdmin` → `false`');

    const hookText = formatReport(report, 'hook');
    expect(hookText.split('\n').length).toBeLessThanOrEqual(24);
  });

  it('returns PASS on strongly tested pricing.ts lines when non-strict, and respects strict mode', async () => {
    const fakeAdapter: RunnerAdapter = {
      name: 'vitest',
      detect: async () => true,
      runBaseline: async (plan) => ({
        ok: true,
        durationMs: 10,
        hitMap: new Map(plan.mutants.map((m) => [m.id, [{ file: 't.ts', name: 't' }]])),
        testDurationsMs: new Map(),
      }),
      runMutant: async (mutant, coveringTests) => ({
        mutant,
        status: mutant.tier === 'CRITICAL' ? 'KILLED' : 'SURVIVED',
        coveringTests,
        durationMs: 5,
      }),
      dispose: async () => {},
    };

    const nonStrict = await runCheck(
      { cwd: FIXTURE_DIR, mode: 'files', files: ['src/pricing.ts'], strict: false },
      () => fakeAdapter,
    );
    expect(nonStrict.verdict).toBe('PASS');
    expect(nonStrict.exitCode).toBe(EXIT_CODES.PASS);

    const strict = await runCheck(
      { cwd: FIXTURE_DIR, mode: 'files', files: ['src/pricing.ts'], strict: true },
      () => fakeAdapter,
    );
    expect(strict.verdict).toBe('FAIL');
    expect(strict.exitCode).toBe(EXIT_CODES.FAIL);
  });
});
