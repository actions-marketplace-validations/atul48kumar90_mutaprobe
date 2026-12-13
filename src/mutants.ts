import fs from 'node:fs';
import path from 'node:path';
import MagicString from 'magic-string';
import ts from 'typescript';
import { isPythonFile } from './diff.js';
import { emitPythonSchemataForFile, planPythonMutantsForFile } from './python.js';
import type {
  FileDiffSpan,
  MutantKind,
  MutantOperatorId,
  MutantSite,
  SchemataFileResult,
  SchemataPlan,
  Severity,
} from './types.js';

const LOGGER_RECEIVERS = new Set(['console', 'logger', 'log', 'metrics', 'telemetry', 'tracing', 'tracer', 'statsd']);
const LOGGER_CALLEES = new Set(['debug', 'trace', 'assertNever']);
const TS_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts']);

const BOUNDARY_FLIP: Partial<Record<ts.SyntaxKind, { from: string; to: string }>> = {
  [ts.SyntaxKind.LessThanToken]: { from: '<', to: '<=' },
  [ts.SyntaxKind.LessThanEqualsToken]: { from: '<=', to: '<' },
  [ts.SyntaxKind.GreaterThanToken]: { from: '>', to: '>=' },
  [ts.SyntaxKind.GreaterThanEqualsToken]: { from: '>=', to: '>' },
};

const EQUALITY_FLIP: Partial<Record<ts.SyntaxKind, { from: string; to: string }>> = {
  [ts.SyntaxKind.EqualsEqualsEqualsToken]: { from: '===', to: '!==' },
  [ts.SyntaxKind.ExclamationEqualsEqualsToken]: { from: '!==', to: '===' },
  [ts.SyntaxKind.EqualsEqualsToken]: { from: '==', to: '!=' },
  [ts.SyntaxKind.ExclamationEqualsToken]: { from: '!=', to: '==' },
};

const LOGICAL_FLIP: Partial<Record<ts.SyntaxKind, { from: string; to: string }>> = {
  [ts.SyntaxKind.AmpersandAmpersandToken]: { from: '&&', to: '||' },
  [ts.SyntaxKind.BarBarToken]: { from: '||', to: '&&' },
};

function isFunctionLike(node: ts.Node): boolean {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node) ||
    ts.isConstructorDeclaration(node)
  );
}

function isLoggerCall(node: ts.CallExpression): boolean {
  const expr = node.expression;
  if (ts.isIdentifier(expr) && LOGGER_CALLEES.has(expr.text)) return true;
  if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.expression)) {
    return LOGGER_RECEIVERS.has(expr.expression.text);
  }
  return false;
}

function isPrunedNode(node: ts.Node): boolean {
  if (
    ts.isTypeNode(node) ||
    ts.isInterfaceDeclaration(node) ||
    ts.isTypeAliasDeclaration(node) ||
    ts.isImportDeclaration(node) ||
    ts.isExportDeclaration(node) ||
    ts.isJsxText(node)
  ) {
    return true;
  }
  return ts.isCallExpression(node) && isLoggerCall(node);
}

function compactPreview(text: string, maxLen = 80): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > maxLen ? `${flat.slice(0, maxLen - 1)}…` : flat;
}

const ENV_GUARD_RE =
  /\b(typeof\s+(process|window|document|globalThis|self|navigator)\b|process\.(versions|platform|env\.NODE_ENV)\b)/;
const FAST_PATH_COMMENT_RE =
  /\/\/.*\b(fast[- ]?path|optimi[sz](e|ation)|perf(ormance)?\s+shortcut|memo(iz|is)(e|ation)|cache\s+hit)\b/i;
const CACHE_NAME_RE = /(cache|memo|seen|visited|lookup|store|map|table)/i;

function isIgnoredByDirective(lines: string[], lineNumber: number): boolean {
  const curr = lines[lineNumber - 1] ?? '';
  const prev = lines[lineNumber - 2] ?? '';
  if (/\/\/\s*mutaprobe-ignore\b(?!-next-line)|\/\*\s*mutaprobe-ignore\b/.test(curr)) {
    return true;
  }
  if (/\/\/\s*mutaprobe-ignore-next-line\b/.test(prev)) {
    return true;
  }
  return false;
}

