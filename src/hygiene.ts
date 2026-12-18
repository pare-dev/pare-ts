import ts from "typescript";
import type { HygieneRulesConfig } from "./config.js";
import { computeFingerprint, type Diagnostic } from "./report.js";
import { isTestFile } from "./workspace.js";

function getLineCol(sf: ts.SourceFile, pos: number): { line: number; col: number } {
  const lc = sf.getLineAndCharacterOfPosition(pos);
  return { line: lc.line + 1, col: lc.character + 1 };
}

function normExprText(node: ts.Node, sf: ts.SourceFile): string {
  return node.getText(sf).replace(/\s+/g, " ").trim();
}

function isConstantLiteral(node: ts.Expression): boolean {
  if (
    ts.isNumericLiteral(node) ||
    ts.isStringLiteral(node) ||
    ts.isNoSubstitutionTemplateLiteral(node) ||
    node.kind === ts.SyntaxKind.TrueKeyword ||
    node.kind === ts.SyntaxKind.FalseKeyword ||
    node.kind === ts.SyntaxKind.NullKeyword
  ) {
    return true;
  }
  if (
    ts.isPrefixUnaryExpression(node) &&
    (node.operator === ts.SyntaxKind.MinusToken || node.operator === ts.SyntaxKind.PlusToken) &&
    ts.isNumericLiteral(node.operand)
  ) {
    return true;
  }
  return false;
}

