import fs from "node:fs";
import path from "node:path";

export type RuleLevel = "error" | "warn" | "off";
export type InlineConfigPolicy = "allow" | "warn" | "forbid";
export type PresetMode = "default" | "strict";
export type MethodMode = "scan" | "ignore-overrides" | "off";

export interface ProjectConfig {
  include: string[];
  exclude: string[];
  preset: PresetMode;
  baseline: string;
}

export interface GovernanceConfig {
  inline_config: InlineConfigPolicy;
  forbid_inline_suppressions: boolean;
  require_suppression_reason: boolean;
}

export interface DagRulesConfig {
  "import-cycle": RuleLevel;
  "layer-violation": RuleLevel;
  "import-budget": RuleLevel;
  max_transitive_imports: number;
}

export interface DedupRulesConfig {
  "exact-ast-clone": RuleLevel;
  "near-ast-clone": RuleLevel;
  "similar-signature": RuleLevel;
  "duplicate-symbol": RuleLevel;
  min_statements: number;
  jaccard_threshold: number;
  name_similarity_threshold: number;
  param_jaccard_threshold: number;
  method_mode: MethodMode;
  burst_threshold: number;
  ignore_symbols: string[];
}

export interface HygieneRulesConfig {
  "assertionless-test": RuleLevel;
  "tautological-check": RuleLevel;
  "untargeted-test": RuleLevel;
  "tracker-test-name": RuleLevel;
  "ad-hoc-bypass": RuleLevel;
  "generated-code": RuleLevel;
  "max-complexity": RuleLevel;
  max_complexity: number;
  forbidden_name_patterns: string[];
  extra_assert_calls: string[];
}

export interface CoverageRulesConfig {
  "project-floor": RuleLevel;
  "file-floor": RuleLevel;
  project_min: number;
  line_floor: number;
  branch_floor: number;
  file_min: number | null;
  groups: Record<string, number>;
  env: Record<string, string | number | boolean>;
}

export interface PareConfig {
  version: number;
  project: ProjectConfig;
  governance: GovernanceConfig;
  rules: {
    dag: DagRulesConfig;
    dedup: DedupRulesConfig;
    hygiene: HygieneRulesConfig;
    coverage: CoverageRulesConfig;
  };
  sourcePath: string | null;
}

export interface CliConfigOverrides {
  configPath?: string;
  preset?: PresetMode;
  strict?: boolean;
  forbidInline?: boolean;
  lineFloor?: number;
  branchFloor?: number;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export function defaultConfig(): PareConfig {
  return {
    version: 1,
    project: {
      include: ["src", "tests"],
      exclude: ["**/node_modules/**", "**/dist/**", "**/coverage/**", "**/.git/**"],
      preset: "default",
      baseline: ".pare-baseline.json",
    },
    governance: {
      inline_config: "allow",
      forbid_inline_suppressions: false,
      require_suppression_reason: false,
    },
    rules: {
      dag: {
        "import-cycle": "error",
        "layer-violation": "error",
        "import-budget": "warn",
        max_transitive_imports: 25,
      },
      dedup: {
        "exact-ast-clone": "error",
        "near-ast-clone": "warn",
        "similar-signature": "warn",
        "duplicate-symbol": "warn",
        min_statements: 8,
        jaccard_threshold: 0.85,
        name_similarity_threshold: 0.8,
        param_jaccard_threshold: 0.75,
        method_mode: "scan",
        burst_threshold: 10,
        ignore_symbols: ["main"],
      },
      hygiene: {
        "assertionless-test": "error",
        "tautological-check": "error",
        "untargeted-test": "warn",
        "tracker-test-name": "warn",
        "ad-hoc-bypass": "warn",
        "generated-code": "warn",
        "max-complexity": "warn",
        max_complexity: 15,
        forbidden_name_patterns: ["^test_(?:c\\d+_|cluster_|phase_)"],
        extra_assert_calls: [],
      },
      coverage: {
        "project-floor": "error",
        "file-floor": "warn",
        project_min: 80,
        line_floor: 80,
        branch_floor: 80,
        file_min: null,
        groups: {},
        env: {},
      },
    },
    sourcePath: null,
  };
}

function stripTomlComment(line: string): string {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inDouble) {
      if (ch === "\\") {
        escaped = true;
      } else if (ch === "\"") {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (ch === "\"") {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === "#") {
      return line.slice(0, i);
    }
  }
  return line;
}

function splitTopLevel(input: string, delimiter: string): string[] {
  const parts: string[] = [];
  let current = "";
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  let bracketDepth = 0;
  let braceDepth = 0;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (inDouble) {
      current += ch;
      if (ch === "\\") escaped = true;
      else if (ch === "\"") inDouble = false;
      continue;
    }
    if (inSingle) {
      current += ch;
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === "\"") {
      inDouble = true;
      current += ch;
    } else if (ch === "'") {
      inSingle = true;
      current += ch;
    } else if (ch === "[") {
      bracketDepth += 1;
      current += ch;
    } else if (ch === "]") {
      bracketDepth -= 1;
      current += ch;
    } else if (ch === "{") {
      braceDepth += 1;
      current += ch;
    } else if (ch === "}") {
      braceDepth -= 1;
      current += ch;
    } else if (ch === delimiter && bracketDepth === 0 && braceDepth === 0) {
      parts.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  if (inDouble || inSingle || bracketDepth !== 0 || braceDepth !== 0) {
    throw new ConfigError(`Unterminated TOML structure: ${input.trim()}`);
  }
  parts.push(current);
  return parts;
}

function parseTomlKey(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("\"") && trimmed.endsWith("\"") && trimmed.length >= 2) {
    return parseBasicString(trimmed);
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1);
  }
  if (/^[A-Za-z0-9_-]+$/.test(trimmed)) {
    return trimmed;
  }
  throw new ConfigError(`Invalid TOML key: ${raw}`);
}

