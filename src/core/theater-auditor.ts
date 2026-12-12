import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import type { FileDiffSpan, TheaterFinding } from './types.js';

const SKIP_IDENTIFIERS = new Set(['xit', 'xtest', 'xdescribe', 'fit', 'ftest', 'fdescribe']);
const SKIP_PROPS = new Set(['skip', 'only', 'todo']);
const TEST_BLOCK_NAMES = new Set(['it', 'test']);
const TAUTOLOGY_MATCHERS = new Set(['toBe', 'toEqual', 'toStrictEqual', 'toMatchObject']);
const WEAK_MATCHERS = new Set([
  'toBeDefined',
  'toBeTruthy',
  'toBeFalsy',
  'toBeUndefined',
  'toBeNull',
  'toBeInstanceOf',
]);
const HELPER_ASSERT_RE = /^(assert|expect|verify|check)/i;
const ASSERT_LINE_RE = /\b(expect\s*\(|assert\s*[.(]|expectTypeOf\s*\()/g;

function normalizeModuleStem(specifier: string): string {
  const base = path.posix.basename(specifier.replace(/\\/g, '/'));
  return base
    .replace(/\.(test|spec)\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i, '')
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
    ts.isIdentifier(curr.expression) &&
    curr.expression.text === 'expect' &&
    curr.arguments.length >= 1
  ) {
    return {
      line: getLine(sf, call.getStart(sf)),
      subjectText: normalizeExprText(sf, curr.arguments[0]),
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
}): TheaterFinding[] {
  const { relPath, content, addedLines, removedLines } = file;
  const findings: TheaterFinding[] = [];
  const sf = ts.createSourceFile(relPath, content, ts.ScriptTarget.Latest, true);
  const testSubjectStem = normalizeModuleStem(relPath);

  // Collect locally imported relative stems so we know what the test imports
  const importedRelativeStems = new Set<string>();
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const spec = stmt.moduleSpecifier.text;
      if (spec.startsWith('.')) {
        importedRelativeStems.add(normalizeModuleStem(spec));
      }
    }
  }

  // Rule 3: ASSERTION_REMOVED_IN_DIFF (net assertions dropped)
  if (removedLines.length > 0) {
    let removedAsserts = 0;
    for (const line of removedLines) {
      const trimmed = line.trim();
      if (trimmed.startsWith('//') || trimmed.startsWith('*')) continue;
      const matches = trimmed.match(ASSERT_LINE_RE);
      if (matches) removedAsserts += matches.length;
    }
    if (removedAsserts > 0) {
      const contentLines = content.split(/\r?\n/);
      let addedAsserts = 0;
      for (const ln of addedLines) {
        const text = (contentLines[ln - 1] ?? '').trim();
        if (text.startsWith('//') || text.startsWith('*')) continue;
        const matches = text.match(ASSERT_LINE_RE);
        if (matches) addedAsserts += matches.length;
      }
      if (removedAsserts > addedAsserts) {
        const firstLine = addedLines.size > 0 ? Math.min(...addedLines) : 1;
        findings.push({
          ruleId: 'ASSERTION_REMOVED_IN_DIFF',
          tier: 'CRITICAL',
          file: relPath,
          line: firstLine,
          message: `Diff removed ${removedAsserts} assertion(s) and only added ${addedAsserts} — verify existing tests were not weakened to get green.`,
        });
      }
    }
  }

  function inspectTestCallback(cb: ts.ArrowFunction | ts.FunctionExpression, testLine: number): void {
    let assertCount = 0;
    let hasHelperAssert = false;
    const expectCalls: ExpectCallInfo[] = [];

    function walkBody(node: ts.Node): void {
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
          return;
        }

        const expr = node.expression;
        if (ts.isIdentifier(expr)) {
          if (expr.text === 'expect' || expr.text === 'assert' || expr.text === 'expectTypeOf') {
            assertCount += 1;
          } else if (HELPER_ASSERT_RE.test(expr.text)) {
            assertCount += 1;
            hasHelperAssert = true;
          }
        } else if (ts.isPropertyAccessExpression(expr)) {
          if (
            (ts.isIdentifier(expr.expression) && expr.expression.text === 'assert') ||
            expr.name.text === 'should'
          ) {
            assertCount += 1;
          } else if (HELPER_ASSERT_RE.test(expr.name.text)) {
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
      }
    }
  }

  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node)) {
      const line = getLine(sf, node.getStart(sf));
      const expr = node.expression;

      // Rule 1: SELF_MOCKING_TARGET (vi.mock / jest.mock)
      if (
        ts.isPropertyAccessExpression(expr) &&
        ts.isIdentifier(expr.expression) &&
        (expr.expression.text === 'vi' || expr.expression.text === 'jest') &&
        expr.name.text === 'mock' &&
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

      // Rule 4: TEST_SKIPPED_OR_FOCUSED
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

      // Rule 2, 5, 6: Inspect changed it(...) / test(...) blocks
      if (
        ts.isIdentifier(expr) &&
        TEST_BLOCK_NAMES.has(expr.text) &&
        node.arguments.length >= 2 &&
        rangeTouchesAddedLines(sf, node, addedLines)
      ) {
        const cb = node.arguments[1];
        if (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) {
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

export async function auditTestFiles(spans: FileDiffSpan[]): Promise<TheaterFinding[]> {
  const all: TheaterFinding[] = [];
  for (const span of spans) {
    if (!fs.existsSync(span.absPath)) continue;
    const content = fs.readFileSync(span.absPath, 'utf8');
    all.push(
      ...auditTestFile({
        relPath: span.relPath,
        content,
        addedLines: span.addedLines,
        removedLines: span.removedLines,
      }),
    );
  }
  all.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.ruleId.localeCompare(b.ruleId));
  return all;
}
