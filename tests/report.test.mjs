import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildReport,
  computeFingerprint,
  encodeJson,
  encodeSarif,
  encodeText,
  exitCodeForReport,
  filterReport,
  formatReport,
  loadBaseline,
  matchRulePattern,
  writeBaseline,
} from "../dist/report.js";

test("report summary distinguishes unsuppressed strong warnings from suppressed_unreasoned", () => {
  const report = buildReport([
    {
      rule_id: "hygiene/generated-code",
      severity: "warning",
      strength: "strong",
      suppressed: false,
      suppression_reason: null,
      file: "src\\gen\\types.d.ts",
      line: 1,
      col: 1,
      message: "Generated file detected",
      fingerprint: computeFingerprint("hygiene/generated-code", "src/gen/types.d.ts"),
    },
    {
      rule_id: "dedup/near-ast-clone",
      severity: "warning",
      strength: "strong",
      suppressed: true,
      suppression_reason: null,
      file: "src/a.ts",
      line: 10,
      col: 1,
      message: "Near clone",
      fingerprint: computeFingerprint("dedup/near-ast-clone", "fn:a"),
    },
    {
      rule_id: "dag/import-cycle",
      severity: "note",
      strength: "weak",
      suppressed: true,
      suppression_reason: "legacy bridge",
      file: "src/b.ts",
      line: 2,
      col: 1,
      message: "Import cycle",
      fingerprint: computeFingerprint("dag/import-cycle", "a->b->a"),
    },
  ]);

  assert.equal(report.schema_version, "0.1");
  assert.equal(report.tool, "pare-ts");
  assert.equal(report.diagnostics[0].file, "src/a.ts");
  assert.equal(report.diagnostics[2].file, "src/gen/types.d.ts");
  assert.equal(report.summary.errors, 0);
  assert.equal(report.summary.strong_warnings, 2);
  assert.equal(report.summary.weak_warnings, 1);
  assert.equal(report.summary.suppressed_unreasoned, 1);
  assert.equal(report.summary.suppressed_reasoned, 1);
  assert.equal(exitCodeForReport(report, false), 0);
  assert.equal(exitCodeForReport(report, true), 1);
});

test("encodeText, encodeJson, and encodeSarif produce valid structured output", () => {
  const report = buildReport([
    {
      rule_id: "hygiene/tautological-check",
      severity: "error",
      strength: "hard",
      suppressed: false,
      suppression_reason: null,
      file: "tests/a.test.ts",
      line: 5,
      col: 3,
      message: "Tautological comparison x === x",
      fingerprint: computeFingerprint("hygiene/tautological-check", "x===x"),
      hint: "Compare against an expected value instead",
    },
  ]);

  const text = encodeText(report);
  assert.match(text, /tests\/a\.test\.ts:5:3: error \[hygiene\/tautological-check\]/);
  assert.match(text, /hint: Compare against an expected value instead/);

  const json = JSON.parse(encodeJson(report));
  assert.equal(json.summary.errors, 1);
  assert.match(json.diagnostics[0].fingerprint, /^sha256:[0-9a-f]{64}$/);

  const sarif = JSON.parse(encodeSarif(report));
  assert.equal(sarif.version, "2.1.0");
  assert.equal(sarif.runs[0].tool.driver.name, "pare-ts");
  assert.equal(sarif.runs[0].results[0].ruleId, "hygiene/tautological-check");
  assert.equal(sarif.runs[0].results[0].level, "error");
});

test("filterReport supports select, ignore, strict promotion, and baseline filtering", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pare-ts-baseline-"));
  try {
    const report = buildReport([
      {
        rule_id: "dedup/near-ast-clone",
        severity: "warning",
        strength: "strong",
        suppressed: false,
        suppression_reason: null,
        file: "src/a.ts",
        line: 4,
        col: 1,
        message: "Clone",
        fingerprint: computeFingerprint("dedup/near-ast-clone", "clone1"),
      },
      {
        rule_id: "dag/import-budget",
        severity: "warning",
        strength: "strong",
        suppressed: false,
        suppression_reason: null,
        file: "src/b.ts",
        line: 1,
        col: 1,
        message: "Budget exceeded",
        fingerprint: computeFingerprint("dag/import-budget", "budget1"),
      },
    ]);

    const selected = filterReport(report, { select: ["dedup/*"], strict: true });
    assert.equal(selected.diagnostics.length, 1);
    assert.equal(selected.diagnostics[0].severity, "error");
    assert.equal(selected.diagnostics[0].strength, "hard");

    const baselinePath = path.join(dir, ".pare-baseline.json");
    writeBaseline(baselinePath, selected);
    const loaded = loadBaseline(baselinePath);
    const afterBaseline = filterReport(report, { baseline: loaded });
    assert.equal(afterBaseline.diagnostics.length, 1);
    assert.equal(afterBaseline.diagnostics[0].rule_id, "dag/import-budget");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
