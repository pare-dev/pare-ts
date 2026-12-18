import type { GovernanceConfig, RuleLevel } from "./config.js";
import { computeFingerprint, matchRulePattern, type Diagnostic } from "./report.js";

export type DirectiveAction =
  | "ignore"
  | "ignore-next-line"
  | "file-ignore"
  | "disable"
  | "enable";

export interface InlineDirective {
  action: DirectiveAction;
  rules: string[];
  reason: string | null;
  line: number;
}

const DIRECTIVE_RE =
  /\/\/\s*pare:\s*(ignore-next-line|file-ignore|ignore|disable|enable)\s+([^\r\n]+)/;

export function extractInlineMetadataBlock(sourceText: string): string | null {
  const lines = sourceText.split(/\r?\n/);
  let inBlock = false;
  const body: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!inBlock) {
      if (trimmed === "// /// pare") {
        inBlock = true;
      }
      continue;
    }
    if (trimmed === "// ///") {
      return body.join("\n");
    }
    if (trimmed.startsWith("//")) {
      body.push(trimmed.slice(2).replace(/^ /, ""));
    } else {
      break;
    }
  }
  return null;
}

export function parseDirectives(sourceText: string): InlineDirective[] {
  const lines = sourceText.split(/\r?\n/);
  const directives: InlineDirective[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const match = DIRECTIVE_RE.exec(line);
    if (!match) continue;

    const action = match[1] as DirectiveAction;
    const rest = (match[2] ?? "").trim();

    let rulePart = rest;
    let reason: string | null = null;
    const dashIdx = rest.indexOf("--");
    if (dashIdx !== -1) {
      rulePart = rest.slice(0, dashIdx).trim();
      const rawReason = rest.slice(dashIdx + 2).trim();
      reason = rawReason.length > 0 ? rawReason : null;
    }

    const rules = rulePart
      .split(",")
      .map((r) => r.trim())
      .filter((r) => r.length > 0);
    if (rules.length === 0) continue;

    directives.push({ action, rules, reason, line: i + 1 });
  }

  return directives;
}

function findMatchingDirective(
  diag: Diagnostic,
  directives: readonly InlineDirective[]
): InlineDirective | null {
  // Check file-ignore first
  for (const d of directives) {
    if (d.action === "file-ignore" && d.rules.some((p) => matchRulePattern(p, diag.rule_id))) {
      return d;
    }
  }

  // Check same-line ignore and previous-line ignore-next-line
  for (const d of directives) {
    if (
      d.action === "ignore" &&
      d.line === diag.line &&
      d.rules.some((p) => matchRulePattern(p, diag.rule_id))
    ) {
      return d;
    }
    if (
      d.action === "ignore-next-line" &&
      d.line === diag.line - 1 &&
      d.rules.some((p) => matchRulePattern(p, diag.rule_id))
    ) {
      return d;
    }
  }

  // Check disable/enable regions
  let activeDisable: InlineDirective | null = null;
  for (const d of directives) {
    if (d.line > diag.line) break;
    if (d.action === "disable" && d.rules.some((p) => matchRulePattern(p, diag.rule_id))) {
      activeDisable = d;
    } else if (d.action === "enable" && d.rules.some((p) => matchRulePattern(p, diag.rule_id))) {
      activeDisable = null;
    }
  }
  return activeDisable;
}

export function applySuppressions(
  diagnostics: readonly Diagnostic[],
  directives: readonly InlineDirective[],
  governance: GovernanceConfig
): Diagnostic[] {
  return diagnostics.map((diag) => {
    const matched = findMatchingDirective(diag, directives);
    if (!matched) return diag;

    if (governance.forbid_inline_suppressions) {
      return {
        ...diag,
        severity: "error",
        strength: "hard",
        suppressed: false,
        suppression_reason: null,
        hint: "Inline suppressions are forbidden by [governance].forbid_inline_suppressions",
      };
    }

    if (matched.reason === null) {
      if (governance.require_suppression_reason) {
        return {
          ...diag,
          severity: "error",
          strength: "hard",
          suppressed: true,
          suppression_reason: null,
          hint: "Attach a reason (`-- <reason>`) to satisfy [governance].require_suppression_reason",
        };
      }
      return {
        ...diag,
        severity: "warning",
        strength: "strong",
        suppressed: true,
        suppression_reason: null,
      };
    }

    return {
      ...diag,
      severity: "note",
      strength: "weak",
      suppressed: true,
      suppression_reason: matched.reason,
    };
  });
}

