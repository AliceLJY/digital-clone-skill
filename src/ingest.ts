/**
 * Ingest — scan multiple sources and write sanitized, pre-refinement corpus to
 * clone-workspace/raw/. Sensitive values are redacted in memory before the
 * first write.
 */

import { appendFileSync, mkdirSync, writeFileSync, existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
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
import {
  INGEST_MANIFEST,
  type IngestManifest,
  newRunId,
  readIngestManifest,
  readRefineManifest,
  refinedFileNames,
  writeIngestManifest,
  writeRefineManifest,
} from "./manifests.js";

export { INGEST_MANIFEST, type IngestManifest, readIngestManifest };
import { staleMover, type MoveFailure, type StaleMover } from "./stale.js";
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
  /** refined/ files moved to `.stale/` this run because their source is disabled. */
  staleRefinedMoved: string[];
  /** Where this run moved them (`<workspace>/.stale/<timestamp>`), or null. */
  staleDir: string | null;
  /** Files that should have been moved but could not be; left in place. */
  moveFailures: MoveFailure[];
  /** Listed for moving but not regular files (a directory or link); left in place. */
  leftInPlace: MoveFailure[];
  /**
   * Sources that could not be read this run whose raw/ file from an earlier
   * ingest was kept, with how many entries it holds. Refine still uses them.
   */
  carriedOver: Array<{ source: string; entries: number; reason: string }>;
  /**
   * Sources that gave entries this run although some of their files could not
   * be read. raw/ now holds only what was read. `earlierRaw` is where the
   * raw file from before was kept when it still held entries of the unread
   * files (a path under `.stale/`), otherwise null.
   */
  partialReads: Array<{ source: string; unreadFiles: number; earlierRaw: string | null }>;
}

/** Files the tool itself writes into the workspace; never read back as corpus. */
export const GENERATED_WORKSPACE_FILES: ReadonlySet<string> = new Set([
  CORPUS_READINESS_REPORT,
  TEST_CASES_FILE,
  DEPLOY_GUIDE_FILE,
]);

/**
 * Whether two paths name the same directory, however they are spelled: a
 * symlink, `..`, or different letter case on a case-insensitive disk.
 */
export function sameDirectory(a: string, b: string): boolean {
  if (resolve(a) === resolve(b)) return true;
  try {
    const realA = realpathSync(a);
    const realB = realpathSync(b);
    if (realA === realB) return true;
    const statA = statSync(realA);
    const statB = statSync(realB);
    return statA.ino !== 0 && statA.dev === statB.dev && statA.ino === statB.ino;
  } catch {
    // One of them does not exist yet, so they are not the same directory.
    return false;
  }
}

/** When a scanned directory is the workspace itself, leave the tool's own reports out. */
function parseOptionsFor(dir: string, workspace: string): ParseOptions {
  return sameDirectory(dir, workspace) ? { excludeFiles: GENERATED_WORKSPACE_FILES } : {};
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
    staleRefinedMoved: [],
    staleDir: null,
    moveFailures: [],
    leftInPlace: [],
    carriedOver: [],
    partialReads: [],
  };

  const runAt = new Date().toISOString();
  const earlier = writeRaw ? readIngestManifest(config.workspace) : null;
  if (writeRaw && earlier === null && existsSync(join(config.workspace, INGEST_MANIFEST))) {
    console.log(`  Could not read ${INGEST_MANIFEST}; nothing already in raw/ is moved this run.`);
  }
  const runId = newRunId();
  const manifest: IngestManifest = { lastRun: runAt, lastRunId: runId, files: { ...(earlier?.files ?? {}) } };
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

    const outName = `${source}.jsonl`;
    const outPath = join(rawDir, outName);
    const sourceConfig = config.sources[source as keyof CloneConfig["sources"]];

    // Turned off on purpose: its old corpus must not stay in the upload set.
    if (sourceConfig && sourceConfig.enabled === false) {
      const problem = `${source}: disabled in config`;
      console.log(`  ${problem}, skipping`);
      if (writeRaw) retireDisabledSource(config.workspace, source, manifest, mover);
      summary.sources[source] = { files: 0, entries: 0, errors: [problem], skippedLines: 0 };
      continue;
    }

    const path = resolveSourcePath(config, source);
    if (!path) {
      const problem = sourcePathProblem(config, source) ?? `${source}: no path found`;
      console.log(`  ${problem}, skipping`);
      if (writeRaw) carryOver(summary, source, outPath, manifest, problem);
      summary.sources[source] = { files: 0, entries: 0, errors: [problem], skippedLines: 0 };
      continue;
    }

    console.log(`  ${source}: scanning ${path}...`);
    const result = parser(path, parseOptionsFor(path, config.workspace));
    const sanitized = sanitizeCorpusEntries(result.entries);
    const unread = result.unreadFiles ?? [];

    // The serialized payload is constructed only from in-memory sanitized
    // entries. Plaintext source content is never staged and overwritten.
    if (writeRaw && sanitized.value.length > 0) {
      // A file ingest did not write is moved aside, never overwritten.
      if (existsSync(outPath) && !(outName in manifest.files) && !mover.move("raw", outName)) {
        console.log(`  ${source}: raw/${outName} is not listed in ${INGEST_MANIFEST} and could not be moved aside; not overwritten, this source was not written`);
      } else if (unread.length > 0 && holdsEntriesFrom(outPath, unread) && !mover.move("raw", outName)) {
        // Rewriting would drop what the earlier run read from the files that
        // cannot be read now, and it could not be kept aside: leave it.
        console.log(`  ${source}: ${unread.length} file(s) could not be read and raw/${outName} could not be moved aside; not overwritten, this source was not written`);
      } else {
        // Moved aside just above when it held entries of a file not read now.
        const earlierRaw = mover.dir && mover.moved.includes(`raw/${outName}`) ? join(mover.dir, "raw", outName) : null;
        const lines = sanitized.value.map((entry) => JSON.stringify(entry));
        writeFileSync(outPath, lines.join("\n") + "\n", "utf-8");
        manifest.files[outName] = { source, updatedAt: runAt, runId };
        summary.rawArtifactsWritten = true;
        if (unread.length > 0) {
          summary.partialReads.push({ source, unreadFiles: unread.length, earlierRaw });
          console.log(`  ${source}: ${unread.length} file(s) could not be read; raw/${outName} holds only what was read${earlierRaw ? `, the earlier one is kept at ${earlierRaw}` : ""}`);
        }
      }
    } else if (writeRaw && result.errors.length > 0) {
      // Nothing usable came out, but not cleanly: some files or lines could
      // not be read. That is not proof the source is empty, so the last good
      // raw file is kept and said so.
      carryOver(summary, source, outPath, manifest, `${result.errors.length} problem(s) reading it`);
    } else if (writeRaw && existsSync(outPath)) {
      // Read cleanly and gave nothing: what an earlier run wrote no longer
      // reflects the source.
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
  summary.staleRawMoved = mover.moved.filter((rel) => rel.startsWith("raw/")).map((rel) => rel.slice("raw/".length));
  summary.staleRefinedMoved = mover.moved.filter((rel) => rel.startsWith("refined/")).map((rel) => rel.slice("refined/".length));
  summary.staleDir = mover.dir;
  summary.moveFailures = [...mover.failures];
  summary.leftInPlace = [...mover.skipped];
  if (mover.dir) console.log(`  Moved ${mover.moved.length} file(s) to ${mover.dir}: ${mover.moved.join(", ")}`);
  for (const failure of mover.failures) console.log(`  Could not move ${failure.file}: ${failure.reason}`);
  for (const skipped of mover.skipped) console.log(`  Left ${skipped.file}: ${skipped.reason}`);

  return summary;
}

