import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { defaultConfig } from "../dist/config.js";
import { runCheck } from "../dist/engine.js";

test("scale: prunes junk node_modules, analyzes 150-module DAG, and masks 40 coverage files deterministically", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pare-ts-scale-"));
  try {
    // 1. Junk node_modules tree that must be pruned before parsing
    for (let i = 0; i < 100; i += 1) {
      const p = path.join(dir, "node_modules", `pkg-${i}`, "index.ts");
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, `// @ts-ignore\nexport const x = ${i};\n`, "utf8");
    }

    // 2. 150-module linear DAG (acyclic)
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    for (let i = 0; i < 150; i += 1) {
      const imp = i > 0 ? `import { v${i - 1} } from "./m${i - 1}.js";\n` : "";
      const body = i > 0 ? `export const v${i} = v${i - 1} + 1;\n` : `export const v0 = 1;\n`;
      fs.writeFileSync(path.join(dir, "src", `m${i}.ts`), imp + body, "utf8");
    }

    // 3. 40-file coverage masking fixture
    const covFiles = {};
    for (let i = 0; i < 40; i += 1) {
      const rel = `src/m${i}.ts`;
      covFiles[rel] = {
        executed_lines: [1, 2],
        missing_lines: [],
        executed_branches: [],
        missing_branches: [],
      };
    }
    const covPath = path.join(dir, "coverage.json");
    fs.writeFileSync(
      covPath,
      JSON.stringify({ meta: { producer: "scale", version: "0.1.0" }, files: covFiles }),
      "utf8"
    );

    const cfg = defaultConfig();
    cfg.rules.dag["import-budget"] = "off";
    const t0 = performance.now();
    const r1 = runCheck(dir, cfg, [], { coveragePath: covPath });
    const r2 = runCheck(dir, cfg, [], { coveragePath: covPath });
    const elapsedMs = performance.now() - t0;

    assert.equal(r1.summary.errors, 0);
    assert.equal(r1.summary.strong_warnings, 0);
    assert.deepEqual(r1, r2);
    assert.ok(elapsedMs < 10000, `Scale check took too long: ${elapsedMs.toFixed(1)}ms`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
