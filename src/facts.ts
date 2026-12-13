import path from 'node:path';
import ts from 'typescript';

function scriptKindFor(fileName: string): ts.ScriptKind {
  const ext = path.extname(fileName).toLowerCase();
  if (ext === '.tsx') return ts.ScriptKind.TSX;
  if (ext === '.jsx') return ts.ScriptKind.JSX;
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

export type TestSpan = { name: string; start: number; end: number; tableStart?: number; tableEnd?: number };

export type ControlFact =
  | { kind: 'test'; line: number; root: string; name: string; failing: boolean; skipped: boolean }
  | { kind: 'timeout'; line: number; callee: string; ms: number | null; text: string; testName?: string }
  | { kind: 'retry'; line: number; callee: string; count: number | null; testName?: string };

const TEST_ROOTS = new Set(['it', 'test', 'describe', 'xit', 'xtest', 'xdescribe', 'fit', 'ftest', 'fdescribe']);
const SPAN_ROOTS = new Set(['it', 'test', 'fit', 'ftest']);

function lineOf(sf: ts.SourceFile, pos: number): number {
  return sf.getLineAndCharacterOfPosition(pos).line + 1;
}

function numeric(expr: ts.Expression | undefined): number | null {
  if (!expr) return null;
  if (ts.isNumericLiteral(expr)) {
    const n = Number(expr.text.replace(/_/g, ''));
    return Number.isFinite(n) ? n : null;
  }
  if (ts.isPrefixUnaryExpression(expr) && expr.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(expr.operand)) {
    const n = Number(expr.operand.text.replace(/_/g, ''));
    return Number.isFinite(n) ? -n : null;
  }
  return null;
}

function chain(expr: ts.Expression): { root: string; props: string[] } | null {
  const props: string[] = [];
  let cur = expr;
  while (ts.isCallExpression(cur) || ts.isTaggedTemplateExpression(cur)) {
    cur = ts.isCallExpression(cur) ? cur.expression : cur.tag;
  }
  while (ts.isPropertyAccessExpression(cur) || ts.isPropertyAccessChain(cur)) {
    props.unshift(cur.name.text);
    cur = cur.expression;
  }
  if (cur.kind === ts.SyntaxKind.ThisKeyword) return { root: 'this', props };
  if (!ts.isIdentifier(cur)) return null;
  return { root: cur.text, props };
}

function firstString(call: ts.CallExpression): string | null {
  for (const arg of call.arguments) {
    if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) return arg.text;
  }
  return null;
}

function fold(expr: ts.Expression | undefined, env: Map<string, number>): number | null {
  if (!expr) return null;
  const direct = numeric(expr);
  if (direct !== null) return direct;
  if (ts.isIdentifier(expr)) return env.get(expr.text) ?? null;
  if (ts.isParenthesizedExpression(expr)) return fold(expr.expression, env);
  if (ts.isPrefixUnaryExpression(expr)) {
    const inner = fold(expr.operand, env);
    if (inner === null) return null;
    if (expr.operator === ts.SyntaxKind.PlusToken) return inner;
    if (expr.operator === ts.SyntaxKind.MinusToken) return -inner;
    return null;
  }
  if (!ts.isBinaryExpression(expr)) return null;
  const left = fold(expr.left, env);
  const right = fold(expr.right, env);
  if (left === null || right === null) return null;
  let result: number | null = null;
  if (expr.operatorToken.kind === ts.SyntaxKind.PlusToken) result = left + right;
  else if (expr.operatorToken.kind === ts.SyntaxKind.MinusToken) result = left - right;
  else if (expr.operatorToken.kind === ts.SyntaxKind.AsteriskToken) result = left * right;
  else if (expr.operatorToken.kind === ts.SyntaxKind.SlashToken && right !== 0) result = left / right;
  return result !== null && Number.isFinite(result) ? result : null;
}

function bindingEnv(sf: ts.SourceFile): Map<string, number> {
  const env = new Map<string, number>();
  const seen = new Set<string>();
  const poisoned = new Set<string>();
  const poison = (name: string) => {
    poisoned.add(name);
    env.delete(name);
  };
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      const name = node.name.text;
      const isConst = ts.isVariableDeclarationList(node.parent) && (node.parent.flags & ts.NodeFlags.Const) !== 0;
      if (seen.has(name) || !isConst || !node.initializer) {
        seen.add(name);
        poison(name);
      } else {
        seen.add(name);
        const value = fold(node.initializer, env);
        if (value !== null && !poisoned.has(name)) env.set(name, value);
      }
    } else if ((ts.isParameter(node) || ts.isBindingElement(node)) && ts.isIdentifier(node.name)) {
      seen.add(node.name.text);
      poison(node.name.text);
    } else if (ts.isFunctionDeclaration(node) && node.name) {
      seen.add(node.name.text);
      poison(node.name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return env;
}

function timeoutFromArgument(
  sf: ts.SourceFile,
  arg: ts.Expression,
  env: Map<string, number>,
  callee: string,
  facts: ControlFact[],
  testName?: string,
): void {
  const value = fold(arg, env);
  facts.push({
    kind: 'timeout',
    line: lineOf(sf, arg.getStart(sf)),
    callee,
    ms: value,
    text: arg.getText(sf),
    ...(testName ? { testName } : {}),
  });
}

function recordCallTimeouts(
  sf: ts.SourceFile,
  call: ts.CallExpression,
  env: Map<string, number>,
  facts: ControlFact[],
  testName?: string,
): void {
  const info = chain(call.expression);
  if (!info || (info.root !== 'it' && info.root !== 'test' && info.root !== 'describe')) return;
  call.arguments.forEach((arg, index) => {
    const hasOptionsObj = call.arguments.length >= 2 && ts.isObjectLiteralExpression(call.arguments[1]);
    if (
      index >= 2 &&
      !(index === 2 && hasOptionsObj) &&
      (info.root === 'it' || info.root === 'test') &&
      !ts.isObjectLiteralExpression(arg) &&
      !ts.isArrowFunction(arg) &&
      !ts.isFunctionExpression(arg)
    ) {
      timeoutFromArgument(sf, arg, env, `${info.root}.timeout`, facts, testName);
    }
    if (!ts.isObjectLiteralExpression(arg)) return;
    for (const prop of arg.properties) {
      if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name)) {
        if (prop.name.text === 'timeout') {
          timeoutFromArgument(sf, prop.initializer, env, `${info.root}.timeout`, facts, testName);
        } else if (prop.name.text === 'retry') {
          const count = fold(prop.initializer, env);
          if (count === null || count > 0) {
            facts.push({
              kind: 'retry',
              line: lineOf(sf, prop.getStart(sf)),
              callee: `${info.root}.retry`,
              count,
              ...(testName ? { testName } : {}),
            });
          }
        }
      } else if (ts.isShorthandPropertyAssignment(prop)) {
        if (prop.name.text === 'timeout') {
          timeoutFromArgument(sf, prop.name, env, `${info.root}.timeout`, facts, testName);
        } else if (prop.name.text === 'retry') {
          const count = fold(prop.name, env);
          if (count === null || count > 0) {
            facts.push({
              kind: 'retry',
              line: lineOf(sf, prop.getStart(sf)),
              callee: `${info.root}.retry`,
              count,
              ...(testName ? { testName } : {}),
            });
          }
        }
      }
    }
  });
}

