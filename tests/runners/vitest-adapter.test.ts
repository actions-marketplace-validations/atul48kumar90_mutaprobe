import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { planMutantsForFile } from '../../src/core/mutant-planner.js';
import { buildSchemataPlan } from '../../src/core/schemata-emitter.js';
import { VitestAdapter } from '../../src/runners/vitest-adapter.js';

const FIXTURE_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../fixtures/vitest-app',
);

function allLines(code: string): Set<number> {
  return new Set(Array.from({ length: code.split(/\r?\n/).length }, (_, i) => i + 1));
}

describe('VitestAdapter (1-boot warm Mutant Schemata)', () => {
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

    const allMutants = [...pricingMutants, ...authMutants];
    const plan = await buildSchemataPlan(allMutants);

    const adapter = new VitestAdapter();
    try {
      const baseline = await adapter.runBaseline(plan, { cwd: FIXTURE_DIR });
      expect(baseline.ok).toBe(true);
      expect(baseline.hitMap.size).toBeGreaterThan(0);

      // formatCurrency in pricing.ts is never called by any test -> NO_COVERAGE
      const uncoveredMutant = pricingMutants.find((m) => m.line >= 14)!;
      expect(baseline.hitMap.get(uncoveredMutant.id) ?? []).toHaveLength(0);

      // pricing.ts boundary `price >= 100` IS strongly tested -> KILLED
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

      // auth.ts `if (!user.isAdmin)` forced FALSE is untested by the hollow admin-only test -> SURVIVED!
      const authGuardFalse = authMutants.find((m) => m.operatorId === 'GUARD_FORCE_FALSE')!;
      const guardOutcome = await adapter.runMutant(
        authGuardFalse,
        baseline.hitMap.get(authGuardFalse.id) ?? [],
        { cwd: FIXTURE_DIR },
      );
      expect(guardOutcome.status).toBe('SURVIVED');

      // Disk files untouched
      expect(fs.readFileSync(pricingPath, 'utf8')).toBe(pricingBefore);
      expect(fs.readFileSync(authPath, 'utf8')).toBe(authBefore);
    } finally {
      await adapter.dispose();
    }
  });
});