function parseBasicString(raw: string): string {
  let out = "";
  for (let i = 1; i < raw.length - 1; i += 1) {
    const ch = raw[i];
    if (ch === "\\") {
      const next = raw[i + 1];
      i += 1;
      if (next === "\"") out += "\"";
      else if (next === "\\") out += "\\";
      else if (next === "n") out += "\n";
      else if (next === "r") out += "\r";
      else if (next === "t") out += "\t";
      else throw new ConfigError(`Unsupported escape sequence \\${next ?? ""} in TOML string`);
    } else {
      out += ch;
    }
  }
  return out;
}

function parseTomlValue(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new ConfigError("Empty TOML value");
  }
  if (trimmed.startsWith("\"") && trimmed.endsWith("\"") && trimmed.length >= 2) {
    return parseBasicString(trimmed);
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1);
  }
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
    return Number(trimmed);
  }
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1).trim();
    if (inner.length === 0) return [];
    const parts = splitTopLevel(inner, ",");
    const result: unknown[] = [];
    for (const part of parts) {
      if (part.trim().length === 0) continue;
      result.push(parseTomlValue(part));
    }
    return result;
  }
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    const inner = trimmed.slice(1, -1).trim();
    const obj: Record<string, unknown> = {};
    if (inner.length === 0) return obj;
    const parts = splitTopLevel(inner, ",");
    for (const part of parts) {
      const entry = part.trim();
      if (entry.length === 0) continue;
      const eqParts = splitTopLevel(entry, "=");
      if (eqParts.length !== 2) {
        throw new ConfigError(`Invalid inline table entry: ${entry}`);
      }
      const k = parseTomlKey(eqParts[0] ?? "");
      obj[k] = parseTomlValue(eqParts[1] ?? "");
    }
    return obj;
  }
  throw new ConfigError(`Invalid TOML value: ${trimmed}`);
}

export function parseToml(text: string): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  let current: Record<string, unknown> = root;
  const rawLines = text.split(/\r?\n/);

  let i = 0;
  while (i < rawLines.length) {
    const line = stripTomlComment(rawLines[i] ?? "").trim();
    i += 1;
    if (line.length === 0) continue;

    if (line.startsWith("[") && line.endsWith("]")) {
      const header = line.slice(1, -1).trim();
      const segments = splitTopLevel(header, ".").map(parseTomlKey);
      let target = root;
      for (const seg of segments) {
        const existing = target[seg];
        if (existing === undefined) {
          const next: Record<string, unknown> = {};
          target[seg] = next;
          target = next;
        } else if (typeof existing === "object" && existing !== null && !Array.isArray(existing)) {
          target = existing as Record<string, unknown>;
        } else {
          throw new ConfigError(`Cannot redefine non-table key as table: ${header}`);
        }
      }
      current = target;
      continue;
    }

    let combined = line;
    const eqIndex = findTopLevelEquals(combined);
    if (eqIndex === -1) {
      throw new ConfigError(`Expected key = value in TOML: ${line}`);
    }
    const keyPart = combined.slice(0, eqIndex);
    let valPart = combined.slice(eqIndex + 1).trim();

    while (hasUnclosedBrackets(valPart) && i < rawLines.length) {
      const nextLine = stripTomlComment(rawLines[i] ?? "").trim();
      i += 1;
      if (nextLine.length > 0) {
        valPart += " " + nextLine;
      }
    }

    const key = parseTomlKey(keyPart);
    current[key] = parseTomlValue(valPart);
  }

  return root;
}

