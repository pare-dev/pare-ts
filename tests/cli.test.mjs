import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { main } from "../dist/cli.js";

function runCli(argv, cwd) {
  let stdout = "";
  let stderr = "";
  const code = main(argv, {
    stdout: (s) => {
      stdout += s;
    },
    stderr: (s) => {
      stderr += s;
    },
    cwd,
  });
  return { code, stdout, stderr };
}

test("CLI returns exit 0 for --version, check, map, affected, and skill install --dry-run", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pare-ts-cli-"));
  try {
    const ver = runCli(["--version"], dir);
    assert.equal(ver.code, 0);
    assert.equal(ver.stdout.trim(), "pare-ts 0.0.1");

    const checkJson = runCli(["check", "--format", "json"], dir);
    assert.equal(checkJson.code, 0);
    const parsed = JSON.parse(checkJson.stdout);
    assert.equal(parsed.tool, "pare-ts");
    assert.equal(parsed.summary.errors, 0);

    const mapRes = runCli(["map"], dir);
    assert.equal(mapRes.code, 0);

    const affectedRes = runCli(["affected"], dir);
    assert.equal(affectedRes.code, 0);

    const skillRes = runCli(["skill", "install", "--dest", dir, "--dry-run"], dir);
    assert.equal(skillRes.code, 0);
    assert.match(skillRes.stdout, /dry-run/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI returns exit 2 for unknown flags, unknown commands, and invalid config", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pare-ts-cli-err-"));
  try {
    const unknownFlag = runCli(["check", "--nonexistent-flag"], dir);
    assert.equal(unknownFlag.code, 2);
    assert.match(unknownFlag.stderr, /Unknown flag/);

    const unknownCmd = runCli(["bogus"], dir);
    assert.equal(unknownCmd.code, 2);

    fs.mkdirSync(path.join(dir, ".git"));
    fs.writeFileSync(path.join(dir, "pare.toml"), "invalid_key = 1\n", "utf8");
    const badCfg = runCli(["check"], dir);
    assert.equal(badCfg.code, 2);
    assert.match(badCfg.stderr, /Unknown config key/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