const STALE_DIR_LABEL = ".stale/";

function countLines(path: string): number {
  try {
    return readFileSync(path, "utf-8").split("\n").filter((line) => line.trim()).length;
  } catch {
    return 0;
  }
}

/**
 * Whether the raw file at `path` holds entries that came from any of the
 * named source files. A line that cannot be parsed counts as a yes, so the
 * file is kept aside rather than lost.
 */
function holdsEntriesFrom(path: string, files: string[]): boolean {
  if (!existsSync(path)) return false;
  const wanted = new Set(files);
  try {
    for (const line of readFileSync(path, "utf-8").split("\n")) {
      if (!line.trim()) continue;
      let row: any;
      try {
        row = JSON.parse(line);
      } catch {
        return true;
      }
      if (row && typeof row.file === "string" && wanted.has(row.file)) return true;
    }
    return false;
  } catch {
    return true;
  }
}

/** Keep a source's earlier raw file when it could not be read this run, and say so. */
function carryOver(
  summary: IngestSummary,
  source: string,
  outPath: string,
  manifest: IngestManifest,
  reason: string,
): void {
  if (!existsSync(outPath)) return;
  const name = `${source}.jsonl`;
  const entries = countLines(outPath);
  summary.carriedOver.push({ source, entries, reason });
  const when = manifest.files[name]?.updatedAt;
  console.log(`  ${source}: not read this run (${reason}); keeping the ${entries} entries in raw/${name}${when ? ` from the ingest at ${when}` : ""}. Refine still uses them.`);
}

/**
 * A source switched off in config: move its raw file and the refined files
 * made from it to .stale/, but only the ones this tool wrote.
 */
function retireDisabledSource(workspace: string, source: string, manifest: IngestManifest, mover: StaleMover): void {
  const name = `${source}.jsonl`;
  if (existsSync(join(workspace, "raw", name))) {
    if (!(name in manifest.files)) {
      // Someone else's raw file: it stays, and so does what refine makes of it.
      console.log(`  ${source}: raw/${name} is not listed in ${INGEST_MANIFEST}, so it was left in place; refine still reads it`);
      return;
    }
    if (!mover.move("raw", name)) return;
    delete manifest.files[name];
    console.log(`  ${source}: disabled, moved raw/${name} to ${STALE_DIR_LABEL}`);
  }

  const refined = readRefineManifest(workspace);
  if (refined === null) return;
  let changed = false;
  for (const file of refinedFileNames(source)) {
    if (!refined.has(file) || !existsSync(join(workspace, "refined", file))) continue;
    if (mover.move("refined", file)) {
      refined.delete(file);
      changed = true;
      console.log(`  ${source}: disabled, moved refined/${file} to ${STALE_DIR_LABEL}`);
    }
  }
  if (changed) writeRefineManifest(workspace, refined);
}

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
    staleRefinedMoved: [],
    staleDir: null,
    moveFailures: [],
    leftInPlace: [],
    carriedOver: [],
    partialReads: [],
  };
}
