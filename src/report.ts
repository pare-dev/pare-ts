import crypto from "node:crypto";
import fs from "node:fs";
import { VERSION } from "./index.js";

export type Severity = "error" | "warning" | "note";
export type Strength = "hard" | "strong" | "weak";
export type ReportFormat = "text" | "json" | "sarif";

export interface Diagnostic {
  rule_id: string;
  severity: Severity;
  strength: Strength;
  suppressed: boolean;
  suppression_reason: string | null;
  file: string;
  line: number;
  col: number;
  end_line?: number | null;
  end_col?: number | null;
  message: string;
  fingerprint: string;
  hint?: string | null;
}

export interface ReportSummary {
  errors: number;
  strong_warnings: number;
  weak_warnings: number;
  suppressed_unreasoned: number;
  suppressed_reasoned: number;
}

export interface FileCoverageSummary {
  file: string;
  lines_covered: number;
  lines_total: number;
  line_percent: number;
  branches_covered: number;
  branches_total: number;
  branch_percent: number;
  uncovered_lines: number[];
}

export interface CoverageSummary {
  files: FileCoverageSummary[];
  total: FileCoverageSummary;
}

export interface PareReport {
  schema_version: "0.1";
  tool: "pare-ts";
  tool_version: string;
  spec_ref: string;
  summary: ReportSummary;
  diagnostics: Diagnostic[];
  coverage_summary?: CoverageSummary;
}

export interface BaselineEntry {
  rule_id: string;
  file: string;
  fingerprint: string;
}

export interface BaselineFile {
  schema_version: "0.1";
  entries: BaselineEntry[];
}

export interface FilterOptions {
  select?: string[];
  ignore?: string[];
  strict?: boolean;
  baseline?: BaselineFile | null;
}

export function normalizePosixPath(filePath: string): string {
  return filePath.replace(/\\/g, "/");
}

export function computeFingerprint(ruleId: string, structuralKey: string): string {
  const hash = crypto
    .createHash("sha256")
    .update(`${ruleId}\0${structuralKey}`, "utf8")
    .digest("hex");
  return `sha256:${hash}`;
}

export function summarizeDiagnostics(diagnostics: readonly Diagnostic[]): ReportSummary {
  const summary: ReportSummary = {
    errors: 0,
    strong_warnings: 0,
    weak_warnings: 0,
    suppressed_unreasoned: 0,
    suppressed_reasoned: 0,
  };

  for (const d of diagnostics) {
    if (d.severity === "error") {
      summary.errors += 1;
    } else if (d.severity === "warning") {
      summary.strong_warnings += 1;
    } else {
      summary.weak_warnings += 1;
    }

    if (d.suppressed) {
      if (d.suppression_reason !== null && d.suppression_reason.trim().length > 0) {
        summary.suppressed_reasoned += 1;
      } else {
        summary.suppressed_unreasoned += 1;
      }
    }
  }

  return summary;
}

export function sortDiagnostics(diagnostics: readonly Diagnostic[]): Diagnostic[] {
  return [...diagnostics]
    .map((d) => ({
      ...d,
      file: normalizePosixPath(d.file),
      line: Math.max(1, d.line),
      col: Math.max(1, d.col),
    }))
    .sort(
      (a, b) =>
        a.file.localeCompare(b.file) ||
        a.line - b.line ||
        a.col - b.col ||
        a.rule_id.localeCompare(b.rule_id) ||
        a.fingerprint.localeCompare(b.fingerprint)
    );
}

export function buildReport(
  diagnostics: readonly Diagnostic[],
  coverageSummary?: CoverageSummary
): PareReport {
  const sorted = sortDiagnostics(diagnostics);
  return {
    schema_version: "0.1",
    tool: "pare-ts",
    tool_version: VERSION,
    spec_ref: "v0.1.0",
    summary: summarizeDiagnostics(sorted),
    diagnostics: sorted,
    ...(coverageSummary ? { coverage_summary: coverageSummary } : {}),
  };
}

export function matchRulePattern(pattern: string, ruleId: string): boolean {
  if (pattern === ruleId) return true;
  if (pattern.endsWith("/*")) {
    const prefix = pattern.slice(0, -1);
    return ruleId.startsWith(prefix);
  }
  return false;
}

