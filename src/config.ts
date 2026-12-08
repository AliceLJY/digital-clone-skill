/**
 * Configuration management for Digital Clone
 */

import { readFileSync, existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";

export interface CloneConfig {
  target: string;
  mode: "self" | "mentor";
  workspace: string;
  sources: {
    cc: { path: string; enabled: boolean };
    codex: { path: string; enabled: boolean };
    gemini: { path: string; enabled: boolean };
    memory: { path: string; enabled: boolean };
    articles: { path: string; enabled: boolean };
  };
}

const DEFAULT_CONFIG: CloneConfig = {
  target: "",
  mode: "self",
  workspace: "./clone-workspace",
  sources: {
    cc: { path: "auto", enabled: true },
    codex: { path: "~/.codex/sessions", enabled: true },
    gemini: { path: "~/.gemini/tmp", enabled: true },
    memory: { path: "auto", enabled: true },
    articles: { path: "", enabled: false },
  },
};

export function expandHome(p: string): string {
  if (p.startsWith("~/")) return join(homedir(), p.slice(2));
  return p;
}

/**
 * Auto-detect Claude Code transcript directory.
 * Looks for the most recently modified project dir with .jsonl files.
 */
export function detectCCTranscriptDir(): string | null {
  const base = expandHome("~/.claude/projects");
  if (!existsSync(base)) return null;

  const { readdirSync, statSync } = require("node:fs");
  const dirs: Array<{ path: string; mtime: number }> = [];

  for (const entry of readdirSync(base, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const full = join(base, entry.name);
    const files = readdirSync(full).filter((f: string) => f.endsWith(".jsonl"));
    if (files.length > 0) {
      dirs.push({ path: full, mtime: statSync(full).mtimeMs });
    }
  }

  if (dirs.length === 0) return null;
  dirs.sort((a, b) => b.mtime - a.mtime);
  return dirs[0].path;
}

/**
 * Auto-detect memory directory (look for writing-persona.md or similar).
 */
export function detectMemoryDir(): string | null {
  const base = expandHome("~/.claude/projects");
  if (!existsSync(base)) return null;

  const { readdirSync } = require("node:fs");

  for (const entry of readdirSync(base, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const memDir = join(base, entry.name, "memory");
    if (existsSync(memDir)) return memDir;
  }

  return null;
}

/**
 * CLONE_WORKSPACE pins the workspace to a fixed path so CLI runs and
 * Skill sessions started from different directories share one workspace.
 */
function applyEnvOverrides(config: CloneConfig): CloneConfig {
  if (process.env.CLONE_WORKSPACE) {
    return { ...config, workspace: expandHome(process.env.CLONE_WORKSPACE) };
  }
  return config;
}

/** A config file exists but cannot be used. Nothing should fall back to defaults. */
export class ConfigError extends Error {
  constructor(readonly path: string, readonly reason: string) {
    super(`Config file ${path} could not be used: ${reason}. Fix or remove it; nothing was changed.`);
    this.name = "ConfigError";
  }
}

/** Read and check one config file. Throws ConfigError when it cannot be used. */
function readConfigFile(path: string): Record<string, any> {
  const absolute = resolve(path);
  let text: string;
  try {
    text = readFileSync(path, "utf-8");
  } catch (err: any) {
    throw new ConfigError(absolute, `cannot read it (${err?.code ?? err?.message ?? err})`);
  }
  // Editors on Windows often save JSON with a byte order mark.
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err: any) {
    throw new ConfigError(absolute, `not valid JSON (${err?.message ?? err})`);
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new ConfigError(absolute, "the top level must be a JSON object");
  }
  const sources = (raw as Record<string, any>).sources;
  if (sources !== undefined && (typeof sources !== "object" || sources === null || Array.isArray(sources))) {
    throw new ConfigError(absolute, `"sources" must be an object`);
  }
  return raw as Record<string, any>;
}

/**
 * Load the first config file that exists: the given path, ./config.json, then
 * ~/.config/digital-clone/config.json. Defaults are used only when none
 * exists. A file that exists but cannot be used throws ConfigError rather than
 * being skipped, so a typo never silently turns into the default sources.
 */
export function loadConfig(configPath?: string): CloneConfig {
  const paths = [
    configPath,
    "config.json",
    join(expandHome("~/.config/digital-clone"), "config.json"),
  ].filter(Boolean) as string[];

  for (const p of paths) {
    if (existsSync(p)) {
      const raw = readConfigFile(p);
      return applyEnvOverrides({ ...DEFAULT_CONFIG, ...raw, sources: { ...DEFAULT_CONFIG.sources, ...raw.sources } });
    }
  }

  return applyEnvOverrides(DEFAULT_CONFIG);
}

/**
 * Why a source has no usable path, in words the user can act on, or null when
 * resolveSourcePath finds one.
 */
export function sourcePathProblem(config: CloneConfig, source: string): string | null {
  const src = config.sources[source as keyof typeof config.sources];
  if (!src) return `${source}: not in config`;
  if (!src.enabled) return `${source}: disabled in config`;
  if (typeof src.path !== "string" || !src.path.trim()) {
    return `${source}: enabled in config but has no "path"`;
  }
  if (src.path === "auto") {
    return resolveSourcePath(config, source) ? null : `${source}: "path" is "auto" but no default directory was found`;
  }
  if (resolveSourcePath(config, source)) return null;
  const resolved = expandHome(src.path);
  return existsSync(resolved)
    ? `${source}: "path" is not a directory: ${resolved}`
    : `${source}: directory not found: ${resolved}`;
}

/** True when `path` exists and is a directory (following symlinks). */
export function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export function resolveSourcePath(config: CloneConfig, source: string): string | null {
  const src = config.sources[source as keyof typeof config.sources];
  if (!src || !src.enabled) return null;
  // An enabled entry without a path (e.g. {"enabled": true}) has nothing to scan.
  if (typeof src.path !== "string" || !src.path.trim()) return null;

  if (src.path === "auto") {
    if (source === "cc") return detectCCTranscriptDir();
    if (source === "memory") return detectMemoryDir();
    return null;
  }

  const resolved = expandHome(src.path);
  // A file where a directory is expected has nothing to scan.
  return isDirectory(resolved) ? resolved : null;
}
