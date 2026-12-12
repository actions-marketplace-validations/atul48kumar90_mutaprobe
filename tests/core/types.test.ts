import { describe, it, expect } from 'vitest';
import { computeTruthScore, EXIT_CODES } from '../../src/core/types.js';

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
    });
  });
});
