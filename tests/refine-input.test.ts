/**
 * refine reading raw lines that ingest did not write the usual way: missing
 * bookkeeping fields, odd source names. All corpus text here is made up.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { refine } from "../src/refine.js";

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dc-refine-in-"));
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

function workspaceWith(name: string, lines: unknown[]): string {
  const workspace = tempDir();
  mkdirSync(join(workspace, "raw"));
  writeFileSync(join(workspace, "raw", name), lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n") + "\n");
  return workspace;
}

function refinedRows(workspace: string, name: string): any[] {
  return readFileSync(join(workspace, "refined", name), "utf-8").trim().split("\n").map((l) => JSON.parse(l));
}

describe("raw lines without the usual fields", () => {
  test("a line with text but no file field is refined, with file set to <source>:<line number>", () => {
    const workspace = workspaceWith("articles.jsonl", [
      { text: "A made-up first article line that is long enough.", role: "user", source: "articles", file: "a.md", sessionId: "", timestamp: "" },
      "",
      { text: "A made-up second line that has no file field at all.", role: "user", source: "articles" },
    ]);
    const result = quietly(() => refine(workspace));
    expect(result.totalOutput).toBe(2);
    expect(result.filledFileFields).toBe(1);
    expect(refinedRows(workspace, "articles.jsonl").map((r) => r.file)).toEqual(["a.md", "articles:3"]);
  });

  test("a numeric session id is kept as its digits, not a crash", () => {
    const workspace = workspaceWith("articles.jsonl", [
      { text: "A made-up line with a source but a numeric session id.", role: "user", source: "articles", sessionId: 42 },
    ]);
    const result = quietly(() => refine(workspace));
    expect(result.totalOutput).toBe(1);
    const [row] = refinedRows(workspace, "articles.jsonl");
    expect(row.file).toBe("articles:1");
    expect(row.sessionId).toBe("42");
  });
});
