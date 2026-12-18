import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { VERSION } from "../dist/index.js";

test("CLI --version outputs package version", () => {
  const out = execFileSync(process.execPath, ["bin/cli.js", "--version"], {
    encoding: "utf8",
  }).trim();
  assert.equal(out, `pare-ts ${VERSION}`);
});
