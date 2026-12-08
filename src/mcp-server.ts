#!/usr/bin/env bun
/**
 * Digital Clone MCP Server
 *
 * Exposes corpus management tools so any MCP-compatible AI client
 * can drive the data pipeline (ingest, refine, corpus readiness).
 * Soul Forging stays in the Skill — tools handle the mechanical work.
 *
 * Importing this module has no side effects: it neither reads config.json nor
 * starts a server. The server starts only when the file is run directly
 * (`bun run src/mcp-server.ts`), and config is read at that point. From then
 * on console.log writes to stderr, so stdout holds only protocol messages. The tool
 * handlers are exported so tests can call them without a server.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { ConfigError, loadConfig, type CloneConfig } from "./config.js";
import { ingest } from "./ingest.js";
import { refine } from "./refine.js";
import { assessCorpusReadiness, type CorpusReadinessReport } from "./readiness.js";
import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { readIngestManifest } from "./manifests.js";
import type { MoveFailure } from "./stale.js";

/** What every tool handler returns. */
export interface ToolResult {
  [key: string]: unknown;
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}

/** Gives the config to a handler; may throw when config.json cannot be used. */
export type ConfigProvider = () => CloneConfig;

function text(value: string): ToolResult {
  return { content: [{ type: "text" as const, text: value }] };
}

/**
 * Read config the first time it is asked for and keep it. A failed read is not
 * kept, so the next call reads the file again.
 */
export function lazyConfig(load: () => CloneConfig = () => loadConfig()): ConfigProvider {
  let cached: CloneConfig | null = null;
  return () => (cached ??= load());
}

/** `path` relative to the workspace, with forward slashes. */
function inWorkspace(workspace: string, path: string): string {
  return (relative(workspace, path) || ".").split(sep).join("/");
}

/** Replace the workspace prefix in free text (e.g. an OS error message) so only relative paths remain. */
function stripWorkspace(workspace: string, value: string): string {
  let out = value;
  for (const prefix of new Set([resolve(workspace) + sep, join(workspace, sep)])) {
    out = out.split(prefix).join("");
  }
  return out;
}

/** Write the home directory prefix as `~/`, so a path outside the workspace does not name the user. */
function homeAsTilde(value: string): string {
  const home = homedir();
  if (!home || home === sep) return value;
  return value.split(resolve(home) + sep).join("~/");
}

/** Free text for a tool result: workspace paths made relative, the home directory written as `~/`. */
function tidyPaths(workspace: string, value: string): string {
  return homeAsTilde(stripWorkspace(workspace, value));
}

/**
 * The CLI's lines about files moved to `.stale/`, files left in place and
 * files that could not be moved (see reportMoves in cli.ts), with paths
 * relative to the workspace. Returns true when a file could not be moved,
 * which makes the CLI exit non-zero.
 */
function moveLines(
  workspace: string,
  lines: string[],
  staleDir: string | null,
  moved: string[],
  failed: MoveFailure[],
  left: MoveFailure[],
): boolean {
  if (staleDir) {
    lines.push(`Moved ${moved.length} old file(s) to ${inWorkspace(workspace, staleDir)} (move them back to undo): ${moved.join(", ")}`);
  }
  if (left.length > 0) {
    lines.push(`Left in place (not regular files): ${left.map((p) => p.file).join(", ")}`);
  }
  if (failed.length > 0) {
    lines.push(`Could not move ${failed.length} file(s); they are still in place:`);
    for (const p of failed) lines.push(`  ${p.file}: ${stripWorkspace(workspace, p.reason)}`);
  }
  return failed.length > 0;
}

export type IngestSource = "cc" | "codex" | "gemini" | "memory" | "articles" | "all";

