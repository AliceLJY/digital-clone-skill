/**
 * Refine — clean, deduplicate, and sanitize raw corpus.
 * Outputs refined text files ready for personality extraction.
 */

import { writeFileSync, readdirSync, mkdirSync, existsSync, rmSync, statSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { readTextFile, type CorpusEntry } from "./parsers.js";
import { sanitizeCorpusEntry } from "./sanitize.js";

export interface RefineResult {
  totalInput: number;
  totalOutput: number;
  duplicatesRemoved: number;
  piiRedacted: number;
  outputDir: string;
  /** Raw lines left out because they were not JSON or had no text. */
  skippedEntries: number;
  /** Files from an earlier refine that this run removed because it does not rewrite them. */
  staleRemoved: string[];
  /** Files in refined/ this tool did not write; left in place. */
  unknownFiles: string[];
}

/** Sources whose refined files this tool writes (`<source>-user.md`, `<source>-assistant.md`, `<source>.jsonl`). */
export const KNOWN_SOURCES = ["cc", "codex", "gemini", "memory", "articles"] as const;

/**
 * Lists the files the last refine wrote, so the next run can remove the ones
 * it no longer writes. Kept in the workspace root, not in refined/, so it is
 * never uploaded with the corpus.
 */
export const REFINE_MANIFEST = ".refine-manifest.json";

function refinedFileNames(source: string): string[] {
  return [`${source}-user.md`, `${source}-assistant.md`, `${source}.jsonl`];
}

function readManifest(workspaceDir: string): string[] {
  const path = join(workspaceDir, REFINE_MANIFEST);
  if (!existsSync(path)) return [];
  try {
    const data = JSON.parse(readFileSync(path, "utf-8"));
    return Array.isArray(data?.files) ? data.files.filter((f: unknown): f is string => typeof f === "string") : [];
  } catch {
    return [];
  }
}

/**
 * Remove files an earlier refine wrote that this run will not rewrite. Only
 * names this tool generates are touched: the known per-source names, plus the
 * names listed in the manifest the last run left. Anything else is reported.
 */
function clearStaleRefined(
  workspaceDir: string,
  refinedDir: string,
  willWrite: Set<string>,
): { removed: string[]; unknown: string[] } {
  const generated = new Set<string>(readManifest(workspaceDir));
  for (const source of KNOWN_SOURCES) for (const name of refinedFileNames(source)) generated.add(name);

  const removed: string[] = [];
  const unknown: string[] = [];
  for (const name of readdirSync(refinedDir).sort()) {
    if (willWrite.has(name)) continue;
    // A name with a path separator never comes from this tool.
    if (generated.has(name) && !name.includes("/") && !name.includes("\\")) {
      const path = join(refinedDir, name);
      if (statSync(path).isFile()) {
        rmSync(path);
        removed.push(name);
        continue;
      }
    }
    unknown.push(name);
  }
  return { removed, unknown };
}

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
  mkdirSync(refinedDir, { recursive: true });

  const result: RefineResult = {
    totalInput: 0,
    totalOutput: 0,
    duplicatesRemoved: 0,
    piiRedacted: 0,
    outputDir: refinedDir,
    skippedEntries: 0,
    staleRemoved: [],
    unknownFiles: [],
  };

  if (!existsSync(rawDir)) {
    // Nothing to rebuild from, so earlier output is left as it is.
    console.log("  No raw/ directory found. Run ingest first.");
    return result;
  }

  // Read all raw entries
  const allEntries: CorpusEntry[] = [];
  const rawFiles = readdirSync(rawDir).filter((f) => f.endsWith(".jsonl")).sort();

  for (const file of rawFiles) {
    const lines = readTextFile(join(rawDir, file)).split("\n").filter((l) => l.trim());
    for (const line of lines) {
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
      allEntries.push(row as CorpusEntry);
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
  const { removed: staleRemoved, unknown } = clearStaleRefined(workspaceDir, refinedDir, willWrite);
  result.staleRemoved = staleRemoved;
  result.unknownFiles = unknown;
  if (staleRemoved.length > 0) {
    console.log(`  Removed ${staleRemoved.length} file(s) from an earlier refine: ${staleRemoved.join(", ")}`);
  }
  if (unknown.length > 0) {
    console.log(`  Left ${unknown.length} file(s) in refined/ that refine did not write: ${unknown.join(", ")}. Remove them by hand if they are not corpus.`);
  }

  for (const [source, entries] of Object.entries(bySource)) {
    // Write user-side text only (for personality extraction)
    const userEntries = entries.filter((e) => e.role === "user");
    const assistantEntries = entries.filter((e) => e.role === "assistant");

    if (userEntries.length > 0) {
      const userText = userEntries.map((e) => e.text).join("\n\n---\n\n");
      writeFileSync(join(refinedDir, `${source}-user.md`), userText, "utf-8");
    }

    if (assistantEntries.length > 0) {
      const assistantText = assistantEntries.map((e) => e.text).join("\n\n---\n\n");
      writeFileSync(join(refinedDir, `${source}-assistant.md`), assistantText, "utf-8");
    }

    // Also write combined jsonl for downstream tools
    const jsonlPath = join(refinedDir, `${source}.jsonl`);
    writeFileSync(jsonlPath, entries.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf-8");

    console.log(`  ${source}: ${userEntries.length} user / ${assistantEntries.length} assistant entries`);
  }

  writeFileSync(
    join(workspaceDir, REFINE_MANIFEST),
    JSON.stringify({ files: [...willWrite].sort() }, null, 2) + "\n",
    "utf-8",
  );

  return result;
}
