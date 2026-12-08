/**
 * The two lists of files the tool wrote into the workspace. Cleanup only ever
 * moves files named on them. Both live in the workspace root, never in raw/
 * or refined/, so they are not read or uploaded as corpus.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

/**
 * Lists the raw/ files ingest wrote and when, so later runs only ever move
 * files it wrote. Kept in the workspace root, not in raw/, so it is never
 * read as corpus.
 */
export const INGEST_MANIFEST = ".ingest-manifest.json";

export interface IngestManifest {
  /** When the most recent ingest that could write raw/ ran (ISO time). */
  lastRun: string;
  /** Unique id of that run; two runs in the same millisecond still differ. */
  lastRunId: string;
  /** raw/ file name -> the source it holds, and when and in which run ingest last wrote it. */
  files: Record<string, { source: string; updatedAt: string; runId: string }>;
}

/** A fresh run id for the ingest manifest. */
export function newRunId(): string {
  return randomUUID();
}

/** Whether the latest ingest in the manifest wrote this raw file. */
export function updatedByLastRun(manifest: IngestManifest, file: string): boolean {
  const info = manifest.files[file];
  if (!info) return false;
  return manifest.lastRunId && info.runId ? info.runId === manifest.lastRunId : info.updatedAt === manifest.lastRun;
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
        files[name] = { source: info.source, updatedAt: info.updatedAt, runId: typeof info.runId === "string" ? info.runId : "" };
      }
    }
    return {
      lastRun: typeof data.lastRun === "string" ? data.lastRun : "",
      lastRunId: typeof data.lastRunId === "string" ? data.lastRunId : "",
      files,
    };
  } catch {
    return null;
  }
}

export function writeIngestManifest(workspace: string, manifest: IngestManifest): void {
  const files = Object.fromEntries(Object.entries(manifest.files).sort(([a], [b]) => a.localeCompare(b)));
  writeFileSync(
    join(workspace, INGEST_MANIFEST),
    JSON.stringify({ lastRun: manifest.lastRun, lastRunId: manifest.lastRunId, files }, null, 2) + "\n",
    "utf-8",
  );
}

/**
 * Lists the files the last refine wrote, so the next run moves away only
 * those it no longer writes. Kept in the workspace root, not in refined/, so
 * it is never uploaded with the corpus.
 */
export const REFINE_MANIFEST = ".refine-manifest.json";

/** The files the last refine wrote, or null when there is no readable manifest. */
export function readRefineManifest(workspaceDir: string): Set<string> | null {
  const path = join(workspaceDir, REFINE_MANIFEST);
  if (!existsSync(path)) return null;
  try {
    const data = JSON.parse(readFileSync(path, "utf-8"));
    if (!Array.isArray(data?.files)) return null;
    return new Set(data.files.filter((f: unknown): f is string => typeof f === "string"));
  } catch {
    return null;
  }
}

export function writeRefineManifest(workspaceDir: string, files: Iterable<string>): void {
  writeFileSync(
    join(workspaceDir, REFINE_MANIFEST),
    JSON.stringify({ files: [...files].sort() }, null, 2) + "\n",
    "utf-8",
  );
}

/** The refined/ files refine writes for one source. */
export function refinedFileNames(source: string): string[] {
  return [`${source}-user.md`, `${source}-assistant.md`, `${source}.jsonl`];
}