// --- clone_ingest ---
export function ingestTool(config: CloneConfig, args: { source: IngestSource; no_raw: boolean }): ToolResult {
  const { source, no_raw } = args;
  const summary = ingest(config, source, { writeRaw: !no_raw });
  const ws = config.workspace;
  const lines = [
    `Ingest complete: ${summary.totalFiles} files, ${summary.totalEntries} entries`,
    `Sensitive values redacted before write: ${summary.sensitiveValuesRedacted}`,
    summary.rawArtifactsWritten
      ? `Sanitized pre-refinement output: ${inWorkspace(ws, summary.outputDir)}`
      : no_raw
        ? "Raw artifacts: not written (no_raw=true)"
        : "Raw artifacts: not written (no entries)",
  ];
  // Same wording as the CLI's ingest command.
  for (const kept of summary.carriedOver) {
    lines.push(`Not read this run: ${kept.source} (${tidyPaths(ws, kept.reason)}); kept the ${kept.entries} entries from an earlier ingest`);
  }
  for (const part of summary.partialReads) {
    lines.push(part.earlierRaw
      ? `Partly read: ${part.source} (${part.unreadFiles} file(s) could not be read); the earlier raw/${part.source}.jsonl is kept at ${inWorkspace(ws, part.earlierRaw)}`
      : `Partly read: ${part.source} (${part.unreadFiles} file(s) could not be read); raw/${part.source}.jsonl holds only what was read`);
  }
  const moveFailed = moveLines(
    ws,
    lines,
    summary.staleDir,
    [...summary.staleRawMoved.map((f) => `raw/${f}`), ...summary.staleRefinedMoved.map((f) => `refined/${f}`)],
    summary.moveFailures,
    summary.leftInPlace,
  );
  lines.push(
    "",
    "By source:",
    ...Object.entries(summary.sources).flatMap(([src, data]) => [
      `  ${src}: ${data.files} files, ${data.entries} entries${data.errors.length > 0 ? ` (${data.errors.length} errors)` : ""}`,
      ...(data.skippedLines > 0 ? [`  ${src}: skipped ${data.skippedLines} malformed line(s)`] : []),
    ]),
  );
  const result = text(lines.join("\n"));
  return moveFailed ? { ...result, isError: true } : result;
}

// --- clone_refine ---
export function refineTool(config: CloneConfig, args: { skip_sanitize: boolean }): ToolResult {
  const ws = config.workspace;
  const result = refine(ws, { skipSanitize: args.skip_sanitize });
  if (result.rawMissing) {
    // Same lines as the CLI, which exits non-zero here.
    const lines = ["Nothing refined: no raw/ in the workspace. Run ingest first."];
    if (existsSync(result.outputDir)) lines.push(REFINED_NOT_UPDATED);
    return { ...text(lines.join("\n")), isError: true };
  }
  const lines = [
    `Refine complete: ${result.totalInput} → ${result.totalOutput} entries`,
    `Duplicates removed: ${result.duplicatesRemoved}`,
    `PII redacted: ${result.piiRedacted}`,
  ];
  // Same wording as refine prints on the command line.
  if (result.notUpdatedRaw.length > 0) {
    // The time of the last ingest is in its manifest, which refine has just read too.
    const lastRun = readIngestManifest(ws)?.lastRun ?? "";
    for (const raw of result.notUpdatedRaw) {
      lines.push(`Note: raw/${raw.file} was not updated by the last ingest (${lastRun}); it is from ${raw.updatedAt}.`);
    }
  }
  if (result.skippedEntries > 0) {
    lines.push(`Skipped ${result.skippedEntries} raw line(s) that were not JSON or had no text`);
  }
  if (result.invalidSourceEntries > 0) {
    lines.push(`Skipped ${result.invalidSourceEntries} raw line(s) whose "source" is missing or not a plain name (letters, digits, - and _ only)`);
  }
  const moveFailed = moveLines(
    ws,
    lines,
    result.staleDir,
    result.staleMoved.map((f) => `refined/${f}`),
    result.moveFailures,
    result.leftInPlace,
  );
  const out = text(lines.join("\n"));
  return moveFailed ? { ...out, isError: true } : out;
}

/** The CLI's warning when refine found no raw/ but refined/ is there. */
export const REFINED_NOT_UPDATED = "refined/ was not updated; it still holds the output of an earlier refine.";