function evalConstBool(expr: ts.Expression): boolean | null {
  if (expr.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (expr.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (ts.isParenthesizedExpression(expr)) return evalConstBool(expr.expression);
  if (ts.isPrefixUnaryExpression(expr) && expr.operator === ts.SyntaxKind.ExclamationToken) {
    const inner = evalConstBool(expr.operand);
    return inner === null ? null : !inner;
  }
  return null;
}

function isLeafTestCall(call: ts.CallExpression): boolean {
  const expr = call.expression;
  if (ts.isIdentifier(expr)) {
    return expr.text === "test" || expr.text === "it";
  }
  if (ts.isPropertyAccessExpression(expr)) {
    const prop = expr.name.text;
    if (prop === "skip" || prop === "todo") return false;
    if (ts.isIdentifier(expr.expression)) {
      const base = expr.expression.text;
      if (base === "test" || base === "it") {
        return prop === "only" || prop === "concurrent" || prop === "sequential";
      }
    }
  }
  if (ts.isCallExpression(expr) && ts.isPropertyAccessExpression(expr.expression)) {
    const prop = expr.expression.name.text;
    if (prop === "each" && ts.isIdentifier(expr.expression.expression)) {
      const base = expr.expression.expression.text;
      return base === "test" || base === "it";
    }
  }
  return false;
}

function getTestCallback(call: ts.CallExpression): ts.ArrowFunction | ts.FunctionExpression | null {
  for (let i = call.arguments.length - 1; i >= 0; i -= 1) {
    const arg = call.arguments[i];
    if (arg && (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg))) {
      return arg;
    }
  }
  return null;
}

function getTestName(call: ts.CallExpression, sf: ts.SourceFile): string {
  const first = call.arguments[0];
  if (first && ts.isStringLiteral(first)) return first.text;
  return normExprText(call.expression, sf);
}

function hasRootExpectCall(expr: ts.Expression): boolean {
  let cur: ts.Expression = expr;
  while (true) {
    if (ts.isPropertyAccessExpression(cur)) {
      cur = cur.expression;
    } else if (ts.isCallExpression(cur)) {
      if (ts.isIdentifier(cur.expression) && (cur.expression.text === "expect" || cur.expression.text === "expectTypeOf")) {
        return true;
      }
      cur = cur.expression;
    } else {
      return false;
    }
  }
}

function isChaiChain(node: ts.PropertyAccessExpression): boolean {
  const text = node.name.text;
  if (text === "should") return true;
  if (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "should") {
    return true;
  }
  if (hasRootExpectCall(node.expression)) {
    // Terminal Chai property assertions like `expect(x).to.be.true`
    const terminalProps = new Set([
      "true",
      "false",
      "null",
      "undefined",
      "NaN",
      "exist",
      "empty",
      "ok",
    ]);
    return terminalProps.has(text);
  }
  return false;
}

function isRecognisedAssertionCall(
  call: ts.CallExpression,
  extraAsserts: ReadonlySet<string>
): boolean {
  const expr = call.expression;

  // Bare `expect(x)` without a matcher does NOT count as an assertion
  if (ts.isIdentifier(expr)) {
    const name = expr.text;
    if (name === "expect" || name === "expectTypeOf") return false;
    if (name === "assert") return true;
    if (/^(?:assert|verify|check)[A-Z_]/.test(name)) return true;
    return extraAsserts.has(name);
  }

  if (ts.isPropertyAccessExpression(expr)) {
    const method = expr.name.text;
    // `assert.strictEqual(...)`, `assert.equal(...)`, etc.
    if (ts.isIdentifier(expr.expression) && expr.expression.text === "assert") {
      return true;
    }
    // `expect(x).toBe(y)`, `expect(x).not.toThrow()`, `expect(p).resolves.toEqual(...)`
    if (hasRootExpectCall(expr.expression)) {
      return true;
    }
    // `x.should.equal(y)`
    if (
      ts.isPropertyAccessExpression(expr.expression) &&
      expr.expression.name.text === "should"
    ) {
      return true;
    }
    // Project-local helper methods like `helper.assertValid(...)` or configured extra_assert_calls
    if (/^(?:assert|verify|check)[A-Z_]/.test(method) || extraAsserts.has(method)) {
      return true;
    }
  }

  return false;
}

function bodyHasReachableAssertion(
  body: ts.ConciseBody,
  extraAsserts: ReadonlySet<string>
): boolean {
  let found = false;

  const visit = (node: ts.Node): void => {
    if (found) return;

    if (ts.isIfStatement(node)) {
      const cond = evalConstBool(node.expression);
      if (cond === false) {
        if (node.elseStatement) visit(node.elseStatement);
        return;
      }
      if (cond === true) {
        visit(node.thenStatement);
        return;
      }
    }

    if (ts.isCallExpression(node) && isRecognisedAssertionCall(node, extraAsserts)) {
      found = true;
      return;
    }
    if (ts.isPropertyAccessExpression(node) && isChaiChain(node)) {
      found = true;
      return;
    }

    ts.forEachChild(node, visit);
  };

  visit(body);
  return found;
}

function identifierUsedInNode(name: string, root: ts.Node): boolean {
  let used = false;
  const visit = (n: ts.Node): void => {
    if (used) return;
    if (ts.isIdentifier(n) && n.text === name) {
      used = true;
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(root);
  return used;
}

function blockHasThrowOrAssert(block: ts.Block, extraAsserts: ReadonlySet<string>): boolean {
  let found = false;
  const visit = (n: ts.Node): void => {
    if (found) return;
    if (ts.isThrowStatement(n)) {
      found = true;
      return;
    }
    if (ts.isCallExpression(n) && isRecognisedAssertionCall(n, extraAsserts)) {
      found = true;
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(block);
  return found;
}

function isSwallowedCatchHandler(arg: ts.Expression): boolean {
  if (!ts.isArrowFunction(arg) && !ts.isFunctionExpression(arg)) return false;
  const body = arg.body;
  if (ts.isBlock(body)) {
    return body.statements.length === 0;
  }
  if (
    body.kind === ts.SyntaxKind.NullKeyword ||
    (ts.isIdentifier(body) && body.text === "undefined")
  ) {
    return true;
  }
  return false;
}

function computeCyclomaticComplexity(body: ts.ConciseBody): number {
  let complexity = 1;
  const visit = (node: ts.Node): void => {
    // Do not fold nested function bodies into outer complexity
    if (
      node !== body &&
      (ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node) ||
        ts.isMethodDeclaration(node))
    ) {
      return;
    }
    if (
      ts.isIfStatement(node) ||
      ts.isForStatement(node) ||
      ts.isForInStatement(node) ||
      ts.isForOfStatement(node) ||
      ts.isWhileStatement(node) ||
      ts.isDoStatement(node) ||
      ts.isCaseClause(node) ||
      ts.isCatchClause(node) ||
      ts.isConditionalExpression(node)
    ) {
      complexity += 1;
    } else if (ts.isBinaryExpression(node)) {
      const op = node.operatorToken.kind;
      if (
        op === ts.SyntaxKind.AmpersandAmpersandToken ||
        op === ts.SyntaxKind.BarBarToken ||
        op === ts.SyntaxKind.QuestionQuestionToken
      ) {
        complexity += 1;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(body);
  return complexity;
}

function getFunctionDisplayName(node: ts.Node): string {
  if (ts.isFunctionDeclaration(node) && node.name) return node.name.text;
  if (ts.isMethodDeclaration(node) && ts.isIdentifier(node.name)) return node.name.text;
  if (
    (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) &&
    node.parent &&
    ts.isVariableDeclaration(node.parent) &&
    ts.isIdentifier(node.parent.name)
  ) {
    return node.parent.name.text;
  }
  return "<anonymous>";
}

export function evaluateHygieneRules(
  relPath: string,
  sf: ts.SourceFile,
  cfg: HygieneRulesConfig
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const inTest = isTestFile(relPath);
  const extraAsserts = new Set(cfg.extra_assert_calls);

  const emit = (
    ruleId: string,
    level: "error" | "warn",
    pos: number,
    message: string,
    structuralKey: string,
    hint?: string
  ): void => {
    const { line, col } = getLineCol(sf, pos);
    diagnostics.push({
      rule_id: ruleId,
      severity: level === "error" ? "error" : "warning",
      strength: level === "error" ? "hard" : "strong",
      suppressed: false,
      suppression_reason: null,
      file: relPath,
      line,
      col,
      message,
      fingerprint: computeFingerprint(ruleId, `${relPath}:${structuralKey}`),
      ...(hint ? { hint } : {}),
    });
  };

  const visit = (node: ts.Node): void => {
    // 1. Test-only rules
    if (inTest) {
      if (ts.isCallExpression(node) && isLeafTestCall(node)) {
        const cb = getTestCallback(node);
        if (cb && cfg["assertionless-test"] !== "off") {
          if (!bodyHasReachableAssertion(cb.body, extraAsserts)) {
            const name = getTestName(node, sf);
            emit(
              "hygiene/assertionless-test",
              cfg["assertionless-test"],
              node.getStart(sf),
              `Test '${name}' contains no reachable assertions`,
              `assertionless:${name}`,
              "Add an explicit assertion (e.g., assert.strictEqual or expect(...).toBe(...))"
            );
          }
        }
      }

      if (cfg["tautological-check"] !== "off") {
        // Self-comparison or constant literal comparison
        if (ts.isBinaryExpression(node)) {
          const op = node.operatorToken.kind;
          if (
            op === ts.SyntaxKind.EqualsEqualsToken ||
            op === ts.SyntaxKind.EqualsEqualsEqualsToken ||
            op === ts.SyntaxKind.ExclamationEqualsToken ||
            op === ts.SyntaxKind.ExclamationEqualsEqualsToken
          ) {
            const left = normExprText(node.left, sf);
            const right = normExprText(node.right, sf);
            if (left === right || (isConstantLiteral(node.left) && isConstantLiteral(node.right))) {
              emit(
                "hygiene/tautological-check",
                cfg["tautological-check"],
                node.getStart(sf),
                `Tautological comparison: ${normExprText(node, sf)}`,
                `taut:${normExprText(node, sf)}`
              );
            }
          }
        }

        // Object.is(x, x)
        if (
          ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          ts.isIdentifier(node.expression.expression) &&
          node.expression.expression.text === "Object" &&
          node.expression.name.text === "is" &&
          node.arguments.length === 2
        ) {
          const a0 = node.arguments[0]!;
          const a1 = node.arguments[1]!;
          if (normExprText(a0, sf) === normExprText(a1, sf)) {
            emit(
              "hygiene/tautological-check",
              cfg["tautological-check"],
              node.getStart(sf),
              `Tautological Object.is comparison: ${normExprText(node, sf)}`,
              `taut:${normExprText(node, sf)}`
            );
          }
        }

        // assert.ok(true), assert(true), assert.strictEqual(x, x), assert.strictEqual(1, 1)
        if (ts.isCallExpression(node)) {
          const expr = node.expression;
          if (
            ((ts.isIdentifier(expr) && expr.text === "assert") ||
              (ts.isPropertyAccessExpression(expr) &&
                ts.isIdentifier(expr.expression) &&
                expr.expression.text === "assert" &&
                expr.name.text === "ok")) &&
            node.arguments.length >= 1
          ) {
            const first = node.arguments[0]!;
            if (evalConstBool(first) === true) {
              emit(
                "hygiene/tautological-check",
                cfg["tautological-check"],
                node.getStart(sf),
                `Tautological assertion: ${normExprText(node, sf)}`,
                `taut:${normExprText(node, sf)}`
              );
            }
          } else if (
            ts.isPropertyAccessExpression(expr) &&
            ts.isIdentifier(expr.expression) &&
            expr.expression.text === "assert" &&
            (expr.name.text === "strictEqual" ||
              expr.name.text === "equal" ||
              expr.name.text === "deepStrictEqual" ||
              expr.name.text === "deepEqual") &&
            node.arguments.length >= 2
          ) {
            const a0 = node.arguments[0]!;
            const a1 = node.arguments[1]!;
            if (
              normExprText(a0, sf) === normExprText(a1, sf) ||
              (isConstantLiteral(a0) && isConstantLiteral(a1))
            ) {
              emit(
                "hygiene/tautological-check",
                cfg["tautological-check"],
                node.getStart(sf),
                `Tautological assertion: ${normExprText(node, sf)}`,
                `taut:${normExprText(node, sf)}`
              );
            }
          } else if (
            ts.isPropertyAccessExpression(expr) &&
            ts.isCallExpression(expr.expression) &&
            ts.isIdentifier(expr.expression.expression) &&
            expr.expression.expression.text === "expect" &&
            (expr.name.text === "toBe" ||
              expr.name.text === "toEqual" ||
              expr.name.text === "toStrictEqual") &&
            expr.expression.arguments.length === 1 &&
            node.arguments.length === 1
          ) {
            const actual = expr.expression.arguments[0]!;
            const expected = node.arguments[0]!;
            if (
              normExprText(actual, sf) === normExprText(expected, sf) ||
              (isConstantLiteral(actual) && isConstantLiteral(expected))
            ) {
              emit(
                "hygiene/tautological-check",
                cfg["tautological-check"],
                node.getStart(sf),
                `Tautological expectation: ${normExprText(node, sf)}`,
                `taut:${normExprText(node, sf)}`
              );
            }
          }
        }

        // Dead / vacuous if (false) or if (true) guards in tests
        if (ts.isIfStatement(node)) {
          const cond = evalConstBool(node.expression);
          if (cond !== null) {
            emit(
              "hygiene/tautological-check",
              cfg["tautological-check"],
              node.getStart(sf),
              `Constant condition in test guard: if (${cond})`,
              `taut:if:${cond}:${normExprText(node.thenStatement, sf).slice(0, 40)}`
            );
          }
        }
      }

      // test/ignored-error
      if (ts.isCatchClause(node)) {
        const block = node.block;
        if (block.statements.length === 0) {
          emit(
            "test/ignored-error",
            "error",
            node.getStart(sf),
            "Empty catch block silently ignores errors in test",
            `ignored-catch:${getLineCol(sf, node.getStart(sf)).line}`
          );
        } else if (node.variableDeclaration && ts.isIdentifier(node.variableDeclaration.name)) {
          const errName = node.variableDeclaration.name.text;
          if (!identifierUsedInNode(errName, block) && !blockHasThrowOrAssert(block, extraAsserts)) {
            emit(
              "test/ignored-error",
              "error",
              node.getStart(sf),
              `Catch block ignores caught error '${errName}' without rethrowing or asserting`,
              `ignored-catch-var:${errName}`
            );
          }
        }
      } else if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "catch" &&
        node.arguments.length >= 1 &&
        isSwallowedCatchHandler(node.arguments[0]!)
      ) {
        emit(
          "test/ignored-error",
          "error",
          node.getStart(sf),
          "Swallowed promise rejection in .catch() handler",
          `ignored-promise-catch:${normExprText(node, sf)}`
        );
      }
    }

    // 2. Cyclomatic complexity (hygiene/max-complexity)
    if (
      cfg["max-complexity"] !== "off" &&
      (ts.isFunctionDeclaration(node) ||
        ts.isMethodDeclaration(node) ||
        ts.isArrowFunction(node) ||
        ts.isFunctionExpression(node)) &&
      node.body
    ) {
      const complexity = computeCyclomaticComplexity(node.body);
      if (complexity > cfg.max_complexity) {
        const fnName = getFunctionDisplayName(node);
        emit(
          "hygiene/max-complexity",
          cfg["max-complexity"],
          node.getStart(sf),
          `Function '${fnName}' has cyclomatic complexity ${complexity} (max: ${cfg.max_complexity})`,
          `complexity:${fnName}`,
          "Extract helper functions or simplify branching"
        );
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sf);
  return diagnostics;
}
