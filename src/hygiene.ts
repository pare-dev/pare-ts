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

function isTestIdent(node: ts.Expression): boolean {
  return ts.isIdentifier(node) && (node.text === "test" || node.text === "it");
}

function isLeafTestCall(call: ts.CallExpression): boolean {
  const expr = call.expression;
  if (isTestIdent(expr)) return true;
  if (ts.isPropertyAccessExpression(expr)) {
    const prop = expr.name.text;
    if (isTestIdent(expr.expression)) {
      return prop === "only" || prop === "concurrent" || prop === "sequential";
    }
    return false;
  }
  if (ts.isCallExpression(expr) && ts.isPropertyAccessExpression(expr.expression)) {
    return expr.expression.name.text === "each" && isTestIdent(expr.expression.expression);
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
  if (hasRootExpectCall(node.expression)) {
    const terminalProps = new Set(["true", "false", "null", "undefined", "NaN", "exist", "empty", "ok"]);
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

function isBranchingNode(node: ts.Node): boolean {
  return (
    ts.isIfStatement(node) ||
    ts.isForStatement(node) ||
    ts.isForInStatement(node) ||
    ts.isForOfStatement(node) ||
    ts.isWhileStatement(node) ||
    ts.isDoStatement(node) ||
    ts.isCaseClause(node) ||
    ts.isCatchClause(node) ||
    ts.isConditionalExpression(node)
  );
}

function isNestedFunctionNode(node: ts.Node): boolean {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node)
  );
}

function isLogicalBinary(node: ts.Node): boolean {
  if (!ts.isBinaryExpression(node)) return false;
  const op = node.operatorToken.kind;
  return (
    op === ts.SyntaxKind.AmpersandAmpersandToken ||
    op === ts.SyntaxKind.BarBarToken ||
    op === ts.SyntaxKind.QuestionQuestionToken
  );
}

function computeCyclomaticComplexity(body: ts.ConciseBody): number {
  let complexity = 1;
  const visit = (node: ts.Node): void => {
    if (node !== body && isNestedFunctionNode(node)) return;
    if (isBranchingNode(node) || isLogicalBinary(node)) complexity += 1;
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

type EmitFn = (
  ruleId: string,
  level: "error" | "warn",
  pos: number,
  message: string,
  structuralKey: string,
  hint?: string
) => void;

const EQUALITY_OPS = new Set([
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
]);

const ASSERT_EQ_METHODS = new Set(["strictEqual", "equal", "deepStrictEqual", "deepEqual"]);
const EXPECT_EQ_METHODS = new Set(["toBe", "toEqual", "toStrictEqual"]);

function isSameOrBothConst(a: ts.Expression, b: ts.Expression, sf: ts.SourceFile): boolean {
  return normExprText(a, sf) === normExprText(b, sf) || (isConstantLiteral(a) && isConstantLiteral(b));
}

function checkObjectIsTautology(node: ts.CallExpression, sf: ts.SourceFile, level: "error" | "warn", emit: EmitFn): boolean {
  const expr = node.expression;
  if (!ts.isPropertyAccessExpression(expr) || !ts.isIdentifier(expr.expression)) return false;
  if (expr.expression.text !== "Object" || expr.name.text !== "is" || node.arguments.length !== 2) return false;
  if (normExprText(node.arguments[0]!, sf) === normExprText(node.arguments[1]!, sf)) {
    emit("hygiene/tautological-check", level, node.getStart(sf), `Tautological Object.is comparison: ${normExprText(node, sf)}`, `taut:${normExprText(node, sf)}`);
  }
  return true;
}

function checkAssertTautology(node: ts.CallExpression, sf: ts.SourceFile, level: "error" | "warn", emit: EmitFn): boolean {
  const expr = node.expression;
  const isAssertFn = ts.isIdentifier(expr) && expr.text === "assert";
  const isAssertProp = ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.expression) && expr.expression.text === "assert";
  if (!isAssertFn && !isAssertProp) return false;

  if ((isAssertFn || (isAssertProp && expr.name.text === "ok")) && node.arguments.length >= 1) {
    if (evalConstBool(node.arguments[0]!) === true) {
      emit("hygiene/tautological-check", level, node.getStart(sf), `Tautological assertion: ${normExprText(node, sf)}`, `taut:${normExprText(node, sf)}`);
    }
    return true;
  }
  if (isAssertProp && ASSERT_EQ_METHODS.has(expr.name.text) && node.arguments.length >= 2) {
    if (isSameOrBothConst(node.arguments[0]!, node.arguments[1]!, sf)) {
      emit("hygiene/tautological-check", level, node.getStart(sf), `Tautological assertion: ${normExprText(node, sf)}`, `taut:${normExprText(node, sf)}`);
    }
    return true;
  }
  return false;
}

function checkExpectTautology(node: ts.CallExpression, sf: ts.SourceFile, level: "error" | "warn", emit: EmitFn): void {
  const expr = node.expression;
  if (!ts.isPropertyAccessExpression(expr) || !ts.isCallExpression(expr.expression)) return;
  if (!ts.isIdentifier(expr.expression.expression) || expr.expression.expression.text !== "expect") return;
  if (!EXPECT_EQ_METHODS.has(expr.name.text) || expr.expression.arguments.length !== 1 || node.arguments.length !== 1) return;
  if (isSameOrBothConst(expr.expression.arguments[0]!, node.arguments[0]!, sf)) {
    emit("hygiene/tautological-check", level, node.getStart(sf), `Tautological expectation: ${normExprText(node, sf)}`, `taut:${normExprText(node, sf)}`);
  }
}

function checkTautologicalCall(
  node: ts.CallExpression,
  sf: ts.SourceFile,
  level: "error" | "warn",
  emit: EmitFn
): void {
  if (checkObjectIsTautology(node, sf, level, emit)) return;
  if (checkAssertTautology(node, sf, level, emit)) return;
  checkExpectTautology(node, sf, level, emit);
}

function checkTautologicalNode(
  node: ts.Node,
  sf: ts.SourceFile,
  level: "error" | "warn",
  emit: EmitFn
): void {
  if (ts.isBinaryExpression(node) && EQUALITY_OPS.has(node.operatorToken.kind)) {
    const left = normExprText(node.left, sf);
    const right = normExprText(node.right, sf);
    if (left === right || (isConstantLiteral(node.left) && isConstantLiteral(node.right))) {
      emit("hygiene/tautological-check", level, node.getStart(sf), `Tautological comparison: ${normExprText(node, sf)}`, `taut:${normExprText(node, sf)}`);
    }
  } else if (ts.isCallExpression(node)) {
    checkTautologicalCall(node, sf, level, emit);
  } else if (ts.isIfStatement(node)) {
    const cond = evalConstBool(node.expression);
    if (cond !== null) {
      emit("hygiene/tautological-check", level, node.getStart(sf), `Constant condition in test guard: if (${cond})`, `taut:if:${cond}:${normExprText(node.thenStatement, sf).slice(0, 40)}`);
    }
  }
}

function checkIgnoredErrorNode(
  node: ts.Node,
  sf: ts.SourceFile,
  extraAsserts: ReadonlySet<string>,
  emit: EmitFn
): void {
  if (ts.isCatchClause(node)) {
    const block = node.block;
    if (block.statements.length === 0) {
      emit("test/ignored-error", "error", node.getStart(sf), "Empty catch block silently ignores errors in test", `ignored-catch:${getLineCol(sf, node.getStart(sf)).line}`);
    } else if (node.variableDeclaration && ts.isIdentifier(node.variableDeclaration.name)) {
      const errName = node.variableDeclaration.name.text;
      if (!identifierUsedInNode(errName, block) && !blockHasThrowOrAssert(block, extraAsserts)) {
        emit("test/ignored-error", "error", node.getStart(sf), `Catch block ignores caught error '${errName}' without rethrowing or asserting`, `ignored-catch-var:${errName}`);
      }
    }
  } else if (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    node.expression.name.text === "catch" &&
    node.arguments.length >= 1 &&
    isSwallowedCatchHandler(node.arguments[0]!)
  ) {
    emit("test/ignored-error", "error", node.getStart(sf), "Swallowed promise rejection in .catch() handler", `ignored-promise-catch:${normExprText(node, sf)}`);
  }
}

export function evaluateHygieneRules(
  relPath: string,
  sf: ts.SourceFile,
  cfg: HygieneRulesConfig
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const inTest = isTestFile(relPath);
  const extraAsserts = new Set(cfg.extra_assert_calls);

  const emit: EmitFn = (ruleId, level, pos, message, structuralKey, hint) => {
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
    if (inTest) {
      if (ts.isCallExpression(node) && isLeafTestCall(node) && cfg["assertionless-test"] !== "off") {
        const cb = getTestCallback(node);
        if (cb && !bodyHasReachableAssertion(cb.body, extraAsserts)) {
          const name = getTestName(node, sf);
          emit("hygiene/assertionless-test", cfg["assertionless-test"], node.getStart(sf), `Test '${name}' contains no reachable assertions`, `assertionless:${name}`, "Add an explicit assertion (e.g., assert.strictEqual or expect(...).toBe(...))");
        }
      }
      if (cfg["tautological-check"] !== "off") {
        checkTautologicalNode(node, sf, cfg["tautological-check"], emit);
      }
      checkIgnoredErrorNode(node, sf, extraAsserts, emit);
    }

    if (cfg["max-complexity"] !== "off" && isNestedFunctionNode(node) && (node as ts.FunctionLikeDeclaration).body) {
      const complexity = computeCyclomaticComplexity((node as ts.FunctionLikeDeclaration).body!);
      if (complexity > cfg.max_complexity) {
        const fnName = getFunctionDisplayName(node);
        emit("hygiene/max-complexity", cfg["max-complexity"], node.getStart(sf), `Function '${fnName}' has cyclomatic complexity ${complexity} (max: ${cfg.max_complexity})`, `complexity:${fnName}`, "Extract helper functions or simplify branching");
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sf);
  return diagnostics;
}
