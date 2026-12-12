import { afterEach, beforeEach, inject } from 'vitest';

const g = globalThis as Record<string, any>;

function readProvided<T>(key: string, fallback: T): T {
  try {
    const val = inject(key as never) as T | undefined;
    return val !== undefined ? val : fallback;
  } catch {
    return fallback;
  }
}

g.__MP_M__ = readProvided<number>('mutaprobeActiveMutant', 0);
g.__MP_LIM__ = readProvided<number>('mutaprobeHitLimit', 0);
g.__MP_C__ = 0;
g.__MP_BC__ = 0;

let currentHits = new Set<number>();

g.__MP_HIT__ = (id: number) => {
  currentHits.add(id);
};

beforeEach(() => {
  g.__MP_M__ = readProvided<number>('mutaprobeActiveMutant', 0);
  g.__MP_LIM__ = readProvided<number>('mutaprobeHitLimit', 0);
  g.__MP_C__ = 0;
  g.__MP_BC__ = 0;
  currentHits = new Set<number>();
});

afterEach((ctx) => {
  if (g.__MP_M__ === 0 && currentHits.size > 0) {
    const meta = ctx.task.meta as Record<string, unknown>;
    meta.mutaprobeHits = [...currentHits];
    meta.mutaprobeHitCount = g.__MP_BC__ || 0;
  }
});
