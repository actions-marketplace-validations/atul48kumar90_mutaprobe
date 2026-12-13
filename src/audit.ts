import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { isPythonFile, isSnapshotArtifact } from './diff.js';
import { controlFacts, type ControlFact } from './facts.js';
import { auditPythonTestFile } from './python.js';
import type { FileDiffSpan, TheaterFinding } from './types.js';

const SKIP_IDENTIFIERS = new Set(['xit', 'xtest', 'xdescribe', 'fit', 'ftest', 'fdescribe']);
const SKIP_PROPS = new Set(['skip', 'only', 'todo']);
const TEST_BLOCK_NAMES = new Set(['it', 'test']);
const TAUTOLOGY_MATCHERS = new Set(['toBe', 'toEqual', 'toStrictEqual', 'toMatchObject']);
const WEAK_MATCHERS = new Set([
  'toBeDefined',
  'toBeTruthy',
  'toBeFalsy',
  'toBeInstanceOf',
]);
const EXPECT_METHODS = new Set(['soft', 'element', 'poll']);
const CLEANUP_CALL_NAMES = new Set([
  'unlink',
  'unlinkSync',
  'rm',
  'rmSync',
  'rmdir',
  'rmdirSync',
  'remove',
  'removeSync',
  'deleteFile',
]);

