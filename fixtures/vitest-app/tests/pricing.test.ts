import { describe, it, expect } from 'vitest';
import { applyDiscount } from '../src/pricing.js';

describe('applyDiscount', () => {
  it('throws on negative price', () => {
    expect(() => applyDiscount(-1, 10)).toThrow('Price cannot be negative');
  });

  it('applies discount at the 100 boundary and ignores out-of-range percentages', () => {
    expect(applyDiscount(100, 10)).toBe(90);
    expect(applyDiscount(99, 10)).toBe(99);
    expect(applyDiscount(200, 0)).toBe(200);
    expect(applyDiscount(200, 50)).toBe(100);
    expect(applyDiscount(200, 51)).toBe(200);
  });
});
