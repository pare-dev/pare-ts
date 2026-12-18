import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { defaultConfig } from "../dist/config.js";
import { runCheck } from "../dist/engine.js";

function makeFixture(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pare-ts-hygiene-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
  return dir;
}

test("hygiene flags assertionless tests, bare expect(), dead if(false) assertions, and ignored errors", () => {
  const dir = makeFixture({
    "tests/bad.test.ts": `
import assert from "node:assert/strict";

describe("suite", () => {
  it.skip("skipped", () => {});
  it.todo("todo");

  it("bare expect", () => {
    expect(42);
  });

  it("dead assertion", () => {
    if (false) {
      assert.fail("unreachable");
    }
  });

  it("ignored catch and promise", async () => {
    try {
      throw new Error("boom");
    } catch {}
    await Promise.reject(new Error("x")).catch(() => {});
    assert.ok(1 === 1);
  });
});
`,
  });

  try {
    const report = runCheck(dir, defaultConfig());
    const ids = report.diagnostics.map((d) => d.rule_id);
    assert.equal(ids.filter((id) => id === "hygiene/assertionless-test").length, 2);
    assert.ok(ids.includes("hygiene/tautological-check"));
    assert.equal(ids.filter((id) => id === "test/ignored-error").length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("hygiene accepts valid assertions, custom helpers, and flags max-complexity", () => {
  const dir = makeFixture({
    "tests/good.test.ts": `
import assert from "node:assert/strict";
test("valid node assert", () => { assert.strictEqual(got, want); });
it("valid expect matcher", () => { expect(got).toBe(want); });
it("valid custom helper", () => { verifyPayload(got); });
`,
    "src/complex.ts": `
export function overlyComplex(x: number): number {
  if (x === 1) return 1;
  if (x === 2) return 2;
  if (x === 3) return 3;
  if (x === 4) return 4;
  return x > 5 && x < 10 ? 5 : 0;
}
`,
  });

  try {
    const cfg = defaultConfig();
    cfg.rules.hygiene.max_complexity = 4;
    const report = runCheck(dir, cfg);
    assert.equal(report.diagnostics.filter((d) => d.rule_id === "hygiene/assertionless-test").length, 0);
    const complex = report.diagnostics.filter((d) => d.rule_id === "hygiene/max-complexity");
    assert.equal(complex.length, 1);
    assert.match(complex[0].message, /overlyComplex/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