function readinessText(report: CorpusReadinessReport): string {
  return [
    `Corpus readiness: ${report.readiness.toUpperCase()}`,
    `Volume: ${report.volume.totalEntries} entries, ~${report.volume.totalTokensEstimate.toLocaleString()} tokens`,
    `First-hand share: ${(report.purity.ratio * 100).toFixed(1)}%`,
    `Coverage: ${report.coverage.topicCount} topics`,
    `Date range: ${report.recency.dateRange}`,
    report.coverage.blindSpots.length > 0 ? `Blind spots: ${report.coverage.blindSpots.join(", ")}` : "",
  ].filter(Boolean).join("\n");
}

// --- clone_corpus_readiness (and the clone_quality alias) ---
export function readinessTool(config: CloneConfig): ToolResult {
  const report = readinessText(assessCorpusReadiness(config.workspace));
  // Without raw/, refine cannot have rebuilt refined/: what is assessed is old output.
  const stale = !existsSync(join(config.workspace, "raw")) && existsSync(join(config.workspace, "refined"));
  return text(stale ? `${report}\n${REFINED_NOT_UPDATED}` : report);
}

// --- clone_stats ---
export function statsTool(config: CloneConfig): ToolResult {
  const rawDir = join(config.workspace, "raw");
  const refinedDir = join(config.workspace, "refined");
  const lines: string[] = [];

  if (existsSync(rawDir)) {
    const rawFiles = readdirSync(rawDir).filter((f) => f.endsWith(".jsonl"));
    let rawEntries = 0;
    for (const f of rawFiles) {
      rawEntries += readFileSync(join(rawDir, f), "utf-8").split("\n").filter((l) => l.trim()).length;
    }
    lines.push(`Raw: ${rawFiles.length} files, ${rawEntries} entries`);
  } else {
    lines.push("Raw: not yet ingested");
  }

  if (existsSync(refinedDir)) {
    const refinedFiles = readdirSync(refinedDir);
    let refinedEntries = 0;
    let totalSize = 0;
    for (const f of refinedFiles) {
      const fp = join(refinedDir, f);
      totalSize += statSync(fp).size;
      if (f.endsWith(".jsonl")) {
        refinedEntries += readFileSync(fp, "utf-8").split("\n").filter((l) => l.trim()).length;
      }
    }
    lines.push(`Refined: ${refinedFiles.length} files, ${refinedEntries} entries, ${(totalSize / 1024).toFixed(1)}KB`);
  } else {
    lines.push("Refined: not yet refined");
  }

  return text(lines.join("\n"));
}

// --- clone_read_corpus ---
export function readCorpusTool(
  config: CloneConfig,
  args: { source?: string; role: "user" | "assistant" | "both"; offset: number; limit: number },
): ToolResult {
  const { source, role, offset, limit } = args;
  const refinedDir = join(config.workspace, "refined");
  if (!existsSync(refinedDir)) {
    return text("No refined corpus found. Run clone_refine first.");
  }

  // Load entries
  const allEntries: Array<{ text: string; role: string; source: string }> = [];
  const files = readdirSync(refinedDir).filter((f) => f.endsWith(".jsonl"));
  for (const f of files) {
    if (source && !f.startsWith(source)) continue;
    const lines = readFileSync(join(refinedDir, f), "utf-8").split("\n").filter((l) => l.trim());
    for (const line of lines) {
      try {
        const entry = JSON.parse(line);
        if (role !== "both" && entry.role !== role) continue;
        allEntries.push(entry);
      } catch { /* skip */ }
    }
  }

  const slice = allEntries.slice(offset, offset + limit);
  if (slice.length === 0) {
    return text(`No entries found (total: ${allEntries.length}, offset: ${offset})`);
  }

  const body = slice.map((e, i) => `[${offset + i}] [${e.source}/${e.role}] ${e.text}`).join("\n\n---\n\n");
  return text(`Showing ${slice.length} of ${allEntries.length} entries (offset ${offset}):\n\n${body}`);
}

/**
 * Run a handler with the config. A config.json that exists but cannot be used
 * is reported as an MCP error result naming the file and the reason; the
 * server keeps running and nothing falls back to the default config.
 *
 * A handler that throws (a file it could not read or write) also becomes an
 * error result, with workspace paths in the message made relative. Left to
 * the SDK, the message would go out as it is, absolute paths included.
 */