export function filterReport(report: PareReport, options: FilterOptions = {}): PareReport {
  const baselineKeys = new Set<string>();
  if (options.baseline) {
    for (const entry of options.baseline.entries) {
      baselineKeys.add(`${entry.rule_id}\0${normalizePosixPath(entry.file)}\0${entry.fingerprint}`);
    }
  }

  const filtered: Diagnostic[] = [];
  for (const diag of report.diagnostics) {
    if (options.select && options.select.length > 0) {
      const matched = options.select.some((pat) => matchRulePattern(pat, diag.rule_id));
      if (!matched) continue;
    }
    if (options.ignore && options.ignore.length > 0) {
      const ignored = options.ignore.some((pat) => matchRulePattern(pat, diag.rule_id));
      if (ignored) continue;
    }
    const key = `${diag.rule_id}\0${normalizePosixPath(diag.file)}\0${diag.fingerprint}`;
    if (baselineKeys.has(key)) {
      continue;
    }

    if (options.strict && diag.severity === "warning" && !diag.suppressed) {
      filtered.push({
        ...diag,
        severity: "error",
        strength: "hard",
      });
    } else {
      filtered.push({ ...diag });
    }
  }

  return buildReport(filtered, report.coverage_summary);
}

export function loadBaseline(filePath: string): BaselineFile | null {
  if (!fs.existsSync(filePath)) return null;
  const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as BaselineFile;
  return { schema_version: "0.1", entries: raw.entries };
}

export function createBaselineFromReport(report: PareReport): BaselineFile {
  const seen = new Set<string>();
  const entries: BaselineEntry[] = [];
  for (const d of report.diagnostics) {
    const file = normalizePosixPath(d.file);
    const key = `${d.rule_id}\0${file}\0${d.fingerprint}`;
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push({ rule_id: d.rule_id, file, fingerprint: d.fingerprint });
  }
  entries.sort(
    (a, b) =>
      a.file.localeCompare(b.file) ||
      a.rule_id.localeCompare(b.rule_id) ||
      a.fingerprint.localeCompare(b.fingerprint)
  );
  return { schema_version: "0.1", entries };
}

export function writeBaseline(filePath: string, report: PareReport): BaselineFile {
  const baseline = createBaselineFromReport(report);
  fs.writeFileSync(filePath, JSON.stringify(baseline, null, 2) + "\n", "utf8");
  return baseline;
}

function formatCoverageLine(entry: FileCoverageSummary): string {
  let line = `  ${entry.file}: lines ${entry.lines_covered}/${entry.lines_total} (${entry.line_percent.toFixed(1)}%), branches ${entry.branches_covered}/${entry.branches_total} (${entry.branch_percent.toFixed(1)}%)`;
  if (entry.uncovered_lines.length > 0) {
    line += ` | uncovered lines: ${entry.uncovered_lines.join(", ")}`;
  }
  return line;
}

export function encodeText(report: PareReport): string {
  const lines: string[] = [];
  for (const d of report.diagnostics) {
    const label = d.severity === "error" ? "error" : d.severity === "warning" ? "warn" : "note";
    let line = `${d.file}:${d.line}:${d.col}: ${label} [${d.rule_id}] ${d.message}`;
    if (d.suppressed && d.suppression_reason) {
      line += ` (reason: ${d.suppression_reason})`;
    }
    lines.push(line);
    if (d.hint) {
      lines.push(`  hint: ${d.hint}`);
    }
  }
  if (report.coverage_summary) {
    lines.push("Coverage summary:");
    for (const f of report.coverage_summary.files) {
      lines.push(formatCoverageLine(f));
    }
    lines.push(formatCoverageLine(report.coverage_summary.total));
  }
  const s = report.summary;
  lines.push(
    `pare-ts: ${s.errors} error(s), ${s.strong_warnings} strong warning(s), ${s.weak_warnings} weak warning(s)`
  );
  return lines.join("\n") + "\n";
}

export function encodeJson(report: PareReport): string {
  return JSON.stringify(report, null, 2) + "\n";
}

export function encodeSarif(report: PareReport): string {
  const ruleIds = [...new Set(report.diagnostics.map((d) => d.rule_id))].sort();
  const sarif = {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: report.tool,
            version: report.tool_version,
            informationUri: "https://github.com/pare-dev/pare-ts",
            rules: ruleIds.map((id) => ({ id })),
          },
        },
        results: report.diagnostics.map((d) => ({
          ruleId: d.rule_id,
          level: d.severity,
          message: { text: d.message },
          partialFingerprints: { primaryLocationLineHash: d.fingerprint },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri: normalizePosixPath(d.file) },
                region: {
                  startLine: d.line,
                  startColumn: d.col,
                  ...(d.end_line != null ? { endLine: d.end_line } : {}),
                  ...(d.end_col != null ? { endColumn: d.end_col } : {}),
                },
              },
            },
          ],
        })),
      },
    ],
  };
  return JSON.stringify(sarif, null, 2) + "\n";
}

export function formatReport(report: PareReport, format: ReportFormat): string {
  if (format === "json") return encodeJson(report);
  if (format === "sarif") return encodeSarif(report);
  return encodeText(report);
}

export function exitCodeForReport(report: PareReport, failOnWarn: boolean): number {
  if (report.summary.errors > 0) return 1;
  if (failOnWarn && report.summary.strong_warnings > 0) return 1;
  return 0;
}
