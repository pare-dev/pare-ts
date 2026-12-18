import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  ConfigError,
  applyInlineConfig,
  effectiveFileFloors,
  loadConfig,
  parseToml,
} from "../dist/config.js";

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pare-ts-config-"));
}

test("parseToml parses tables, inline tables, arrays, primitives, and comments", () => {
  const raw = parseToml(`
    # Top comment
    version = 1

    [project]
    include = ["src", "tests"] # inline comment
    preset = "strict"

    [rules.coverage]
    line_floor = 85.5
    groups = { "src/core/*" = 95.0, "src/cli/*" = 70 }

    [rules.coverage.env]
    "process.platform" = "linux"
    "API_LEVEL" = 34
    "IS_CI" = true
  `);

  assert.equal(raw.version, 1);
  assert.deepEqual(raw.project.include, ["src", "tests"]);
  assert.equal(raw.project.preset, "strict");
  assert.equal(raw.rules.coverage.line_floor, 85.5);
  assert.deepEqual(raw.rules.coverage.groups, { "src/core/*": 95, "src/cli/*": 70 });
  assert.deepEqual(raw.rules.coverage.env, {
    "process.platform": "linux",
    API_LEVEL: 34,
    IS_CI: true,
  });
});

test("loadConfig discovers package.json pare fallback and respects precedence", () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, ".git"));
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({
        name: "fixture",
        pare: {
          rules: {
            coverage: {
              line_floor: 82,
              branch_floor: 76,
              groups: { "src/core/*": 90 },
            },
          },
        },
      }),
      "utf8"
    );

    const cfg = loadConfig(dir);
    assert.equal(cfg.rules.coverage.line_floor, 82);
    assert.equal(cfg.rules.coverage.branch_floor, 76);
    assert.deepEqual(effectiveFileFloors(cfg.rules.coverage, "src/core/engine.ts"), {
      lineFloor: 90,
      branchFloor: 90,
    });
    assert.deepEqual(effectiveFileFloors(cfg.rules.coverage, "src/util/fmt.ts"), {
      lineFloor: 82,
      branchFloor: 76,
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("effectiveFileFloors enforces file_min > groups > global line_floor/branch_floor", () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, ".git"));
    fs.writeFileSync(
      path.join(dir, "pare.toml"),
      `
[rules.coverage]
line_floor = 80.0
branch_floor = 75.0
file_min = 95.0

[rules.coverage.groups]
"src/core/*" = 90.0
`,
      "utf8"
    );
    const cfg = loadConfig(dir);
    assert.deepEqual(effectiveFileFloors(cfg.rules.coverage, "src/core/a.ts"), {
      lineFloor: 95,
      branchFloor: 95,
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("applyInlineConfig cannot relax [governance] locks", () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, ".git"));
    fs.writeFileSync(
      path.join(dir, "pare.toml"),
      `
[governance]
inline_config = "allow"
require_suppression_reason = true
forbid_inline_suppressions = true
`,
      "utf8"
    );
    const base = loadConfig(dir);
    const merged = applyInlineConfig(
      base,
      `
[governance]
require_suppression_reason = false
forbid_inline_suppressions = false

[rules.dedup]
similar-signature = "off"
`
    );
    assert.equal(merged.governance.require_suppression_reason, true);
    assert.equal(merged.governance.forbid_inline_suppressions, true);
    assert.equal(merged.rules.dedup["similar-signature"], "off");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("loadConfig rejects unknown keys and out-of-range floors with ConfigError", () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, ".git"));
    fs.writeFileSync(path.join(dir, "pare.toml"), `unknown_top = true\n`, "utf8");
    assert.throws(() => loadConfig(dir), ConfigError);

    fs.writeFileSync(path.join(dir, "pare.toml"), `[rules.coverage]\nline_floor = 105\n`, "utf8");
    assert.throws(() => loadConfig(dir), ConfigError);

    fs.writeFileSync(path.join(dir, "pare.toml"), `[rules.coverage]\nbranch_floor = -1\n`, "utf8");
    assert.throws(() => loadConfig(dir), ConfigError);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
