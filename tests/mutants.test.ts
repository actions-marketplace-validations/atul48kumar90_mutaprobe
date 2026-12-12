import { describe, it, expect } from 'vitest';
import ts from 'typescript';
import { emitSchemataForFile, planMutantsForFile, selectMutantBudget } from '../src/mutants.js';

function allLines(code: string): Set<number> {
  return new Set(Array.from({ length: code.split(/\r?\n/).length }, (_, i) => i + 1));
}

function evalTranspiledModule(tsCode: string): Record<string, any> {
  const js = ts.transpileModule(tsCode, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports: Record<string, any> = {};
  new Function('exports', js)(exports);
  return exports;
}

describe('mutant-planner & schemata-emitter', () => {
  it('plans all 8 high-signal operators with exact tiers and spans', () => {
    const code = [
      `export async function processOrder(user: { isAdmin: boolean }, price: number, repo: any, fallback: number) {`,
      `  if (!user.isAdmin) {`,
      `    throw new Error('denied');`,
      `  }`,
      `  if (price > 1000) {`,
      `    repo.audit(price);`,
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
    for (const op of [
      'GUARD_FORCE_TRUE',
      'GUARD_FORCE_FALSE',
      'THROW_DROP',
      'EARLY_RETURN_DROP',
      'AWAIT_DROP',
      'CATCH_SWALLOW',
      'BOUNDARY_SHIFT',
      'EQUALITY_FLIP',
      'LOGICAL_OR_RETURN_FLIP',
    ] as const) {
      expect(ops.has(op)).toBe(true);
    }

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

    expect(
      planMutantsForFile({
        absPath: '/repo/src/noisy.ts',
        relPath: 'src/noisy.ts',
        content: code,
        addedLines: allLines(code),
      }),
    ).toEqual([]);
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

    expect(all.find((m) => m.line === 1)?.isTopLevel).toBe(true);
    const capped = selectMutantBudget(all, 2);
    expect(capped).toHaveLength(2);
    expect(capped.every((m) => m.tier === 'CRITICAL')).toBe(true);
    expect(capped.map((m) => m.id)).toEqual([1, 2]);
  });

  it('emits valid TS for nested mutants and switches behavior cleanly via __MP_M__', () => {
    const code = [
      `export function checkDiscount(price: number, isVip: boolean): number {`,
      `  if (price < 0) {`,
      `    throw new Error('negative');`,
      `  }`,
      `  if (price >= 100 && isVip === true) {`,
      `    return price * 0.8;`,
      `  }`,
      `  return price;`,
      `}`,
    ].join('\n');

    const mutants = planMutantsForFile({
      absPath: '/repo/src/pricing.ts',
      relPath: 'src/pricing.ts',
      content: code,
      addedLines: allLines(code),
    });

    const emitted = emitSchemataForFile('/repo/src/pricing.ts', 'src/pricing.ts', code, mutants);
    expect(emitted.mutantIds).toHaveLength(mutants.length);
    expect(emitted.map).toContain('"mappings"');

    const mod = evalTranspiledModule(emitted.code);
    const hits = new Set<number>();
    (globalThis as any).__MP_M__ = 0;
    (globalThis as any).__MP_HIT__ = (id: number) => hits.add(id);

    expect(mod.checkDiscount(100, true)).toBe(80);
    expect(mod.checkDiscount(100, false)).toBe(100);
    expect(() => mod.checkDiscount(-1, false)).toThrow('negative');
    expect(hits.size).toBe(mutants.length);

    const throwDrop = mutants.find((m) => m.operatorId === 'THROW_DROP')!;
    const mutantHits = new Set<number>();
    (globalThis as any).__MP_M__ = throwDrop.id;
    (globalThis as any).__MP_HIT__ = (id: number) => mutantHits.add(id);
    expect(mod.checkDiscount(-1, false)).toBe(-1);
    expect(mutantHits.size).toBe(0);

    const boundary = mutants.find(
      (m) => m.operatorId === 'BOUNDARY_SHIFT' && m.originalText === 'price >= 100',
    )!;
    (globalThis as any).__MP_M__ = boundary.id;
    expect(mod.checkDiscount(100, true)).toBe(100);

    delete (globalThis as any).__MP_M__;
    delete (globalThis as any).__MP_HIT__;
  });

  it('emits valid plain JS without TypeScript type annotations for .js files', () => {
    const code = `export function isAdult(age) {\n  return age >= 18;\n}\n`;
    const mutants = planMutantsForFile({
      absPath: '/repo/src/age.js',
      relPath: 'src/age.js',
      content: code,
      addedLines: allLines(code),
    });
    const emitted = emitSchemataForFile('/repo/src/age.js', 'src/age.js', code, mutants);
    expect(emitted.code).not.toContain('as any');
    expect(emitted.code).not.toContain(': number');
  });

  it('deduplicates equivalent mutant pairs on single-exit guards, single-throw catches, and if (!x)', () => {
    const code = [
      `export function f(ok: boolean, x: number) {`,
      `  if (!ok) return 0;`,
      `  if (x < 0) { throw new Error('neg'); }`,
      `  try { return x; } catch (e) { throw new Error('wrap'); }`,
      `}`,
      `export const inv = (flag: boolean) => !flag;`,
    ].join('\n');

    const mutants = planMutantsForFile({
      absPath: '/repo/src/dedup.ts',
      relPath: 'src/dedup.ts',
      content: code,
      addedLines: allLines(code),
    });

    // No redundant GUARD_FORCE_FALSE on single-statement early return/throw
    expect(mutants.filter((m) => m.operatorId === 'GUARD_FORCE_FALSE')).toHaveLength(0);
    // No redundant CATCH_SWALLOW when catch only throws
    expect(mutants.filter((m) => m.operatorId === 'CATCH_SWALLOW')).toHaveLength(0);
    // No redundant `!ok -> ok` inside `if (!ok)`, but `!flag` outside `if` IS kept
    const negFlips = mutants.filter((m) => m.operatorId === 'LOGICAL_OR_RETURN_FLIP');
    expect(negFlips.map((m) => m.originalText)).toEqual(['!flag']);
  });

  it('breaks synchronous infinite loops in milliseconds via __MP_HIT_LIMIT__', () => {
    const code = [
      `export function countdown(n: number): number {`,
      `  let i = n;`,
      `  while (i > 0) {`,
      `    if (i > 0) { i -= 1; }`,
      `  }`,
      `  return i;`,
      `}`,
    ].join('\n');

    const mutants = planMutantsForFile({
      absPath: '/repo/src/loop.ts',
      relPath: 'src/loop.ts',
      content: code,
      addedLines: allLines(code),
    });
    const guardFalse = mutants.find((m) => m.operatorId === 'GUARD_FORCE_FALSE')!;
    const emitted = emitSchemataForFile('/repo/src/loop.ts', 'src/loop.ts', code, mutants);
    const mod = evalTranspiledModule(emitted.code);

    (globalThis as any).__MP_M__ = guardFalse.id;
    (globalThis as any).__MP_LIM__ = 500;
    (globalThis as any).__MP_C__ = 0;

    expect(() => mod.countdown(5)).toThrow('__MP_HIT_LIMIT__');

    delete (globalThis as any).__MP_M__;
    delete (globalThis as any).__MP_LIM__;
    delete (globalThis as any).__MP_C__;
  });

  it('filters equivalent fast-paths, downgrades env/annotated fast-path guards, respects mutaprobe-ignore, and keeps real auth guards CRITICAL', () => {
    const code = [
      `export function cmp(a: number, b: number) {`,
      `  if (a === b) return 0;`,
      `  return a < b ? -1 : 1;`,
      `}`,
      `export function memo(cache: Map<string, number>, key: string) {`,
      `  if (cache.has(key)) return cache.get(key);`,
      `  return key.length;`,
      `}`,
      `export function envCheck() {`,
      `  if (typeof process !== 'undefined' && process.versions.pnp) {`,
      `    return 'pnp';`,
      `  }`,
      `  return 'node';`,
      `}`,
      `export function parse(v: string) {`,
      `  // fast-path for simple quoted strings`,
      `  if (v[0] === '"') return v.slice(1, -1);`,
      `  // mutaprobe-ignore-next-line intentional fallback`,
      `  if (v.length <= 9) return v;`,
      `  return JSON.parse(v);`,
      `}`,
      `export function guardAuth(user: { isAdmin: boolean }) {`,
      `  if (!user.isAdmin) throw new Error('Forbidden');`,
      `}`,
    ].join('\n');

    const mutants = planMutantsForFile({
      absPath: '/repo/src/equiv.ts',
      relPath: 'src/equiv.ts',
      content: code,
      addedLines: allLines(code),
    });

    // 1. Comparator `if (a === b) return 0` skips EARLY_RETURN_DROP
    expect(mutants.filter((m) => m.line === 2 && m.operatorId === 'EARLY_RETURN_DROP')).toHaveLength(0);

    // 2. Cache lookup `if (cache.has(key)) return cache.get(key)` skips EARLY_RETURN_DROP
    expect(mutants.filter((m) => m.line === 6 && m.operatorId === 'EARLY_RETURN_DROP')).toHaveLength(0);

    // 3. Env feature guard downgraded from CRITICAL -> HIGH
    const envGuards = mutants.filter((m) => m.line === 10 || m.line === 11);
    expect(envGuards.length).toBeGreaterThan(0);
    expect(envGuards.every((m) => m.tier === 'HIGH')).toBe(true);

    // 4. `// fast-path` annotated shortcut downgraded from CRITICAL -> HIGH
    const fastPathMutants = mutants.filter((m) => m.line === 17);
    expect(fastPathMutants.length).toBeGreaterThan(0);
    expect(fastPathMutants.every((m) => m.tier === 'HIGH')).toBe(true);

    // 5. `// mutaprobe-ignore-next-line` skips line 19 completely
    expect(mutants.filter((m) => m.line === 19)).toHaveLength(0);

    // 5b. `// mutaprobe-ignore-next-line` above a multi-line `if (...) { return ...; }` also skips its early return
    const multiLineIgnored = [
      `export function dryRun(id: string) {`,
      `  // mutaprobe-ignore-next-line`,
      `  if (id === 'dry-run') {`,
      `    return null;`,
      `  }`,
      `  return id;`,
      `}`,
    ].join('\n');
    expect(
      planMutantsForFile({
        absPath: '/repo/src/dry.ts',
        relPath: 'src/dry.ts',
        content: multiLineIgnored,
        addedLines: allLines(multiLineIgnored),
      }),
    ).toEqual([]);

    // 6. Real auth guard MUST remain CRITICAL!
    const authMutants = mutants.filter((m) => m.line === 23);
    expect(authMutants.length).toBeGreaterThan(0);
    expect(authMutants.every((m) => m.tier === 'CRITICAL')).toBe(true);
  });

  it('preserves baseline behavior on braceless if-else throw without dangling-else capture', () => {
    const code = [
      `export function check(bad: boolean): string {`,
      `  if (bad)`,
      `    throw new Error('bad');`,
      `  else`,
      `    return 'good';`,
      `}`,
    ].join('\n');

    const mutants = planMutantsForFile({
      absPath: '/repo/src/dangling.ts',
      relPath: 'src/dangling.ts',
      content: code,
      addedLines: allLines(code),
    });
    const emitted = emitSchemataForFile('/repo/src/dangling.ts', 'src/dangling.ts', code, mutants);
    const mod = evalTranspiledModule(emitted.code);

    (globalThis as any).__MP_M__ = 0;
    expect(mod.check(false)).toBe('good');
    expect(() => mod.check(true)).toThrow('bad');
    delete (globalThis as any).__MP_M__;
  });
});
