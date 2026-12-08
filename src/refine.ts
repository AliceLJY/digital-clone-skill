/**
 * Refine — clean, deduplicate, and sanitize raw corpus.
 * Outputs refined text files ready for personality extraction.
 */

import { writeFileSync, readdirSync, mkdirSync, existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { readTextFile, type CorpusEntry } from "./parsers.js";
import { sanitizeCorpusEntry } from "./sanitize.js";
import { staleMover, type MoveFailure, type StaleMover } from "./stale.js";
import {
  readIngestManifest,
  readRefineManifest,
  updatedByLastRun,
  REFINE_MANIFEST,
  refinedFileNames,
  writeRefineManifest,
} from "./manifests.js";

export { REFINE_MANIFEST };

export interface RefineResult {
  totalInput: number;
  totalOutput: number;
  duplicatesRemoved: number;
  piiRedacted: number;
  outputDir: string;
  /** Raw lines left out because they were not JSON or had no text. */
  skippedEntries: number;
  /**
   * refined/ files moved to `.stale/` this run: ones the last refine wrote that
   * this run does not rewrite, and files refine did not write that sat where
   * it was about to write.
   */
  staleMoved: string[];
  /** Where this run moved them (`<workspace>/.stale/<timestamp>`), or null. */
  staleDir: string | null;
  /** Files that should have been moved but could not be; left in place. */
  moveFailures: MoveFailure[];
  /** Listed for moving but not regular files (a directory or link); left in place. */
  leftInPlace: MoveFailure[];
  /** Files in refined/ that the last refine's manifest does not list; left in place. */
  unknownFiles: string[];
  /**
   * raw/ files ingest wrote earlier that its most recent run did not update
   * (the source was not read, or not part of that run). Refined as they are.
   */
  notUpdatedRaw: Array<{ file: string; updatedAt: string }>;
  /** Raw lines with text but no "file" field, filled with "<source>:<line number>". */
  filledFileFields: number;
  /**
   * Raw lines skipped because "source" is missing or is not a plain name
   * (letters, digits, - and _). The source names output files.
   */
  invalidSourceEntries: number;
  /** True when there was no raw/ to refine from; nothing was read or written. */
  rawMissing: boolean;
}

/** Built-in sources (`<source>-user.md`, `<source>-assistant.md`, `<source>.jsonl` in refined/). */
export const KNOWN_SOURCES = ["cc", "codex", "gemini", "memory", "articles"] as const;

/**
 * Move away the files the last refine wrote that this run will not rewrite.
 * Only names listed in the manifest are touched; everything else in refined/
 * is reported and left. Without a manifest (a workspace from before it
 * existed) nothing is moved: built-in names are only pointed out.
 */
function clearStaleRefined(
  refinedDir: string,
  manifest: Set<string> | null,
  willWrite: Set<string>,
  mover: StaleMover,
): { unknown: string[]; olderOutput: string[] } {
  const builtIn = new Set<string>();
  for (const source of KNOWN_SOURCES) for (const name of refinedFileNames(source)) builtIn.add(name);

  const unknown: string[] = [];
  const olderOutput: string[] = [];
  for (const name of readdirSync(refinedDir).sort()) {
    if (willWrite.has(name)) continue;
    if (manifest?.has(name)) {
      if (mover.move("refined", name)) continue;
      // Not a regular file, or the move failed: it stays and is reported by the mover.
      continue;
    }
    unknown.push(name);
    if (manifest === null && builtIn.has(name)) olderOutput.push(name);
  }
  return { unknown, olderOutput };
}

/** A source name that is safe to use in an output file name. */
const SOURCE_NAME = /^[A-Za-z0-9_-]+$/;

// ============================================================================
// Deduplication
// ============================================================================

/**
 * Normalize the complete text before hashing. No prefixes are used: entries
 * with identical openings but different tails remain distinct.
 */
export function normalizeContentForHash(text: string): string {
  return text
    .normalize("NFC")
    .replace(/\u00A0/g, " ")
    .replace(/\u200B/g, "")
    .trim()
    .replace(/\s+/gu, " ");
}

export function normalizedContentHash(text: string): string {
  return createHash("sha256").update(normalizeContentForHash(text), "utf8").digest("hex");
}

export function deduplicateEntries(entries: CorpusEntry[]): { kept: CorpusEntry[]; removed: number } {
  const seenHashes = new Set<string>();
  const kept: CorpusEntry[] = [];
  let removed = 0;

  for (const entry of entries) {
    const hash = normalizedContentHash(entry.text);
    if (seenHashes.has(hash)) {
      removed++;
      continue;
    }

    seenHashes.add(hash);
    kept.push(entry);
  }

  return { kept, removed };
}

// ============================================================================
// Format Normalization
// ============================================================================

function normalizeText(text: string): string {
  return text
    // Normalize unicode whitespace
    .replace(/\u00A0/g, " ")
    .replace(/\u200B/g, "")
    // Collapse multiple blank lines
    .replace(/\n{3,}/g, "\n\n")
    // Trim lines
    .split("\n")
    .map((l) => l.trimEnd())
    .join("\n")
    .trim();
}

// ============================================================================
// Main Refine
// ============================================================================

export function refine(workspaceDir: string, options: { skipSanitize?: boolean } = {}): RefineResult {
  const rawDir = join(workspaceDir, "raw");
  const refinedDir = join(workspaceDir, "refined");

  const result: RefineResult = {
    totalInput: 0,
    totalOutput: 0,
    duplicatesRemoved: 0,
    piiRedacted: 0,
    outputDir: refinedDir,
    skippedEntries: 0,
    staleMoved: [],
    staleDir: null,
    moveFailures: [],
    leftInPlace: [],
    unknownFiles: [],
    notUpdatedRaw: [],
    rawMissing: false,
    filledFileFields: 0,
    invalidSourceEntries: 0,
  };

  if (!existsSync(rawDir)) {
    // Nothing to rebuild from, so earlier output is left as it is.
    result.rawMissing = true;
    console.log("  No raw/ directory found. Run ingest first.");
    if (existsSync(refinedDir)) {
      console.log("  refined/ was not updated: what it holds is from an earlier refine, not from the current sources.");
    }
    return result;
  }
  mkdirSync(refinedDir, { recursive: true });

  // Read all raw entries
  const allEntries: CorpusEntry[] = [];
  const rawFiles = readdirSync(rawDir).filter((f) => f.endsWith(".jsonl")).sort();

  for (const file of rawFiles) {
    const lines = readTextFile(join(rawDir, file)).split("\n");
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index];
      if (!line.trim()) continue;
      let row: any;
      try {
        row = JSON.parse(line);
      } catch {
        result.skippedEntries++;
        continue;
      }
      if (!row || typeof row !== "object" || Array.isArray(row)) {
        result.skippedEntries++;
        continue;
      }
      // A number is kept as its digits; a missing or null text has nothing to refine.
      if (typeof row.text === "number") row.text = String(row.text);
      if (typeof row.text !== "string") {
        result.skippedEntries++;
        continue;
      }
      // The source names output files (<source>-user.md, ...), so only plain
      // names are accepted: "../x" must not write outside refined/.
      if (typeof row.source !== "string" || !SOURCE_NAME.test(row.source)) {
        result.invalidSourceEntries++;
        continue;
      }
      // A hand-made or older raw line may lack the bookkeeping fields. Fill
      // them so the line is refined instead of crashing the run: the file
      // becomes "<source>:<line number>", a missing session id is empty.
      if (typeof row.file !== "string" || !row.file) {
        const sourceName = typeof row.source === "string" && row.source ? row.source : file.replace(/\.jsonl$/, "");
        row.file = `${sourceName}:${index + 1}`;
        result.filledFileFields++;
      }
      if (typeof row.sessionId === "number") row.sessionId = String(row.sessionId);
      if (typeof row.sessionId !== "string") row.sessionId = "";
      if (typeof row.timestamp !== "string") row.timestamp = "";
      allEntries.push(row as CorpusEntry);
    }
  }
  if (result.invalidSourceEntries > 0) {
    console.log(`  Skipped ${result.invalidSourceEntries} raw line(s) whose "source" is missing or not a plain name (letters, digits, - and _ only)`);
  }
  if (result.filledFileFields > 0) {
    console.log(`  ${result.filledFileFields} raw line(s) had no "file" field; filled with <source>:<line number>`);
  }

  // Say which raw files the latest ingest did not refresh, so older corpus
  // is not mistaken for current.
  const ingested = readIngestManifest(workspaceDir);
  if (ingested?.lastRun) {
    for (const file of rawFiles) {
      const info = ingested.files[file];
      if (info && !updatedByLastRun(ingested, file)) {
        result.notUpdatedRaw.push({ file, updatedAt: info.updatedAt });
        console.log(`  Note: raw/${file} was not updated by the last ingest (${ingested.lastRun}); it is from ${info.updatedAt}.`);
      }
    }
  }

  result.totalInput = allEntries.length;
  console.log(`  Raw entries: ${allEntries.length}`);
  if (result.skippedEntries > 0) {
    console.log(`  Skipped ${result.skippedEntries} raw line(s) that were not JSON or had no text`);
  }

  // Normalize + sanitize before hashing so dedup reflects the content that is
  // actually emitted. This is also a second safety pass for legacy raw files.
  const prepared: CorpusEntry[] = [];
  for (const entry of allEntries) {
    let preparedEntry = { ...entry, text: normalizeText(entry.text) };

    if (!options.skipSanitize) {
      const sanitized = sanitizeCorpusEntry(preparedEntry);
      preparedEntry = sanitized.value;
      result.piiRedacted += sanitized.count;
    }

    if (preparedEntry.text.length > 10) {
      prepared.push(preparedEntry);
    }
  }

  const { kept: refined, removed } = deduplicateEntries(prepared);
  result.duplicatesRemoved = removed;
  console.log(`  Dedup: removed ${removed}, kept ${refined.length}`);

  result.totalOutput = refined.length;
  console.log(`  PII redacted: ${result.piiRedacted} instances`);
  console.log(`  Final output: ${refined.length} entries`);

  // Group by source and write
  const bySource: Record<string, CorpusEntry[]> = {};
  for (const entry of refined) {
    const key = entry.source;
    if (!bySource[key]) bySource[key] = [];
    bySource[key].push(entry);
  }

  // Work out what this run writes, then clear what an earlier run left behind.
  const willWrite = new Set<string>();
  for (const [source, entries] of Object.entries(bySource)) {
    if (entries.some((e) => e.role === "user")) willWrite.add(`${source}-user.md`);
    if (entries.some((e) => e.role === "assistant")) willWrite.add(`${source}-assistant.md`);
    willWrite.add(`${source}.jsonl`);
  }
  const manifest = readRefineManifest(workspaceDir);
  if (manifest === null && existsSync(join(workspaceDir, REFINE_MANIFEST))) {
    console.log(`  Could not read ${REFINE_MANIFEST}; nothing already in refined/ is moved this run.`);
  }
  const mover = staleMover(workspaceDir);
  const { unknown, olderOutput } = clearStaleRefined(refinedDir, manifest, willWrite, mover);
  result.unknownFiles = unknown;

  // A file refine did not write is moved aside, never overwritten. If it
  // cannot be moved, that output is not written this run.
  const written = new Set<string>();
  for (const name of willWrite) {
    if (existsSync(join(refinedDir, name)) && !manifest?.has(name) && !mover.move("refined", name)) continue;
    written.add(name);
  }

  for (const [source, entries] of Object.entries(bySource)) {
    // Write user-side text only (for personality extraction)
    const userEntries = entries.filter((e) => e.role === "user");
    const assistantEntries = entries.filter((e) => e.role === "assistant");

    if (userEntries.length > 0 && written.has(`${source}-user.md`)) {
      const userText = userEntries.map((e) => e.text).join("\n\n---\n\n");
      writeFileSync(join(refinedDir, `${source}-user.md`), userText, "utf-8");
    }

    if (assistantEntries.length > 0 && written.has(`${source}-assistant.md`)) {
      const assistantText = assistantEntries.map((e) => e.text).join("\n\n---\n\n");
      writeFileSync(join(refinedDir, `${source}-assistant.md`), assistantText, "utf-8");
    }

    // Also write combined jsonl for downstream tools
    if (written.has(`${source}.jsonl`)) {
      const jsonlPath = join(refinedDir, `${source}.jsonl`);
      writeFileSync(jsonlPath, entries.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf-8");
    }

    console.log(`  ${source}: ${userEntries.length} user / ${assistantEntries.length} assistant entries`);
  }

  // A listed file that could not be moved is still refine's own old output:
  // it stays on the manifest so the next run tries again, instead of turning
  // into a file "refine did not write" that is never cleaned up.
  const stillListed = mover.failures
    .map((failure) => failure.file.slice("refined/".length))
    .filter((name) => manifest?.has(name));
  writeRefineManifest(workspaceDir, new Set([...written, ...stillListed]));

  result.staleMoved = mover.moved.map((rel) => rel.slice("refined/".length));
  result.staleDir = mover.dir;
  result.moveFailures = [...mover.failures];
  result.leftInPlace = [...mover.skipped];
  if (mover.dir) {
    console.log(`  Moved ${mover.moved.length} file(s) to ${mover.dir}: ${mover.moved.join(", ")}`);
  }
  for (const failure of mover.failures) console.log(`  Could not move ${failure.file}: ${failure.reason}`);
  for (const skipped of mover.skipped) console.log(`  Left ${skipped.file}: ${skipped.reason}`);
  if (unknown.length > 0) {
    console.log(`  Left ${unknown.length} file(s) in refined/ that ${REFINE_MANIFEST} does not list: ${unknown.join(", ")}. Remove them by hand if they are not corpus.`);
  }
  if (olderOutput.length > 0) {
    console.log(`  No ${REFINE_MANIFEST} yet, so nothing was moved. May be out of date (built-in names, not rewritten by this run): ${olderOutput.join(", ")}.`);
  }

  return result;
}
