import { afterEach, beforeEach, inject } from 'vitest';

const g = globalThis as Record<string, any>;

function readActiveMutant(): number {
  try {
    const val = inject('mutaprobeActiveMutant' as never) as number | undefined;
    return typeof val === 'number' ? val : 0;
  } catch {
    return 0;
  }
}

// Set at module load time so top-level module evaluations observe the active mutant ID
g.__MP_M__ = readActiveMutant();

let currentHits = new Set<number>();

g.__MP_HIT__ = (id: number) => {
  currentHits.add(id);
};

beforeEach(() => {
  g.__MP_M__ = readActiveMutant();
  currentHits = new Set<number>();
});

afterEach((ctx) => {
  if (g.__MP_M__ === 0 && currentHits.size > 0) {
    (ctx.task.meta as Record<string, unknown>).mutaprobeHits = [...currentHits];
  }
});