function findTopLevelEquals(line: string): number {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inDouble) {
      if (ch === "\\") escaped = true;
      else if (ch === "\"") inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === "\"") inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === "=") return i;
  }
  return -1;
}

function hasUnclosedBrackets(val: string): boolean {
  let depth = 0;
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < val.length; i += 1) {
    const ch = val[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inDouble) {
      if (ch === "\\") escaped = true;
      else if (ch === "\"") inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === "\"") inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === "[" || ch === "{") depth += 1;
    else if (ch === "]" || ch === "}") depth -= 1;
  }
  return depth > 0;
}

function assertRecord(val: unknown, ctx: string): Record<string, unknown> {
  if (typeof val !== "object" || val === null || Array.isArray(val)) {
    throw new ConfigError(`${ctx} must be a table/object`);
  }
  return val as Record<string, unknown>;
}

function assertAllowedKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>, ctx: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new ConfigError(`Unknown config key '${key}' in ${ctx}`);
    }
  }
}

function assertFloor(val: unknown, ctx: string): number {
  if (typeof val !== "number" || Number.isNaN(val) || val < 0 || val > 100) {
    throw new ConfigError(`${ctx} must be a number between 0 and 100`);
  }
  return val;
}

function assertRuleLevel(val: unknown, ctx: string): RuleLevel {
  if (val === "error" || val === "warn" || val === "off") return val;
  throw new ConfigError(`${ctx} must be "error", "warn", or "off"`);
}

function assertStringArray(val: unknown, ctx: string): string[] {
  if (!Array.isArray(val) || !val.every((item) => typeof item === "string")) {
    throw new ConfigError(`${ctx} must be an array of strings`);
  }
  return [...val];
}

function assertBool(val: unknown, ctx: string): boolean {
  if (typeof val !== "boolean") {
    throw new ConfigError(`${ctx} must be a boolean`);
  }
  return val;
}

function assertNumber(val: unknown, ctx: string): number {
  if (typeof val !== "number" || Number.isNaN(val)) {
    throw new ConfigError(`${ctx} must be a number`);
  }
  return val;
}

const TOP_KEYS = new Set(["version", "project", "governance", "rules", "languages"]);
const PROJECT_KEYS = new Set(["include", "exclude", "preset", "baseline"]);
const GOV_KEYS = new Set(["inline_config", "forbid_inline_suppressions", "require_suppression_reason"]);
const RULES_KEYS = new Set(["dag", "dedup", "hygiene", "coverage"]);
const DAG_KEYS = new Set(["import-cycle", "layer-violation", "import-budget", "max_transitive_imports"]);
const DEDUP_KEYS = new Set([
  "exact-ast-clone",
  "near-ast-clone",
  "similar-signature",
  "duplicate-symbol",
  "min_statements",
  "jaccard_threshold",
  "name_similarity_threshold",
  "param_jaccard_threshold",
  "method_mode",
  "burst_threshold",
  "ignore_symbols",
]);
const HYGIENE_KEYS = new Set([
  "assertionless-test",
  "tautological-check",
  "untargeted-test",
  "tracker-test-name",
  "ad-hoc-bypass",
  "generated-code",
  "max-complexity",
  "max_complexity",
  "forbidden_name_patterns",
  "extra_assert_calls",
]);
const COVERAGE_KEYS = new Set([
  "project-floor",
  "file-floor",
  "project_min",
  "line_floor",
  "branch_floor",
  "file_min",
  "groups",
  "env",
]);

