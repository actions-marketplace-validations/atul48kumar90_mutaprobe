import fs from 'node:fs';
import ts from 'typescript';
import type { FileDiffSpan, MutantKind, MutantOperatorId, MutantSite, Severity } from './types.js';

const LOGGER_RECEIVERS = new Set(['console', 'logger', 'log']);
const LOGGER_CALLEES = new Set(['debug', 'trace']);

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
  if (ts.isCallExpression(node) && isLoggerCall(node)) {
    return true;
  }
  return false;
}

export function planMutantsForFile(file: {
  absPath: string;
  relPath: string;
  content: string;
  addedLines: Set<number>;
}): MutantSite[] {
  const { absPath, relPath, content, addedLines } = file;
  const sf = ts.createSourceFile(relPath, content, ts.ScriptTarget.Latest, true);
  const sites: MutantSite[] = [];
  let nextId = 1;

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
    const originalText = content.slice(start, end);
    if (!originalText.trim() || originalText === input.mutatedText) return;

    sites.push({
      id: nextId++,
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
    if (isPrunedNode(node)) return;

    const isTopLevel = functionDepth === 0;
    const nextDepth = isFunctionLike(node) ? functionDepth + 1 : functionDepth;

    // 1. Guard conditions (`if (cond)`) + 2. Early return guard (`if (cond) return ...`)
    if (ts.isIfStatement(node)) {
      const cond = node.expression;
      const condText = cond.getText(sf);
      if (cond.kind !== ts.SyntaxKind.TrueKeyword && cond.kind !== ts.SyntaxKind.FalseKeyword) {
        addSite({
          node: cond,
          operatorId: 'GUARD_FORCE_TRUE',
          tier: 'CRITICAL',
          kind: 'expr',
          mutatedText: 'true',
          isTopLevel,
          fixHint: `Guard \`if (${condText})\` survived being forced true — add a test where \`${condText}\` is false and assert the branch does NOT run.`,
        });
        addSite({
          node: cond,
          operatorId: 'GUARD_FORCE_FALSE',
          tier: 'CRITICAL',
          kind: 'expr',
          mutatedText: 'false',
          isTopLevel,
          fixHint: `Guard \`if (${condText})\` survived being forced false — add a test where \`${condText}\` is true and assert the guarded behavior runs.`,
        });
      }

      if (!node.elseStatement) {
        let earlyReturn: ts.ReturnStatement | null = null;
        if (ts.isReturnStatement(node.thenStatement)) {
          earlyReturn = node.thenStatement;
        } else if (
          ts.isBlock(node.thenStatement) &&
          node.thenStatement.statements.length === 1 &&
          ts.isReturnStatement(node.thenStatement.statements[0])
        ) {
          earlyReturn = node.thenStatement.statements[0];
        }
        if (earlyReturn) {
          addSite({
            node: earlyReturn,
            operatorId: 'EARLY_RETURN_DROP',
            tier: 'CRITICAL',
            kind: 'stmt',
            mutatedText: '{}',
            isTopLevel,
            fixHint: `Early exit \`${earlyReturn.getText(sf)}\` survived removal — add a test triggering this early return and assert the returned value and skipped side effects.`,
          });
        }
      }
    }

    // 3. Throw drop
    if (ts.isThrowStatement(node)) {
      addSite({
        node,
        operatorId: 'THROW_DROP',
        tier: 'CRITICAL',
        kind: 'stmt',
        mutatedText: '{}',
        isTopLevel,
        fixHint: `Error \`${node.getText(sf)}\` survived removal — add a test triggering the failure path and assert it throws/rejects.`,
      });
    }

    // 4. Await drop
    if (ts.isAwaitExpression(node)) {
      const inner = node.expression.getText(sf);
      addSite({
        node,
        operatorId: 'AWAIT_DROP',
        tier: 'CRITICAL',
        kind: 'expr',
        mutatedText: inner,
        isTopLevel,
        fixHint: `Dropping \`await\` on \`${inner}\` went unnoticed — assert on the resolved value or post-await state.`,
      });
    }

    // 5. Catch block swallow
    if (ts.isCatchClause(node) && node.block.statements.length > 0) {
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

    // 6, 7, 8a. Binary operators: boundary, equality, logical, nullish coalescing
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

    // 8b. Prefix `!expr` drop
    if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) {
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

    // 8c. Return boolean flip (`return true` <-> `return false`)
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

    // Do not walk into `new Error(...)` arguments (prevents error-message string noise)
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
    const picked: MutantSite[] = [];
    let progress = true;
    while (picked.length < limit && progress) {
      progress = false;
      for (const f of files) {
        if (picked.length >= limit) break;
        const next = byFile.get(f)!.shift();
        if (next) {
          picked.push(next);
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
  options?: { maxMutants?: number },
): Promise<MutantSite[]> {
  const all: MutantSite[] = [];
  for (const span of spans) {
    if (!fs.existsSync(span.absPath)) continue;
    const content = fs.readFileSync(span.absPath, 'utf8');
    all.push(
      ...planMutantsForFile({
        absPath: span.absPath,
        relPath: span.relPath,
        content,
        addedLines: span.addedLines,
      }),
    );
  }
  return selectMutantBudget(all, options?.maxMutants ?? 0);
}
