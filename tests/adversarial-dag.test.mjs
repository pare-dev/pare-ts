import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { defaultConfig } from "../dist/config.js";
import { runAffected, runCheck } from "../dist/engine.js";

function makeFixture(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pare-ts-adv-dag-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
  return dir;
}

test("adversarial DAG: deep barrel re-export cycle and mixed type+value import cycle", () => {
  const dir = makeFixture({
    "src/a.ts": `import { b } from "./barrel/index.js";\nexport const a = b + 1;\n`,
    "src/barrel/index.ts": `export * from "./sub/index.js";\n`,
    "src/barrel/sub/index.ts": `export { b } from "../../b.js";\n`,
    "src/b.ts": `import { type T, a } from "./a.js";\nexport type { T };\nexport const b = a + 1;\n`,
  });
  try {
    const report = runCheck(dir, defaultConfig());
    const cycles = report.diagnostics.filter((d) => d.rule_id === "dag/import-cycle");
    assert.equal(cycles.length, 1);
    assert.match(cycles[0].message, /src\/a\.ts -> src\/barrel\/index\.ts -> src\/barrel\/sub\/index\.ts -> src\/b\.ts -> src\/a\.ts/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("adversarial DAG: pure export type * and dynamic import() vs static require() and non-literal import()", () => {
  const dir = makeFixture({
    "src/t1.ts": `export type * from "./t2.js";\nexport async function dyn(p: string) { await import("./t2.js"); return import(p); }\n`,
    "src/t2.ts": `import type { X } from "./t1.js";\nexport type X = number;\n`,
    "src/r1.ts": `const r2 = require("./r2");\nexport const v1 = r2.v2;\n`,
    "src/r2.ts": `const r1 = require("./r1");\nexport const v2 = r1.v1;\n`,
    "tests/dyn.test.ts": `import assert from "node:assert/strict";\nimport { dyn } from "../src/t1.js";\ntest("dyn", () => { assert.ok(dyn); });\n`,
  });
  try {
    const cfg = defaultConfig();
    const report = runCheck(dir, cfg);
    const cycles = report.diagnostics.filter((d) => d.rule_id === "dag/import-cycle");
    assert.equal(cycles.length, 1);
    assert.match(cycles[0].message, /src\/r1\.ts -> src\/r2\.ts -> src\/r1\.ts/);
    assert.deepEqual(runAffected(dir, cfg, ["src/t2.ts"]), ["tests/dyn.test.ts"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("adversarial DAG: broken relative imports and JSONC tsconfig comments degrade cleanly", () => {
  const dir = makeFixture({
    "tsconfig.json": `{\n  // JSONC comment\n  "compilerOptions": {\n    "baseUrl": ".",\n    "paths": { "@app/*": ["src/*"] }\n  }\n}\n`,
    "src/main.ts": `import { missing } from "./does-not-exist.js";\nexport const x = missing;\n`,
  });
  try {
    const report = runCheck(dir, defaultConfig());
    assert.equal(report.summary.errors, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