export function applyRawConfig(
  base: PareConfig,
  raw: Record<string, unknown>,
  options: { allowGovernance: boolean }
): PareConfig {
  const cfg: PareConfig = structuredClone(base);
  assertAllowedKeys(raw, TOP_KEYS, "root");

  if (raw.version !== undefined) {
    cfg.version = assertNumber(raw.version, "version");
  }

  if (raw.project !== undefined) {
    const p = assertRecord(raw.project, "[project]");
    assertAllowedKeys(p, PROJECT_KEYS, "[project]");
    if (p.include !== undefined) cfg.project.include = assertStringArray(p.include, "project.include");
    if (p.exclude !== undefined) cfg.project.exclude = assertStringArray(p.exclude, "project.exclude");
    if (p.preset !== undefined) {
      if (p.preset !== "default" && p.preset !== "strict") {
        throw new ConfigError('project.preset must be "default" or "strict"');
      }
      cfg.project.preset = p.preset;
    }
    if (p.baseline !== undefined) {
      if (typeof p.baseline !== "string") throw new ConfigError("project.baseline must be a string");
      cfg.project.baseline = p.baseline;
    }
  }

  if (raw.governance !== undefined && options.allowGovernance) {
    const g = assertRecord(raw.governance, "[governance]");
    assertAllowedKeys(g, GOV_KEYS, "[governance]");
    if (g.inline_config !== undefined) {
      if (g.inline_config !== "allow" && g.inline_config !== "warn" && g.inline_config !== "forbid") {
        throw new ConfigError('governance.inline_config must be "allow", "warn", or "forbid"');
      }
      cfg.governance.inline_config = g.inline_config;
    }
    if (g.forbid_inline_suppressions !== undefined) {
      cfg.governance.forbid_inline_suppressions = assertBool(
        g.forbid_inline_suppressions,
        "governance.forbid_inline_suppressions"
      );
    }
    if (g.require_suppression_reason !== undefined) {
      cfg.governance.require_suppression_reason = assertBool(
        g.require_suppression_reason,
        "governance.require_suppression_reason"
      );
    }
  }

  if (raw.rules !== undefined) {
    applyRulesSection(cfg, assertRecord(raw.rules, "[rules]"));
  }

  if (raw.languages !== undefined) {
    const langs = assertRecord(raw.languages, "[languages]");
    if (langs.typescript !== undefined) {
      const tsLang = assertRecord(langs.typescript, "[languages.typescript]");
      assertAllowedKeys(tsLang, new Set(["rules", "ext"]), "[languages.typescript]");
      if (tsLang.rules !== undefined) {
        applyRulesSection(cfg, assertRecord(tsLang.rules, "[languages.typescript.rules]"));
      }
    }
  }

  return cfg;
}

