/**
 * refine reading raw lines that ingest did not write the usual way: missing
 * bookkeeping fields, odd source names. All corpus text here is made up.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCCDir, parseGeminiDir } from "../src/parsers.js";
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

describe("source names become file names, so only plain ones are accepted", () => {
  const TEXT = "A made-up line long enough to be refined into the corpus.";

  test.each(["../escaped", "..", "a/b", "a\\b", "with space", "", "名字", "dot.name"])(
    "source %p is skipped and counted, and nothing is written outside refined/",
    (source) => {
      const workspace = workspaceWith("imported.jsonl", [{ text: TEXT, role: "user", source, file: "a.md" }]);
      const result = quietly(() => refine(workspace));
      expect(result.invalidSourceEntries).toBe(1);
      expect(result.totalInput).toBe(0);
      expect(readdirSync(join(workspace, "refined"))).toEqual([]);
      expect(readdirSync(workspace).sort()).toEqual([".refine-manifest.json", "raw", "refined"]);
    },
  );

  test("a missing or non-string source is skipped and counted", () => {
    const workspace = workspaceWith("imported.jsonl", [
      { text: TEXT, role: "user", file: "a.md" },
      { text: TEXT + " two", role: "user", source: 7, file: "a.md" },
    ]);
    const result = quietly(() => refine(workspace));
    expect(result.invalidSourceEntries).toBe(2);
    expect(result.totalOutput).toBe(0);
  });

  test("letters, digits, - and _ are fine", () => {
    const workspace = workspaceWith("imported.jsonl", [{ text: TEXT, role: "user", source: "my-Source_2", file: "a.md" }]);
    const result = quietly(() => refine(workspace));
    expect(result.invalidSourceEntries).toBe(0);
    expect(existsSync(join(workspace, "refined", "my-Source_2-user.md"))).toBe(true);
  });
});

describe("message text that is not a string", () => {
  const PAD = "padding ".repeat(80);

  test("CC: an object in a content item is left out and counted, never written as [object Object]", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "s.jsonl"), [
      JSON.stringify({ type: "user", sessionId: "s", message: { content: [{ type: "text", text: { nested: "x" } }, { type: "text", text: "the made-up real text next to it" }] }, note: PAD }),
      JSON.stringify({ type: "user", sessionId: "s", message: { content: { text: "an object, not a list" } }, note: PAD }),
    ].join("\n") + "\n");
    const result = parseCCDir(dir);
    expect(result.entries.map((e) => e.text)).toEqual(["the made-up real text next to it"]);
    expect(result.entries.some((e) => e.text.includes("[object Object]"))).toBe(false);
    expect(result.errors).toEqual(["s.jsonl: skipped 2 non-string text values"]);
  });

  test("Gemini: the same", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "session-1.json"), JSON.stringify({
      sessionId: "g",
      messages: [{ type: "user", content: [{ text: { nested: true } }, { text: "the made-up gemini text next to it" }] }],
      note: PAD,
    }));
    const result = parseGeminiDir(dir);
    expect(result.entries.map((e) => e.text)).toEqual(["the made-up gemini text next to it"]);
    expect(result.errors).toEqual(["session-1.json: skipped 1 non-string text value"]);
  });
});
