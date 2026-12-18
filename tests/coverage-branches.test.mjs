import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import ts from "typescript";
import { main } from "../dist/cli.js";
import {
  ConfigError,
  applyInlineConfig,
  applyRawConfig,
  defaultConfig,
  loadConfig,
  parseToml,
} from "../dist/config.js";
import {
  collectMaskedLines,
  discoverCoverageArtifact,
  evalGuardText,
  evaluateCoverageRules,
  parseCoverageArtifact,
} from "../dist/coverage.js";
import { buildDependencyGraph, computeAffectedTests, evaluateDagRules } from "../dist/dag.js";
import {
  detectAdHocBypasses,
  detectGeneratedCode,
  extractInlineMetadataBlock,
} from "../dist/directives.js";
import { evaluateHygieneRules } from "../dist/hygiene.js";
import {
  buildReport,
  computeFingerprint,
  encodeSarif,
  encodeText,
  exitCodeForReport,
  filterReport,
  formatReport,
  loadBaseline,
  matchRulePattern,
  writeBaseline,
} from "../dist/report.js";
import { discoverSourceFiles, loadTsPathConfig, resolveModuleSpecifier } from "../dist/workspace.js";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("config edge cases: TOML escapes, multiline arrays, inline tables, and validation errors", () => {
  const parsed = parseToml(`
    'single' = 'literal'
    "quoted" = "a\\nb\\tc\\r\\\\\\""
    flag = false
    empty_arr = []
    empty_tbl = {}
    multi = [
      "a",
      "b",
    ]
    [a.b]
    x = 1
    [a.b]
    y = 2
  `);
  assert.equal(parsed.single, "literal");
  assert.equal(parsed.quoted, 'a\nb\tc\r\\"');
  assert.equal(parsed.flag, false);
  assert.deepEqual(parsed.empty_arr, []);
  assert.deepEqual(parsed.empty_tbl, {});
  assert.deepEqual(parsed.multi, ["a", "b"]);

  assert.throws(() => parseToml("bad line without equals"), ConfigError);
  assert.throws(() => parseToml("a = "), ConfigError);
  assert.throws(() => parseToml('a = "\\q"'), ConfigError);
  assert.throws(() => parseToml("a = [1, 2"), ConfigError);
  assert.throws(() => parseToml("a = { bad }"), ConfigError);
  assert.throws(() => parseToml("a = @invalid"), ConfigError);
  assert.throws(() => parseToml("bad key! = 1"), ConfigError);
  assert.throws(() => parseToml("a = 1\n[a.b]\nx = 2"), ConfigError);

  const cfg = applyRawConfig(
    defaultConfig(),
    {
      version: 1,
      project: { include: ["src"], exclude: ["dist"], preset: "default", baseline: ".b.json" },
      governance: { inline_config: "forbid", forbid_inline_suppressions: false, require_suppression_reason: false },
      rules: {
        dag: { "import-cycle": "warn", "layer-violation": "off", "import-budget": "error", max_transitive_imports: 5 },
        dedup: {
          "exact-ast-clone": "warn",
          "near-ast-clone": "off",
          "similar-signature": "error",
          "duplicate-symbol": "off",
          min_statements: 4,
          jaccard_threshold: 0.9,
          name_similarity_threshold: 0.7,
          param_jaccard_threshold: 0.6,
          method_mode: "ignore-overrides",
          burst_threshold: 5,
          ignore_symbols: ["main"],
        },
        hygiene: {
          "assertionless-test": "warn",
          "tautological-check": "off",
          "untargeted-test": "off",
          "tracker-test-name": "off",
          "ad-hoc-bypass": "error",
          "generated-code": "off",
          "max-complexity": "error",
          max_complexity: 10,
          forbidden_name_patterns: ["^x"],
          extra_assert_calls: ["myAssert"],
        },
        coverage: {
          "project-floor": "warn",
          "file-floor": "error",
          project_min: 50,
          line_floor: 60,
          branch_floor: 70,
          file_min: 80,
          groups: { "src/*": 85 },
          env: { FOO: "bar" },
        },
      },
      languages: { typescript: { rules: { dag: { "import-cycle": "error" } } }, python: { ext: {} } },
    },
    { allowGovernance: true }
  );
  assert.equal(cfg.rules.dag["import-cycle"], "error");
  assert.equal(applyInlineConfig(cfg, "[rules.dag]\nimport-cycle = 'off'\n").rules.dag["import-cycle"], "error");

  assert.throws(() => applyRawConfig(defaultConfig(), { version: "bad" }, { allowGovernance: true }), ConfigError);
  assert.throws(() => applyRawConfig(defaultConfig(), { project: "bad" }, { allowGovernance: true }), ConfigError);
  assert.throws(() => applyRawConfig(defaultConfig(), { project: { preset: "bad" } }, { allowGovernance: true }), ConfigError);
  assert.throws(() => applyRawConfig(defaultConfig(), { project: { baseline: 1 } }, { allowGovernance: true }), ConfigError);
  assert.throws(() => applyRawConfig(defaultConfig(), { project: { include: [1] } }, { allowGovernance: true }), ConfigError);
  assert.throws(() => applyRawConfig(defaultConfig(), { governance: { inline_config: "bad" } }, { allowGovernance: true }), ConfigError);
  assert.throws(() => applyRawConfig(defaultConfig(), { governance: { forbid_inline_suppressions: "no" } }, { allowGovernance: true }), ConfigError);
  assert.throws(() => applyRawConfig(defaultConfig(), { rules: { dag: { "import-cycle": "bad" } } }, { allowGovernance: true }), ConfigError);
  assert.throws(() => applyRawConfig(defaultConfig(), { rules: { dedup: { method_mode: "bad" } } }, { allowGovernance: true }), ConfigError);
  assert.throws(() => applyRawConfig(defaultConfig(), { rules: { coverage: { env: { X: [] } } } }, { allowGovernance: true }), ConfigError);
});