function hasFastPathComment(lines: string[], lineNumber: number): boolean {
  const curr = lines[lineNumber - 1] ?? '';
  const prev = lines[lineNumber - 2] ?? '';
  return FAST_PATH_COMMENT_RE.test(curr) || FAST_PATH_COMMENT_RE.test(prev);
}

function isEnvFeatureGuard(condText: string): boolean {
  return ENV_GUARD_RE.test(condText);
}

function isComparatorIdentityFastPath(
  cond: ts.Expression,
  soleExit: ts.ReturnStatement | ts.ThrowStatement | null,
): boolean {
  if (!soleExit || !ts.isReturnStatement(soleExit) || !soleExit.expression) return false;
  if (!ts.isNumericLiteral(soleExit.expression) || soleExit.expression.text !== '0') return false;
  if (!ts.isBinaryExpression(cond)) return false;
  const op = cond.operatorToken.kind;
  return op === ts.SyntaxKind.EqualsEqualsEqualsToken || op === ts.SyntaxKind.EqualsEqualsToken;
}

function isCacheLookupFastPath(
  sf: ts.SourceFile,
  cond: ts.Expression,
  soleExit: ts.ReturnStatement | ts.ThrowStatement | null,
): boolean {
  if (!soleExit || !ts.isReturnStatement(soleExit) || !soleExit.expression) return false;
  const condText = cond.getText(sf);
  const retText = soleExit.expression.getText(sf);
  // e.g. `if (cache.has(key)) return cache.get(key)` or `if (key in cache) return cache[key]`
  if (
    ts.isCallExpression(cond) &&
    ts.isPropertyAccessExpression(cond.expression) &&
    cond.expression.name.text === 'has' &&
    CACHE_NAME_RE.test(cond.expression.expression.getText(sf))
  ) {
    return true;
  }
  if (
    ts.isBinaryExpression(cond) &&
    cond.operatorToken.kind === ts.SyntaxKind.InKeyword &&
    CACHE_NAME_RE.test(cond.right.getText(sf))
  ) {
    return true;
  }
  if (CACHE_NAME_RE.test(condText) && CACHE_NAME_RE.test(retText)) {
    return true;
  }
  return false;
}

function hasUnparenthesizedOptionalChain(node: ts.Node): boolean {
  let cur: ts.Node = node;
  while (true) {
    if (ts.isCallExpression(cur)) {
      if (cur.questionDotToken) return true;
      cur = cur.expression;
    } else if (ts.isPropertyAccessExpression(cur)) {
      if (cur.questionDotToken) return true;
      cur = cur.expression;
    } else if (ts.isElementAccessExpression(cur)) {
      if (cur.questionDotToken) return true;
      cur = cur.expression;
    } else {
      return false;
    }
  }
}

function isContinuedOptionalChain(node: ts.Node): boolean {
  if (!hasUnparenthesizedOptionalChain(node)) return false;
  const p = node.parent;
  if (!p) return false;
  return (
    (ts.isPropertyAccessExpression(p) && p.expression === node) ||
    (ts.isElementAccessExpression(p) && p.expression === node) ||
    (ts.isCallExpression(p) && p.expression === node)
  );
}

