import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { effectiveFileFloors, type CoverageRulesConfig } from "./config.js";
import {
  computeFingerprint,
  normalizePosixPath,
  type CoverageSummary,
  type Diagnostic,
  type FileCoverageSummary,
} from "./report.js";

export type BranchPair = [number, number];

export interface FileCoverageData {
  executed_lines: number[];
  missing_lines: number[];
  executed_branches: BranchPair[];
  missing_branches: BranchPair[];
}

export interface NormalizedCoverage {
  files: Map<string, FileCoverageData>;
}

export type EnvConstant = string | number | boolean;

function uniqueSortedNums(nums: Iterable<number>): number[] {
  return [...new Set(nums)].sort((a, b) => a - b);
}

function uniqueSortedBranches(pairs: Iterable<BranchPair>): BranchPair[] {
  const seen = new Set<string>();
  const out: BranchPair[] = [];
  for (const [a, b] of pairs) {
    const k = `${a}:${b}`;
    if (!seen.has(k)) {
      seen.add(k);
      out.push([a, b]);
    }
  }
  out.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  return out;
}

function normalizeCoverageFileKey(rawPath: string, rootDir: string): string {
  const absRoot = path.resolve(rootDir);
  const absFile = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(absRoot, rawPath);
  const rel = path.relative(absRoot, absFile);
  return normalizePosixPath(rel);
}

interface LcovState {
  curFile: string | null;
  execLines: Set<number>;
  missLines: Set<number>;
  execBranches: BranchPair[];
  missBranches: BranchPair[];
}

function flushLcovState(state: LcovState, files: Map<string, FileCoverageData>): void {
  if (!state.curFile) return;
  for (const l of state.execLines) state.missLines.delete(l);
  files.set(state.curFile, {
    executed_lines: uniqueSortedNums(state.execLines),
    missing_lines: uniqueSortedNums(state.missLines),
    executed_branches: uniqueSortedBranches(state.execBranches),
    missing_branches: uniqueSortedBranches(state.missBranches),
  });
  state.curFile = null;
  state.execLines = new Set<number>();
  state.missLines = new Set<number>();
  state.execBranches = [];
  state.missBranches = [];
}

function applyLcovRecord(line: string, state: LcovState): void {
  if (line.startsWith("DA:")) {
    const [lnRaw, hitsRaw] = line.slice(3).split(",");
    const ln = Number(lnRaw);
    if (Number.isFinite(ln) && ln >= 1) {
      if (Number(hitsRaw) > 0) state.execLines.add(ln);
      else state.missLines.add(ln);
    }
  } else if (line.startsWith("BRDA:")) {
    const parts = line.slice(5).split(",");
    const ln = Number(parts[0]);
    const branchIdx = Number(parts[2]);
    const hits = parts[3] === "-" ? 0 : Number(parts[3]!);
    if (Number.isFinite(ln) && ln >= 1) {
      const pair: BranchPair = [ln, Number.isFinite(branchIdx) ? branchIdx : 0];
      if (hits > 0) state.execBranches.push(pair);
      else state.missBranches.push(pair);
    }
  }
}

function parseLcov(text: string, rootDir: string): NormalizedCoverage {
  const files = new Map<string, FileCoverageData>();
  const state: LcovState = {
    curFile: null,
    execLines: new Set<number>(),
    missLines: new Set<number>(),
    execBranches: [],
    missBranches: [],
  };

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("SF:")) {
      flushLcovState(state, files);
      state.curFile = normalizeCoverageFileKey(line.slice(3).trim(), rootDir);
    } else if (line === "end_of_record") {
      flushLcovState(state, files);
    } else if (state.curFile) {
      applyLcovRecord(line, state);
    }
  }
  flushLcovState(state, files);
  return { files };
}

interface IstanbulEntry {
  path?: string;
  statementMap?: Record<string, { start?: { line?: number } }>;
  s?: Record<string, number>;
  branchMap?: Record<
    string,
    { loc?: { start?: { line?: number } }; locations?: Array<{ start?: { line?: number } }> }
  >;
  b?: Record<string, number[]>;
}

function parseIstanbulStatements(entry: IstanbulEntry): { exec: number[]; miss: number[] } {
  const exec = new Set<number>();
  const miss = new Set<number>();
  if (entry.statementMap && entry.s) {
    for (const [id, loc] of Object.entries(entry.statementMap)) {
      const ln = loc.start!.line!;
      if (entry.s[id]! > 0) exec.add(ln);
      else miss.add(ln);
    }
  }
  for (const l of exec) miss.delete(l);
  return { exec: uniqueSortedNums(exec), miss: uniqueSortedNums(miss) };
}

