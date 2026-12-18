import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import ts from "typescript";
import { defaultConfig } from "../dist/config.js";
import {
  evalGuardText,
  evaluateCoverageRules,
  parseCoverageArtifact,
} from "../dist/coverage.js";
import { runCheck } from "../dist/engine.js";

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pare-ts-cov-"));
}

test("coverage parses Istanbul coverage-final.json, LCOV, and pare-coverage.json with --show-missing", () => {
  const dir = makeTempDir();
  try {
    // 1. Istanbul JSON
    const istanbulPath = path.join(dir, "coverage-final.json");
    fs.writeFileSync(
      istanbulPath,
      JSON.stringify({
        [path.join(dir, "src/a.ts")]: {
          path: path.join(dir, "src/a.ts"),
          statementMap: {
            "0": { start: { line: 1 } },
            "1": { start: { line: 2 } },
          },
          s: { "0": 1, "1": 0 },
          branchMap: {
            "0": {
              loc: { start: { line: 2 } },
              locations: [{ start: { line: 2 } }, { start: { line: 4 } }],
            },
          },
          b: { "0": [1, 0] },
        },
      }),
      "utf8"
    );

    const cov = parseCoverageArtifact(istanbulPath, dir);
    const cfg = defaultConfig().rules.coverage;
    cfg.line_floor = 90;
    cfg.branch_floor = 90;
    const diags = evaluateCoverageRules(cov, cfg, { showMissing: true });
    assert.equal(diags.some((d) => d.rule_id === "coverage/file-floor"), true);
    assert.equal(diags.some((d) => d.rule_id === "coverage/project-floor"), true);
    const fileDiag = diags.find((d) => d.rule_id === "coverage/file-floor");
    assert.match(fileDiag.hint, /missing lines: 2/);
    assert.match(fileDiag.hint, /missing branches: \[2->4\]/);

    // 2. LCOV
    const lcovPath = path.join(dir, "lcov.info");
    fs.writeFileSync(
      lcovPath,
      `SF:src/a.ts\nDA:1,1\nDA:2,1\nBRDA:2,0,0,1\nBRDA:2,0,1,1\nend_of_record\n`,
      "utf8"
    );
    const lcov = parseCoverageArtifact(lcovPath, dir);
    assert.equal(evaluateCoverageRules(lcov, cfg).length, 0);

    // 3. Native pare-coverage.json
    const nativePath = path.join(dir, "coverage.json");
    fs.writeFileSync(
      nativePath,
      JSON.stringify({
        meta: { producer: "test", version: "0.1.0" },
        files: {
          "src/a.ts": {
            executed_lines: [1, 2],
            missing_lines: [],
            executed_branches: [[2, 3]],
            missing_branches: [],
          },
        },
      }),
      "utf8"
    );
    const nativeCov = parseCoverageArtifact(nativePath, dir);
    assert.equal(evaluateCoverageRules(nativeCov, cfg).length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("coverage masks inactive process.platform branches via three-valued static evaluation", () => {
  const dir = makeTempDir();
  try {
    const srcCode = `export function f() {\n  if (process.platform === "win32") {\n    return 1;\n  }\n  return 2;\n}\n`;
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src/plat.ts"), srcCode, "utf8");
    const covPath = path.join(dir, "coverage.json");
    fs.writeFileSync(
      covPath,
      JSON.stringify({
        meta: { producer: "test", version: "0.1.0" },
        files: {
          "src/plat.ts": {
            executed_lines: [1, 2, 5],
            missing_lines: [3],
            executed_branches: [[2, 5]],
            missing_branches: [[2, 3]],
          },
        },
      }),
      "utf8"
    );

    const cfg = defaultConfig();
    cfg.rules.coverage.line_floor = 100;
    cfg.rules.coverage.branch_floor = 100;
    cfg.rules.coverage.env = { "process.platform": "linux" };
    const report = runCheck(dir, cfg, [], { coverageOnly: true, coveragePath: covPath });
    assert.equal(report.summary.errors, 0);
    assert.equal(report.summary.strong_warnings, 0);

    assert.equal(evalGuardText("process.platform === 'linux' && process.arch === 'x64'", {
      "process.platform": "linux",
      "process.arch": "x64",
    }), true);
    assert.equal(evalGuardText("!(process.platform === 'win32')", { "process.platform": "linux" }), true);
    assert.equal(evalGuardText("UNKNOWN_FLAG === 'on'", {}), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
