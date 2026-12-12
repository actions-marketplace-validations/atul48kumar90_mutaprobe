import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildSchemataPlan,
  EXIT_CODES,
  formatReport,
  planMutantsForFile,
  runCheck,
  VitestAdapter,
  type RunnerAdapter,
} from '../src/index.js';

const FIXTURE_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../fixtures/vitest-app',
);

function allLines(code: string): Set<number> {
  return new Set(Array.from({ length: code.split(/\r?\n/).length }, (_, i) => i + 1));
}

describe('VitestAdapter & orchestrator', () => {
  it('captures per-test hit map, detects NO_COVERAGE, kills strong mutants, and flags hollow-test survivors without touching disk', async () => {
    const pricingPath = path.join(FIXTURE_DIR, 'src/pricing.ts');
    const authPath = path.join(FIXTURE_DIR, 'src/auth.ts');
    const pricingBefore = fs.readFileSync(pricingPath, 'utf8');
    const authBefore = fs.readFileSync(authPath, 'utf8');

    const pricingMutants = planMutantsForFile({
      absPath: pricingPath,
      relPath: 'src/pricing.ts',
      content: pricingBefore,
      addedLines: allLines(pricingBefore),
    });
    const authMutants = planMutantsForFile({
      absPath: authPath,
      relPath: 'src/auth.ts',
      content: authBefore,
      addedLines: allLines(authBefore),
    }).map((m, idx) => ({ ...m, id: pricingMutants.length + idx + 1 }));

    const plan = await buildSchemataPlan([...pricingMutants, ...authMutants]);
    const adapter = new VitestAdapter();
    try {
      const baseline = await adapter.runBaseline(plan, { cwd: FIXTURE_DIR });
      expect(baseline.ok).toBe(true);
      expect(baseline.hitMap.size).toBeGreaterThan(0);

      const uncoveredMutant = pricingMutants.find((m) => m.line >= 14)!;
      expect(baseline.hitMap.get(uncoveredMutant.id) ?? []).toHaveLength(0);

      const pricingBoundary = pricingMutants.find(
        (m) => m.operatorId === 'BOUNDARY_SHIFT' && m.originalText === 'price >= 100',
      )!;
      const boundaryOutcome = await adapter.runMutant(
        pricingBoundary,
        baseline.hitMap.get(pricingBoundary.id) ?? [],
        { cwd: FIXTURE_DIR },
      );
      expect(boundaryOutcome.status).toBe('KILLED');
      expect(boundaryOutcome.killedBy?.name).toContain('applyDiscount');

      const authGuardFalse = authMutants.find((m) => m.operatorId === 'GUARD_FORCE_FALSE')!;
      const guardOutcome = await adapter.runMutant(
        authGuardFalse,
        baseline.hitMap.get(authGuardFalse.id) ?? [],
        { cwd: FIXTURE_DIR },
      );
      expect(guardOutcome.status).toBe('SURVIVED');

      expect(fs.readFileSync(pricingPath, 'utf8')).toBe(pricingBefore);
      expect(fs.readFileSync(authPath, 'utf8')).toBe(authBefore);
    } finally {
      await adapter.dispose();
    }
  });

  it('runs end-to-end check on fixture files and formats markdown + hook reports', async () => {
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

  it('respects non-strict vs strict tiering', async () => {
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