function applyRulesSection(cfg: PareConfig, rules: Record<string, unknown>): void {
  assertAllowedKeys(rules, RULES_KEYS, "[rules]");

  if (rules.dag !== undefined) {
    const d = assertRecord(rules.dag, "[rules.dag]");
    assertAllowedKeys(d, DAG_KEYS, "[rules.dag]");
    if (d["import-cycle"] !== undefined) cfg.rules.dag["import-cycle"] = assertRuleLevel(d["import-cycle"], "rules.dag.import-cycle");
    if (d["layer-violation"] !== undefined) cfg.rules.dag["layer-violation"] = assertRuleLevel(d["layer-violation"], "rules.dag.layer-violation");
    if (d["import-budget"] !== undefined) cfg.rules.dag["import-budget"] = assertRuleLevel(d["import-budget"], "rules.dag.import-budget");
    if (d.max_transitive_imports !== undefined) {
      cfg.rules.dag.max_transitive_imports = assertNumber(d.max_transitive_imports, "rules.dag.max_transitive_imports");
    }
  }

  if (rules.dedup !== undefined) {
    const d = assertRecord(rules.dedup, "[rules.dedup]");
    assertAllowedKeys(d, DEDUP_KEYS, "[rules.dedup]");
    if (d["exact-ast-clone"] !== undefined) cfg.rules.dedup["exact-ast-clone"] = assertRuleLevel(d["exact-ast-clone"], "rules.dedup.exact-ast-clone");
    if (d["near-ast-clone"] !== undefined) cfg.rules.dedup["near-ast-clone"] = assertRuleLevel(d["near-ast-clone"], "rules.dedup.near-ast-clone");
    if (d["similar-signature"] !== undefined) cfg.rules.dedup["similar-signature"] = assertRuleLevel(d["similar-signature"], "rules.dedup.similar-signature");
    if (d["duplicate-symbol"] !== undefined) cfg.rules.dedup["duplicate-symbol"] = assertRuleLevel(d["duplicate-symbol"], "rules.dedup.duplicate-symbol");
    if (d.min_statements !== undefined) cfg.rules.dedup.min_statements = assertNumber(d.min_statements, "rules.dedup.min_statements");
    if (d.jaccard_threshold !== undefined) cfg.rules.dedup.jaccard_threshold = assertNumber(d.jaccard_threshold, "rules.dedup.jaccard_threshold");
    if (d.name_similarity_threshold !== undefined) cfg.rules.dedup.name_similarity_threshold = assertNumber(d.name_similarity_threshold, "rules.dedup.name_similarity_threshold");
    if (d.param_jaccard_threshold !== undefined) cfg.rules.dedup.param_jaccard_threshold = assertNumber(d.param_jaccard_threshold, "rules.dedup.param_jaccard_threshold");
    if (d.method_mode !== undefined) {
      if (d.method_mode !== "scan" && d.method_mode !== "ignore-overrides" && d.method_mode !== "off") {
        throw new ConfigError('rules.dedup.method_mode must be "scan", "ignore-overrides", or "off"');
      }
      cfg.rules.dedup.method_mode = d.method_mode;
    }
    if (d.burst_threshold !== undefined) cfg.rules.dedup.burst_threshold = assertNumber(d.burst_threshold, "rules.dedup.burst_threshold");
    if (d.ignore_symbols !== undefined) cfg.rules.dedup.ignore_symbols = assertStringArray(d.ignore_symbols, "rules.dedup.ignore_symbols");
  }

  if (rules.hygiene !== undefined) {
    const h = assertRecord(rules.hygiene, "[rules.hygiene]");
    assertAllowedKeys(h, HYGIENE_KEYS, "[rules.hygiene]");
    if (h["assertionless-test"] !== undefined) cfg.rules.hygiene["assertionless-test"] = assertRuleLevel(h["assertionless-test"], "rules.hygiene.assertionless-test");
    if (h["tautological-check"] !== undefined) cfg.rules.hygiene["tautological-check"] = assertRuleLevel(h["tautological-check"], "rules.hygiene.tautological-check");
    if (h["untargeted-test"] !== undefined) cfg.rules.hygiene["untargeted-test"] = assertRuleLevel(h["untargeted-test"], "rules.hygiene.untargeted-test");
    if (h["tracker-test-name"] !== undefined) cfg.rules.hygiene["tracker-test-name"] = assertRuleLevel(h["tracker-test-name"], "rules.hygiene.tracker-test-name");
    if (h["ad-hoc-bypass"] !== undefined) cfg.rules.hygiene["ad-hoc-bypass"] = assertRuleLevel(h["ad-hoc-bypass"], "rules.hygiene.ad-hoc-bypass");
    if (h["generated-code"] !== undefined) cfg.rules.hygiene["generated-code"] = assertRuleLevel(h["generated-code"], "rules.hygiene.generated-code");
    if (h["max-complexity"] !== undefined) cfg.rules.hygiene["max-complexity"] = assertRuleLevel(h["max-complexity"], "rules.hygiene.max-complexity");
    if (h.max_complexity !== undefined) cfg.rules.hygiene.max_complexity = assertNumber(h.max_complexity, "rules.hygiene.max_complexity");
    if (h.forbidden_name_patterns !== undefined) cfg.rules.hygiene.forbidden_name_patterns = assertStringArray(h.forbidden_name_patterns, "rules.hygiene.forbidden_name_patterns");
    if (h.extra_assert_calls !== undefined) cfg.rules.hygiene.extra_assert_calls = assertStringArray(h.extra_assert_calls, "rules.hygiene.extra_assert_calls");
  }

  if (rules.coverage !== undefined) {
    const c = assertRecord(rules.coverage, "[rules.coverage]");
    assertAllowedKeys(c, COVERAGE_KEYS, "[rules.coverage]");
    if (c["project-floor"] !== undefined) cfg.rules.coverage["project-floor"] = assertRuleLevel(c["project-floor"], "rules.coverage.project-floor");
    if (c["file-floor"] !== undefined) cfg.rules.coverage["file-floor"] = assertRuleLevel(c["file-floor"], "rules.coverage.file-floor");
    if (c.project_min !== undefined) cfg.rules.coverage.project_min = assertFloor(c.project_min, "rules.coverage.project_min");
    if (c.line_floor !== undefined) cfg.rules.coverage.line_floor = assertFloor(c.line_floor, "rules.coverage.line_floor");
    if (c.branch_floor !== undefined) cfg.rules.coverage.branch_floor = assertFloor(c.branch_floor, "rules.coverage.branch_floor");
    if (c.file_min !== undefined) cfg.rules.coverage.file_min = assertFloor(c.file_min, "rules.coverage.file_min");
    if (c.groups !== undefined) {
      const groups = assertRecord(c.groups, "[rules.coverage.groups]");
      for (const [pattern, floor] of Object.entries(groups)) {
        cfg.rules.coverage.groups[pattern] = assertFloor(floor, `rules.coverage.groups.${pattern}`);
      }
    }
    if (c.env !== undefined) {
      const envObj = assertRecord(c.env, "[rules.coverage.env]");
      for (const [k, v] of Object.entries(envObj)) {
        if (typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") {
          throw new ConfigError(`rules.coverage.env.${k} must be a string, number, or boolean`);
        }
        cfg.rules.coverage.env[k] = v;
      }
    }
  }
}