function parseIstanbulBranches(entry: IstanbulEntry): { exec: BranchPair[]; miss: BranchPair[] } {
  const exec: BranchPair[] = [];
  const miss: BranchPair[] = [];
  if (entry.branchMap && entry.b) {
    for (const [id, bInfo] of Object.entries(entry.branchMap)) {
      const fromLine = bInfo.loc!.start!.line!;
      const counts = entry.b[id]!;
      const locs = bInfo.locations!;
      for (let idx = 0; idx < counts.length; idx += 1) {
        const pair: BranchPair = [fromLine, locs[idx]!.start!.line!];
        if (counts[idx]! > 0) exec.push(pair);
        else miss.push(pair);
      }
    }
  }
  return { exec: uniqueSortedBranches(exec), miss: uniqueSortedBranches(miss) };
}

function parseIstanbulJson(obj: Record<string, unknown>, rootDir: string): NormalizedCoverage {
  const files = new Map<string, FileCoverageData>();
  for (const [key, val] of Object.entries(obj)) {
    const entry = val as IstanbulEntry;
    const rel = normalizeCoverageFileKey(entry.path ?? key, rootDir);
    const stmts = parseIstanbulStatements(entry);
    const branches = parseIstanbulBranches(entry);
    files.set(rel, {
      executed_lines: stmts.exec,
      missing_lines: stmts.miss,
      executed_branches: branches.exec,
      missing_branches: branches.miss,
    });
  }
  return { files };
}

export function parseCoverageArtifact(filePath: string, rootDir: string): NormalizedCoverage {
  const text = fs.readFileSync(filePath, "utf8");
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) {
    return parseLcov(text, rootDir);
  }

  const parsed = JSON.parse(trimmed) as Record<string, unknown>;
  // Native pare-coverage.schema.json format: { meta, files }
  if (
    typeof parsed.files === "object" &&
    parsed.files !== null &&
    !Array.isArray(parsed.files) &&
    typeof parsed.meta === "object" &&
    parsed.meta !== null
  ) {
    const files = new Map<string, FileCoverageData>();
    for (const [k, v] of Object.entries(parsed.files as Record<string, FileCoverageData>)) {
      const rel = normalizeCoverageFileKey(k, rootDir);
      files.set(rel, {
        executed_lines: uniqueSortedNums(v.executed_lines),
        missing_lines: uniqueSortedNums(v.missing_lines),
        executed_branches: uniqueSortedBranches(v.executed_branches),
        missing_branches: uniqueSortedBranches(v.missing_branches),
      });
    }
    return { files };
  }

  // Istanbul / NYC coverage-final.json
  return parseIstanbulJson(parsed, rootDir);
}

export function buildCoverageEnv(overrides: Record<string, EnvConstant> = {}): Record<string, EnvConstant> {
  return {
    "process.platform": process.platform,
    "process.arch": process.arch,
    ...overrides,
  };
}

function evalEnvValue(node: ts.Expression, sf: ts.SourceFile, env: Record<string, EnvConstant>): EnvConstant | null {
  if (ts.isParenthesizedExpression(node)) {
    return evalEnvValue(node.expression, sf, env);
  }
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  if (ts.isNumericLiteral(node)) {
    return Number(node.text);
  }
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;

  const key = node.getText(sf).replace(/\s+/g, "");
  if (Object.prototype.hasOwnProperty.call(env, key)) {
    return env[key]!;
  }
  return null;
}

function evalComparisonValues(
  op: ts.SyntaxKind,
  lv: EnvConstant,
  rv: EnvConstant
): boolean | null {
  if (op === ts.SyntaxKind.EqualsEqualsToken || op === ts.SyntaxKind.EqualsEqualsEqualsToken) {
    return lv === rv;
  }
  if (op === ts.SyntaxKind.ExclamationEqualsToken || op === ts.SyntaxKind.ExclamationEqualsEqualsToken) {
    return lv !== rv;
  }
  if (typeof lv === "number" && typeof rv === "number") {
    if (op === ts.SyntaxKind.GreaterThanToken) return lv > rv;
    if (op === ts.SyntaxKind.GreaterThanEqualsToken) return lv >= rv;
    if (op === ts.SyntaxKind.LessThanToken) return lv < rv;
    if (op === ts.SyntaxKind.LessThanEqualsToken) return lv <= rv;
  }
  return null;
}