export function planMutantsForFile(file: {
  absPath: string;
  relPath: string;
  content: string;
  addedLines: Set<number>;
  cwd?: string;
}): MutantSite[] {
  const { absPath, relPath, content, addedLines } = file;
  if (isPythonFile(relPath)) {
    return planPythonMutantsForFile(file);
  }
  const sf = ts.createSourceFile(relPath, content, ts.ScriptTarget.Latest, true);
  const contentLines = content.split(/\r?\n/);
  const sites: MutantSite[] = [];
  const ignoredNodes = new Set<ts.Node>();

  function addSite(input: {
    node: ts.Node;
    operatorId: MutantOperatorId;
    tier: Severity;
    kind: MutantKind;
    mutatedText: string;
    isTopLevel: boolean;
    fixHint: string;
    start?: number;
    end?: number;
  }): void {
    const start = input.start ?? input.node.getStart(sf);
    const end = input.end ?? input.node.getEnd();
    const lc = sf.getLineAndCharacterOfPosition(start);
    const line = lc.line + 1;
    if (!addedLines.has(line)) return;
    if (isIgnoredByDirective(contentLines, line)) return;
    const originalText = content.slice(start, end);
    if (!originalText.trim() || originalText === input.mutatedText) return;

    sites.push({
      id: 0,
      operatorId: input.operatorId,
      tier: input.tier,
      kind: input.kind,
      absPath,
      relPath,
      line,
      column: lc.character + 1,
      start,
      end,
      originalText,
      mutatedText: input.mutatedText,
      isTopLevel: input.isTopLevel,
      fixHint: input.fixHint,
    });
  }

  function visit(node: ts.Node, functionDepth: number): void {
    if (isPrunedNode(node) || ignoredNodes.has(node)) return;

    const isTopLevel = functionDepth === 0;
    const nextDepth = isFunctionLike(node) ? functionDepth + 1 : functionDepth;

    if (ts.isIfStatement(node)) {
      const cond = node.expression;
      const condText = compactPreview(cond.getText(sf));
      const ifLine = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
      const ifIgnored = isIgnoredByDirective(contentLines, ifLine);
      const envGuard = isEnvFeatureGuard(cond.getText(sf));
      const fastPathAnnotated = hasFastPathComment(contentLines, ifLine);

      // Detect single-statement early exit (`if (cond) return ...;` or `if (cond) throw ...;` with no else)
      let soleExitStmt: ts.ReturnStatement | ts.ThrowStatement | null = null;
      if (!node.elseStatement) {
        if (ts.isReturnStatement(node.thenStatement) || ts.isThrowStatement(node.thenStatement)) {
          soleExitStmt = node.thenStatement;
        } else if (ts.isBlock(node.thenStatement) && node.thenStatement.statements.length === 1) {
          const only = node.thenStatement.statements[0];
          if (ts.isReturnStatement(only) || ts.isThrowStatement(only)) {
            soleExitStmt = only;
          }
        }
      }

      if (ifIgnored) {
        if (soleExitStmt) ignoredNodes.add(soleExitStmt);
      } else {
        const eqFastPath =
          isComparatorIdentityFastPath(cond, soleExitStmt) ||
          isCacheLookupFastPath(sf, cond, soleExitStmt);
        const guardTier: Severity = envGuard || fastPathAnnotated ? 'HIGH' : 'CRITICAL';
        const envNote = envGuard ? ' (runtime/env feature guard)' : '';

        if (cond.kind !== ts.SyntaxKind.TrueKeyword && cond.kind !== ts.SyntaxKind.FalseKeyword) {
          // Skip forcing cache-lookup / comparator-identity fast paths to false (equivalent perf-only mutant),
          // while keeping GUARD_FORCE_TRUE so returning bogus cached/0 values is still caught!
          addSite({
            node: cond,
            operatorId: 'GUARD_FORCE_TRUE',
            tier: guardTier,
            kind: 'expr',
            mutatedText: 'true',
            isTopLevel,
            fixHint: `Guard \`if (${condText})\` survived being forced true${envNote} — add a test where \`${condText}\` is false and assert the branch does NOT run.`,
          });
          if (!soleExitStmt && !eqFastPath) {
            addSite({
              node: cond,
              operatorId: 'GUARD_FORCE_FALSE',
              tier: guardTier,
              kind: 'expr',
              mutatedText: 'false',
              isTopLevel,
              fixHint: `Guard \`if (${condText})\` survived being forced false${envNote} — add a test where \`${condText}\` is true and assert the guarded behavior runs.`,
            });
          }
        }

        if (soleExitStmt && ts.isReturnStatement(soleExitStmt) && !eqFastPath) {
          const retText = compactPreview(soleExitStmt.getText(sf));
          const fastPathNote = fastPathAnnotated
            ? ' (annotated fast-path — verify if equivalent or add `// mutaprobe-ignore-next-line`)'
            : '';
          addSite({
            node: soleExitStmt,
            operatorId: 'EARLY_RETURN_DROP',
            tier: guardTier,
            kind: 'stmt',
            mutatedText: '{}',
            isTopLevel,
            fixHint: `Early exit \`${retText}\` survived removal${fastPathNote} — add a test triggering this early return and assert the returned value and skipped side effects.`,
          });
        }
      }
    }

    if (ts.isThrowStatement(node)) {
      // Skip TypeScript exhaustive-never guard branches (e.g. `const _: never = x; throw new Error(...)`)
      const parentBlock = node.parent;
      const isExhaustiveNeverBranch =
        (ts.isBlock(parentBlock) || ts.isDefaultClause(parentBlock)) &&
        parentBlock.statements.some(
          (st) =>
            ts.isVariableStatement(st) &&
            st.declarationList.declarations.some(
              (d) => d.type && d.type.kind === ts.SyntaxKind.NeverKeyword,
            ),
        );
      if (!isExhaustiveNeverBranch) {
        addSite({
          node,
          operatorId: 'THROW_DROP',
          tier: 'CRITICAL',
          kind: 'stmt',
          mutatedText: '{}',
          isTopLevel,
          fixHint: `Error \`${compactPreview(node.getText(sf))}\` survived removal — add a test triggering the failure path and assert it throws/rejects.`,
        });
      }
    }

    if (ts.isAwaitExpression(node)) {
      const inner = node.expression.getText(sf);
      addSite({
        node,
        operatorId: 'AWAIT_DROP',
        tier: 'CRITICAL',
        kind: 'expr',
        mutatedText: inner,
        isTopLevel,
        fixHint: `Dropping \`await\` on \`${compactPreview(inner)}\` went unnoticed — assert on the resolved value or post-await state.`,
      });
    }

    if (ts.isCatchClause(node) && node.block.statements.length > 0) {
      // Skip redundant CATCH_SWALLOW when the catch block contains only a single throw (covered by THROW_DROP)
      const isSingleThrow =
        node.block.statements.length === 1 && ts.isThrowStatement(node.block.statements[0]);
      if (!isSingleThrow) {
        const firstStmt = node.block.statements[0];
        const lastStmt = node.block.statements[node.block.statements.length - 1];
        addSite({
          node: node.block,
          start: firstStmt.getStart(sf),
          end: lastStmt.getEnd(),
          operatorId: 'CATCH_SWALLOW',
          tier: 'CRITICAL',
          kind: 'stmt',
          mutatedText: '{}',
          isTopLevel,
          fixHint: `Swallowing error handler inside \`catch\` left tests green — add a test forcing the try block to fail and assert error handling/recovery.`,
        });
      }
    }

    if (ts.isBinaryExpression(node)) {
      const opKind = node.operatorToken.kind;
      const left = node.left.getText(sf);
      const right = node.right.getText(sf);

      const boundary = BOUNDARY_FLIP[opKind];
      if (boundary) {
        addSite({
          node,
          operatorId: 'BOUNDARY_SHIFT',
          tier: 'HIGH',
          kind: 'expr',
          mutatedText: `${left} ${boundary.to} ${right}`,
          isTopLevel,
          fixHint: `Boundary \`${left} ${boundary.from} ${right}\` survived shift to \`${boundary.to}\` — add an exact boundary test where both sides are equal.`,
        });
      }

      const eq = EQUALITY_FLIP[opKind];
      if (eq) {
        addSite({
          node,
          operatorId: 'EQUALITY_FLIP',
          tier: 'HIGH',
          kind: 'expr',
          mutatedText: `${left} ${eq.to} ${right}`,
          isTopLevel,
          fixHint: `Equality check \`${left} ${eq.from} ${right}\` survived inversion to \`${eq.to}\` — test both matching and non-matching inputs.`,
        });
      }

      const logical = LOGICAL_FLIP[opKind];
      if (logical) {
        addSite({
          node,
          operatorId: 'LOGICAL_OR_RETURN_FLIP',
          tier: 'HIGH',
          kind: 'expr',
          mutatedText: `${left} ${logical.to} ${right}`,
          isTopLevel,
          fixHint: `Logical operator \`${logical.from}\` survived flip to \`${logical.to}\` — add a test where only one operand is true.`,
        });
      }

      if (opKind === ts.SyntaxKind.QuestionQuestionToken) {
        addSite({
          node,
          operatorId: 'LOGICAL_OR_RETURN_FLIP',
          tier: 'HIGH',
          kind: 'expr',
          mutatedText: left,
          isTopLevel,
          fixHint: `Nullish fallback \`${left} ?? ${right}\` survived removal — add a test where \`${left}\` is null or undefined and assert \`${right}\` is used.`,
        });
      }
    }

    if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) {
      // Skip redundant `!cond -> cond` when directly inside an `if (!cond)` (already tested by GUARD_FORCE_TRUE/FALSE)
      const isDirectIfCond = ts.isIfStatement(node.parent) && node.parent.expression === node;
      if (!isDirectIfCond) {
        const operand = node.operand.getText(sf);
        addSite({
          node,
          operatorId: 'LOGICAL_OR_RETURN_FLIP',
          tier: 'HIGH',
          kind: 'expr',
          mutatedText: operand,
          isTopLevel,
          fixHint: `Negation \`!${operand}\` survived removal — verify both truthy and falsy cases of \`${operand}\`.`,
        });
      }
    }

    if (ts.isReturnStatement(node) && node.expression) {
      if (node.expression.kind === ts.SyntaxKind.TrueKeyword) {
        addSite({
          node: node.expression,
          operatorId: 'LOGICAL_OR_RETURN_FLIP',
          tier: 'HIGH',
          kind: 'expr',
          mutatedText: 'false',
          isTopLevel,
          fixHint: `Flipping \`return true\` to \`return false\` went unnoticed — assert the exact boolean return value.`,
        });
      } else if (node.expression.kind === ts.SyntaxKind.FalseKeyword) {
        addSite({
          node: node.expression,
          operatorId: 'LOGICAL_OR_RETURN_FLIP',
          tier: 'HIGH',
          kind: 'expr',
          mutatedText: 'true',
          isTopLevel,
          fixHint: `Flipping \`return false\` to \`return true\` went unnoticed — assert the exact boolean return value.`,
        });
      }
    }

    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && !isContinuedOptionalChain(node)) {
      const receiver = node.expression.expression;
      const methodName = node.expression.name.text;
      const accessOp = node.expression.questionDotToken ? '?.' : '.';
      const callOp = node.questionDotToken ? '?.' : '';
      // Framework-aware async Promise operators
      if (ts.isIdentifier(receiver) && receiver.text === 'Promise' && methodName === 'all' && node.arguments.length >= 1) {
        const argsText = node.arguments.map((a) => a.getText(sf)).join(', ');
        addSite({
          node,
          operatorId: 'ASYNC_PROMISE_DROP',
          tier: 'CRITICAL',
          kind: 'expr',
          mutatedText: `Promise${accessOp}allSettled${callOp}(${argsText})`,
          isTopLevel,
          fixHint: `Mutating \`Promise.all(...)\` to \`Promise.allSettled(...)\` survived — add a test where one concurrent promise rejects and assert the rejection propagates.`,
        });
      } else if (methodName === 'catch' && node.arguments.length >= 1) {
        const recvText = receiver.getText(sf);
        addSite({
          node,
          operatorId: 'ASYNC_PROMISE_DROP',
          tier: 'CRITICAL',
          kind: 'expr',
          mutatedText: recvText,
          isTopLevel,
          fixHint: `Removing \`.catch(...)\` on \`${compactPreview(recvText)}\` went unnoticed — add a test forcing rejection and assert recovery behavior.`,
        });
      } else if ((methodName === 'some' || methodName === 'every') && node.arguments.length >= 1) {
        const flipped = methodName === 'some' ? 'every' : 'some';
        const argsText = node.arguments.map((a) => a.getText(sf)).join(', ');
        const recvText = receiver.getText(sf);
        addSite({
          node,
          operatorId: 'ARRAY_METHOD_FLIP',
          tier: 'HIGH',
          kind: 'expr',
          mutatedText: `${recvText}${accessOp}${flipped}${callOp}(${argsText})`,
          isTopLevel,
          fixHint: `Flipping \`.${methodName}(...)\` to \`.${flipped}(...)\` survived — test a collection where some elements match and others do not.`,
        });
      } else if (methodName === 'filter' && node.arguments.length === 1) {
        const predText = node.arguments[0].getText(sf).replace(/\s+/g, '');
        if (predText !== '()=>true') {
          const recvText = receiver.getText(sf);
          addSite({
            node,
            operatorId: 'ARRAY_METHOD_FLIP',
            tier: 'HIGH',
            kind: 'expr',
            mutatedText: `${recvText}${accessOp}filter${callOp}(() => true)`,
            isTopLevel,
            fixHint: `Bypassing \`.filter(...)\` predicate survived — add a test with items that MUST be excluded by the filter.`,
          });
        }
      }
    }

    if (ts.isConditionalExpression(node)) {
      const whenTrue = node.whenTrue.getText(sf);
      const whenFalse = node.whenFalse.getText(sf);
      const condText = node.condition.getText(sf);
      const inJsxAttr = ts.isJsxExpression(node.parent) && ts.isJsxAttribute(node.parent.parent);
      if (whenTrue !== whenFalse && !inJsxAttr && !isEnvFeatureGuard(condText)) {
        addSite({
          node,
          operatorId: 'TERNARY_BRANCH_FLIP',
          tier: 'HIGH',
          kind: 'expr',
          mutatedText: `${condText} ? ${whenFalse} : ${whenTrue}`,
          isTopLevel,
          fixHint: `Swapping ternary branches \`${compactPreview(node.getText(sf))}\` survived — test both the true and false outcomes.`,
        });
      }
    }

    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && /Error$/.test(node.expression.text)) {
      return;
    }

    ts.forEachChild(node, (child) => visit(child, nextDepth));
  }

  visit(sf, 0);

  sites.sort(
    (a, b) =>
      a.relPath.localeCompare(b.relPath) ||
      a.line - b.line ||
      a.column - b.column ||
      a.operatorId.localeCompare(b.operatorId),
  );
  return sites.map((s, idx) => ({ ...s, id: idx + 1 }));
}