test("coverage edge cases: guard operators, true-else masking, and discovery", () => {
  const env = { A: 10, B: 20, FLAG: true, OFF: false };
  assert.equal(evalGuardText("(true)", env), true);
  assert.equal(evalGuardText("false", env), false);
  assert.equal(evalGuardText("!UNKNOWN", env), null);
  assert.equal(evalGuardText("FLAG", env), true);
  assert.equal(evalGuardText("A != B", env), true);
  assert.equal(evalGuardText("A > 5", env), true);
  assert.equal(evalGuardText("A >= 10", env), true);
  assert.equal(evalGuardText("A < 20", env), true);
  assert.equal(evalGuardText("A <= 10", env), true);
  assert.equal(evalGuardText("A + 1", env), null);
  assert.equal(evalGuardText("FLAG || OFF", env), true);
  assert.equal(evalGuardText("OFF || OFF", env), false);
  assert.equal(evalGuardText("OFF || UNKNOWN", env), null);
  assert.equal(evalGuardText("OFF && UNKNOWN", env), false);
  assert.equal(evalGuardText("FLAG && UNKNOWN", env), null);

  const sf = ts.createSourceFile("a.ts", "if (true) { a(); } else { b(); }\n", ts.ScriptTarget.Latest, true);
  const masked = collectMaskedLines(sf, env);
  assert.equal(masked.has(1), true);

  const dir = makeTempDir("pare-ts-cov-edge-");
  try {
    assert.equal(discoverCoverageArtifact(dir), null);
    assert.equal(discoverCoverageArtifact(dir, "nope.json"), null);
    const lcov = path.join(dir, "lcov.info");
    fs.writeFileSync(lcov, "SF:src/a.ts\nDA:1,0\nBRDA:1,0,0,-\nend_of_record\n", "utf8");
    const parsed = parseCoverageArtifact(lcov, dir);
    const cfg = defaultConfig().rules.coverage;
    cfg["file-floor"] = "error";
    cfg["project-floor"] = "warn";
    const diags = evaluateCoverageRules(parsed, cfg, { showMissing: true });
    assert.equal(diags.length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("hygiene, dag, directives, report, and workspace edge cases", () => {
  // Hygiene: Chai, Object.is, assert.strictEqual, expect.toBe, test.each, ignored catch var
  const testCode = `
import assert from "node:assert/strict";
test.only("chai", () => { expect(x).to.be.true; });
it.each([1])("each", () => { x.should.equal(1); });
test("taut", () => {
  Object.is(a, a);
  assert(true);
  assert.strictEqual(a, a);
  expect(a).toBe(a);
  if (true) { assert.ok(got); }
  try { run(); } catch (err) { console.log("ignored"); }
  Promise.reject(1).catch(() => null);
});
`;
  const sf = ts.createSourceFile("tests/edge.test.ts", testCode, ts.ScriptTarget.Latest, true);
  const hDiags = evaluateHygieneRules("tests/edge.test.ts", sf, defaultConfig().rules.hygiene);
  assert.ok(hDiags.some((d) => d.rule_id === "hygiene/tautological-check"));
  assert.ok(hDiags.some((d) => d.rule_id === "test/ignored-error"));

  // Directives: off levels & broken metadata block
  assert.equal(extractInlineMetadataBlock("// /// pare\nconst x = 1;\n"), null);
  assert.deepEqual(detectGeneratedCode("a.d.ts", "", "off"), []);
  assert.equal(detectGeneratedCode("a.d.ts", "", "error")[0].severity, "error");
  assert.deepEqual(detectAdHocBypasses("a.ts", "// @ts-ignore\n", "off"), []);
  assert.equal(detectAdHocBypasses("a.ts", "// eslint-disable no-any\n", "error")[0].severity, "error");

  // Report: formatReport, matchRulePattern, tie-breakers, loadBaseline missing
  assert.equal(matchRulePattern("dag/a", "dag/b"), false);
  assert.equal(loadBaseline("/tmp/definitely-missing-pare-baseline.json"), null);
  const d1 = {
    rule_id: "dag/a",
    severity: "error",
    strength: "hard",
    suppressed: false,
    suppression_reason: null,
    file: "a.ts",
    line: 1,
    col: 2,
    end_line: 1,
    end_col: 5,
    message: "m1",
    fingerprint: computeFingerprint("dag/a", "1"),
  };
  const d2 = { ...d1, col: 1, rule_id: "dag/b", fingerprint: computeFingerprint("dag/b", "2") };
  const rep = buildReport([d1, d2]);
  assert.match(formatReport(rep, "text"), /a\.ts:1:1/);
  assert.match(formatReport(rep, "json"), /"schema_version": "0\.1"/);
  assert.match(formatReport(rep, "sarif"), /"endLine": 1/);
  assert.equal(exitCodeForReport(rep, false), 1);
  assert.equal(filterReport(rep, { ignore: ["dag/*"] }).diagnostics.length, 0);

  // DAG budget & require()
  const dir = makeTempDir("pare-ts-dag-edge-");
  try {
    fs.writeFileSync(path.join(dir, ".gitignore"), "ignored_dir/\n*.ign.ts\n", "utf8");
    fs.mkdirSync(path.join(dir, "ignored_dir"), { recursive: true });
    fs.writeFileSync(path.join(dir, "ignored_dir/x.ts"), "export const x = 1;\n", "utf8");
    fs.writeFileSync(path.join(dir, "a.ts"), 'const b = require("./b");\nexport type { B } from "./b";\n', "utf8");
    fs.writeFileSync(path.join(dir, "b.ts"), "export type B = number;\nexport const b = 1;\n", "utf8");
    const files = discoverSourceFiles(dir);
    assert.deepEqual(files, ["a.ts", "b.ts"]);

    const tsPaths = loadTsPathConfig(dir);
    assert.equal(resolveModuleSpecifier("./b", "a.ts", dir, tsPaths), "b.ts");
    assert.equal(resolveModuleSpecifier("nonexistent-pkg", "a.ts", dir, tsPaths), null);
    const sfMap = new Map(
      files.map((f) => [f, ts.createSourceFile(f, fs.readFileSync(path.join(dir, f), "utf8"), ts.ScriptTarget.Latest, true)])
    );
    const graph = buildDependencyGraph(sfMap, dir, tsPaths);
    const dagCfg = { ...defaultConfig().rules.dag, max_transitive_imports: 0 };
    const dagDiags = evaluateDagRules(graph, dagCfg);
    assert.equal(dagDiags.some((d) => d.rule_id === "dag/import-budget"), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("workspace tsconfig exact path alias, baseUrl fallback, and invalid tsconfig", () => {
  const dir = makeTempDir("pare-ts-ws-edge-");
  try {
    fs.writeFileSync(
      path.join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          baseUrl: "src",
          paths: { exact: ["exact.ts"] },
        },
      }),
      "utf8"
    );
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src/exact.ts"), "export const e = 1;\n", "utf8");
    fs.writeFileSync(path.join(dir, "src/base.ts"), "export const b = 1;\n", "utf8");
    fs.writeFileSync(path.join(dir, "src/app.ts"), "export const a = 1;\n", "utf8");
    const tsPaths = loadTsPathConfig(dir);
    assert.equal(resolveModuleSpecifier("exact", "src/app.ts", dir, tsPaths), "src/exact.ts");
    assert.equal(resolveModuleSpecifier("base", "src/app.ts", dir, tsPaths), "src/base.ts");
    assert.equal(discoverSourceFiles(dir, ["src/app.ts", "src/missing.ts"]).length, 1);

    fs.writeFileSync(path.join(dir, "tsconfig.json"), "{ invalid json", "utf8");
    assert.deepEqual(loadTsPathConfig(dir).paths, {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("final branch coverage: report tie-breakers, directives edge cases, and hygiene constructs", () => {
  // Report: duplicate baseline entries, reasoned text, tie-breaker on line & fingerprint
  const dir = makeTempDir("pare-ts-rep-edge-");
  try {
    const base = {
      rule_id: "dag/a",
      severity: "note",
      strength: "weak",
      suppressed: true,
      suppression_reason: "documented",
      file: "a.ts",
      line: 2,
      col: 1,
      message: "m",
      fingerprint: computeFingerprint("dag/a", "x"),
    };
    const r = buildReport([
      { ...base, line: 3 },
      base,
      { ...base, fingerprint: computeFingerprint("dag/a", "a") },
      { ...base },
    ]);
    assert.match(encodeText(r), /\(reason: documented\)/);
    const bp = path.join(dir, ".pare-baseline.json");
    writeBaseline(bp, r);
    assert.equal(loadBaseline(bp).entries.length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // Hygiene: negative literal, parenthesized const bool, !false, method/arrow/expr names, catch with throw
  const code = `
class C {
  m() { return 1; }
}
const fn = function() { return 2; };
test("more", () => {
  if (!(false)) { assert.ok(-1 === -1); }
  try { run(); } catch (e) { throw e; }
  try { run(); } catch (e) { assert.ok(e); }
  Promise.reject(1).catch(() => undefined);
  assert.strictEqual(1, 2);
});
`;
  const sf = ts.createSourceFile("tests/more.test.ts", code, ts.ScriptTarget.Latest, true);
  const diags = evaluateHygieneRules("tests/more.test.ts", sf, defaultConfig().rules.hygiene);
  assert.ok(diags.some((d) => d.rule_id === "hygiene/tautological-check"));
  assert.ok(diags.some((d) => d.rule_id === "test/ignored-error"));
});

test("wave 1: 100% branches for cli, directives, report, and dag", () => {
  const dir = makeTempDir("pare-ts-w1-");
  try {
    // cli: skill with no subcommand, default cwd, non-ConfigError (invalid package.json)
    assert.equal(main(["skill"], { stdout: () => {}, stderr: () => {} }), 2);
    assert.equal(main(["map"], { stdout: () => {}, stderr: () => {} }), 0);
    fs.writeFileSync(path.join(dir, "package.json"), "{ invalid json", "utf8");
    assert.equal(main(["check"], { stdout: () => {}, stderr: () => {}, cwd: dir }), 2);
    fs.rmSync(path.join(dir, "package.json"));

    // directives: empty rule list, disable after diagnostic line
    const dFile = path.join(dir, "tests", "d.test.ts");
    fs.mkdirSync(path.dirname(dFile), { recursive: true });
    fs.writeFileSync(
      dFile,
      `// pare: ignore -- no rules\nit("empty", () => {});\n// pare: disable hygiene/* -- after\n`,
      "utf8"
    );
    assert.equal(main(["check"], { stdout: () => {}, stderr: () => {}, cwd: dir }), 1);

    // dag: side-effect import, default import, namespace import, empty/namespace/mixed exports
    fs.writeFileSync(path.join(dir, "leaf.ts"), "export const x = 1; export type T = number;\n", "utf8");
    fs.writeFileSync(
      path.join(dir, "all-forms.ts"),
      `import "./leaf.js";\nimport * as ns from "./leaf.js";\nimport {} from "./leaf.js";\nexport * as ns2 from "./leaf.js";\nexport { type T, x } from "./leaf.js";\nexport {} from "./leaf.js";\nexport const y = ns.x;\n`,
      "utf8"
    );
    const tsPaths = loadTsPathConfig(dir);
    const sfMap = new Map(
      ["leaf.ts", "all-forms.ts"].map((f) => [
        f,
        ts.createSourceFile(f, fs.readFileSync(path.join(dir, f), "utf8"), ts.ScriptTarget.Latest, true),
      ])
    );
    const graph = buildDependencyGraph(sfMap, dir, tsPaths);
    assert.equal(evaluateDagRules(graph, { ...defaultConfig().rules.dag, "import-cycle": "warn", "import-budget": "error" }).length, 0);

    // report: warning text label
    const wRep = buildReport([{
      rule_id: "dag/a",
      severity: "warning",
      strength: "strong",
      suppressed: false,
      suppression_reason: null,
      file: "a.ts",
      line: 1,
      col: 1,
      message: "w",
      fingerprint: computeFingerprint("dag/a", "w"),
    }]);
    assert.match(encodeText(wRep), /warn \[dag\/a\]/);

    // workspace: slash gitignore pattern, .mjs/.cjs remapping, non-matching path alias
    fs.writeFileSync(path.join(dir, ".gitignore"), "sub/skip.ts\n", "utf8");
    fs.mkdirSync(path.join(dir, "sub"), { recursive: true });
    fs.writeFileSync(path.join(dir, "sub/skip.ts"), "export const s = 1;\n", "utf8");
    fs.writeFileSync(path.join(dir, "m.mts"), "export const m = 1;\n", "utf8");
    fs.writeFileSync(path.join(dir, "c.cts"), "export const c = 1;\n", "utf8");
    assert.equal(discoverSourceFiles(dir).includes("sub/skip.ts"), false);
    const aliasCfg = { baseUrl: null, paths: { "@x/*": ["missing/*"], "@fixed/*": ["leaf.ts"], exactMiss: ["nope.ts"] }, configDir: dir };
    assert.equal(resolveModuleSpecifier("./m.mjs", "leaf.ts", dir, aliasCfg), "m.mts");
    assert.equal(resolveModuleSpecifier("./c.cjs", "leaf.ts", dir, aliasCfg), "c.cts");
    assert.equal(resolveModuleSpecifier("@x/foo", "leaf.ts", dir, aliasCfg), null);
    assert.equal(resolveModuleSpecifier("@fixed/anything", "leaf.ts", dir, aliasCfg), "leaf.ts");
    assert.equal(resolveModuleSpecifier("exactMiss", "leaf.ts", dir, aliasCfg), null);
    assert.deepEqual(discoverSourceFiles(dir, ["node_modules"]), []);

    // directives: blank reason + enable before unsuppressed diagnostic
    fs.writeFileSync(
      dFile,
      `// pare: disable hygiene/assertionless-test -- ok\n// pare: enable hygiene/assertionless-test\nit("unsup", () => {});\nit("blank", () => {}); // pare: ignore hygiene/assertionless-test --   \n`,
      "utf8"
    );
    assert.equal(main(["check"], { stdout: () => {}, stderr: () => {}, cwd: dir }), 1);

    // dag: warn-level cycle with z->a ordering and duplicate cycle edge
    fs.writeFileSync(path.join(dir, "z.ts"), `import { a } from "./a.js";\nimport { a as a2 } from "./a.js";\nexport const z = a + a2;\n`, "utf8");
    fs.writeFileSync(path.join(dir, "a.ts"), `import { z } from "./z.js";\nimport { m } from "./m.mjs";\nexport const a = z + m;\n`, "utf8");
    const cycMap = new Map(
      ["z.ts", "a.ts"].map((f) => [
        f,
        ts.createSourceFile(f, fs.readFileSync(path.join(dir, f), "utf8"), ts.ScriptTarget.Latest, true),
      ])
    );
    const cycGraph = buildDependencyGraph(cycMap, dir, tsPaths);
    const warnCycles = evaluateDagRules(cycGraph, { ...defaultConfig().rules.dag, "import-cycle": "warn", "import-budget": "error", max_transitive_imports: 0 });
    assert.equal(warnCycles.some((d) => d.rule_id === "dag/import-cycle" && d.severity === "warning"), true);
    assert.equal(warnCycles.some((d) => d.rule_id === "dag/import-budget" && d.severity === "error"), true);

    // config: explicit configPath, .git stop with no config, TOML scan state (escapes, single quotes, nested)
    const emptyGitDir = makeTempDir("pare-ts-git-stop-");
    try {
      fs.mkdirSync(path.join(emptyGitDir, ".git"));
      assert.equal(loadConfig(emptyGitDir).sourcePath, null);
      const customCfgPath = path.join(emptyGitDir, "custom.toml");
      fs.writeFileSync(customCfgPath, `version = 1\n`, "utf8");
      assert.equal(loadConfig(emptyGitDir, { configPath: "custom.toml" }).sourcePath, customCfgPath);
    } finally {
      fs.rmSync(emptyGitDir, { recursive: true, force: true });
    }
    const complexToml = parseToml(`"a\\"b" = ['x', "y\\"z", [1], { k = 2 }]\n`);
    assert.ok(Array.isArray(complexToml['a"b']));
    assert.throws(() => parseToml(`a = ["unterminated`), ConfigError);

    // coverage: parenthesized env value, true/false comparison, auto-discovery of coverage.json
    assert.equal(evalGuardText("(A) === 10 && FLAG === true && OFF === false", { A: 10, FLAG: true, OFF: false }), true);
    fs.writeFileSync(path.join(dir, "coverage.json"), JSON.stringify({ meta: { producer: "t", version: "1" }, files: {} }), "utf8");
    assert.equal(discoverCoverageArtifact(dir), path.join(dir, "coverage.json"));

    // workspace: node_modules passed explicitly as targetPath
    fs.mkdirSync(path.join(dir, "node_modules"), { recursive: true });
    assert.deepEqual(discoverSourceFiles(dir, ["node_modules"]), []);

    // dag: cycle a->c->b->c (triggers minIdx update in canonicalizeCycle) + duplicate changedFiles
    fs.writeFileSync(path.join(dir, "ca.ts"), `import { c } from "./cc.js";\nexport const a = c;\n`, "utf8");
    fs.writeFileSync(path.join(dir, "cc.ts"), `import { b } from "./cb.js";\nexport const c = b;\n`, "utf8");
    fs.writeFileSync(path.join(dir, "cb.ts"), `import { c } from "./cc.js";\nexport const b = c;\n`, "utf8");
    const c3Map = new Map(
      ["ca.ts", "cb.ts", "cc.ts"].map((f) => [
        f,
        ts.createSourceFile(f, fs.readFileSync(path.join(dir, f), "utf8"), ts.ScriptTarget.Latest, true),
      ])
    );
    const c3Graph = buildDependencyGraph(c3Map, dir, tsPaths);
    assert.equal(evaluateDagRules(c3Graph, defaultConfig().rules.dag).length, 1);
    assert.deepEqual(computeAffectedTests(c3Graph, ["cb.ts", "cb.ts"]), []);

    // config: unterminated string inside array, trailing comma in inline table
    assert.throws(() => parseToml(`a = [1, "unterminated]`), ConfigError);
    assert.deepEqual(parseToml(`a = { k = 1, }`), { a: { k: 1 } });

    // coverage: duplicate branches, same-line branch sort, LCOV with non-numeric branchIdx, Istanbul without path
    const lcov2 = path.join(dir, "lcov2.info");
    fs.writeFileSync(lcov2, "SF:src/a.ts\nDA:1,1\nBRDA:1,0,1,1\nBRDA:1,0,0,1\nBRDA:1,0,x,1\nBRDA:1,0,x,1\nBRDA:2,0,0,0\nend_of_record\n", "utf8");
    const p2 = parseCoverageArtifact(lcov2, dir);
    const covCfg = { ...defaultConfig().rules.coverage, line_floor: 100, branch_floor: 100 };
    assert.equal(evaluateCoverageRules(p2, covCfg, { showMissing: false }).length, 2);
    assert.equal(evaluateCoverageRules(p2, { ...covCfg, "file-floor": "off", "project-floor": "off" }).length, 0);
    const ist2 = path.join(dir, "ist2.json");
    fs.writeFileSync(ist2, JSON.stringify({ "src/b.ts": {} }), "utf8");
    assert.equal(parseCoverageArtifact(ist2, dir).files.size, 1);

    // hygiene: remaining branches
    const hCode = `
class Cls {
  complexMethod(x: number) { return x > 1 && x < 2 ? 1 : 0; }
}
const complexArrow = (x: number) => (x > 1 && x < 2 ? 1 : 0);
const complexFnExpr = function(x: number) { return x > 1 && x < 2 ? 1 : 0; };
[1].map((x) => (x > 1 && x < 2 ? 1 : 0));
test("no-cb");
test(nameVar, () => { foo(); });
test("expectTypeOf", () => { expectTypeOf(got).toEqualTypeOf(want); });
test("chaiShould", () => { x.should; });
test("elseBranch", () => { if (false) { foo(); } else { assert.ok(got); } });
test("twoAsserts", () => { assert.ok(got); assert.ok(want); expect(got).toThrow(); expect().toBe(1); expect(got).toBe(); });
test("helpers", () => {
  helper.assertOk(1);
  assert.ok(got);
  if (!unknownFlag) { Object.is(a, b); assert.equal(a, b); assert.strictEqual(a); expect(a).toBe(b); }
  if (+1 === -x) { foo(); }
  if (false) { foo(); } else { assert.ok(got); }
  try { run(); } catch (e) { console.log(e, e); }
  try { run(); } catch (e) { throw new Error("rethrow"); }
  try { run(); } catch (e) { assert.fail("a"); assert.fail("b"); }
  Promise.reject(1).catch(handler);
  Promise.reject(1).catch((e) => log(e));
});
`;
    const hSf = ts.createSourceFile("tests/h2.test.ts", hCode, ts.ScriptTarget.Latest, true);
    const hCfg = { ...defaultConfig().rules.hygiene, max_complexity: 2 };
    const hRes = evaluateHygieneRules("tests/h2.test.ts", hSf, hCfg);
    assert.ok(hRes.some((d) => d.rule_id === "hygiene/max-complexity" && d.message.includes("complexMethod")));
    assert.ok(hRes.some((d) => d.rule_id === "hygiene/max-complexity" && d.message.includes("complexArrow")));
    assert.ok(hRes.some((d) => d.rule_id === "hygiene/max-complexity" && d.message.includes("complexFnExpr")));
    assert.ok(hRes.some((d) => d.rule_id === "hygiene/max-complexity" && d.message.includes("<anonymous>")));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
