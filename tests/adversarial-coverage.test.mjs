import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { main } from "../dist/cli.js";
import { defaultConfig, effectiveFileFloors } from "../dist/config.js";
import { evalGuardText, evaluateCoverageRules, parseCoverageArtifact } from "../dist/coverage.js";

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pare-ts-adv-cov-"));
}

test("adversarial coverage: malformed/truncated LCOV, empty Istanbul JSON, duplicate SF, Windows paths", () => {
  const dir = makeTempDir();
  try {
    const lcovPath = path.join(dir, "weird.lcov");
    fs.writeFileSync(
      lcovPath,
      [
        "TN:suite",
        "SF:src\\win\\file.ts",
        "DA:1,1",
        "DA:notanumber,1",
        "BRDA:1,0,0,1",
        "BRDA:bad,0,0,1",
        "end_of_record",
        "SF:src/win/file.ts",
        "DA:1,2",
        "end_of_record",
      ].join("\n"),
      "utf8"
    );
    const parsed = parseCoverageArtifact(lcovPath, dir);
    assert.equal(parsed.files.has("src/win/file.ts"), true);
    assert.deepEqual(parsed.files.get("src/win/file.ts").executed_lines, [1]);

    const emptyIst = path.join(dir, "empty.json");
    fs.writeFileSync(emptyIst, "{}", "utf8");
    const emptyCov = parseCoverageArtifact(emptyIst, dir);
    assert.equal(emptyCov.files.size, 0);
    assert.equal(evaluateCoverageRules(emptyCov, defaultConfig().rules.coverage).length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("adversarial coverage: overlapping groups vs file_min precedence and complex three-valued masking", () => {
  const covCfg = {
    ...defaultConfig().rules.coverage,
    line_floor: 70,
    branch_floor: 65,
    groups: { "src/core/*": 95, "src/*": 80 },
    file_min: null,
  };
  assert.deepEqual(effectiveFileFloors(covCfg, "src/core/a.ts"), { lineFloor: 95, branchFloor: 95 });
  assert.deepEqual(effectiveFileFloors({ ...covCfg, file_min: 99 }, "src/core/a.ts"), {
    lineFloor: 99,
    branchFloor: 99,
  });

  const env = { "process.platform": "linux", "process.arch": "x64" };
  assert.equal(evalGuardText('process.platform === "linux" && process.arch !== "arm64"', env), true);
  assert.equal(evalGuardText('!(UNKNOWN_VAR === "x")', env), null);
});

test("adversarial config: malformed pare.toml exits 2", () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, ".git"));
    for (const bad of [
      'version = "unterminated\n',
      "[rules.coverage]\nline_floor = 100.1\n",
      "[rules.coverage]\nbranch_floor = -0.1\n",
      "[rules.dag]\nunknown_nested = true\n",
    ]) {
      fs.writeFileSync(path.join(dir, "pare.toml"), bad, "utf8");
      const code = main(["check"], { stdout: () => {}, stderr: () => {}, cwd: dir });
      assert.equal(code, 2, `Expected exit 2 for:\n${bad}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
