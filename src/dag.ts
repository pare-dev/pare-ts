import ts from "typescript";
import type { DagRulesConfig } from "./config.js";
import { computeFingerprint, type Diagnostic } from "./report.js";
import { isTestFile, resolveModuleSpecifier, type TsPathConfig } from "./workspace.js";

export interface ModuleEdge {
  target: string;
  line: number;
  col: number;
  kind: "runtime" | "type" | "dynamic";
}

export interface ModuleNode {
  file: string;
  runtimeEdges: ModuleEdge[];
  typeEdges: ModuleEdge[];
  dynamicEdges: ModuleEdge[];
}

export interface DependencyGraph {
  nodes: Map<string, ModuleNode>;
}

function getLineCol(sf: ts.SourceFile, pos: number): { line: number; col: number } {
  const lc = sf.getLineAndCharacterOfPosition(pos);
  return { line: lc.line + 1, col: lc.character + 1 };
}

function isPureTypeImport(decl: ts.ImportDeclaration): boolean {
  const clause = decl.importClause;
  if (!clause) return false; // side-effect import: `import "./x"`
  if (clause.isTypeOnly) return true;
  if (clause.name) return false; // default value import
  const bindings = clause.namedBindings;
  if (!bindings) return false;
  if (ts.isNamespaceImport(bindings)) return false;
  if (bindings.elements.length === 0) return false;
  return bindings.elements.every((el) => el.isTypeOnly);
}

function isPureTypeExport(decl: ts.ExportDeclaration): boolean {
  if (decl.isTypeOnly) return true;
  if (!decl.exportClause) return false; // `export * from "./x"`
  if (ts.isNamespaceExport(decl.exportClause)) return false;
  if (decl.exportClause.elements.length === 0) return false;
  return decl.exportClause.elements.every((el) => el.isTypeOnly);
}

export function extractModuleNode(
  relPath: string,
  sf: ts.SourceFile,
  rootDir: string,
  tsPaths: TsPathConfig
): ModuleNode {
  const node: ModuleNode = {
    file: relPath,
    runtimeEdges: [],
    typeEdges: [],
    dynamicEdges: [],
  };

  const addEdge = (
    specifier: string,
    pos: number,
    kind: "runtime" | "type" | "dynamic"
  ): void => {
    const resolved = resolveModuleSpecifier(specifier, relPath, rootDir, tsPaths);
    if (!resolved) return;
    const { line, col } = getLineCol(sf, pos);
    const edge: ModuleEdge = { target: resolved, line, col, kind };
    if (kind === "runtime") node.runtimeEdges.push(edge);
    else if (kind === "type") node.typeEdges.push(edge);
    else node.dynamicEdges.push(edge);
  };

  const visit = (n: ts.Node): void => {
    if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier)) {
      const kind = isPureTypeImport(n) ? "type" : "runtime";
      addEdge(n.moduleSpecifier.text, n.getStart(sf), kind);
    } else if (
      ts.isExportDeclaration(n) &&
      n.moduleSpecifier &&
      ts.isStringLiteral(n.moduleSpecifier)
    ) {
      const kind = isPureTypeExport(n) ? "type" : "runtime";
      addEdge(n.moduleSpecifier.text, n.getStart(sf), kind);
    } else if (ts.isCallExpression(n) && n.arguments.length === 1) {
      const arg = n.arguments[0];
      if (arg && ts.isStringLiteral(arg)) {
        if (n.expression.kind === ts.SyntaxKind.ImportKeyword) {
          addEdge(arg.text, n.getStart(sf), "dynamic");
        } else if (ts.isIdentifier(n.expression) && n.expression.text === "require") {
          addEdge(arg.text, n.getStart(sf), "runtime");
        }
      }
    }
    ts.forEachChild(n, visit);
  };

  visit(sf);
  return node;
}

export function buildDependencyGraph(
  files: ReadonlyMap<string, ts.SourceFile>,
  rootDir: string,
  tsPaths: TsPathConfig
): DependencyGraph {
  const nodes = new Map<string, ModuleNode>();
  const sortedFiles = [...files.keys()].sort();
  for (const relPath of sortedFiles) {
    const sf = files.get(relPath);
    if (!sf) continue;
    nodes.set(relPath, extractModuleNode(relPath, sf, rootDir, tsPaths));
  }
  return { nodes };
}

function canonicalizeCycle(cycle: string[]): string[] {
  if (cycle.length === 0) return cycle;
  let minIdx = 0;
  for (let i = 1; i < cycle.length; i += 1) {
    if ((cycle[i] ?? "") < (cycle[minIdx] ?? "")) {
      minIdx = i;
    }
  }
  return [...cycle.slice(minIdx), ...cycle.slice(0, minIdx)];
}

