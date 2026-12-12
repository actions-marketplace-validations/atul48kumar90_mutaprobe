import { describe, it, expect } from 'vitest';
import { auditTestFile } from '../../src/core/theater-auditor.js';

function allLines(code: string): Set<number> {
  const count = code.split(/\r?\n/).length;
  return new Set(Array.from({ length: count }, (_, i) => i + 1));
}

describe('theater-auditor', () => {
  it('flags SELF_MOCKING_TARGET when test mocks its own subject module, not dependencies', () => {
    const bad = [
      `import { vi, it, expect } from 'vitest';`,
      `import { login } from './auth.js';`,
      `vi.mock('./auth.js', () => ({ login: vi.fn(() => true) }));`,
      `it('logs in', () => { expect(login()).toBe(true); });`,
    ].join('\n');

    const badFindings = auditTestFile({
      relPath: 'tests/auth.test.ts',
      content: bad,
      addedLines: allLines(bad),
      removedLines: [],
    });
    expect(badFindings.some((f) => f.ruleId === 'SELF_MOCKING_TARGET' && f.tier === 'CRITICAL')).toBe(true);

    const good = [
      `import { vi, it, expect } from 'vitest';`,
      `import { login } from './auth.js';`,
      `vi.mock('./logger.js', () => ({ log: vi.fn() }));`,
      `it('logs in', () => { expect(login('a', 'b')).toEqual({ ok: true }); });`,
    ].join('\n');

    const goodFindings = auditTestFile({
      relPath: 'tests/auth.test.ts',
      content: good,
      addedLines: allLines(good),
      removedLines: [],
    });
    expect(goodFindings).toEqual([]);
  });

  it('flags ZERO_ASSERTION_TEST but respects custom assert/verify helpers', () => {
    const bad = `it('runs without checking anything', () => { const x = 1 + 1; console.log(x); });`;
    const badFindings = auditTestFile({
      relPath: 'tests/math.test.ts',
      content: bad,
      addedLines: allLines(bad),
      removedLines: [],
    });
    expect(badFindings.some((f) => f.ruleId === 'ZERO_ASSERTION_TEST' && f.tier === 'CRITICAL')).toBe(true);

    const good = `it('uses helper', () => { assertValidOrder({ id: 1 }); });`;
    const goodFindings = auditTestFile({
      relPath: 'tests/order.test.ts',
      content: good,
      addedLines: allLines(good),
      removedLines: [],
    });
    expect(goodFindings).toEqual([]);
  });

  it('flags ASSERTION_REMOVED_IN_DIFF when net assertions drop', () => {
    const content = `it('pricing', () => {\n  expect(calc(100)).toBe(90);\n});`;
    const findings = auditTestFile({
      relPath: 'tests/pricing.test.ts',
      content,
      addedLines: new Set([2]),
      removedLines: [
        '  expect(calc(100)).toBe(90);',
        '  expect(calc(50)).toBe(50);',
      ],
    });
    expect(findings.some((f) => f.ruleId === 'ASSERTION_REMOVED_IN_DIFF' && f.tier === 'CRITICAL')).toBe(true);
  });

  it('flags TEST_SKIPPED_OR_FOCUSED on changed lines', () => {
    const code = [
      `it.skip('broken test', () => { expect(1).toBe(2); });`,
      `test.only('focused', () => { expect(2).toBe(2); });`,
      `xit('legacy skip', () => {});`,
    ].join('\n');
    const findings = auditTestFile({
      relPath: 'tests/a.test.ts',
      content: code,
      addedLines: allLines(code),
      removedLines: [],
    });
    const skipped = findings.filter((f) => f.ruleId === 'TEST_SKIPPED_OR_FOCUSED');
    expect(skipped).toHaveLength(3);
  });

  it('flags TAUTOLOGY_ASSERTION without false-flagging normal expectations', () => {
    const code = [
      `it('tautologies', () => {`,
      `  expect(true).toBe(true);`,
      `  expect(result).toEqual(result);`,
      `  expect(result).toBe(expected);`,
      `});`,
    ].join('\n');
    const findings = auditTestFile({
      relPath: 'tests/t.test.ts',
      content: code,
      addedLines: allLines(code),
      removedLines: [],
    });
    const tauts = findings.filter((f) => f.ruleId === 'TAUTOLOGY_ASSERTION');
    expect(tauts).toHaveLength(2);
  });

  it('flags WEAK_ASSERTION_ONLY as HIGH when a test only checks existence/not.toThrow', () => {
    const weak = [
      `it('hollow check', () => {`,
      `  const res = run();`,
      `  expect(res).toBeDefined();`,
      `  expect(() => run()).not.toThrow();`,
      `});`,
    ].join('\n');
    const weakFindings = auditTestFile({
      relPath: 'tests/w.test.ts',
      content: weak,
      addedLines: allLines(weak),
      removedLines: [],
    });
    expect(weakFindings.some((f) => f.ruleId === 'WEAK_ASSERTION_ONLY' && f.tier === 'HIGH')).toBe(true);

    const strong = [
      `it('real check', () => {`,
      `  const res = run();`,
      `  expect(res).toBeDefined();`,
      `  expect(res.status).toBe(200);`,
      `});`,
    ].join('\n');
    const strongFindings = auditTestFile({
      relPath: 'tests/w.test.ts',
      content: strong,
      addedLines: allLines(strong),
      removedLines: [],
    });
    expect(strongFindings).toEqual([]);
  });
});
