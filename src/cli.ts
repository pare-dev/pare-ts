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
    const arg = args[i] ?? "";
    if (arg === "--format") {
      const val = args[++i];
      if (val !== "text" && val !== "json" && val !== "sarif") {
        throw new ConfigError(`Invalid --format value: ${val ?? ""}`);
      }
      parsed.format = val;
    } else if (arg === "--fail-on-warn") {
      parsed.failOnWarn = true;
    } else if (arg === "--strict") {
      parsed.strict = true;
    } else if (arg === "--preset") {
      const val = args[++i];
      if (val !== "default" && val !== "strict") {
        throw new ConfigError(`Invalid --preset value: ${val ?? ""}`);
      }
      parsed.preset = val;
    } else if (arg === "--forbid-inline") {
      parsed.forbidInline = true;
    } else if (arg === "--config") {
      const val = args[++i];
      if (!val) throw new ConfigError("Missing value for --config");
      parsed.configPath = val;
    } else if (arg === "--select") {
      const val = args[++i];
      if (!val) throw new ConfigError("Missing value for --select");
      parsed.select.push(...splitPatterns(val));
    } else if (arg === "--ignore") {
      const val = args[++i];
      if (!val) throw new ConfigError("Missing value for --ignore");
      parsed.ignore.push(...splitPatterns(val));
    } else if (arg === "--no-baseline") {
      parsed.noBaseline = true;
    } else if (arg === "--coverage-only") {
      parsed.coverageOnly = true;
    } else if (arg === "--coverage") {
      const val = args[++i];
      if (!val) throw new ConfigError("Missing value for --coverage");
      parsed.coveragePath = val;
    } else if (arg === "--show-missing") {
      parsed.showMissing = true;
    } else if (arg === "--line-floor") {
      parsed.lineFloor = parseNumberFlag("--line-floor", args[++i]);
    } else if (arg === "--branch-floor") {
      parsed.branchFloor = parseNumberFlag("--branch-floor", args[++i]);
    } else if (arg.startsWith("-")) {
      throw new ConfigError(`Unknown flag: ${arg}`);
    } else {
      parsed.paths.push(arg);
    }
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
    const arg = args[i] ?? "";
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

  const res = installSkill({
    ...(dest !== undefined ? { dest } : {}),
    dryRun,
  });
  io.stdout(`pare-ts skill install: ${res.status} (${res.destPath})\n`);
  return 0;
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

  const cmd = argv[0];
  const rest = argv.slice(1);
  const cwd = io.cwd ?? process.cwd();

  try {
    if (cmd === "skill") {
      return runSkillCommand(rest, io);
    }

    if (cmd === "check" || cmd === "baseline") {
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
      const rawReport = runCheck(cwd, cfg, parsed.paths);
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

    if (cmd === "map") {
      const cfg = loadConfig(cwd);
      const modules = runMap(cwd, cfg, rest);
      io.stdout(JSON.stringify({ tool: "pare-ts", modules }, null, 2) + "\n");
      return 0;
    }

    if (cmd === "affected") {
      const cfg = loadConfig(cwd);
      const affectedTests = runAffected(cwd, cfg, rest);
      io.stdout(JSON.stringify({ tool: "pare-ts", affected_tests: affectedTests }, null, 2) + "\n");
      return 0;
    }

    io.stderr(`Unknown command: ${cmd}\n`);
    return 2;
  } catch (err) {
    if (err instanceof ConfigError) {
      io.stderr(`pare-ts config error: ${err.message}\n`);
      return 2;
    }
    const msg = err instanceof Error ? err.message : String(err);
    io.stderr(`pare-ts error: ${msg}\n`);
    return 2;
  }
}