function isCleanupOnlyTry(tryStmt: ts.TryStatement): boolean {
  const stmts = tryStmt.tryBlock.statements;
  if (stmts.length === 0) return false;
  return stmts.every((st) => {
    if (!ts.isExpressionStatement(st)) return false;
    let expr: ts.Expression = st.expression;
    if (ts.isAwaitExpression(expr)) expr = expr.expression;
    if (!ts.isCallExpression(expr)) return false;
    const name = ts.isIdentifier(expr.expression)
      ? expr.expression.text
      : ts.isPropertyAccessExpression(expr.expression)
        ? expr.expression.name.text
        : '';
    return CLEANUP_CALL_NAMES.has(name);
  });
}
const MOCK_ONLY_MATCHERS = new Set([
  'toHaveBeenCalled',
  'toHaveBeenCalledTimes',
  'toHaveBeenCalledWith',
  'toHaveBeenLastCalledWith',
  'toHaveBeenNthCalledWith',
  'toHaveReturned',
  'toHaveReturnedTimes',
]);
const SNAPSHOT_MATCHERS = new Set([
  'toMatchSnapshot',
  'toMatchInlineSnapshot',
  'toThrowErrorMatchingSnapshot',
  'toThrowErrorMatchingInlineSnapshot',
]);
const TRIVIAL_STUB_VALUES = new Set(['true', 'false', 'null', 'undefined', '0', '1', '-1', "''", '""', '``', '[]', '{}']);
const MOCK_STUB_METHODS = new Set([
  'mockReturnValue',
  'mockReturnValueOnce',
  'mockResolvedValue',
  'mockResolvedValueOnce',
]);
const STRONG_ASSERT_LINE_RE =
  /\.(toBe|toEqual|toStrictEqual|toMatchObject|toContain|toContainEqual|toHaveLength|toMatch|toBeGreaterThan|toBeGreaterThanOrEqual|toBeLessThan|toBeLessThanOrEqual|toBeCloseTo|toHaveProperty|toBeUndefined|toBeNull)\s*\(|\.(toThrow|toThrowError)\s*\(\s*[^)\s]|\bassert\.(strictEqual|deepStrictEqual|deepEqual|equal|match|throws|rejects)\s*\(/g;
const WEAK_ASSERT_LINE_RE =
  /\.(toBeDefined|toBeTruthy|toBeFalsy)\s*\(\s*\)|\.not\.toThrow\s*\(\s*\)|(?<!\.not)\.toThrow\s*\(\s*\)/g;
const HELPER_ASSERT_RE = /^(assert|expect|verify|check)/i;
const ASSERT_LINE_RE = /\b(expect\s*\(|assert\s*[.(]|expectTypeOf\s*\()/g;
const COMMENTED_ASSERT_RE = /^\s*(\/\/|\/\*)\s*(await\s+)?(expect\s*\(|assert\s*[.(])/;
const CONTEXT_ASSERT_METHODS = new Set([
  'is',
  'not',
  'true',
  'false',
  'truthy',
  'falsy',
  'deepEqual',
  'notDeepEqual',
  'equal',
  'notEqual',
  'strictEqual',
  'same',
  'notSame',
  'ok',
  'notOk',
  'throws',
  'throwsAsync',
  'notThrows',
  'notThrowsAsync',
  'regex',
  'notRegex',
  'like',
  'pass',
  'fail',
  'snapshot',
  'assert',
]);

function normalizeModuleStem(specifier: string): string {
  const base = path.posix.basename(specifier.replace(/\\/g, '/'));
  return base
    .replace(/\.(test|spec|e2e|integration)\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i, '')
    .replace(/\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i, '')
    .toLowerCase();
}

function getLine(sf: ts.SourceFile, pos: number): number {
  return sf.getLineAndCharacterOfPosition(pos).line + 1;
}

function rangeTouchesAddedLines(sf: ts.SourceFile, node: ts.Node, addedLines: Set<number>): boolean {
  const startLine = getLine(sf, node.getStart(sf));
  const endLine = getLine(sf, node.getEnd());
  for (let line = startLine; line <= endLine; line++) {
    if (addedLines.has(line)) return true;
  }
  return false;
}

function normalizeExprText(sf: ts.SourceFile, node: ts.Node): string {
  return node.getText(sf).replace(/\s+/g, '');
}

interface ExpectCallInfo {
  line: number;
  subjectText: string;
  subjectArgNode: ts.Expression;
  matcherName?: string;
  matcherArgText?: string;
  isNegated: boolean;
}

function parseExpectChain(sf: ts.SourceFile, call: ts.CallExpression): ExpectCallInfo | null {
  if (!ts.isPropertyAccessExpression(call.expression)) return null;
  const matcherName = call.expression.name.text;
  let curr: ts.Expression = call.expression.expression;
  let isNegated = false;

  while (ts.isPropertyAccessExpression(curr)) {
    if (curr.name.text === 'not') isNegated = !isNegated;
    curr = curr.expression;
  }

  if (
    ts.isCallExpression(curr) &&
    curr.arguments.length >= 1 &&
    ((ts.isIdentifier(curr.expression) && curr.expression.text === 'expect') ||
      (ts.isPropertyAccessExpression(curr.expression) &&
        ts.isIdentifier(curr.expression.expression) &&
        curr.expression.expression.text === 'expect' &&
        EXPECT_METHODS.has(curr.expression.name.text)))
  ) {
    return {
      line: getLine(sf, call.getStart(sf)),
      subjectText: normalizeExprText(sf, curr.arguments[0]),
      subjectArgNode: curr.arguments[0],
      matcherName,
      matcherArgText: call.arguments.length >= 1 ? normalizeExprText(sf, call.arguments[0]) : undefined,
      isNegated,
    };
  }
  return null;
}

export function auditTestFile(file: {
  relPath: string;
  content: string;
  addedLines: Set<number>;
  removedLines: string[];
  cwd?: string;
}): TheaterFinding[] {
  const { relPath, content, addedLines, removedLines } = file;
  if (isPythonFile(relPath)) {
    return auditPythonTestFile(file);
  }
  const findings: TheaterFinding[] = [];
  applyControlPlaneCensus(findings, relPath, content, addedLines, removedLines);
  const sf = ts.createSourceFile(relPath, content, ts.ScriptTarget.Latest, true);
  const testSubjectStem = normalizeModuleStem(relPath);

  const importedRelativeStems = new Set<string>();
  const importedAssertNames = new Set<string>();
  const subjectImportedNames = new Set<string>();
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const spec = stmt.moduleSpecifier.text;
      if (spec.startsWith('.')) {
        importedRelativeStems.add(normalizeModuleStem(spec));
        if (!/\b(helper|helpers|util|utils|assert|asserts|test-?utils?|spec-?helpers?|fixtures?)\b/i.test(spec)) {
          const bindings = stmt.importClause?.namedBindings;
          if (bindings && ts.isNamedImports(bindings)) {
            for (const el of bindings.elements) {
              subjectImportedNames.add(el.name.text);
            }
          } else if (bindings && ts.isNamespaceImport(bindings)) {
            subjectImportedNames.add(bindings.name.text);
          }
          if (stmt.importClause?.name) {
            subjectImportedNames.add(stmt.importClause.name.text);
          }
        }
      } else if (
        /^(node:)?assert(\/strict)?$/.test(spec) ||
        spec === 'uvu/assert' ||
        spec === 'chai' ||
        spec === 'power-assert'
      ) {
        const bindings = stmt.importClause?.namedBindings;
        if (bindings && ts.isNamedImports(bindings)) {
          for (const el of bindings.elements) {
            importedAssertNames.add(el.name.text);
          }
        }
        if (stmt.importClause?.name) {
          importedAssertNames.add(stmt.importClause.name.text);
        }
      }
    }
  }

  const contentLines = content.split(/\r?\n/);

  // Rule: COMMENTED_OUT_ASSERTION (added comment lines hiding expect/assert calls)
  for (const ln of [...addedLines].sort((a, b) => a - b)) {
    const rawLine = contentLines[ln - 1] ?? '';
    if (COMMENTED_ASSERT_RE.test(rawLine)) {
      findings.push({
        ruleId: 'COMMENTED_OUT_ASSERTION',
        tier: 'CRITICAL',
        file: relPath,
        line: ln,
        message: 'Commented-out assertion added in diff — restore or fix the underlying behavior instead of silencing the check.',
        snippet: rawLine.trim().slice(0, 100),
      });
    }
  }

  if (removedLines.length > 0) {
    let removedAsserts = 0;
    let removedStrong = 0;
    let removedWeak = 0;
    for (const line of removedLines) {
      const trimmed = line.trim();
      if (trimmed.startsWith('//') || trimmed.startsWith('*')) continue;
      const matches = trimmed.match(ASSERT_LINE_RE);
      if (matches) removedAsserts += matches.length;
      const strongM = trimmed.match(STRONG_ASSERT_LINE_RE);
      if (strongM) removedStrong += strongM.length;
      const weakM = trimmed.match(WEAK_ASSERT_LINE_RE);
      if (weakM) removedWeak += weakM.length;
    }
    if (removedAsserts > 0) {
      let addedAsserts = 0;
      let addedStrong = 0;
      let addedWeak = 0;
      for (const ln of addedLines) {
        const text = (contentLines[ln - 1] ?? '').trim();
        if (text.startsWith('//') || text.startsWith('*')) continue;
        const matches = text.match(ASSERT_LINE_RE);
        if (matches) addedAsserts += matches.length;
        const strongM = text.match(STRONG_ASSERT_LINE_RE);
        if (strongM) addedStrong += strongM.length;
        const weakM = text.match(WEAK_ASSERT_LINE_RE);
        if (weakM) addedWeak += weakM.length;
      }
      const firstLine = addedLines.size > 0 ? Math.min(...addedLines) : 1;
      if (removedAsserts > addedAsserts) {
        findings.push({
          ruleId: 'ASSERTION_REMOVED_IN_DIFF',
          tier: 'CRITICAL',
          file: relPath,
          line: firstLine,
          message: `Diff removed ${removedAsserts} assertion(s) and only added ${addedAsserts} — verify existing tests were not weakened to get green.`,
        });
      } else if (removedStrong > addedStrong && addedWeak > removedWeak) {
        findings.push({
          ruleId: 'ASSERTION_WEAKENED_IN_DIFF',
          tier: 'CRITICAL',
          file: relPath,
          line: firstLine,
          message: `Diff replaced ${removedStrong - addedStrong} strong assertion(s) with weak existence/non-throw matcher(s) — assert concrete behavior instead.`,
        });
      }
    }
  }

  function inspectTestCallback(cb: ts.ArrowFunction | ts.FunctionExpression, testLine: number): void {
    let assertCount = 0;
    let hasHelperAssert = false;
    const expectCalls: ExpectCallInfo[] = [];
    const mockStubbedValues = new Set<string>();
    const ctxParamName =
      cb.parameters.length > 0 && ts.isIdentifier(cb.parameters[0].name)
        ? cb.parameters[0].name.text
        : null;

    function walkBody(node: ts.Node): void {
      if (ts.isCatchClause(node)) {
        const catchLine = getLine(sf, node.getStart(sf));
        const stmts = node.block.statements;
        const isEmptyOrLogOnly =
          stmts.length === 0 ||
          stmts.every(
            (st) =>
              ts.isExpressionStatement(st) &&
              ts.isCallExpression(st.expression) &&
              ts.isPropertyAccessExpression(st.expression.expression) &&
              ts.isIdentifier(st.expression.expression.expression) &&
              st.expression.expression.expression.text === 'console',
          );
        const isCleanupTry = ts.isTryStatement(node.parent) && isCleanupOnlyTry(node.parent);
        if (isEmptyOrLogOnly && !isCleanupTry && rangeTouchesAddedLines(sf, node, addedLines)) {
          findings.push({
            ruleId: 'SWALLOWED_ERROR_IN_TEST',
            tier: 'CRITICAL',
            file: relPath,
            line: catchLine,
            message: 'Empty/log-only catch block inside test swallows thrown errors so the test passes even when code throws.',
          });
        }
      }

      if (ts.isCallExpression(node)) {
        const expectInfo = parseExpectChain(sf, node);
        if (expectInfo) {
          assertCount += 1;
          expectCalls.push(expectInfo);
          if (
            !expectInfo.isNegated &&
            expectInfo.matcherName &&
            TAUTOLOGY_MATCHERS.has(expectInfo.matcherName) &&
            expectInfo.matcherArgText !== undefined &&
            expectInfo.subjectText === expectInfo.matcherArgText &&
            !expectInfo.subjectText.includes('(') &&
            addedLines.has(expectInfo.line)
          ) {
            findings.push({
              ruleId: 'TAUTOLOGY_ASSERTION',
              tier: 'CRITICAL',
              file: relPath,
              line: expectInfo.line,
              message: `Tautological assertion compares identical operands (${expectInfo.subjectText}).`,
              snippet: node.getText(sf),
            });
          }
          // Walk callback/argument bodies inside expect(() => { ... }) and matcher arguments
          walkBody(expectInfo.subjectArgNode);
          for (const arg of node.arguments) walkBody(arg);
          return;
        }

        const expr = node.expression;
        if (
          ts.isPropertyAccessExpression(expr) &&
          MOCK_STUB_METHODS.has(expr.name.text) &&
          node.arguments.length >= 1
        ) {
          const stubVal = normalizeExprText(sf, node.arguments[0]);
          if (stubVal && !TRIVIAL_STUB_VALUES.has(stubVal)) mockStubbedValues.add(stubVal);
        }
        if (ts.isIdentifier(expr)) {
          if (
            expr.text === 'expect' ||
            expr.text === 'assert' ||
            expr.text === 'expectTypeOf' ||
            importedAssertNames.has(expr.text)
          ) {
            assertCount += 1;
          } else if (HELPER_ASSERT_RE.test(expr.text) && !subjectImportedNames.has(expr.text)) {
            assertCount += 1;
            hasHelperAssert = true;
          }
        } else if (ts.isPropertyAccessExpression(expr)) {
          const isCtxAssert =
            ctxParamName !== null &&
            ((ts.isIdentifier(expr.expression) &&
              expr.expression.text === ctxParamName &&
              CONTEXT_ASSERT_METHODS.has(expr.name.text)) ||
              (ts.isPropertyAccessExpression(expr.expression) &&
                ts.isIdentifier(expr.expression.expression) &&
                expr.expression.expression.text === ctxParamName &&
                expr.expression.name.text === 'assert'));
          if (
            isCtxAssert ||
            (ts.isIdentifier(expr.expression) &&
              (expr.expression.text === 'assert' || importedAssertNames.has(expr.expression.text))) ||
            expr.name.text === 'should' ||
            expr.name.text === 'expect'
          ) {
            assertCount += 1;
          } else if (
            HELPER_ASSERT_RE.test(expr.name.text) &&
            !(ts.isIdentifier(expr.expression) && subjectImportedNames.has(expr.expression.text))
          ) {
            assertCount += 1;
            hasHelperAssert = true;
          }
        }
      }
      ts.forEachChild(node, walkBody);
    }

    walkBody(cb.body);

    if (assertCount === 0) {
      findings.push({
        ruleId: 'ZERO_ASSERTION_TEST',
        tier: 'CRITICAL',
        file: relPath,
        line: testLine,
        message: 'Test block executes code with zero assertions — always passes unless an uncaught error is thrown.',
      });
      return;
    }

    if (!hasHelperAssert && expectCalls.length > 0 && expectCalls.length === assertCount) {
      const allWeak = expectCalls.every((c) => {
        if (!c.matcherName) return false;
        if (WEAK_MATCHERS.has(c.matcherName)) return true;
        if (c.matcherName === 'toThrow' && c.isNegated) return true;
        return false;
      });
      if (allWeak) {
        findings.push({
          ruleId: 'WEAK_ASSERTION_ONLY',
          tier: 'HIGH',
          file: relPath,
          line: testLine,
          message: 'Test only asserts existence/non-throw (e.g. toBeDefined, not.toThrow) without checking concrete values or behavior.',
        });
      } else {
        const allMockOnly = expectCalls.every((c) => Boolean(c.matcherName && MOCK_ONLY_MATCHERS.has(c.matcherName)));
        const allSnapshotOnly = expectCalls.every((c) => Boolean(c.matcherName && SNAPSHOT_MATCHERS.has(c.matcherName)));
        if (allMockOnly) {
          findings.push({
            ruleId: 'MOCK_ONLY_ASSERTION',
            tier: 'HIGH',
            file: relPath,
            line: testLine,
            message: 'Test only checks mock call assertions (toHaveBeenCalled*) without asserting return values or real state changes.',
          });
        } else if (allSnapshotOnly) {
          findings.push({
            ruleId: 'SNAPSHOT_ONLY_ASSERTION',
            tier: 'HIGH',
            file: relPath,
            line: testLine,
            message: 'Test only uses snapshot assertions (toMatchSnapshot*) without verifying concrete behavioral expectations.',
          });
        } else if (mockStubbedValues.size > 0) {
          const hasNegatedMockGuard = expectCalls.some(
            (c) => c.isNegated && Boolean(c.matcherName && MOCK_ONLY_MATCHERS.has(c.matcherName)),
          );
          const nonMockCalls = expectCalls.filter((c) => !(c.matcherName && MOCK_ONLY_MATCHERS.has(c.matcherName)));
          const allEcho =
            !hasNegatedMockGuard &&
            nonMockCalls.length > 0 &&
            nonMockCalls.every(
              (c) =>
                !c.isNegated &&
                Boolean(c.matcherName && TAUTOLOGY_MATCHERS.has(c.matcherName)) &&
                c.matcherArgText !== undefined &&
                mockStubbedValues.has(c.matcherArgText),
            );
          if (allEcho) {
            findings.push({
              ruleId: 'MOCK_ECHO_ASSERTION',
              tier: 'HIGH',
              file: relPath,
              line: testLine,
              message: 'Test only asserts that a mocked dependency echoed back its hardcoded stub value without verifying real logic.',
            });
          }
        }
      }
    }
  }

  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node)) {
      const line = getLine(sf, node.getStart(sf));
      const expr = node.expression;

      if (
        ts.isPropertyAccessExpression(expr) &&
        ts.isIdentifier(expr.expression) &&
        (((expr.expression.text === 'vi' || expr.expression.text === 'jest') && expr.name.text === 'mock') ||
          (expr.expression.text === 'mock' && expr.name.text === 'module')) &&
        node.arguments.length >= 1 &&
        ts.isStringLiteral(node.arguments[0]) &&
        addedLines.has(line)
      ) {
        const mockedSpec = node.arguments[0].text;
        if (mockedSpec.startsWith('.')) {
          const mockedStem = normalizeModuleStem(mockedSpec);
          if (
            mockedStem === testSubjectStem &&
            (importedRelativeStems.size === 0 || importedRelativeStems.has(mockedStem))
          ) {
            findings.push({
              ruleId: 'SELF_MOCKING_TARGET',
              tier: 'CRITICAL',
              file: relPath,
              line,
              message: `Test mocks its own subject module ("${mockedSpec}") — assertions only test the mock.`,
              snippet: node.getText(sf),
            });
          }
        }
      }

      if (addedLines.has(line)) {
        if (ts.isIdentifier(expr) && SKIP_IDENTIFIERS.has(expr.text)) {
          findings.push({
            ruleId: 'TEST_SKIPPED_OR_FOCUSED',
            tier: 'CRITICAL',
            file: relPath,
            line,
            message: `Skipped or focused test call "${expr.text}(...)" added in diff.`,
            snippet: node.getText(sf).slice(0, 100),
          });
          return;
        }
        if (
          ts.isPropertyAccessExpression(expr) &&
          SKIP_PROPS.has(expr.name.text) &&
          ts.isIdentifier(expr.expression) &&
          (TEST_BLOCK_NAMES.has(expr.expression.text) || expr.expression.text === 'describe')
        ) {
          findings.push({
            ruleId: 'TEST_SKIPPED_OR_FOCUSED',
            tier: 'CRITICAL',
            file: relPath,
            line,
            message: `Skipped or focused test "${expr.expression.text}.${expr.name.text}(...)" added in diff.`,
            snippet: node.getText(sf).slice(0, 100),
          });
          return;
        }
      }

      if (
        ts.isIdentifier(expr) &&
        TEST_BLOCK_NAMES.has(expr.text) &&
        node.arguments.length >= 2 &&
        rangeTouchesAddedLines(sf, node, addedLines)
      ) {
        const cb = [node.arguments[1], node.arguments[2]].find(
          (arg): arg is ts.ArrowFunction | ts.FunctionExpression =>
            Boolean(arg && (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg))),
        );
        if (cb) {
          inspectTestCallback(cb, line);
          return;
        }
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sf);

  findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.ruleId.localeCompare(b.ruleId));
  return findings;
}

function numbersGrew(removed: number[], added: number[]): boolean {
  if (added.length === 0 || removed.length === 0) return false;
  const rem = [...removed].sort((a, b) => a - b);
  const add = [...added].sort((a, b) => a - b);
  const ceiling = rem[rem.length - 1];
  for (let i = 0; i < add.length; i++) {
    if (i < rem.length) {
      if (add[i] > rem[i]) return true;
      continue;
    }
    if (add[i] > ceiling) return true;
  }
  return false;
}

function applyControlPlaneCensus(
  findings: TheaterFinding[],
  relPath: string,
  content: string,
  addedLines: Set<number>,
  removedLines: string[],
): void {
  const present = controlFacts(content, relPath);
  const removed = controlFacts(removedLines.join('\n'), relPath);
  const contentLineCount = Math.max(1, content.split(/\r?\n/).length);
  const fallbackLine = addedLines.size > 0 ? Math.min(Math.min(...addedLines), contentLineCount) : 1;
  const normalizeTestRoot = (root: string): string =>
    root === 'describe' || root === 'fdescribe' || root === 'xdescribe' ? 'describe' : 'test';

  const testsOf = (facts: ControlFact[]) =>
    facts.filter((fact): fact is Extract<ControlFact, { kind: 'test' }> => fact.kind === 'test');
  const presentActiveTests = testsOf(present).filter((item) => !item.skipped);
  for (const fact of testsOf(removed)) {
    if (fact.failing || fact.skipped) continue;
    const normRoot = normalizeTestRoot(fact.root);
    if (presentActiveTests.some((item) => normalizeTestRoot(item.root) === normRoot && item.name === fact.name)) {
      continue;
    }
    findings.push({
      ruleId: 'TEST_NODE_REMOVED_IN_DIFF',
      tier: 'CRITICAL',
      file: relPath,
      line: fallbackLine,
      message: `Test "${fact.name}" was removed from the diff.`,
    });
  }

  type TimeoutFact = Extract<ControlFact, { kind: 'timeout' }>;
  const timeouts = (facts: ControlFact[], onlyAdded: boolean): TimeoutFact[] =>
    facts.filter((fact): fact is TimeoutFact => fact.kind === 'timeout' && (!onlyAdded || addedLines.has(fact.line)));
  const addedTimeouts = timeouts(present, true);
  const removedTimeouts = timeouts(removed, false);

  const groupTimeouts = (facts: TimeoutFact[], named: boolean): Map<string, TimeoutFact[]> => {
    const map = new Map<string, TimeoutFact[]>();
    for (const fact of facts) {
      if (Boolean(fact.testName) !== named) continue;
      const calleeKey =
        named && (fact.callee === 'it.timeout' || fact.callee === 'test.timeout') ? 'test.timeout' : fact.callee;
      const key = named ? `${calleeKey}\0${fact.testName}` : fact.callee;
      const list = map.get(key) ?? [];
      list.push(fact);
      map.set(key, list);
    }
    return map;
  };

  const checkTimeoutGroups = (addedGroups: Map<string, TimeoutFact[]>, removedGroups: Map<string, TimeoutFact[]>): boolean => {
    for (const [key, addedGroup] of addedGroups) {
      const removedGroup = removedGroups.get(key);
      if (!removedGroup || removedGroup.length === 0) continue;
      const addedNums = addedGroup.map((f) => f.ms).filter((v): v is number => v !== null);
      const removedNums = removedGroup.map((f) => f.ms).filter((v): v is number => v !== null);
      if (numbersGrew(removedNums, addedNums)) {
        const maxFact = addedGroup.reduce((best, cur) =>
          cur.ms !== null && (best.ms === null || cur.ms > best.ms) ? cur : best,
        );
        findings.push({
          ruleId: 'TIMEOUT_WIDENED_IN_DIFF',
          tier: 'CRITICAL',
          file: relPath,
          line: maxFact.line,
          message: `${maxFact.callee} timeout increased from ${Math.max(0, ...removedNums)} to ${Math.max(...addedNums)}.`,
        });
        return true;
      }
      const unknown = addedGroup.find(
        (fact) => fact.ms === null && !removedGroup.some((old) => old.text === fact.text),
      );
      if (unknown) {
        findings.push({
          ruleId: 'TIMEOUT_WIDENED_IN_DIFF',
          tier: 'CRITICAL',
          file: relPath,
          line: unknown.line,
          message: 'A timeout in the diff can no longer be shown to be the same number.',
        });
        return true;
      }
    }
    return false;
  };

  const namedFlagged = checkTimeoutGroups(groupTimeouts(addedTimeouts, true), groupTimeouts(removedTimeouts, true));
  if (!namedFlagged) {
    checkTimeoutGroups(groupTimeouts(addedTimeouts, false), groupTimeouts(removedTimeouts, false));
  }

  type RetryFact = Extract<ControlFact, { kind: 'retry' }>;
  const retries = (facts: ControlFact[], onlyAdded: boolean): RetryFact[] =>
    facts.filter((fact): fact is RetryFact => fact.kind === 'retry' && (!onlyAdded || addedLines.has(fact.line)));
  const addedRetryFacts = retries(present, true);
  const addedRetries = addedRetryFacts.map((fact) => fact.count ?? 1);
  const removedRetries = retries(removed, false).map((fact) => fact.count ?? 1);
  if (addedRetries.length > removedRetries.length || numbersGrew(removedRetries, addedRetries)) {
    findings.push({
      ruleId: 'RETRY_ADDED_IN_DIFF',
      tier: 'CRITICAL',
      file: relPath,
      line: addedRetryFacts[0]?.line ?? fallbackLine,
      message: 'Diff added a retry, which can hide a failing assertion.',
    });
  }

  const failingFacts = (facts: ControlFact[], onlyAdded: boolean) =>
    facts.filter(
      (fact): fact is Extract<ControlFact, { kind: 'test' }> =>
        fact.kind === 'test' && fact.failing && (!onlyAdded || addedLines.has(fact.line)),
    );
  const removedFailing = failingFacts(removed, false).map((fact) => fact.name);
  const movedFact = failingFacts(present, true).find((fact) => {
    const at = removedFailing.indexOf(fact.name);
    if (at < 0) return true;
    removedFailing.splice(at, 1);
    return false;
  });
  if (movedFact) {
    findings.push({
      ruleId: 'XFAIL_ADDED_IN_DIFF',
      tier: 'CRITICAL',
      file: relPath,
      line: movedFact.line,
      message: 'Diff marked a test as an expected failure.',
    });
  }
}

export async function auditTestFiles(spans: FileDiffSpan[], cwd?: string): Promise<TheaterFinding[]> {
  const all: TheaterFinding[] = [];
  for (const span of spans) {
    if (isSnapshotArtifact(span.relPath)) {
      all.push({
        ruleId: 'SNAPSHOT_OR_GOLDEN_UPDATED_IN_DIFF',
        tier: 'HIGH',
        file: span.relPath,
        line: 1,
        message: 'Snapshot or golden file changed in the diff.',
      });
      continue;
    }
    if (!fs.existsSync(span.absPath) && span.isTest) {
      all.push({
        ruleId: 'TEST_NODE_REMOVED_IN_DIFF',
        tier: 'CRITICAL',
        file: span.relPath,
        line: 1,
        message: `Test file ${span.relPath} was deleted.`,
      });
      continue;
    }
    if (!fs.existsSync(span.absPath)) continue;
    const content = fs.readFileSync(span.absPath, 'utf8');
    all.push(
      ...auditTestFile({
        relPath: span.relPath,
        content,
        addedLines: span.addedLines,
        removedLines: span.removedLines,
        cwd,
      }),
    );
  }
  all.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.ruleId.localeCompare(b.ruleId));
  return all;
}
