/**
 * Ingest — scan multiple sources and write sanitized, pre-refinement corpus to
 * clone-workspace/raw/. Sensitive values are redacted in memory before the
 * first write.
 */

import { appendFileSync, mkdirSync, writeFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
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
import { staleMover, type MoveFailure } from "./stale.js";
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
  /**
   * raw/ files moved to `.stale/` this run: ones an earlier ingest wrote that
   * no longer reflect their source, and files ingest did not write that sat
   * where it was about to write.
   */
  staleRawMoved: string[];
  /** Where this run moved them (`<workspace>/.stale/<timestamp>`), or null. */
  staleDir: string | null;
  /** Files that should have been moved but could not be; left in place. */
  moveFailures: MoveFailure[];
  /** Listed for moving but not regular files (a directory or link); left in place. */
  leftInPlace: MoveFailure[];
}

/**
 * Lists the raw/ files ingest wrote and when, so later runs only ever move
 * files it wrote. Kept in the workspace root, not in raw/, so it is never
 * read as corpus.
 */
export const INGEST_MANIFEST = ".ingest-manifest.json";

export interface IngestManifest {
  /** When the most recent ingest that could write raw/ ran (ISO time). */
  lastRun: string;
  /** raw/ file name -> the source it holds and when ingest last wrote it. */
  files: Record<string, { source: string; updatedAt: string }>;
}

/** The ingest manifest, or null when there is none or it cannot be read. */
export function readIngestManifest(workspace: string): IngestManifest | null {
  const path = join(workspace, INGEST_MANIFEST);
  if (!existsSync(path)) return null;
  try {
    const data = JSON.parse(readFileSync(path, "utf-8"));
    if (!data || typeof data !== "object" || typeof data.files !== "object" || data.files === null) return null;
    const files: IngestManifest["files"] = {};
    for (const [name, info] of Object.entries(data.files as Record<string, any>)) {
      if (info && typeof info.source === "string" && typeof info.updatedAt === "string") {
        files[name] = { source: info.source, updatedAt: info.updatedAt };
      }
    }
    return { lastRun: typeof data.lastRun === "string" ? data.lastRun : "", files };
  } catch {
    return null;
  }
}

function writeIngestManifest(workspace: string, manifest: IngestManifest): void {
  const files = Object.fromEntries(Object.entries(manifest.files).sort(([a], [b]) => a.localeCompare(b)));
  writeFileSync(
    join(workspace, INGEST_MANIFEST),
    JSON.stringify({ lastRun: manifest.lastRun, files }, null, 2) + "\n",
    "utf-8",
  );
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
    staleRawMoved: [],
    staleDir: null,
    moveFailures: [],
    leftInPlace: [],
  };

  const runAt = new Date().toISOString();
  const earlier = writeRaw ? readIngestManifest(config.workspace) : null;
  if (writeRaw && earlier === null && existsSync(join(config.workspace, INGEST_MANIFEST))) {
    console.log(`  Could not read ${INGEST_MANIFEST}; nothing already in raw/ is moved this run.`);
  }
  const manifest: IngestManifest = { lastRun: runAt, files: { ...(earlier?.files ?? {}) } };
  const mover = staleMover(config.workspace);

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
    const outName = `${source}.jsonl`;
    if (writeRaw && sanitized.value.length > 0) {
      // A file ingest did not write is moved aside, never overwritten.
      if (existsSync(outPath) && !(outName in manifest.files) && !mover.move("raw", outName)) {
        console.log(`  ${source}: raw/${outName} is not listed in ${INGEST_MANIFEST} and could not be moved aside; not overwritten, this source was not written`);
      } else {
        const lines = sanitized.value.map((entry) => JSON.stringify(entry));
        writeFileSync(outPath, lines.join("\n") + "\n", "utf-8");
        manifest.files[outName] = { source, updatedAt: runAt };
        summary.rawArtifactsWritten = true;
      }
    } else if (writeRaw && existsSync(outPath) && !(result.filesScanned === 0 && result.errors.length > 0)) {
      // The source was scanned and gave nothing: what an earlier run wrote no
      // longer reflects it. Kept when every file failed to read.
      if (!(outName in manifest.files)) {
        console.log(`  ${source}: no entries now; raw/${outName} is not listed in ${INGEST_MANIFEST}, so it was left in place`);
      } else if (mover.move("raw", outName)) {
        delete manifest.files[outName];
        console.log(`  ${source}: no entries now, moved raw/${outName} from an earlier ingest to ${STALE_DIR_LABEL}`);
      }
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

  if (writeRaw) {
    writeIngestManifest(config.workspace, manifest);
    reportUnknownRawFiles(rawDir, manifest);
  }
  summary.staleRawMoved = mover.moved.map((rel) => rel.slice("raw/".length));
  summary.staleDir = mover.dir;
  summary.moveFailures = [...mover.failures];
  summary.leftInPlace = [...mover.skipped];
  if (mover.dir) console.log(`  Moved ${mover.moved.length} file(s) to ${mover.dir}: ${mover.moved.join(", ")}`);
  for (const failure of mover.failures) console.log(`  Could not move ${failure.file}: ${failure.reason}`);
  for (const skipped of mover.skipped) console.log(`  Left ${skipped.file}: ${skipped.reason}`);

  return summary;
}

const STALE_DIR_LABEL = ".stale/";

/**
 * Point out files in raw/ ingest did not write. Refine reads them too, and
 * cleanup never moves them.
 */
function reportUnknownRawFiles(rawDir: string, manifest: IngestManifest): void {
  if (!existsSync(rawDir)) return;
  const unknown = readdirSync(rawDir)
    .filter((name) => name.endsWith(".jsonl") && name !== IMPORTED_RAW_FILE && !(name in manifest.files))
    .sort();
  if (unknown.length > 0) {
    console.log(`  raw/ also holds ${unknown.join(", ")}, which ${INGEST_MANIFEST} does not list (you or an older version of this tool wrote it). Refine reads it too and ingest never moves it; remove it by hand if it is not corpus.`);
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
    staleRawMoved: [],
    staleDir: null,
    moveFailures: [],
    leftInPlace: [],
  };
}