export function selectMutantBudget(mutants: MutantSite[], maxMutants: number): MutantSite[] {
  if (maxMutants <= 0 || mutants.length <= maxMutants) {
    return mutants.map((m, i) => ({ ...m, id: i + 1 }));
  }

  const pickRoundRobin = (pool: MutantSite[], limit: number): MutantSite[] => {
    const byFile = new Map<string, MutantSite[]>();
    for (const m of pool) {
      const list = byFile.get(m.relPath) ?? [];
      list.push(m);
      byFile.set(m.relPath, list);
    }
    const files = [...byFile.keys()].sort();
    const cursors = new Array<number>(files.length).fill(0);
    const picked: MutantSite[] = [];
    let progress = true;
    while (picked.length < limit && progress) {
      progress = false;
      for (let i = 0; i < files.length && picked.length < limit; i++) {
        const list = byFile.get(files[i])!;
        if (cursors[i] < list.length) {
          picked.push(list[cursors[i]++]);
          progress = true;
        }
      }
    }
    return picked;
  };

  const critical = mutants.filter((m) => m.tier === 'CRITICAL');
  const high = mutants.filter((m) => m.tier === 'HIGH');

  const chosen = pickRoundRobin(critical, maxMutants);
  if (chosen.length < maxMutants) {
    chosen.push(...pickRoundRobin(high, maxMutants - chosen.length));
  }

  chosen.sort(
    (a, b) =>
      a.relPath.localeCompare(b.relPath) ||
      a.line - b.line ||
      a.column - b.column ||
      a.operatorId.localeCompare(b.operatorId),
  );
  return chosen.map((m, i) => ({ ...m, id: i + 1 }));
}

