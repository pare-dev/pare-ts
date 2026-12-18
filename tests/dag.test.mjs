import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { defaultConfig } from "../dist/config.js";
import { runAffected, runCheck, runMap } from "../dist/engine.js";

function makeFixture(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pare-ts-dag-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
  return dir;
}

test("DAG resolves tsconfig paths aliases, barrel re-exports, and flags runtime cycles", () => {
  const dir = makeFixture({
    "tsconfig.json": JSON.stringify({
      compilerOptions: {
        baseUrl: ".",
        paths: { "@core/*": ["src/core/*"] },
      },
    }),
    "src/core/index.ts": `export * from "./b.js";\n`,
    "src/core/a.ts": `import { b } from "@core/index";\nexport const a = b + 1;\n`,
    "src/core/b.ts": `import { a } from "./a.js";\nexport const b = a + 1;\n`,
    "node_modules/pkg/evil.ts": `import "./evil.js";\n`,
  });

  try {
    const cfg = defaultConfig();
    const report = runCheck(dir, cfg);
    const cycles = report.diagnostics.filter((d) => d.rule_id === "dag/import-cycle");
    assert.equal(cycles.length, 1);
    assert.match(cycles[0].message, /src\/core\/a\.ts -> src\/core\/index\.ts -> src\/core\/b\.ts -> src\/core\/a\.ts/);

    const modMap = runMap(dir, cfg);
    assert.equal(modMap.some((m) => m.file.includes("node_modules")), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("DAG excludes pure type-only cycles and dynamic import() cycles, but tracks affected tests", () => {
  const dir = makeFixture({
    "src/a.ts": `import type { B } from "./b.js";\nexport interface A { b?: B }\nexport async function load() { return import("./b.js"); }\n`,
    "src/b.ts": `import { type A } from "./a.js";\nexport interface B { a?: A }\n`,
    "tests/a.test.ts": `import assert from "node:assert/strict";\nimport { load } from "../src/a.js";\ntest("loads", () => { assert.ok(load); });\n`,
  });

  try {
    const cfg = defaultConfig();
    const report = runCheck(dir, cfg);
    const cycles = report.diagnostics.filter((d) => d.rule_id === "dag/import-cycle");
    assert.equal(cycles.length, 0);

    const affected = runAffected(dir, cfg, ["src/b.ts"]);
    assert.deepEqual(affected, ["tests/a.test.ts"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
