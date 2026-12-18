import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface SkillInstallOptions {
  dest?: string;
  dryRun?: boolean;
  sourcePath?: string;
}

export interface SkillInstallResult {
  status: "installed" | "unchanged" | "dry-run";
  destPath: string;
}

export function defaultSkillSourcePath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "../../skills/pare-ts/SKILL.md");
}

export function defaultSkillDestPath(): string {
  return path.join(os.homedir(), ".gemini", "config", "skills", "pare-ts", "SKILL.md");
}

export function resolveSkillDestPath(dest?: string): string {
  if (!dest) {
    return defaultSkillDestPath();
  }
  const resolved = path.resolve(dest);
  if (fs.existsSync(resolved)) {
    if (fs.statSync(resolved).isDirectory()) {
      return path.join(resolved, "SKILL.md");
    }
    return resolved;
  }
  if (resolved.toLowerCase().endsWith(".md")) {
    return resolved;
  }
  return path.join(resolved, "SKILL.md");
}

function atomicWriteFileSync(destPath: string, content: string): void {
  const dir = path.dirname(destPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.SKILL.md.tmp.${process.pid}.${Date.now()}`);
  fs.writeFileSync(tmpPath, content, "utf8");
  try {
    fs.renameSync(tmpPath, destPath);
  } catch (err) {
    try {
      if (fs.existsSync(destPath)) {
        fs.unlinkSync(destPath);
      }
      fs.renameSync(tmpPath, destPath);
    } catch {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
      throw err;
    }
  }
}

export function installSkill(options: SkillInstallOptions = {}): SkillInstallResult {
  const sourcePath = options.sourcePath ?? defaultSkillSourcePath();
  const destPath = resolveSkillDestPath(options.dest);
  const content = fs.readFileSync(sourcePath, "utf8");

  if (fs.existsSync(destPath) && fs.statSync(destPath).isFile()) {
    const existing = fs.readFileSync(destPath, "utf8");
    if (existing === content) {
      return { status: "unchanged", destPath };
    }
  }

  if (options.dryRun) {
    return { status: "dry-run", destPath };
  }

  atomicWriteFileSync(destPath, content);
  return { status: "installed", destPath };
}