export async function planMutants(
  spans: FileDiffSpan[],
  options?: { maxMutants?: number; fileCache?: Map<string, string>; cwd?: string },
): Promise<MutantSite[]> {
  const all: MutantSite[] = [];
  for (const span of spans) {
    if (!fs.existsSync(span.absPath)) continue;
    const content = options?.fileCache?.get(span.absPath) ?? fs.readFileSync(span.absPath, 'utf8');
    options?.fileCache?.set(span.absPath, content);
    all.push(
      ...planMutantsForFile({
        absPath: span.absPath,
        relPath: span.relPath,
        content,
        addedLines: span.addedLines,
        cwd: options?.cwd,
      }),
    );
  }
  return selectMutantBudget(all, options?.maxMutants ?? 0);
}

interface SpanGroup {
  start: number;
  end: number;
  kind: 'expr' | 'stmt';
  mutants: MutantSite[];
}

function collectAsiHazardStarts(relPath: string, content: string, exprStarts: Set<number>): Set<number> {
  const hazards = new Set<number>();
  if (exprStarts.size === 0) return hazards;
  const sf = ts.createSourceFile(relPath, content, ts.ScriptTarget.Latest, true);
  function walk(node: ts.Node): void {
    if (
      ts.isSourceFile(node) ||
      ts.isBlock(node) ||
      ts.isCaseClause(node) ||
      ts.isDefaultClause(node) ||
      ts.isModuleBlock(node)
    ) {
      for (let i = 1; i < node.statements.length; i++) {
        const st = node.statements[i];
        if (ts.isExpressionStatement(st)) {
          const pos = st.getStart(sf);
          if (exprStarts.has(pos)) {
            hazards.add(pos);
          }
        }
      }
    }
    ts.forEachChild(node, walk);
  }
  walk(sf);
  return hazards;
}

