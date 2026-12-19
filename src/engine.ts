import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { applyInlineConfig, type PareConfig } from "./config.js";
import {
  discoverCoverageArtifact,
  evaluateCoverageRulesWithSummary,
  parseCoverageArtifact,
} from "./coverage.js";
import {
  buildDependencyGraph,
  buildModuleMap,
  computeAffectedTests,
  evaluateDagRules,
  type DependencyGraph,
} from "./dag.js";
import {
  applySuppressions,
  detectAdHocBypasses,
  detectGeneratedCode,
  extractInlineMetadataBlock,
  isGeneratedFile,
  parseDirectives,
} from "./directives.js";
import { evaluateHygieneRules } from "./hygiene.js";
import { buildReport, type CoverageSummary, type Diagnostic, type PareReport } from "./report.js";
import { discoverSourceFiles, loadTsPathConfig } from "./workspace.js";

export interface IndexedWorkspace {
  rootDir: string;
  files: Map<string, { text: string; sf: ts.SourceFile }>;
  graph: DependencyGraph;
}

export function indexWorkspace(
  rootDir: string,
  targetPaths: readonly string[],
  excludeGlobs: readonly string[]
): IndexedWorkspace {
  const absRoot = path.resolve(rootDir);
  const relFiles = discoverSourceFiles(absRoot, targetPaths, excludeGlobs);
  const tsPaths = loadTsPathConfig(absRoot);

  const files = new Map<string, { text: string; sf: ts.SourceFile }>();
  const sfMap = new Map<string, ts.SourceFile>();

  for (const rel of relFiles) {
    const abs = path.join(absRoot, rel);
    const text = fs.readFileSync(abs, "utf8");
    const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true);
    files.set(rel, { text, sf });
    sfMap.set(rel, sf);
  }

  const graph = buildDependencyGraph(sfMap, absRoot, tsPaths);
  return { rootDir: absRoot, files, graph };
}

export interface CheckOptions {
  coverageOnly?: boolean;
  coveragePath?: string;
  showMissing?: boolean;
}

export function runCheck(
  rootDir: string,
  cfg: PareConfig,
  targetPaths: readonly string[] = [],
  options: CheckOptions = {}
): PareReport {
  const ws = indexWorkspace(rootDir, targetPaths, cfg.project.exclude);
  const allDiagnostics: Diagnostic[] = [];

  if (!options.coverageOnly) {
    // DAG diagnostics (indexed by file so inline directives can suppress them)
    const dagDiags = evaluateDagRules(ws.graph, cfg.rules.dag);
    const dagByFile = new Map<string, Diagnostic[]>();
    for (const d of dagDiags) {
      const list = dagByFile.get(d.file) ?? [];
      list.push(d);
      dagByFile.set(d.file, list);
    }

    for (const [rel, { text, sf }] of ws.files.entries()) {
      const inlineBlock = extractInlineMetadataBlock(text);
      const fileCfg = inlineBlock ? applyInlineConfig(cfg, inlineBlock) : cfg;
      const directives = parseDirectives(text);

      const fileDiags: Diagnostic[] = [...(dagByFile.get(rel) ?? [])];
      fileDiags.push(...detectGeneratedCode(rel, text, fileCfg.rules.hygiene["generated-code"]));

      if (!isGeneratedFile(rel, text)) {
        fileDiags.push(...detectAdHocBypasses(rel, text, fileCfg.rules.hygiene["ad-hoc-bypass"]));
        fileDiags.push(...evaluateHygieneRules(rel, sf, fileCfg.rules.hygiene));
      }

      const processed = applySuppressions(fileDiags, directives, fileCfg.governance);
      allDiagnostics.push(...processed);
    }
  }

  const covFile = discoverCoverageArtifact(rootDir, options.coveragePath);
  let coverageSummary: CoverageSummary | undefined;
  if (covFile) {
    const covData = parseCoverageArtifact(covFile, rootDir);
    const sfMap = new Map<string, ts.SourceFile>();
    for (const [rel, { sf }] of ws.files.entries()) {
      sfMap.set(rel, sf);
    }
    const covResult = evaluateCoverageRulesWithSummary(covData, cfg.rules.coverage, {
      showMissing: Boolean(options.showMissing),
      sourceFiles: sfMap,
    });
    allDiagnostics.push(...covResult.diagnostics);
    coverageSummary = covResult.summary;
  }

  return buildReport(allDiagnostics, coverageSummary);
}

export function runMap(
  rootDir: string,
  cfg: PareConfig,
  targetPaths: readonly string[] = []
): ReturnType<typeof buildModuleMap> {
  const ws = indexWorkspace(rootDir, targetPaths, cfg.project.exclude);
  return buildModuleMap(ws.graph);
}

export function runAffected(
  rootDir: string,
  cfg: PareConfig,
  changedFiles: readonly string[]
): string[] {
  const ws = indexWorkspace(rootDir, [], cfg.project.exclude);
  return computeAffectedTests(ws.graph, changedFiles);
}