function withConfig(getConfig: ConfigProvider, handler: (config: CloneConfig) => ToolResult): ToolResult {
  let config: CloneConfig;
  try {
    config = getConfig();
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    return { ...text(err.message), isError: true };
  }
  try {
    return handler(config);
  } catch (err: any) {
    return { ...text(tidyPaths(config.workspace, String(err?.message ?? err))), isError: true };
  }
}

/** The handlers the server registers, keyed by tool name. */
export function toolHandlers(getConfig: ConfigProvider) {
  return {
    clone_ingest: (args: { source: IngestSource; no_raw: boolean }) =>
      withConfig(getConfig, (config) => ingestTool(config, args)),
    clone_refine: (args: { skip_sanitize: boolean }) =>
      withConfig(getConfig, (config) => refineTool(config, args)),
    clone_corpus_readiness: () => withConfig(getConfig, readinessTool),
    clone_quality: () => withConfig(getConfig, readinessTool),
    clone_stats: () => withConfig(getConfig, statsTool),
    clone_read_corpus: (args: { source?: string; role: "user" | "assistant" | "both"; offset: number; limit: number }) =>
      withConfig(getConfig, (config) => readCorpusTool(config, args)),
  };
}

/** Build the server with every tool registered. Reads no config until a tool is called. */
export function createServer(getConfig: ConfigProvider = lazyConfig()): McpServer {
  const handlers = toolHandlers(getConfig);
  const server = new McpServer({
    name: "digital-clone",
    version: "3.3.0",
  });

  server.tool(
    "clone_ingest",
    "Scan and collect corpus from configured sources (cc, codex, gemini, memory, articles, or all)",
    {
      source: z.enum(["cc", "codex", "gemini", "memory", "articles", "all"]).default("all").describe("Source to scan"),
      no_raw: z.boolean().default(false).describe("Redact in memory and do not write raw corpus artifacts"),
    },
    async (args) => handlers.clone_ingest(args),
  );

  server.tool(
    "clone_refine",
    "Clean, deduplicate, and sanitize raw corpus. Run after ingest.",
    {
      skip_sanitize: z.boolean().default(false).describe("Skip the second sanitization pass; ingest always redacts before raw writes"),
    },
    async (args) => handlers.clone_refine(args),
  );

  server.tool(
    "clone_corpus_readiness",
    "Assess corpus sufficiency and generate corpus-readiness-report.md (not a clone-quality score)",
    {},
    async () => handlers.clone_corpus_readiness(),
  );

  // Compatibility alias for existing MCP clients.
  server.tool(
    "clone_quality",
    "Deprecated alias for clone_corpus_readiness; returns corpus-readiness labels",
    {},
    async () => handlers.clone_quality(),
  );

  server.tool(
    "clone_stats",
    "Show corpus statistics (raw + refined counts)",
    {},
    async () => handlers.clone_stats(),
  );

  server.tool(
    "clone_read_corpus",
    "Read a slice of the refined corpus (for AI to do personality extraction / Soul Forging)",
    {
      source: z.string().optional().describe("Source filter: cc, codex, gemini, memory, articles"),
      role: z.enum(["user", "assistant", "both"]).default("user").describe("Filter by role"),
      offset: z.number().default(0).describe("Start index"),
      limit: z.number().min(1).max(100).default(20).describe("Max entries to return"),
    },
    async (args) => handlers.clone_read_corpus(args),
  );

  return server;
}

/** Entry point when the file is run directly: read config, then serve on stdio. */
export async function main(): Promise<void> {
  const getConfig = lazyConfig();
  try {
    getConfig();
  } catch (err) {
    // Same one-line message as the CLI (path and reason), no stack trace.
    if (!(err instanceof ConfigError)) throw err;
    process.stderr.write(`${err.message}\n`);
    process.exitCode = 1;
    return;
  }
  // stdout carries the protocol and nothing else: ingest and refine print their
  // progress with console.log, so from here on that goes to stderr.
  console.log = (...args: unknown[]) => console.error(...args);
  const server = createServer(getConfig);
  await server.connect(new StdioServerTransport());
}

if (import.meta.main) {
  await main();
}
