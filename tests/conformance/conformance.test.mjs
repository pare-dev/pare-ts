import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import ts from "typescript";
import {
  applyInlineConfig,
  applyRawConfig,
  defaultConfig,
  effectiveFileFloors,
} from "../../dist/config.js";
import { evalGuardText } from "../../dist/coverage.js";
import { applySuppressions, parseDirectives } from "../../dist/directives.js";
import { evaluateHygieneRules } from "../../dist/hygiene.js";
import { buildReport, computeFingerprint, exitCodeForReport } from "../../dist/report.js";
import { main } from "../../dist/cli.js";

const CASES_DIR = path.resolve(process.cwd(), "../pare-spec/conformance/cases");
const HAS_SPEC = fs.existsSync(CASES_DIR);

function readCaseFile(name) {
  return JSON.parse(fs.readFileSync(path.join(CASES_DIR, name), "utf8"));
}

function asCommentDirective(raw) {
  const trimmed = raw.trim();
  return trimmed.startsWith("//") ? trimmed : `// ${trimmed}`;
}

test("conformance: exit-codes.json", { skip: !HAS_SPEC }, () => {
  const suite = readCaseFile("exit-codes.json");
  for (const c of suite.cases) {
    if (c.flags.includes("--nonexistent-flag")) {
      const code = main(["check", ...c.flags], { stdout: () => {}, stderr: () => {} });
      assert.equal(code, c.expected_exit_code, c.id);
      continue;
    }
    const diags = [];
    for (let i = 0; i < c.errors; i += 1) {
      diags.push({
        rule_id: "dag/import-cycle",
        severity: "error",
        strength: "hard",
        suppressed: false,
        suppression_reason: null,
        file: "src/a.ts",
        line: i + 1,
        col: 1,
        message: "err",
        fingerprint: computeFingerprint("dag/import-cycle", `e${i}`),
      });
    }
    for (let i = 0; i < c.strong_warnings; i += 1) {
      diags.push({
        rule_id: "dedup/near-ast-clone",
        severity: "warning",
        strength: "strong",
        suppressed: false,
        suppression_reason: null,
        file: "src/a.ts",
        line: i + 1,
        col: 1,
        message: "warn",
        fingerprint: computeFingerprint("dedup/near-ast-clone", `w${i}`),
      });
    }
    for (let i = 0; i < c.weak_warnings; i += 1) {
      diags.push({
        rule_id: "dedup/near-ast-clone",
        severity: "note",
        strength: "weak",
        suppressed: true,
        suppression_reason: "documented",
        file: "src/a.ts",
        line: i + 1,
        col: 1,
        message: "note",
        fingerprint: computeFingerprint("dedup/near-ast-clone", `n${i}`),
      });
    }
    const report = buildReport(diags);
    const code = exitCodeForReport(report, c.flags.includes("--fail-on-warn"));
    assert.equal(code, c.expected_exit_code, c.id);
  }
});

test("conformance: governance-locks.json", { skip: !HAS_SPEC }, () => {
  const suite = readCaseFile("governance-locks.json");
  for (const c of suite.cases) {
    const repoCfg = applyRawConfig(defaultConfig(), c.repo_config, { allowGovernance: true });
    const fileCfg = applyInlineConfig(repoCfg, c.inline_metadata_block);

    if (c.directive) {
      const directives = parseDirectives(asCommentDirective(c.directive));
      const baseDiag = {
        rule_id: c.directive.includes("tracker-test-name")
          ? "hygiene/tracker-test-name"
          : "dedup/similar-signature",
        severity: "error",
        strength: "hard",
        suppressed: false,
        suppression_reason: null,
        file: "src/a.ts",
        line: 1,
        col: 1,
        message: "msg",
        fingerprint: computeFingerprint("dedup/similar-signature", c.id),
      };
      const [res] = applySuppressions([baseDiag], directives, fileCfg.governance);
      assert.equal(res.severity, c.expected_severity, c.id);
      assert.equal(res.strength, c.expected_strength, c.id);
      const report = buildReport([res]);
      assert.equal(exitCodeForReport(report, false), c.expected_exit_code, c.id);
    } else {
      const level = fileCfg.rules.dedup["similar-signature"];
      const sev = level === "error" ? "error" : "warning";
      const str = level === "error" ? "hard" : "strong";
      assert.equal(sev, c.expected_severity, c.id);
      assert.equal(str, c.expected_strength, c.id);
    }
  }
});