export function applyInlineConfig(base: PareConfig, inlineToml: string): PareConfig {
  if (base.governance.inline_config === "forbid") {
    return base;
  }
  const parsed = parseToml(inlineToml);
  return applyRawConfig(base, parsed, { allowGovernance: false });
}

export function loadConfig(startDir: string, overrides: CliConfigOverrides = {}): PareConfig {
  let cfg = defaultConfig();

  if (overrides.configPath) {
    const abs = path.resolve(startDir, overrides.configPath);
    if (!fs.existsSync(abs)) {
      throw new ConfigError(`Config file not found: ${abs}`);
    }
    const raw = parseToml(fs.readFileSync(abs, "utf8"));
    cfg = applyRawConfig(cfg, raw, { allowGovernance: true });
    cfg.sourcePath = abs;
  } else {
    const discovered = discoverRepoConfig(startDir);
    if (discovered) {
      cfg = applyRawConfig(cfg, discovered.raw, { allowGovernance: true });
      cfg.sourcePath = discovered.path;
    }
  }

  if (overrides.strict || overrides.preset === "strict") {
    cfg.project.preset = "strict";
  }
  if (overrides.forbidInline) {
    cfg.governance.forbid_inline_suppressions = true;
  }
  if (overrides.lineFloor !== undefined) {
    cfg.rules.coverage.line_floor = assertFloor(overrides.lineFloor, "--line-floor");
  }
  if (overrides.branchFloor !== undefined) {
    cfg.rules.coverage.branch_floor = assertFloor(overrides.branchFloor, "--branch-floor");
  }

  return cfg;
}

function discoverRepoConfig(startDir: string): { path: string; raw: Record<string, unknown> } | null {
  let dir = path.resolve(startDir);
  while (true) {
    for (const candidate of ["pare.toml", ".pare.toml"]) {
      const full = path.join(dir, candidate);
      if (fs.existsSync(full) && fs.statSync(full).isFile()) {
        return { path: full, raw: parseToml(fs.readFileSync(full, "utf8")) };
      }
    }

    const pkgPath = path.join(dir, "package.json");
    if (fs.existsSync(pkgPath) && fs.statSync(pkgPath).isFile()) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as Record<string, unknown>;
      if (pkg.pare !== undefined && typeof pkg.pare === "object" && pkg.pare !== null && !Array.isArray(pkg.pare)) {
        return { path: pkgPath, raw: pkg.pare as Record<string, unknown> };
      }
    }

    if (fs.existsSync(path.join(dir, ".git"))) {
      return null;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return null;
    }
    dir = parent;
  }
}

export function matchGlob(pattern: string, relPath: string): boolean {
  const normPattern = pattern.replace(/\\/g, "/");
  const normPath = relPath.replace(/\\/g, "/");
  const escaped = normPattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "\0DOUBLE\0")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replace(/\0DOUBLE\0/g, ".*");
  return new RegExp(`^${escaped}$`).test(normPath);
}

export function effectiveFileFloors(
  coverage: CoverageRulesConfig,
  relPath: string
): { lineFloor: number; branchFloor: number } {
  if (coverage.file_min !== null) {
    return { lineFloor: coverage.file_min, branchFloor: coverage.file_min };
  }
  for (const [pattern, floor] of Object.entries(coverage.groups)) {
    if (matchGlob(pattern, relPath)) {
      return { lineFloor: floor, branchFloor: floor };
    }
  }
  return { lineFloor: coverage.line_floor, branchFloor: coverage.branch_floor };
}
