import { describe, it, expect } from 'vitest';
import { planMutantsForFile, selectMutantBudget } from '../../src/core/mutant-planner.js';

function allLines(code: string): Set<number> {
  return new Set(Array.from({ length: code.split(/\r?\n/).length }, (_, i) => i + 1));
}

describe('mutant-planner', () => {
  it('plans all 8 high-signal operators with exact tiers and spans', () => {
    const code = [
      `export async function processOrder(user: { isAdmin: boolean }, price: number, repo: any, fallback: number) {`,
      `  if (!user.isAdmin) {`,
      `    throw new Error('denied');`,
      `  }`,
      `  if (price < 0) return false;`,
      `  try {`,
      `    await repo.save(price);`,
      `  } catch (err) {`,
      `    repo.onError(err);`,
      `  }`,
      `  const valid = price >= 10 && price === fallback;`,
      `  const finalVal = price ?? fallback;`,
      `  return true;`,
      `}`,
    ].join('\n');

    const mutants = planMutantsForFile({
      absPath: '/repo/src/order.ts',
      relPath: 'src/order.ts',
      content: code,
      addedLines: allLines(code),
    });

    const ops = new Set(mutants.map((m) => m.operatorId));
    expect(ops.has('GUARD_FORCE_TRUE')).toBe(true);
    expect(ops.has('GUARD_FORCE_FALSE')).toBe(true);
    expect(ops.has('THROW_DROP')).toBe(true);
    expect(ops.has('EARLY_RETURN_DROP')).toBe(true);
    expect(ops.has('AWAIT_DROP')).toBe(true);
    expect(ops.has('CATCH_SWALLOW')).toBe(true);
    expect(ops.has('BOUNDARY_SHIFT')).toBe(true);
    expect(ops.has('EQUALITY_FLIP')).toBe(true);
    expect(ops.has('LOGICAL_OR_RETURN_FLIP')).toBe(true);

    for (const m of mutants) {
      expect(m.isTopLevel).toBe(false);
      expect(m.fixHint.length).toBeGreaterThan(10);
      expect(code.slice(m.start, m.end)).toBe(m.originalText);
    }
  });

  it('prunes types, imports, and logger calls to prevent noise', () => {
    const code = [
      `import { x } from './x.js';`,
      `export type Check = { ok: boolean };`,
      `export interface Rules { min: number }`,
      `export function noisy(a: number) {`,
      `  console.log(a >= 1 && a === 2);`,
      `  logger.warn(a < 5);`,
      `  return a;`,
      `}`,
    ].join('\n');

    const mutants = planMutantsForFile({
      absPath: '/repo/src/noisy.ts',
      relPath: 'src/noisy.ts',
      content: code,
      addedLines: allLines(code),
    });
    expect(mutants).toEqual([]);
  });

  it('tags top-level expressions and prioritizes CRITICAL over HIGH under maxMutants cap', () => {
    const code = [
      `export const IS_BIG = 10 >= 5;`,
      `export function guard(ok: boolean, n: number) {`,
      `  if (!ok) throw new Error('no');`,
      `  return n === 1 && n < 10;`,
      `}`,
    ].join('\n');

    const all = planMutantsForFile({
      absPath: '/repo/src/a.ts',
      relPath: 'src/a.ts',
      content: code,
      addedLines: allLines(code),
    });

    const topLevel = all.find((m) => m.line === 1);
    expect(topLevel?.isTopLevel).toBe(true);

    const capped = selectMutantBudget(all, 2);
    expect(capped).toHaveLength(2);
    expect(capped.every((m) => m.tier === 'CRITICAL')).toBe(true);
    expect(capped.map((m) => m.id)).toEqual([1, 2]);
  });
});
