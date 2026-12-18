import path from "node:path";
import { ConfigError, loadConfig, type CliConfigOverrides, type PresetMode } from "./config.js";
import { runAffected, runCheck, runMap } from "./engine.js";
import { VERSION } from "./index.js";
import {
  exitCodeForReport,
  filterReport,
  formatReport,
  loadBaseline,
  writeBaseline,
  type ReportFormat,
} from "./report.js";
import { installSkill } from "./skills/install.js";

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  cwd?: string;
}

const DEFAULT_IO: CliIo = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
};

interface ParsedCheckArgs {
  format: ReportFormat;
  failOnWarn: boolean;
  preset?: PresetMode;
  strict: boolean;
  forbidInline: boolean;
  configPath?: string;
  select: string[];
  ignore: string[];
  noBaseline: boolean;
  coverageOnly: boolean;
  coveragePath?: string;
  showMissing: boolean;
  lineFloor?: number;
  branchFloor?: number;
  paths: string[];
}

function parseNumberFlag(flag: string, value: string | undefined): number {
  if (value === undefined || value.trim().length === 0) {
    throw new ConfigError(`Missing value for ${flag}`);
  }
  const num = Number(value);
  if (Number.isNaN(num)) {
    throw new ConfigError(`Invalid numeric value for ${flag}: ${value}`);
  }
  return num;
}

function splitPatterns(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function requireArg(flag: string, args: string[], index: number): string {
  const val = args[index];
  if (!val) throw new ConfigError(`Missing value for ${flag}`);
  return val;
}

function applyValueFlag(
  arg: string,
  args: string[],
  nextIndex: number,
  parsed: ParsedCheckArgs
): boolean {
  if (arg === "--format") {
    const val = requireArg(arg, args, nextIndex);
    if (val !== "text" && val !== "json" && val !== "sarif") {
      throw new ConfigError(`Invalid --format value: ${val}`);
    }
    parsed.format = val;
    return true;
  }
  if (arg === "--preset") {
    const val = requireArg(arg, args, nextIndex);
    if (val !== "default" && val !== "strict") {
      throw new ConfigError(`Invalid --preset value: ${val}`);
    }
    parsed.preset = val;
    return true;
  }
  if (arg === "--config") {
    parsed.configPath = requireArg(arg, args, nextIndex);
    return true;
  }
  if (arg === "--select") {
    parsed.select.push(...splitPatterns(requireArg(arg, args, nextIndex)));
    return true;
  }
  if (arg === "--ignore") {
    parsed.ignore.push(...splitPatterns(requireArg(arg, args, nextIndex)));
    return true;
  }
  if (arg === "--coverage") {
    parsed.coveragePath = requireArg(arg, args, nextIndex);
    return true;
  }
  if (arg === "--line-floor") {
    parsed.lineFloor = parseNumberFlag(arg, args[nextIndex]);
    return true;
  }
  if (arg === "--branch-floor") {
    parsed.branchFloor = parseNumberFlag(arg, args[nextIndex]);
    return true;
  }
  return false;
}

function applyBoolFlag(arg: string, parsed: ParsedCheckArgs): boolean {
  if (arg === "--fail-on-warn") { parsed.failOnWarn = true; return true; }
  if (arg === "--strict") { parsed.strict = true; return true; }
  if (arg === "--forbid-inline") { parsed.forbidInline = true; return true; }
  if (arg === "--no-baseline") { parsed.noBaseline = true; return true; }
  if (arg === "--coverage-only") { parsed.coverageOnly = true; return true; }
  if (arg === "--show-missing") { parsed.showMissing = true; return true; }
  return false;
}

function parseCheckArgs(args: string[]): ParsedCheckArgs {
  const parsed: ParsedCheckArgs = {
    format: "text",
    failOnWarn: false,
    strict: false,
    forbidInline: false,
    select: [],
    ignore: [],
    noBaseline: false,
    coverageOnly: false,
    showMissing: false,
    paths: [],
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (applyBoolFlag(arg, parsed)) continue;
    if (applyValueFlag(arg, args, i + 1, parsed)) {
      i += 1;
      continue;
    }
    if (arg.startsWith("-")) {
      throw new ConfigError(`Unknown flag: ${arg}`);
    }
    parsed.paths.push(arg);
  }

  return parsed;
}

function usageText(): string {
  return [
    `pare-ts ${VERSION} — Deterministic, zero-config structural hygiene for TypeScript`,
    "",
    "Usage:",
    "  pare-ts check [options] [paths...]",
    "  pare-ts map [paths...]",
    "  pare-ts affected [paths...]",
    "  pare-ts baseline [options] [paths...]",
    "  pare-ts skill install [--dest <path>] [--dry-run]",
    "  pare-ts --version | --help",
    "",
  ].join("\n");
}

function runSkillCommand(args: string[], io: CliIo): number {
  const sub = args[0];
  if (sub !== "install") {
    io.stderr(`Unknown skill subcommand: ${sub ?? "(none)"}\n`);
    return 2;
  }

  let dest: string | undefined;
  let dryRun = false;
  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--dest") {
      const val = args[++i];
      if (!val) {
        io.stderr("Missing value for --dest\n");
        return 2;
      }
      dest = val;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else {
      io.stderr(`Unknown flag for skill install: ${arg}\n`);
      return 2;
    }
  }

  const res = installSkill({ dest, dryRun });
  io.stdout(`pare-ts skill install: ${res.status} (${res.destPath})\n`);
  return 0;
}

