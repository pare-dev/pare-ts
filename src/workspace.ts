import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { matchGlob } from "./config.js";
import { normalizePosixPath } from "./report.js";

export const JUNK_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  ".git",
  ".venv",
  "vendor",
  "target",
  "coverage",
  ".next",
  ".turbo",
]);

export const TS_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts"];
const RESOLVE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"];

export interface TsPathConfig {
  baseUrl: string | null;
  paths: Record<string, string[]>;
  configDir: string;
}

export function loadTsPathConfig(rootDir: string): TsPathConfig {
  const absRoot = path.resolve(rootDir);
  const tsconfigPath = normalizePosixPath(path.join(absRoot, "tsconfig.json"));
  if (!fs.existsSync(tsconfigPath)) {
    return { baseUrl: null, paths: {}, configDir: absRoot };
  }

  const readRes = ts.readConfigFile(tsconfigPath, (p) => fs.readFileSync(p, "utf8"));
  if (readRes.error || !readRes.config) {
    return { baseUrl: null, paths: {}, configDir: absRoot };
  }

  const parsed = ts.parseJsonConfigFileContent(
    readRes.config,
    ts.sys,
    normalizePosixPath(absRoot),
    undefined,
    tsconfigPath
  );

  const opts = parsed.options;
  const paths: Record<string, string[]> = {};
  if (opts.paths) {
    for (const [k, v] of Object.entries(opts.paths)) {
      if (Array.isArray(v)) {
        paths[k] = [...v];
      }
    }
  }

  return {
    baseUrl: opts.baseUrl ? path.resolve(absRoot, opts.baseUrl) : null,
    paths,
    configDir: absRoot,
  };
}

function loadGitignorePatterns(rootDir: string): string[] {
  const giPath = path.join(rootDir, ".gitignore");
  if (!fs.existsSync(giPath)) return [];
  const lines = fs.readFileSync(giPath, "utf8").split(/\r?\n/);
  const patterns: string[] = [];
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#") || trimmed.startsWith("!")) {
      continue;
    }
    patterns.push(trimmed.replace(/\/+$/, ""));
  }
  return patterns;
}

function isGitignored(relPosix: string, name: string, patterns: readonly string[]): boolean {
  for (const pat of patterns) {
    if (pat.includes("/")) {
      const clean = pat.replace(/^\/+/, "");
      if (relPosix === clean || relPosix.startsWith(clean + "/") || matchGlob(clean, relPosix)) {
        return true;
      }
    } else if (name === pat || matchGlob(pat, name) || matchGlob(`**/${pat}`, relPosix)) {
      return true;
    }
  }
  return false;
}

export function isTestFile(relPosix: string): boolean {
  return (
    /(?:^|\/)(?:tests?|__tests__)\//.test(relPosix) ||
    /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(relPosix)
  );
}

export function discoverSourceFiles(
  rootDir: string,
  targetPaths: readonly string[] = [],
  excludeGlobs: readonly string[] = []
): string[] {
  const absRoot = path.resolve(rootDir);
  const gitignore = loadGitignorePatterns(absRoot);
  const found = new Set<string>();

  const roots =
    targetPaths.length > 0
      ? targetPaths.map((p) => path.resolve(absRoot, p))
      : [absRoot];

  const isExcludedDir = (absPath: string, rel: string, base: string): boolean => {
    if (absPath !== absRoot && JUNK_DIRS.has(base)) return true;
    if (rel.length > 0 && isGitignored(rel, base, gitignore)) return true;
    return rel.length > 0 && excludeGlobs.some((g) => matchGlob(g, rel) || matchGlob(g, `${rel}/`));
  };

  const walk = (absPath: string): void => {
    if (!fs.existsSync(absPath)) return;
    const stat = fs.statSync(absPath);
    const rel = normalizePosixPath(path.relative(absRoot, absPath));
    const base = path.basename(absPath);

    if (stat.isDirectory()) {
      if (isExcludedDir(absPath, rel, base)) return;
      const entries = fs
        .readdirSync(absPath, { withFileTypes: true })
        .sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (entry.isDirectory() && JUNK_DIRS.has(entry.name)) continue;
        walk(path.join(absPath, entry.name));
      }
      return;
    }

    if (!TS_EXTENSIONS.includes(path.extname(absPath).toLowerCase())) return;
    if (isGitignored(rel, base, gitignore) || excludeGlobs.some((g) => matchGlob(g, rel))) return;
    found.add(rel);
  };

  for (const r of roots) {
    walk(r);
  }

  return [...found].sort();
}

function tryResolveFile(candidateBase: string, rootDir: string): string | null {
  // Handle TypeScript ESM .js/.mjs/.cjs -> .ts/.mts/.cts remapping
  const ext = path.extname(candidateBase).toLowerCase();
  const candidates: string[] = [];
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") {
    const stem = candidateBase.slice(0, -ext.length);
    const tsExt = ext === ".mjs" ? ".mts" : ext === ".cjs" ? ".cts" : ".ts";
    candidates.push(stem + tsExt, stem + ".tsx", candidateBase);
  } else if (TS_EXTENSIONS.includes(ext)) {
    candidates.push(candidateBase);
  } else {
    candidates.push(candidateBase);
    for (const e of RESOLVE_EXTENSIONS) {
      candidates.push(candidateBase + e);
    }
    for (const e of RESOLVE_EXTENSIONS) {
      candidates.push(path.join(candidateBase, `index${e}`));
    }
  }

  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) {
      return normalizePosixPath(path.relative(rootDir, c));
    }
  }
  return null;
}

function substituteWildcard(rep: string, matched: string): string {
  const idx = rep.indexOf("*");
  return idx === -1 ? rep : rep.slice(0, idx) + matched + rep.slice(idx + 1);
}

export function resolveModuleSpecifier(
  specifier: string,
  fromRelPosix: string,
  rootDir: string,
  tsPaths: TsPathConfig
): string | null {
  const absRoot = path.resolve(rootDir);

  if (specifier.startsWith(".") || specifier.startsWith("/")) {
    const fromDir = path.dirname(path.resolve(absRoot, fromRelPosix));
    const targetBase = path.resolve(fromDir, specifier);
    return tryResolveFile(targetBase, absRoot);
  }

  const baseDir = tsPaths.baseUrl ?? tsPaths.configDir;

  // Match tsconfig paths aliases
  for (const [pattern, replacements] of Object.entries(tsPaths.paths)) {
    if (pattern.includes("*")) {
      const starIdx = pattern.indexOf("*");
      const prefix = pattern.slice(0, starIdx);
      const suffix = pattern.slice(starIdx + 1);
      if (specifier.startsWith(prefix) && specifier.endsWith(suffix)) {
        const matched = specifier.slice(prefix.length, specifier.length - suffix.length);
        for (const rep of replacements) {
          const substituted = substituteWildcard(rep, matched);
          const resolved = tryResolveFile(path.resolve(baseDir, substituted), absRoot);
          if (resolved) return resolved;
        }
      }
    } else if (specifier === pattern) {
      for (const rep of replacements) {
        const resolved = tryResolveFile(path.resolve(baseDir, rep), absRoot);
        if (resolved) return resolved;
      }
    }
  }

  // Fallback to baseUrl if set
  if (tsPaths.baseUrl) {
    const resolved = tryResolveFile(path.resolve(tsPaths.baseUrl, specifier), absRoot);
    if (resolved) return resolved;
  }

  return null;
}