const GENERATED_SUFFIXES = [
  ".d.ts",
  ".d.mts",
  ".d.cts",
  ".gen.ts",
  ".generated.ts",
  "_pb.ts",
];

const GENERATED_MARKERS = [
  "// Code generated",
  "@generated",
  "DO NOT EDIT",
  "AUTO-GENERATED",
  "This file was automatically generated",
];

export function isGeneratedFile(relPath: string, sourceText: string): boolean {
  const lower = relPath.toLowerCase();
  if (GENERATED_SUFFIXES.some((s) => lower.endsWith(s))) {
    return true;
  }
  const head = sourceText.split(/\r?\n/).slice(0, 20).join("\n");
  return GENERATED_MARKERS.some((m) => head.includes(m));
}

export function detectGeneratedCode(
  relPath: string,
  sourceText: string,
  level: RuleLevel
): Diagnostic[] {
  if (level === "off") return [];
  if (!isGeneratedFile(relPath, sourceText)) return [];
  return [
    {
      rule_id: "hygiene/generated-code",
      severity: level === "error" ? "error" : "warning",
      strength: level === "error" ? "hard" : "strong",
      suppressed: false,
      suppression_reason: null,
      file: relPath,
      line: 1,
      col: 1,
      message: `Generated file detected: ${relPath}`,
      fingerprint: computeFingerprint("hygiene/generated-code", relPath),
      hint: "Exclude generated files in pare.toml [project].exclude or suppress with // pare: file-ignore hygiene/generated-code -- <reason>",
    },
  ];
}

const BYPASS_RE =
  /(?:\/\/|\/\*)\s*(@ts-ignore|@ts-nocheck|@ts-expect-error|eslint-disable(?:-next-line|-line)?|biome-ignore)\b([^\r\n*]*)/;

export function detectAdHocBypasses(
  relPath: string,
  sourceText: string,
  level: RuleLevel
): Diagnostic[] {
  if (level === "off") return [];
  const lines = sourceText.split(/\r?\n/);
  const diags: Diagnostic[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const match = BYPASS_RE.exec(line);
    if (!match) continue;

    const directive = match[1] ?? "";
    const tail = (match[2] ?? "").trim();
    const dashIdx = tail.indexOf("--");
    let codePart = tail;
    let reason: string | null = null;

    if (dashIdx !== -1) {
      codePart = tail.slice(0, dashIdx).trim();
      const rawReason = tail.slice(dashIdx + 2).trim();
      reason = rawReason.length > 0 ? rawReason : null;
    }

    const hasCode = codePart.length > 0;
    const isReasoned = reason !== null;

    const hint = hasCode
      ? "Attach `-- <reason>` explaining why this bypass is required"
      : "Specify the exact rule/error code and attach `-- <reason>`";

    diags.push({
      rule_id: "hygiene/ad-hoc-bypass",
      severity: isReasoned ? "note" : level === "error" ? "error" : "warning",
      strength: isReasoned ? "weak" : level === "error" ? "hard" : "strong",
      suppressed: isReasoned,
      suppression_reason: reason,
      file: relPath,
      line: i + 1,
      col: (match.index ?? 0) + 1,
      message: isReasoned
        ? `Documented ad-hoc bypass '${directive}'`
        : `Unexplained ad-hoc bypass '${directive}'`,
      fingerprint: computeFingerprint("hygiene/ad-hoc-bypass", `${relPath}:${directive}:${codePart}`),
      hint,
    });
  }

  return diags;
}