function runCheckOrBaseline(cmd: "check" | "baseline", rest: string[], cwd: string, io: CliIo): number {
  const parsed = parseCheckArgs(rest);
  const overrides: CliConfigOverrides = {
    ...(parsed.configPath !== undefined ? { configPath: parsed.configPath } : {}),
    ...(parsed.preset !== undefined ? { preset: parsed.preset } : {}),
    strict: parsed.strict,
    forbidInline: parsed.forbidInline,
    ...(parsed.lineFloor !== undefined ? { lineFloor: parsed.lineFloor } : {}),
    ...(parsed.branchFloor !== undefined ? { branchFloor: parsed.branchFloor } : {}),
  };
  const cfg = loadConfig(cwd, overrides);
  const rawReport = runCheck(cwd, cfg, parsed.paths, {
    coverageOnly: parsed.coverageOnly,
    ...(parsed.coveragePath !== undefined ? { coveragePath: parsed.coveragePath } : {}),
    showMissing: parsed.showMissing,
  });
  const baseline = parsed.noBaseline ? null : loadBaseline(path.resolve(cwd, cfg.project.baseline));
  const report = filterReport(rawReport, {
    select: parsed.select,
    ignore: parsed.ignore,
    strict: cfg.project.preset === "strict",
    baseline,
  });

  if (cmd === "baseline") {
    const outPath = path.resolve(cwd, cfg.project.baseline);
    writeBaseline(outPath, report);
    io.stdout(`Wrote baseline with ${report.diagnostics.length} entr(y/ies) to ${outPath}\n`);
    return 0;
  }

  io.stdout(formatReport(report, parsed.format));
  return exitCodeForReport(report, parsed.failOnWarn);
}

function dispatchCommand(cmd: string, rest: string[], cwd: string, io: CliIo): number {
  if (cmd === "skill") return runSkillCommand(rest, io);
  if (cmd === "check" || cmd === "baseline") return runCheckOrBaseline(cmd, rest, cwd, io);
  if (cmd === "map") {
    const cfg = loadConfig(cwd);
    io.stdout(JSON.stringify({ tool: "pare-ts", modules: runMap(cwd, cfg, rest) }, null, 2) + "\n");
    return 0;
  }
  if (cmd === "affected") {
    const cfg = loadConfig(cwd);
    io.stdout(JSON.stringify({ tool: "pare-ts", affected_tests: runAffected(cwd, cfg, rest) }, null, 2) + "\n");
    return 0;
  }
  io.stderr(`Unknown command: ${cmd}\n`);
  return 2;
}

export function main(argv: string[], io: CliIo = DEFAULT_IO): number {
  if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) {
    io.stdout(usageText());
    return 0;
  }
  if (argv.includes("--version") || argv.includes("-V")) {
    io.stdout(`pare-ts ${VERSION}\n`);
    return 0;
  }

  const cwd = io.cwd ?? process.cwd();
  try {
    return dispatchCommand(argv[0]!, argv.slice(1), cwd, io);
  } catch (err) {
    const prefix = err instanceof ConfigError ? "pare-ts config error" : "pare-ts error";
    const msg = (err as Error).message;
    io.stderr(`${prefix}: ${msg}\n`);
    return 2;
  }
}
