import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import ts from "typescript";
import { VERSION } from "../dist/index.js";

const ROOT = process.cwd();
const SRC_DIR = path.join(ROOT, "src");

function listTsFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listTsFiles(full));
    else if (entry.name.endsWith(".ts")) out.push(full);
  }
  return out.sort();
}

test("meta: src/ imports only node: builtins, typescript, or relative modules", () => {
  for (const file of listTsFiles(SRC_DIR)) {
    const text = fs.readFileSync(file, "utf8");
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    ts.forEachChild(sf, (node) => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        const spec = node.moduleSpecifier.text;
        const ok =
          spec.startsWith("node:") ||
          spec === "typescript" ||
          spec.startsWith("./") ||
          spec.startsWith("../");
        assert.equal(ok, true, `Disallowed import '${spec}' in ${path.relative(ROOT, file)}`);
      }
    });
  }
});

test("meta: src/ contains zero coverage bypass comments", () => {
  const forbidden = /(?:c8|v8|istanbul)\s+ignore|node:coverage\s+disable/i;
  for (const file of listTsFiles(SRC_DIR)) {
    const text = fs.readFileSync(file, "utf8");
    assert.equal(
      forbidden.test(text),
      false,
      `Coverage bypass comment found in ${path.relative(ROOT, file)}`
    );
  }
});

test("meta: package.json version matches src/index.ts and SKILL.md exists", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  assert.equal(pkg.version, VERSION);
  assert.equal(pkg.name, "pare-ts");
  assert.equal(fs.existsSync(path.join(ROOT, "skills/pare-ts/SKILL.md")), true);
});

test("meta: package.json has no lifecycle install scripts and files excludes standalone installers", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const scripts = pkg.scripts ?? {};
  for (const hook of ["preinstall", "install", "postinstall", "prepare"]) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(scripts, hook),
      false,
      `Disallowed npm lifecycle script '${hook}' in package.json`
    );
  }
  const files = Array.isArray(pkg.files) ? pkg.files : [];
  for (const entry of files) {
    assert.equal(
      /(?:^|\/)(?:install|setup)\.(?:sh|ps1|bat|cmd|js|mjs|cjs)$/i.test(entry),
      false,
      `Disallowed standalone installer in package.json#files: ${entry}`
    );
  }
});
