/**
 * The workspace is recognised as the scanned directory however the two paths
 * are spelled: through a symlink, with `..`, or (on a case-insensitive disk)
 * in different letter case. Then the tool's own reports are left out.
 *
 * All corpus text here is made up.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CloneConfig } from "../src/config.js";
import { ingest, sameDirectory } from "../src/ingest.js";

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dc-paths-"));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function quietly<T>(fn: () => T): T {
  const log = console.log;
  console.log = () => {};
  try {
    return fn();
  } finally {
    console.log = log;
  }
}

const ARTICLE = "A made-up article that is long enough to be kept as one entry of the corpus.";

function isCaseInsensitive(): boolean {
  const dir = tempDir();
  writeFileSync(join(dir, "probe-lower"), "x");
  return existsSync(join(dir, "PROBE-LOWER"));
}

function scannedFiles(workspace: string, articlesPath: string): string[] {
  const config: CloneConfig = {
    target: "Path Fixture",
    mode: "self",
    workspace,
    sources: {
      cc: { path: "", enabled: false },
      codex: { path: "", enabled: false },
      gemini: { path: "", enabled: false },
      memory: { path: "", enabled: false },
      articles: { path: articlesPath, enabled: true },
    },
  };
  writeFileSync(join(workspace, "a.md"), ARTICLE);
  writeFileSync(join(workspace, "corpus-readiness-report.md"), `# Report\n\n${ARTICLE}`);
  writeFileSync(join(workspace, "test-cases.md"), `# Cases\n\n${ARTICLE}`);
  const summary = quietly(() => ingest(config, "articles", { writeRaw: false }));
  expect(summary.sources.articles.errors).toEqual([]);
  return [String(summary.totalEntries)];
}

describe("sameDirectory", () => {
  test("the same path, and the same path with `..` in it", () => {
    const dir = tempDir();
    mkdirSync(join(dir, "sub"));
    expect(sameDirectory(dir, dir)).toBe(true);
    expect(sameDirectory(join(dir, "sub", ".."), dir)).toBe(true);
    expect(sameDirectory(join(dir, "sub"), dir)).toBe(false);
  });

  test("a symlink to the workspace", () => {
    const dir = tempDir();
    const link = join(tempDir(), "link-to-workspace");
    symlinkSync(dir, link, "dir");
    expect(sameDirectory(link, dir)).toBe(true);
  });

  test("a path that does not exist is not the workspace", () => {
    const dir = tempDir();
    expect(sameDirectory(join(dir, "missing"), dir)).toBe(false);
  });

  test.skipIf(!isCaseInsensitive())("different letter case on a case-insensitive disk", () => {
    const root = tempDir();
    mkdirSync(join(root, "Workspace"));
    expect(sameDirectory(join(root, "workspace"), join(root, "Workspace"))).toBe(true);
  });
});

describe("the tool's own reports are left out when the articles path reaches the workspace another way", () => {
  test("through a symlink", () => {
    const workspace = tempDir();
    const link = join(tempDir(), "articles-link");
    symlinkSync(workspace, link, "dir");
    // Only a.md: the two reports are not read as the user's writing.
    expect(scannedFiles(workspace, link)).toEqual(["1"]);
  });

  test("with `..` in the path", () => {
    const workspace = tempDir();
    mkdirSync(join(workspace, "sub"));
    expect(scannedFiles(workspace, join(workspace, "sub", ".."))).toEqual(["1"]);
  });

  test.skipIf(!isCaseInsensitive())("in different letter case", () => {
    const root = tempDir();
    const workspace = join(root, "Workspace");
    mkdirSync(workspace);
    expect(scannedFiles(workspace, join(root, "WORKSPACE"))).toEqual(["1"]);
  });
});
