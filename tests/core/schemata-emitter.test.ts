import { describe, it, expect } from 'vitest';
import ts from 'typescript';
import { planMutantsForFile } from '../../src/core/mutant-planner.js';
import { emitSchemataForFile } from '../../src/core/schemata-emitter.js';

function allLines(code: string): Set<number> {
  return new Set(Array.from({ length: code.split(/\r?\n/).length }, (_, i) => i + 1));
}

function evalTranspiledModule(tsCode: string): Record<string, any> {
  const js = ts.transpileModule(tsCode, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  const exports: Record<string, any> = {};
  const fn = new Function('exports', js);
  fn(exports);
  return exports;
}

describe('schemata-emitter', () => {
  it('emits valid TS for nested expression and statement mutants and switches behavior by __MP_M__', () => {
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

    // Baseline (__MP_M__ = 0): original behavior + hit tracking
    const hits = new Set<number>();
    (globalThis as any).__MP_M__ = 0;
    (globalThis as any).__MP_HIT__ = (id: number) => hits.add(id);

    expect(mod.checkDiscount(100, true)).toBe(80);
    expect(mod.checkDiscount(100, false)).toBe(100);
    expect(() => mod.checkDiscount(-1, false)).toThrow('negative');
    expect(hits.size).toBe(mutants.length);

    // Activate THROW_DROP mutant: negative price should no longer throw
    const throwDrop = mutants.find((m) => m.operatorId === 'THROW_DROP')!;
    const mutantHits = new Set<number>();
    (globalThis as any).__MP_M__ = throwDrop.id;
    (globalThis as any).__MP_HIT__ = (id: number) => mutantHits.add(id);
    expect(mod.checkDiscount(-1, false)).toBe(-1);
    expect(mutantHits.size).toBe(0); // zero hit overhead when __MP_M__ !== 0

    // Activate BOUNDARY_SHIFT on `price >= 100` -> `price > 100`: 100 should no longer get discount
    const boundary = mutants.find(
      (m) => m.operatorId === 'BOUNDARY_SHIFT' && m.originalText === 'price >= 100',
    )!;
    (globalThis as any).__MP_M__ = boundary.id;
    expect(mod.checkDiscount(100, true)).toBe(100);

    // Cleanup globals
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
    expect(emitted.code).not.toContain(':number');
  });
});
