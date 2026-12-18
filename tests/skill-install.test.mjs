import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { defaultSkillDestPath, installSkill, resolveSkillDestPath } from "../dist/skills/install.js";

test("installSkill supports dry-run, directory dest, skip_if_unchanged, and overwrite", () => {
  assert.match(defaultSkillDestPath(), /SKILL\.md$/);
  assert.equal(resolveSkillDestPath(), defaultSkillDestPath());
  assert.match(resolveSkillDestPath("/tmp/nonexistent-dir/custom.md"), /custom\.md$/);
  assert.match(resolveSkillDestPath("/tmp/nonexistent-dir"), /SKILL\.md$/);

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