export function emitSchemataForFile(
  absPath: string,
  relPath: string,
  content: string,
  mutants: MutantSite[],
  cwd?: string,
): SchemataFileResult {
  if (isPythonFile(relPath)) {
    return emitPythonSchemataForFile(absPath, relPath, content, mutants, cwd);
  }
  const s = new MagicString(content);
  if (mutants.length === 0) {
    const map = s.generateMap({ source: relPath, file: relPath, includeContent: true, hires: false });
    return { absPath, relPath, code: content, map: map.toString(), mutantIds: [] };
  }
  const isTs = TS_EXTS.has(path.extname(absPath).toLowerCase());
  const gRef = isTs ? '(globalThis as any)' : 'globalThis';

  const groupMap = new Map<string, SpanGroup>();
  for (const m of mutants) {
    const key = `${m.kind}:${m.start}:${m.end}`;
    let group = groupMap.get(key);
    if (!group) {
      group = { start: m.start, end: m.end, kind: m.kind, mutants: [] };
      groupMap.set(key, group);
    }
    group.mutants.push(m);
  }

  const groups = [...groupMap.values()].sort((a, b) => {
    const lenDiff = b.end - b.start - (a.end - a.start);
    if (lenDiff !== 0) return lenDiff;
    if (a.start !== b.start) return a.start - b.start;
    return a.kind === 'stmt' ? -1 : 1;
  });

  const exprStarts = new Set(groups.filter((g) => g.kind === 'expr').map((g) => g.start));
  const asiHazards = collectAsiHazardStarts(relPath, content, exprStarts);
  for (const pos of asiHazards) {
    // Prevent JS ASI from parsing wrapped `((__MP_H__(...)))` after a semicolon-less previous statement as a call
    s.appendLeft(pos, ';');
  }

  for (const group of groups) {
    const hitCalls = group.mutants.map((m) => `__MP_H__(${m.id})`).join(',');

    if (group.kind === 'stmt') {
      // Wrap in outer `{ ... }` block so a braceless `if (a) throw e; else b();` never suffers a dangling-else capture
      const checks = group.mutants.map((m) => `${gRef}.__MP_M__!==${m.id}`).join('&&');
      s.appendLeft(group.start, `{if((${hitCalls},${checks})){`);
      s.prependRight(group.end, `}}`);
    } else {
      const branches = group.mutants
        .map((m) => `${gRef}.__MP_M__===${m.id}?(${m.mutatedText}):`)
        .join('');
      s.appendLeft(group.start, `((${hitCalls}),${branches}(`);
      s.prependRight(group.end, `))`);
    }
  }

  s.append(
    `\nfunction __MP_H__(i${isTs ? ': number' : ''}){const g=${gRef};if(g.__MP_M__===0){g.__MP_HIT__?.(i);g.__MP_BC__=(g.__MP_BC__||0)+1;}else if(g.__MP_LIM__&&++g.__MP_C__>g.__MP_LIM__){throw new Error('__MP_HIT_LIMIT__');}}\n`,
  );

  const map = s.generateMap({
    source: relPath,
    file: relPath,
    includeContent: true,
    hires: false,
  });

  return {
    absPath,
    relPath,
    code: s.toString(),
    map: map.toString(),
    mutantIds: mutants.map((m) => m.id),
  };
}

export async function buildSchemataPlan(
  mutants: MutantSite[],
  fileCache?: Map<string, string>,
  cwd?: string,
): Promise<SchemataPlan> {
  const byAbs = new Map<string, MutantSite[]>();
  for (const m of mutants) {
    const list = byAbs.get(m.absPath) ?? [];
    list.push(m);
    byAbs.set(m.absPath, list);
  }

  const filesByAbsPath = new Map<string, SchemataFileResult>();
  for (const [absPath, fileMutants] of byAbs.entries()) {
    const content = fileCache?.get(absPath) ?? fs.readFileSync(absPath, 'utf8');
    const relPath = fileMutants[0].relPath;
    filesByAbsPath.set(absPath, emitSchemataForFile(absPath, relPath, content, fileMutants, cwd));
  }

  return { mutants, filesByAbsPath };
}
