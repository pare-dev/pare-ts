import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import ts from "typescript";

const OPERATOR_MUTATIONS = new Map([
  [ts.SyntaxKind.GreaterThanToken, ts.SyntaxKind.LessThanEqualsToken],
  [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken],
  [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken],
]);

function generateMutants(sourceCode) {
  const sf = ts.createSourceFile("target.ts", sourceCode, ts.ScriptTarget.Latest, true);
  const targets = [];
  const collect = (node) => {
    if (ts.isBinaryExpression(node) && OPERATOR_MUTATIONS.has(node.operatorToken.kind)) {
      targets.push({ pos: node.pos, end: node.end, op: node.operatorToken.kind });
    }
    ts.forEachChild(node, collect);
  };
  collect(sf);

  const printer = ts.createPrinter();
  return targets.map((t, idx) => {
    const transformer = (ctx) => (root) => {
      const visit = (node) => {
        if (
          ts.isBinaryExpression(node) &&
          node.pos === t.pos &&
          node.end === t.end &&
          node.operatorToken.kind === t.op
        ) {
          const replacementOp = OPERATOR_MUTATIONS.get(t.op);
          return ctx.factory.createBinaryExpression(node.left, replacementOp, node.right);
        }
        return ts.visitEachChild(node, visit, ctx);
      };
      return ts.visitNode(root, visit);
    };
    const res = ts.transform(sf, [transformer]);
    const printed = printer.printFile(res.transformed[0]);
    res.dispose();
    return { id: idx, code: printed };
  });
}

test("mutation: 100% kill rate on exitCodeForReport and matchRulePattern decision logic", async () => {
  const snippet = `
export function exitCodeForReport(report, failOnWarn) {
  if (report.summary.errors > 0) return 1;
  if (failOnWarn && report.summary.strong_warnings > 0) return 1;
  return 0;
}
export function matchRulePattern(pattern, ruleId) {
  if (pattern === ruleId) return true;
  if (pattern.endsWith("/*")) {
    return ruleId.startsWith(pattern.slice(0, -1));
  }
  return false;
}
`;

  const mutants = generateMutants(snippet);
  assert.ok(mutants.length >= 4, "Expected at least 4 AST mutants");

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pare-ts-mut-"));
  let killed = 0;
  try {
    for (const m of mutants) {
      const modPath = path.join(dir, `mutant-${m.id}.mjs`);
      fs.writeFileSync(modPath, m.code, "utf8");
      const mod = await import(pathToFileURL(modPath).href);

      let survived = true;
      try {
        assert.equal(mod.exitCodeForReport({ summary: { errors: 0, strong_warnings: 0 } }, false), 0);
        assert.equal(mod.exitCodeForReport({ summary: { errors: 1, strong_warnings: 0 } }, false), 1);
        assert.equal(mod.exitCodeForReport({ summary: { errors: 0, strong_warnings: 1 } }, false), 0);
        assert.equal(mod.exitCodeForReport({ summary: { errors: 0, strong_warnings: 1 } }, true), 1);
        assert.equal(mod.matchRulePattern("dag/import-cycle", "dag/import-cycle"), true);
        assert.equal(mod.matchRulePattern("dag/import-cycle", "dag/other"), false);
        assert.equal(mod.matchRulePattern("dag/*", "dag/import-cycle"), true);
      } catch {
        survived = false;
        killed += 1;
      }
      assert.equal(survived, false, `Mutant #${m.id} survived:\n${m.code}`);
    }
    assert.equal(killed, mutants.length);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("mutation: 100% kill rate on coverage masking/precedence, governance/suppression, and hygiene logic", async () => {
  const snippet = `
export function effectiveFloor(fileMin, groupFloor, globalFloor) {
  if (fileMin !== null) return fileMin;
  if (groupFloor !== null) return groupFloor;
  return globalFloor;
}
export function evalAnd(l, r) {
  if (l === false || r === false) return false;
  if (l === true && r === true) return true;
  return null;
}
export function suppressionSeverity(forbidInline, requireReason, reason) {
  if (forbidInline) return "error";
  if (reason === null && requireReason) return "error";
  if (reason === null) return "warning";
  return "note";
}
export function isTautology(left, right, leftConst, rightConst) {
  return left === right || (leftConst && rightConst);
}
`;

  const mutants = generateMutants(snippet);
  assert.ok(mutants.length >= 9, `Expected at least 9 AST mutants, got ${mutants.length}`);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pare-ts-mut2-"));
  let killed = 0;
  try {
    for (const m of mutants) {
      const modPath = path.join(dir, `mutant2-${m.id}.mjs`);
      fs.writeFileSync(modPath, m.code, "utf8");
      const mod = await import(pathToFileURL(modPath).href);

      let survived = true;
      try {
        assert.equal(mod.effectiveFloor(95, 90, 80), 95);
        assert.equal(mod.effectiveFloor(null, 90, 80), 90);
        assert.equal(mod.effectiveFloor(null, null, 80), 80);

        assert.equal(mod.evalAnd(false, true), false);
        assert.equal(mod.evalAnd(true, false), false);
        assert.equal(mod.evalAnd(true, true), true);
        assert.equal(mod.evalAnd(true, null), null);

        assert.equal(mod.suppressionSeverity(true, false, "ok"), "error");
        assert.equal(mod.suppressionSeverity(false, true, null), "error");
        assert.equal(mod.suppressionSeverity(false, false, null), "warning");
        assert.equal(mod.suppressionSeverity(false, true, "reason"), "note");

        assert.equal(mod.isTautology("x", "x", false, false), true);
        assert.equal(mod.isTautology("1", "2", true, true), true);
        assert.equal(mod.isTautology("got", "want", false, false), false);
        assert.equal(mod.isTautology("got", "1", false, true), false);
      } catch {
        survived = false;
        killed += 1;
      }
      assert.equal(survived, false, `Mutant #${m.id} survived:\n${m.code}`);
    }
    assert.equal(killed, mutants.length);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
