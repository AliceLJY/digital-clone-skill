/**
 * Ingest — scan multiple sources and write sanitized, pre-refinement corpus to
 * clone-workspace/raw/. Sensitive values are redacted in memory before the
 * first write.
 */

import { appendFileSync, mkdirSync, writeFileSync, existsSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { type CloneConfig, resolveSourcePath, sourcePathProblem } from "./config.js";
import {
  parseCCDir,
  parseCodexDir,
  parseGeminiDir,
  parseMarkdownDir,
  parseArticlesDir,
  type CorpusEntry,
  type ParseOptions,
  type ParseResult,
} from "./parsers.js";
import { CORPUS_READINESS_REPORT } from "./readiness.js";
import { sanitizeCorpusEntries } from "./sanitize.js";
import { DEPLOY_GUIDE_FILE, TEST_CASES_FILE } from "./templates.js";

export interface IngestOptions {
  /** Persist sanitized pre-refinement entries to raw/. Defaults to true. */
  writeRaw?: boolean;
}

export interface IngestSummary {
  sources: Record<string, { files: number; entries: number; errors: string[]; skippedLines: number }>;
  totalEntries: number;
  totalFiles: number;
  outputDir: string;
  sensitiveValuesRedacted: number;
  rawArtifactsWritten: boolean;
  /** raw/<source>.jsonl files from an earlier run removed because that source now gives no entries. */
  staleRawRemoved: string[];
}

/** Files the tool itself writes into the workspace; never read back as corpus. */
export const GENERATED_WORKSPACE_FILES: ReadonlySet<string> = new Set([
  CORPUS_READINESS_REPORT,
  TEST_CASES_FILE,
  DEPLOY_GUIDE_FILE,
]);

/** When a scanned directory is the workspace itself, leave the tool's own reports out. */
function parseOptionsFor(dir: string, workspace: string): ParseOptions {
  return resolve(dir) === resolve(workspace) ? { excludeFiles: GENERATED_WORKSPACE_FILES } : {};
}

const SOURCE_PARSERS: Record<string, (dir: string, options?: ParseOptions) => ParseResult> = {
  cc: parseCCDir,
  codex: parseCodexDir,
  gemini: parseGeminiDir,
  memory: parseMarkdownDir,
  articles: parseArticlesDir,
};

export function ingest(
  config: CloneConfig,
  sourceFilter?: string,
  options: IngestOptions = {},
): IngestSummary {
  const rawDir = join(config.workspace, "raw");
  const writeRaw = options.writeRaw !== false;
  if (writeRaw) mkdirSync(rawDir, { recursive: true });

  const summary: IngestSummary = {
    sources: {},
    totalEntries: 0,
    totalFiles: 0,
    outputDir: rawDir,
    sensitiveValuesRedacted: 0,
    rawArtifactsWritten: false,
    staleRawRemoved: [],
  };

  const sourcesToProcess = sourceFilter && sourceFilter !== "all"
    ? [sourceFilter]
    : Object.keys(SOURCE_PARSERS);

  for (const source of sourcesToProcess) {
    const parser = SOURCE_PARSERS[source];
    if (!parser) {
      console.log(`  Unknown source: ${source}, skipping`);
      continue;
    }

    const outPath = join(rawDir, `${source}.jsonl`);
    const path = resolveSourcePath(config, source);
    if (!path) {
      const problem = sourcePathProblem(config, source) ?? `${source}: no path found`;
      console.log(`  ${problem}, skipping`);
      if (writeRaw && existsSync(outPath)) {
        console.log(`  ${source}: kept raw/${source}.jsonl from an earlier ingest; delete it if this source is gone for good`);
      }
      summary.sources[source] = { files: 0, entries: 0, errors: [problem], skippedLines: 0 };
      continue;
    }

    console.log(`  ${source}: scanning ${path}...`);
    const result = parser(path, parseOptionsFor(path, config.workspace));
    const sanitized = sanitizeCorpusEntries(result.entries);

    // The serialized payload is constructed only from in-memory sanitized
    // entries. Plaintext source content is never staged and overwritten.
    if (writeRaw && sanitized.value.length > 0) {
      const lines = sanitized.value.map((entry) => JSON.stringify(entry));
      writeFileSync(outPath, lines.join("\n") + "\n", "utf-8");
      summary.rawArtifactsWritten = true;
    } else if (writeRaw && existsSync(outPath) && !(result.filesScanned === 0 && result.errors.length > 0)) {
      // The source was scanned and gave nothing: what an earlier run wrote no
      // longer reflects it. Kept when every file failed to read.
      rmSync(outPath);
      summary.staleRawRemoved.push(`${source}.jsonl`);
      console.log(`  ${source}: no entries now, removed raw/${source}.jsonl from an earlier ingest`);
    }

    summary.sources[source] = {
      files: result.filesScanned,
      entries: result.entries.length,
      errors: result.errors,
      skippedLines: result.skippedLines,
    };
    summary.totalEntries += result.entries.length;
    summary.totalFiles += result.filesScanned;
    summary.sensitiveValuesRedacted += sanitized.count;

    console.log(`  ${source}: ${result.filesScanned} files, ${result.entries.length} entries, ${sanitized.count} sensitive values redacted`);
    if (result.skippedLines > 0) {
      console.log(`  ${source}: skipped ${result.skippedLines} malformed line(s)`);
    }
    if (result.errors.length > 0) {
      console.log(`  ${source}: ${result.errors.length} errors`);
    }
  }

  if (writeRaw) reportUnknownRawFiles(rawDir);

  return summary;
}

/** Point out files in raw/ this tool did not write; they are refined like any other. */
function reportUnknownRawFiles(rawDir: string): void {
  if (!existsSync(rawDir)) return;
  const known = new Set([...Object.keys(SOURCE_PARSERS).map((s) => `${s}.jsonl`), IMPORTED_RAW_FILE]);
  const unknown = readdirSync(rawDir).filter((name) => name.endsWith(".jsonl") && !known.has(name)).sort();
  if (unknown.length > 0) {
    console.log(`  raw/ also holds ${unknown.join(", ")}, which ingest did not write; refine reads it too. Remove it by hand if it is not corpus.`);
  }
}

const IMPORTED_RAW_FILE = "imported.jsonl";

/**
 * Import external files as sanitized pre-refinement entries (Mentor Mode).
 */
export function importDir(
  config: CloneConfig,
  importPath: string,
  options: IngestOptions = {},
): IngestSummary {
  const rawDir = join(config.workspace, "raw");
  const writeRaw = options.writeRaw !== false;
  if (writeRaw) mkdirSync(rawDir, { recursive: true });

  const result = parseArticlesDir(importPath, parseOptionsFor(importPath, config.workspace));
  const sanitized = sanitizeCorpusEntries(
    result.entries.map((entry) => ({ ...entry, source: "articles" as const })),
  );

  if (writeRaw && sanitized.value.length > 0) {
    const outPath = join(rawDir, IMPORTED_RAW_FILE);
    const lines = sanitized.value.map((entry) => JSON.stringify(entry));

    // Append if file exists
    if (existsSync(outPath)) {
      appendFileSync(outPath, lines.join("\n") + "\n", "utf-8");
    } else {
      writeFileSync(outPath, lines.join("\n") + "\n", "utf-8");
    }
  }

  return {
    sources: {
      imported: { files: result.filesScanned, entries: result.entries.length, errors: result.errors, skippedLines: result.skippedLines },
    },
    totalEntries: result.entries.length,
    totalFiles: result.filesScanned,
    outputDir: rawDir,
    sensitiveValuesRedacted: sanitized.count,
    rawArtifactsWritten: writeRaw && sanitized.value.length > 0,
    staleRawRemoved: [],
  };
}
