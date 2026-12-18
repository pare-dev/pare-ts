import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { installSkill } from "../dist/skills/install.js";

test("installSkill supports dry-run, directory dest, skip_if_unchanged, and overwrite", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pare-ts-skill-"));
  try {
    const dry = installSkill({ dest: dir, dryRun: true });
    assert.equal(dry.status, "dry-run");
    assert.equal(dry.destPath, path.join(dir, "SKILL.md"));
    assert.equal(fs.existsSync(dry.destPath), false);

    const installed = installSkill({ dest: dir });
    assert.equal(installed.status, "installed");
    assert.equal(fs.existsSync(installed.destPath), true);

    const unchanged = installSkill({ dest: installed.destPath });
    assert.equal(unchanged.status, "unchanged");

    fs.writeFileSync(installed.destPath, "modified content\n", "utf8");
    const overwritten = installSkill({ dest: installed.destPath });
    assert.equal(overwritten.status, "installed");
    assert.notEqual(fs.readFileSync(installed.destPath, "utf8"), "modified content\n");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
