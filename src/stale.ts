/**
 * Moving old output out of the way instead of deleting it.
 *
 * ingest and refine never delete corpus files. A file they no longer want in
 * raw/ or refined/ is renamed into `<workspace>/.stale/<timestamp>/<raw|refined>/`,
 * so a wrong call can be undone by moving it back. `.stale/` is never read as
 * corpus.
 */

import { existsSync, lstatSync, mkdirSync, readdirSync, renameSync } from "node:fs";
import { join } from "node:path";

/** Directory in the workspace root that holds moved-away files. */
export const STALE_DIR = ".stale";

export interface MoveFailure {
  /** Workspace-relative path, e.g. "raw/cc.jsonl". */
  file: string;
  reason: string;
}

export interface StaleMover {
  /** Absolute path of this run's `.stale/<timestamp>/`, or null while nothing was moved. */
  readonly dir: string | null;
  /** Workspace-relative paths that were moved. */
  readonly moved: string[];
  readonly failures: MoveFailure[];
  /** Listed for moving but left in place because they are not regular files. */
  readonly skipped: MoveFailure[];
  /**
   * Move `<workspace>/<area>/<name>` into this run's stale directory. Returns
   * true when the file is gone from its old place. Never throws: a file that
   * cannot be moved is recorded in `failures` and left where it is; a
   * directory or link with that name is recorded in `skipped`.
   */
  move(area: "raw" | "refined", name: string): boolean;
}

function timestamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

/** Pick a fresh `.stale/<timestamp>` directory; created on the first move. */
function freshStaleDir(workspace: string): string {
  const base = join(workspace, STALE_DIR, timestamp());
  let dir = base;
  for (let i = 2; existsSync(dir); i++) dir = `${base}-${i}`;
  return dir;
}

export function staleMover(workspace: string): StaleMover {
  const moved: string[] = [];
  const failures: MoveFailure[] = [];
  const skipped: MoveFailure[] = [];
  let dir: string | null = null;

  return {
    get dir() {
      return dir;
    },
    moved,
    failures,
    skipped,
    move(area, name) {
      const rel = `${area}/${name}`;
      try {
        if (name.includes("/") || name.includes("\\") || name === "." || name === "..") {
          failures.push({ file: rel, reason: "not a plain file name" });
          return false;
        }
        const from = join(workspace, area, name);
        // Only regular files are moved; a directory or a link with a corpus
        // name is not something this tool wrote.
        if (!lstatSync(from).isFile()) {
          skipped.push({ file: rel, reason: "not a regular file, left in place" });
          return false;
        }
        if (dir === null) dir = freshStaleDir(workspace);
        const to = join(dir, area);
        mkdirSync(to, { recursive: true });
        renameSync(from, join(to, name));
        moved.push(rel);
        return true;
      } catch (err: any) {
        failures.push({ file: rel, reason: err?.code ? `${err.code}: ${err.message}` : String(err?.message ?? err) });
        return false;
      }
    },
  };
}

/** Names directly in `dir` (empty when it is missing or unreadable). */
export function listNames(dir: string): string[] {
  try {
    return readdirSync(dir).sort();
  } catch {
    return [];
  }
}