export function evaluateDagRules(graph: DependencyGraph, cfg: DagRulesConfig): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];

  if (cfg["import-cycle"] !== "off") {
    const seenCycles = new Set<string>();
    const color = new Map<string, 0 | 1 | 2>();
    const stack: string[] = [];

    const dfs = (u: string): void => {
      color.set(u, 1);
      stack.push(u);
      const node = graph.nodes.get(u);
      if (node) {
        for (const edge of node.runtimeEdges) {
          const v = edge.target;
          if (!graph.nodes.has(v)) continue;
          const c = color.get(v) ?? 0;
          if (c === 1) {
            const idx = stack.indexOf(v);
            const rawCycle = stack.slice(idx);
            const canon = canonicalizeCycle(rawCycle);
            const key = canon.join(" -> ");
            if (!seenCycles.has(key)) {
              seenCycles.add(key);
              const chain = [...canon, canon[0]].join(" -> ");
              diagnostics.push({
                rule_id: "dag/import-cycle",
                severity: cfg["import-cycle"] === "error" ? "error" : "warning",
                strength: cfg["import-cycle"] === "error" ? "hard" : "strong",
                suppressed: false,
                suppression_reason: null,
                file: u,
                line: edge.line,
                col: edge.col,
                message: `Runtime import cycle detected: ${chain}`,
                fingerprint: computeFingerprint("dag/import-cycle", key),
                hint: "Break the cycle with `import type` or extract shared logic into a leaf module",
              });
            }
          } else if (c === 0) {
            dfs(v);
          }
        }
      }
      stack.pop();
      color.set(u, 2);
    };

    for (const file of [...graph.nodes.keys()].sort()) {
      if ((color.get(file) ?? 0) === 0) {
        dfs(file);
      }
    }
  }

  if (cfg["import-budget"] !== "off") {
    for (const file of [...graph.nodes.keys()].sort()) {
      const visited = new Set<string>();
      const queue: string[] = [file];
      while (queue.length > 0) {
        const cur = queue.shift();
        if (!cur) continue;
        const node = graph.nodes.get(cur);
        if (!node) continue;
        for (const edge of [...node.runtimeEdges, ...node.dynamicEdges]) {
          if (edge.target !== file && !visited.has(edge.target) && graph.nodes.has(edge.target)) {
            visited.add(edge.target);
            queue.push(edge.target);
          }
        }
      }

      if (visited.size > cfg.max_transitive_imports) {
        diagnostics.push({
          rule_id: "dag/import-budget",
          severity: cfg["import-budget"] === "error" ? "error" : "warning",
          strength: cfg["import-budget"] === "error" ? "hard" : "strong",
          suppressed: false,
          suppression_reason: null,
          file,
          line: 1,
          col: 1,
          message: `Module transitively imports ${visited.size} modules (budget: ${cfg.max_transitive_imports})`,
          fingerprint: computeFingerprint("dag/import-budget", file),
          hint: "Split barrel re-exports or decouple high-fan-out dependencies",
        });
      }
    }
  }

  return diagnostics;
}

export function buildModuleMap(graph: DependencyGraph): Array<{
  file: string;
  runtime_imports: string[];
  type_imports: string[];
  dynamic_imports: string[];
}> {
  return [...graph.nodes.keys()].sort().map((file) => {
    const n = graph.nodes.get(file)!;
    return {
      file,
      runtime_imports: [...new Set(n.runtimeEdges.map((e) => e.target))].sort(),
      type_imports: [...new Set(n.typeEdges.map((e) => e.target))].sort(),
      dynamic_imports: [...new Set(n.dynamicEdges.map((e) => e.target))].sort(),
    };
  });
}

export function computeAffectedTests(
  graph: DependencyGraph,
  changedFiles: readonly string[]
): string[] {
  const reverse = new Map<string, Set<string>>();
  for (const [file, node] of graph.nodes.entries()) {
    for (const edge of [...node.runtimeEdges, ...node.typeEdges, ...node.dynamicEdges]) {
      let set = reverse.get(edge.target);
      if (!set) {
        set = new Set<string>();
        reverse.set(edge.target, set);
      }
      set.add(file);
    }
  }

  const visited = new Set<string>();
  const queue: string[] = [];
  for (const raw of changedFiles) {
    const norm = raw.replace(/\\/g, "/");
    if (!visited.has(norm)) {
      visited.add(norm);
      queue.push(norm);
    }
  }

  while (queue.length > 0) {
    const cur = queue.shift();
    if (!cur) continue;
    const dependents = reverse.get(cur);
    if (!dependents) continue;
    for (const dep of dependents) {
      if (!visited.has(dep)) {
        visited.add(dep);
        queue.push(dep);
      }
    }
  }

  return [...visited].filter((f) => isTestFile(f)).sort();
}