function tableOf(sf: ts.SourceFile, call: ts.CallExpression): { start: number; end: number } | null {
  if (ts.isTaggedTemplateExpression(call.expression)) {
    const tpl = call.expression.template;
    return { start: lineOf(sf, tpl.getStart(sf)), end: lineOf(sf, tpl.getEnd()) };
  }
  const inner = ts.isCallExpression(call.expression) ? call.expression : null;
  const data = inner ? inner.arguments[0] : chain(call.expression)?.props.includes('each') ? call.arguments[0] : undefined;
  if (!data || ts.isStringLiteral(data) || ts.isNoSubstitutionTemplateLiteral(data)) return null;
  return { start: lineOf(sf, data.getStart(sf)), end: lineOf(sf, data.getEnd()) };
}

export function controlFacts(source: string, fileName = 't.ts'): ControlFact[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, scriptKindFor(fileName));
  const env = bindingEnv(sf);
  const facts: ControlFact[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const info = chain(node.expression);
      const line = lineOf(sf, node.getStart(sf));
      if (info) {
        const key = [info.root, ...info.props].join('.');
        if (
          node.arguments.length >= 1 &&
          (key === 'jest.setTimeout' || key === 'this.timeout' || key === 'test.setTimeout')
        ) {
          timeoutFromArgument(sf, node.arguments[0], env, key, facts);
        } else if (
          node.arguments.length >= 1 &&
          (key === 'jest.retryTimes' ||
            key === 'vitest.retry' ||
            key === 'vi.retry' ||
            ((info.root === 'this' || TEST_ROOTS.has(info.root)) &&
              (info.props.includes('retry') || info.props.includes('retries'))))
        ) {
          const count = fold(node.arguments[0], env);
          if (count === null || count > 0) {
            facts.push({ kind: 'retry', line, callee: key, count });
          }
        } else if (TEST_ROOTS.has(info.root)) {
          const name = firstString(node);
          if (name !== null) {
            const skipped =
              info.root === 'xit' ||
              info.root === 'xtest' ||
              info.root === 'xdescribe' ||
              info.props.includes('skip') ||
              info.props.includes('todo');
            facts.push({
              kind: 'test',
              line,
              root: info.root,
              name,
              failing: info.props.includes('failing') || info.props.includes('fails'),
              skipped,
            });
          }
          recordCallTimeouts(sf, node, env, facts, name ?? undefined);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return facts;
}

export function testSpans(source: string, fileName = 't.ts'): TestSpan[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, scriptKindFor(fileName));
  const spans: TestSpan[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const info = chain(node.expression);
      const name = info && SPAN_ROOTS.has(info.root) ? firstString(node) : null;
      if (name) {
        const table = tableOf(sf, node);
        spans.push({
          name,
          start: lineOf(sf, node.getStart(sf)),
          end: lineOf(sf, node.getEnd()),
          ...(table ? { tableStart: table.start, tableEnd: table.end } : {}),
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return spans;
}

function innermost(spans: TestSpan[], lineNo: number): TestSpan | undefined {
  return spans
    .filter((span) => span.start <= lineNo && span.end >= lineNo)
    .sort((a, b) => b.start - a.start || a.end - b.end)[0];
}

export function spansOwningLines(spans: TestSpan[], lines: Iterable<number>): string[] {
  return ownedTests(spans, lines).map((item) => item.name);
}

export function ownedTests(spans: TestSpan[], lines: Iterable<number>): Array<{ name: string; table: boolean }> {
  const byName = new Map<string, boolean>();
  for (const lineNo of [...lines].sort((a, b) => a - b)) {
    const owner = innermost(spans, lineNo);
    if (!owner) continue;
    const inTable = owner.tableStart !== undefined && owner.tableEnd !== undefined && lineNo >= owner.tableStart && lineNo <= owner.tableEnd;
    byName.set(owner.name, (byName.get(owner.name) ?? false) || inTable);
  }
  return [...byName].map(([name, table]) => ({ name, table }));
}