test("conformance: suppression-visibility.json", { skip: !HAS_SPEC }, () => {
  const suite = readCaseFile("suppression-visibility.json");
  for (const c of suite.cases) {
    const directives = parseDirectives(asCommentDirective(c.directive));
    const ruleId = c.rule_id ?? "dedup/near-ast-clone";
    const baseDiag = {
      rule_id: ruleId,
      severity: "error",
      strength: "hard",
      suppressed: false,
      suppression_reason: null,
      file: "src/a.ts",
      line: 1,
      col: 1,
      message: "msg",
      fingerprint: computeFingerprint(ruleId, c.id),
    };
    const gov = {
      inline_config: "allow",
      forbid_inline_suppressions: false,
      require_suppression_reason: c.require_suppression_reason,
    };
    const [res] = applySuppressions([baseDiag], directives, gov);
    assert.equal(res.suppressed, c.expected.suppressed, c.id);
    assert.equal(res.suppression_reason, c.expected.suppression_reason, c.id);
    assert.equal(res.severity, c.expected.severity, c.id);
    assert.equal(res.strength, c.expected.strength, c.id);
    const report = buildReport([res]);
    assert.equal(exitCodeForReport(report, false), c.expected.exit_code, c.id);
    if (c.expected.exit_code_with_fail_on_warn !== undefined) {
      assert.equal(exitCodeForReport(report, true), c.expected.exit_code_with_fail_on_warn, c.id);
    }
  }
});

test("conformance: tautological-check.json", { skip: !HAS_SPEC }, () => {
  const suite = readCaseFile("tautological-check.json");
  const cfg = defaultConfig().rules.hygiene;
  for (const c of suite.cases) {
    let code = "";
    if (c.guard_expr) {
      code = `test("dead", () => { if (false) { assert.fail("unreachable"); } });\n`;
    } else if (c.expr === "assert True") {
      code = `test("t", () => { assert.ok(true); });\n`;
    } else {
      code = `test("t", () => { assert.ok(${c.expr}); });\n`;
    }
    const sf = ts.createSourceFile("tests/t.test.ts", code, ts.ScriptTarget.Latest, true);
    const diags = evaluateHygieneRules("tests/t.test.ts", sf, cfg);
    const ids = diags.map((d) => d.rule_id);
    if (c.expected_rule_ids) {
      for (const expectedId of c.expected_rule_ids) {
        assert.ok(ids.includes(expectedId), `${c.id}: missing ${expectedId} in ${ids}`);
      }
    } else if (c.expected_violation) {
      assert.ok(ids.includes(c.expected_rule_id), `${c.id}: expected ${c.expected_rule_id}`);
    } else {
      assert.equal(ids.includes(c.expected_rule_id), false, `${c.id}: unexpected violation`);
    }
  }
});

test("conformance: coverage-env-masking.json", { skip: !HAS_SPEC }, () => {
  const suite = readCaseFile("coverage-env-masking.json");
  for (const c of suite.cases) {
    const val = evalGuardText(c.guard_expr, c.env);
    assert.equal(val, c.expected_guard_value, c.id);
    assert.equal(val === false, c.expected_then_branch_masked, c.id);
    assert.equal(val === true, c.expected_else_branch_masked, c.id);
  }
});

test("conformance: coverage-floor-precedence.json", { skip: !HAS_SPEC }, () => {
  const suite = readCaseFile("coverage-floor-precedence.json");
  for (const c of suite.cases) {
    const cfg = applyRawConfig(defaultConfig(), { rules: { coverage: c.config } }, { allowGovernance: true });
    const floors = effectiveFileFloors(cfg.rules.coverage, c.file);
    if (c.expected_effective_floor !== undefined) {
      assert.equal(floors.lineFloor, c.expected_effective_floor, c.id);
      assert.equal(floors.branchFloor, c.expected_effective_floor, c.id);
    } else {
      assert.equal(floors.lineFloor, c.expected_effective_line_floor, c.id);
      assert.equal(floors.branchFloor, c.expected_effective_branch_floor, c.id);
    }
  }
});