function evalBinaryGuard(
  expr: ts.BinaryExpression,
  sf: ts.SourceFile,
  env: Record<string, EnvConstant>
): boolean | null {
  const op = expr.operatorToken.kind;
  if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
    const l = evalGuardExpression(expr.left, sf, env);
    const r = evalGuardExpression(expr.right, sf, env);
    if (l === false || r === false) return false;
    return l === true && r === true ? true : null;
  }
  if (op === ts.SyntaxKind.BarBarToken) {
    const l = evalGuardExpression(expr.left, sf, env);
    const r = evalGuardExpression(expr.right, sf, env);
    if (l === true || r === true) return true;
    return l === false && r === false ? false : null;
  }
  const lv = evalEnvValue(expr.left, sf, env);
  const rv = evalEnvValue(expr.right, sf, env);
  if (lv === null || rv === null) return null;
  return evalComparisonValues(op, lv, rv);
}

export function evalGuardExpression(
  expr: ts.Expression,
  sf: ts.SourceFile,
  env: Record<string, EnvConstant>
): boolean | null {
  if (ts.isParenthesizedExpression(expr)) return evalGuardExpression(expr.expression, sf, env);
  if (expr.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (expr.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (ts.isPrefixUnaryExpression(expr) && expr.operator === ts.SyntaxKind.ExclamationToken) {
    const inner = evalGuardExpression(expr.operand, sf, env);
    return inner === null ? null : !inner;
  }
  if (ts.isBinaryExpression(expr)) return evalBinaryGuard(expr, sf, env);
  const val = evalEnvValue(expr, sf, env);
  return typeof val === "boolean" ? val : null;
}

export function evalGuardText(guardText: string, env: Record<string, EnvConstant>): boolean | null {
  const sf = ts.createSourceFile("guard.ts", `if (${guardText}) {}`, ts.ScriptTarget.Latest, true);
  const stmt = sf.statements[0] as ts.IfStatement;
  return evalGuardExpression(stmt.expression, sf, env);
}

export function collectMaskedLines(sf: ts.SourceFile, env: Record<string, EnvConstant>): Set<number> {
  const masked = new Set<number>();

  const markNodeLines = (node: ts.Node): void => {
    const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
    for (let ln = start; ln <= end; ln += 1) {
      masked.add(ln);
    }
  };

  const visit = (node: ts.Node): void => {
    if (ts.isIfStatement(node)) {
      const val = evalGuardExpression(node.expression, sf, env);
      if (val === false) {
        markNodeLines(node.thenStatement);
      } else if (val === true && node.elseStatement) {
        markNodeLines(node.elseStatement);
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return masked;
}

export function discoverCoverageArtifact(rootDir: string, explicitPath?: string): string | null {
  if (explicitPath) {
    const abs = path.resolve(rootDir, explicitPath);
    return fs.existsSync(abs) ? abs : null;
  }
  const candidates = [
    "coverage/coverage-final.json",
    "coverage/lcov.info",
    "coverage.json",
  ];
  for (const rel of candidates) {
    const abs = path.resolve(rootDir, rel);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      return abs;
    }
  }
  return null;
}

function pct(executed: number, total: number): number {
  if (total === 0) return 100;
  return (executed / total) * 100;
}

export interface CoverageEvalOptions {
  showMissing?: boolean;
  sourceFiles?: ReadonlyMap<string, ts.SourceFile>;
}

function formatMissingHint(missingLines: number[], missingBranches: BranchPair[]): string {
  const parts: string[] = [];
  if (missingLines.length > 0) parts.push(`missing lines: ${missingLines.join(", ")}`);
  if (missingBranches.length > 0) {
    parts.push(`missing branches: ${missingBranches.map(([a, b]) => `[${a}->${b}]`).join(", ")}`);
  }
  return parts.join("; ");
}

function formatFloorParts(linePct: number, lineFloor: number, branchPct: number, branchFloor: number): string[] {
  const parts: string[] = [];
  if (linePct < lineFloor) parts.push(`lines ${linePct.toFixed(1)}% < ${lineFloor.toFixed(1)}%`);
  if (branchPct < branchFloor) parts.push(`branches ${branchPct.toFixed(1)}% < ${branchFloor.toFixed(1)}%`);
  return parts;
}

export function evaluateCoverageRulesWithSummary(
  coverage: NormalizedCoverage,
  cfg: CoverageRulesConfig,
  options: CoverageEvalOptions = {}
): { diagnostics: Diagnostic[]; summary: CoverageSummary } {
  const diagnostics: Diagnostic[] = [];
  const fileSummaries: FileCoverageSummary[] = [];
  const env = buildCoverageEnv(cfg.env);
  let totalExecLines = 0;
  let totalMissLines = 0;
  let totalExecBranches = 0;
  let totalMissBranches = 0;

  for (const relPath of [...coverage.files.keys()].sort()) {
    const data = coverage.files.get(relPath)!;
    const sf = options.sourceFiles?.get(relPath);
    const maskedLines = sf ? collectMaskedLines(sf, env) : new Set<number>();

    const activeMissingLines = data.missing_lines.filter((ln) => !maskedLines.has(ln));
    const activeMissingBranches = data.missing_branches.filter(
      ([fromLn, toLn]) => !maskedLines.has(fromLn) && !maskedLines.has(toLn)
    );

    const execL = data.executed_lines.length;
    const missL = activeMissingLines.length;
    const execB = data.executed_branches.length;
    const missB = activeMissingBranches.length;
    const linePct = pct(execL, execL + missL);
    const branchPct = pct(execB, execB + missB);
    totalExecLines += execL;
    totalMissLines += missL;
    totalExecBranches += execB;
    totalMissBranches += missB;

    fileSummaries.push({
      file: relPath,
      lines_covered: execL,
      lines_total: execL + missL,
      line_percent: Number(linePct.toFixed(1)),
      branches_covered: execB,
      branches_total: execB + missB,
      branch_percent: Number(branchPct.toFixed(1)),
      uncovered_lines: activeMissingLines,
    });

    const floors = effectiveFileFloors(cfg, relPath);
    const parts = formatFloorParts(linePct, floors.lineFloor, branchPct, floors.branchFloor);
    if (cfg["file-floor"] !== "off" && parts.length > 0) {
      const hint = options.showMissing ? formatMissingHint(activeMissingLines, activeMissingBranches) : null;
      diagnostics.push({
        rule_id: "coverage/file-floor",
        severity: cfg["file-floor"] === "error" ? "error" : "warning",
        strength: cfg["file-floor"] === "error" ? "hard" : "strong",
        suppressed: false,
        suppression_reason: null,
        file: relPath,
        line: 1,
        col: 1,
        message: `File coverage below floor (${parts.join(", ")})`,
        fingerprint: computeFingerprint("coverage/file-floor", relPath),
        ...(hint ? { hint } : {}),
      });
    }
  }

  const projLinePct = pct(totalExecLines, totalExecLines + totalMissLines);
  const projBranchPct = pct(totalExecBranches, totalExecBranches + totalMissBranches);
  const projParts = formatFloorParts(projLinePct, cfg.line_floor, projBranchPct, cfg.branch_floor);
  if (cfg["project-floor"] !== "off" && projParts.length > 0) {
    diagnostics.push({
      rule_id: "coverage/project-floor",
      severity: cfg["project-floor"] === "error" ? "error" : "warning",
      strength: cfg["project-floor"] === "error" ? "hard" : "strong",
      suppressed: false,
      suppression_reason: null,
      file: ".",
      line: 1,
      col: 1,
      message: `Project coverage below floor (${projParts.join(", ")})`,
      fingerprint: computeFingerprint("coverage/project-floor", "project"),
    });
  }

  const summary: CoverageSummary = {
    files: fileSummaries,
    total: {
      file: "TOTAL",
      lines_covered: totalExecLines,
      lines_total: totalExecLines + totalMissLines,
      line_percent: Number(projLinePct.toFixed(1)),
      branches_covered: totalExecBranches,
      branches_total: totalExecBranches + totalMissBranches,
      branch_percent: Number(projBranchPct.toFixed(1)),
      uncovered_lines: [],
    },
  };

  return { diagnostics, summary };
}

export function evaluateCoverageRules(
  coverage: NormalizedCoverage,
  cfg: CoverageRulesConfig,
  options: CoverageEvalOptions = {}
): Diagnostic[] {
  return evaluateCoverageRulesWithSummary(coverage, cfg, options).diagnostics;
}
