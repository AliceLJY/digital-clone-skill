/**
 * Boundary tests for src/parsers.ts, src/ingest.ts and the dedup step of
 * src/refine.ts: empty and tiny files, BOM, CRLF, malformed and truncated
 * lines, very long lines, wrong field types and duplicates.
 *
 * Suspected bugs are pinned with test.failing (the correct expectation).
 * Fixed ones are plain tests of the correct behaviour.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CloneConfig } from "../src/config.js";
import { ingest } from "../src/ingest.js";
import {
  parseCCDir,
  parseCodexDir,
  parseGeminiDir,
  parseMarkdownDir,
  type ParseResult,
} from "../src/parsers.js";
import { deduplicateEntries, refine } from "../src/refine.js";

const boundary = join(import.meta.dir, "fixtures", "boundary");
const variants = join(import.meta.dir, "fixtures", "dedup", "raw-variants", "codex.jsonl");

const tempDirs: string[] = [];
function tempDir(prefix = "dc-boundary-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function texts(result: ParseResult): string[] {
  return result.entries.map((entry) => entry.text);
}

function ccLine(content: unknown, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: "user",
    sessionId: "fixture-session",
    timestamp: "2026-01-01T00:00:00Z",
    message: { content },
    ...extra,
  });
}

// Pads a file past the parser's minimum size without adding corpus text.
const PAD = { note: "padding ".repeat(80) };

function configFor(workspace: string, source: keyof CloneConfig["sources"], path: string): CloneConfig {
  const sources: CloneConfig["sources"] = {
    cc: { path: "", enabled: false },
    codex: { path: "", enabled: false },
    gemini: { path: "", enabled: false },
    memory: { path: "", enabled: false },
    articles: { path: "", enabled: false },
  };
  sources[source] = { path, enabled: true };
  return { target: "Boundary Fixture", mode: "self", workspace, sources };
}

function quietly<T>(fn: () => T): T {
  const log = console.log;
  console.log = () => {};
  try {
    return fn();
  } finally {
    console.log = log;
  }
}

// ---------------------------------------------------------------------------
// Empty, missing and tiny inputs
// ---------------------------------------------------------------------------

describe("empty and missing inputs", () => {
  test("a missing directory is reported as an error, not thrown", () => {
    const missing = join(tempDir(), "does-not-exist");
    for (const parse of [parseCCDir, parseCodexDir, parseGeminiDir, parseMarkdownDir]) {
      const result = parse(missing);
      expect(result.entries).toEqual([]);
      expect(result.filesScanned).toBe(0);
      expect(result.errors).toEqual([`Directory not found: ${missing}`]);
    }
  });

  test("an empty directory gives nothing and no errors", () => {
    const dir = tempDir();
    for (const parse of [parseCCDir, parseCodexDir, parseGeminiDir, parseMarkdownDir]) {
      expect(parse(dir)).toEqual({ entries: [], filesScanned: 0, errors: [], skippedLines: 0 });
    }
  });

  test("an empty file is skipped without an error", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "empty.jsonl"), "");
    writeFileSync(join(dir, "session-empty.json"), "");
    writeFileSync(join(dir, "empty.md"), "");
    expect(parseCCDir(dir)).toEqual({ entries: [], filesScanned: 0, errors: [], skippedLines: 0 });
    expect(parseCodexDir(dir)).toEqual({ entries: [], filesScanned: 0, errors: [], skippedLines: 0 });
    expect(parseGeminiDir(dir)).toEqual({ entries: [], filesScanned: 0, errors: [], skippedLines: 0 });
    expect(parseMarkdownDir(dir)).toEqual({ entries: [], filesScanned: 0, errors: [], skippedLines: 0 });
  });

  // Documented, not pinned: files under 500 bytes (CC), 200 (Codex) or
  // 100 (Gemini) are skipped by design. The skip is silent: it is neither
  // counted in filesScanned nor listed in errors.
  test("a one-line CC transcript under the 500-byte floor is skipped silently", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "short.jsonl"), ccLine("a real but short message from the user") + "\n");
    expect(parseCCDir(dir)).toEqual({ entries: [], filesScanned: 0, errors: [], skippedLines: 0 });
  });

  test("a one-line CC transcript over the floor gives exactly one entry", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "one.jsonl"), ccLine("the only message in this session", PAD));
    const result = parseCCDir(dir);
    expect(texts(result)).toEqual(["the only message in this session"]);
    expect(result.filesScanned).toBe(1);
  });

  test("messages at or under the length minimum are dropped (10 user, 20 assistant)", () => {
    const dir = tempDir();
    const lines = [
      ccLine("0123456789", PAD), // 10 chars: dropped
      ccLine("0123456789A"), // 11 chars: kept
      JSON.stringify({ type: "assistant", message: { content: "01234567890123456789" } }), // 20: dropped
      JSON.stringify({ type: "assistant", message: { content: "01234567890123456789A" } }), // 21: kept
      ccLine("   padded with spaces   "),
    ];
    writeFileSync(join(dir, "min.jsonl"), lines.join("\n"));
    expect(texts(parseCCDir(dir))).toEqual(["0123456789A", "01234567890123456789A", "padded with spaces"]);
  });
});

// ---------------------------------------------------------------------------
// Encoding and line endings
// ---------------------------------------------------------------------------

describe("BOM and line endings", () => {
  test("CRLF line endings do not leave \\r in the text", () => {
    const result = parseCCDir(join(boundary, "cc-bom-crlf"));
    for (const text of texts(result)) expect(text).not.toContain("\r");
  });

  test("a UTF-8 BOM does not drop the first CC line", () => {
    const result = parseCCDir(join(boundary, "cc-bom-crlf"));
    expect(texts(result)).toEqual([
      "first line carries a byte order mark",
      "second line uses CRLF line endings",
      "third line uses CRLF line endings too",
    ]);
    expect(result.errors).toEqual([]);
    expect(result.skippedLines).toBe(0);
  });

  test("a BOM does not drop the first Codex line, so the session id is kept", () => {
    const dir = tempDir();
    const lines = readFileSync(join(boundary, "codex-dup", "rollout.jsonl"), "utf-8");
    writeFileSync(join(dir, "bom.jsonl"), "﻿" + lines);
    const result = parseCodexDir(dir);
    expect(result.entries.map((entry) => entry.sessionId)).toEqual(["codex-fixture", "codex-fixture", "codex-fixture"]);
    expect(result.errors).toEqual([]);
  });

  test("a Gemini session without a BOM parses", () => {
    const result = parseGeminiDir(join(boundary, "gemini-ok"));
    expect(texts(result)).toEqual(["a gemini user message long enough", "a gemini reply made of parts"]);
  });

  test("a Gemini session file with a BOM still parses", () => {
    const result = parseGeminiDir(join(boundary, "gemini-bom"));
    expect(texts(result)).toEqual(["a gemini user message long enough", "a gemini reply made of parts"]);
    expect(result.filesScanned).toBe(1);
    expect(result.errors).toEqual([]);
  });

  test("a Gemini file that is not JSON is reported and counted as skipped, not as scanned", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "session-broken.json"), "{ this is not json " + "x".repeat(200));
    const result = parseGeminiDir(dir);
    expect(result.entries).toEqual([]);
    expect(result.filesScanned).toBe(0);
    expect(result.skippedLines).toBe(1);
    expect(result.errors.length).toBe(1);
    expect(result.errors[0]).toStartWith("session-broken.json: skipped");
  });

  test("CRLF markdown headings split into sections", () => {
    expect(texts(parseMarkdownDir(join(boundary, "memory-crlf")))).toEqual([
      "[Notes title] Intro paragraph under the first heading, long enough to keep.",
      "[Second heading] Body of the second section, also long enough to keep here.",
    ]);
  });
});

// ---------------------------------------------------------------------------
// Malformed, truncated and wrongly typed lines
// ---------------------------------------------------------------------------

describe("malformed lines", () => {
  test("good lines around bad ones are kept; non-string text is left out", () => {
    expect(texts(parseCCDir(join(boundary, "cc-bad-lines")))).toEqual([
      "good line number one is here",
      "good line number two after the bad one",
      "array with a null item inside",
      // {"type":"text","text":42} is not text: left out, the reply next to it kept
      "assistant reply that is long enough to keep",
      "good line number three before the cut",
    ]);
  });

  test("malformed and truncated lines are counted and reported in errors", () => {
    const result = parseCCDir(join(boundary, "cc-bad-lines"));
    // The non-JSON line, the bare null, the bare [] and the cut-off last line.
    expect(result.skippedLines).toBe(4);
    // content 12345 and {"type":"text","text":42}
    expect(result.errors).toEqual([
      "session.jsonl: skipped 4 malformed lines",
      "session.jsonl: skipped 2 non-string text values",
    ]);
    expect(texts(result).some((text) => text.includes("truncated last line"))).toBe(false);
  });

  test("one null item in a content array does not drop the valid text next to it", () => {
    expect(texts(parseCCDir(join(boundary, "cc-bad-lines")))).toContain("array with a null item inside");
  });

  test("null items in Codex and Gemini content arrays are skipped one by one", () => {
    const codex = tempDir();
    writeFileSync(join(codex, "rollout.jsonl"), [
      JSON.stringify({ type: "session_meta", payload: { id: "codex-null" }, ...PAD }),
      JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [null, { type: "input_text", text: "codex text next to a null item" }] } }),
    ].join("\n"));
    expect(texts(parseCodexDir(codex))).toEqual(["codex text next to a null item"]);

    const gemini = tempDir();
    writeFileSync(join(gemini, "session-null.json"), JSON.stringify({
      sessionId: "gemini-null",
      messages: [{ type: "gemini", content: [null, { text: "gemini text next to a null item" }] }],
      ...PAD,
    }));
    expect(texts(parseGeminiDir(gemini))).toEqual(["gemini text next to a null item"]);
  });

  test("a very long single line is kept whole", () => {
    const dir = tempDir();
    const long = "长".repeat(1_000_000) + "end";
    writeFileSync(join(dir, "long.jsonl"), ccLine(long));
    const result = parseCCDir(dir);
    expect(result.entries.length).toBe(1);
    expect(result.entries[0].text.length).toBe(long.length);
    expect(result.entries[0].text.endsWith("end")).toBe(true);
  });

  test.failing("pinned: a numeric sessionId should not crash ingest", () => {
    const source = tempDir();
    writeFileSync(join(source, "s.jsonl"), ccLine("a user message that is long enough", { sessionId: 12345, ...PAD }));
    const summary = quietly(() => ingest(configFor(tempDir(), "cc", source), "cc", { writeRaw: false }));
    expect(summary.totalEntries).toBe(1);
  });

  test("current behaviour (pinned): one numeric sessionId aborts the whole ingest in sanitize", () => {
    const source = tempDir();
    writeFileSync(join(source, "s.jsonl"), ccLine("a user message that is long enough", { sessionId: 12345, ...PAD }));
    expect(() => quietly(() => ingest(configFor(tempDir(), "cc", source), "cc", { writeRaw: false })))
      .toThrow(/value\.replace is not a function/);
  });

  test("the same crash comes from a numeric Gemini sessionId", () => {
    const source = tempDir();
    writeFileSync(join(source, "session-n.json"), JSON.stringify({
      sessionId: 7,
      messages: [{ type: "user", content: "a gemini user message long enough" }],
      ...PAD,
    }));
    expect(() => quietly(() => ingest(configFor(tempDir(), "gemini", source), "gemini", { writeRaw: false })))
      .toThrow(/value\.replace is not a function/);
  });
});

// ---------------------------------------------------------------------------
// Duplicates
// ---------------------------------------------------------------------------

describe("duplicates", () => {
  test("Codex: an event_msg right after the same input_text is merged; a later repeat is not", () => {
    const result = parseCodexDir(join(boundary, "codex-dup"));
    expect(result.entries.map((entry) => [entry.role, entry.text])).toEqual([
      ["user", "please summarise the fixture"],
      ["assistant", "here is the summary of the synthetic fixture"],
      ["user", "please summarise the fixture"],
    ]);
    expect(result.entries.every((entry) => entry.sessionId === "codex-fixture")).toBe(true);
  });

  test("deduplicateEntries normalises NFD, NBSP, zero-width space and whitespace, keeps case, ignores role", () => {
    const entries = readFileSync(variants, "utf-8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
    expect(entries.length).toBe(10);
    const { kept, removed } = deduplicateEntries(entries);
    expect(removed).toBe(5);
    // "echo" is the assistant repeating the user word for word: removed even
    // though the role differs.
    expect(kept.map((entry) => entry.sessionId)).toEqual(["nfc", "upper", "secret-a", "secret-b", "short"]);
  });

  test("refine sanitizes before hashing, so two different secrets collapse into one entry", () => {
    const workspace = tempDir();
    mkdirSync(join(workspace, "raw"));
    copyFileSync(variants, join(workspace, "raw", "codex.jsonl"));
    const result = quietly(() => refine(workspace));
    expect(result).toMatchObject({ totalInput: 10, totalOutput: 3, duplicatesRemoved: 6, piiRedacted: 2 });
    const kept = readFileSync(join(workspace, "refined", "codex.jsonl"), "utf-8")
      .split("\n").filter(Boolean).map((line) => JSON.parse(line));
    expect(kept.map((entry) => entry.sessionId)).toEqual(["nfc", "upper", "secret-a"]);
    expect(kept[2].text).toBe("my token is [API_KEY_REDACTED]");
  });

  test("refine skips and counts a raw entry that has no text", () => {
    const workspace = tempDir();
    mkdirSync(join(workspace, "raw"));
    copyFileSync(join(boundary, "raw-missing-text", "articles.jsonl"), join(workspace, "raw", "articles.jsonl"));
    expect(quietly(() => refine(workspace))).toMatchObject({ totalInput: 1, totalOutput: 1, skippedEntries: 1 });
  });

  test("refine also skips non-JSON and null raw lines, and reads a raw file with a BOM", () => {
    const workspace = tempDir();
    mkdirSync(join(workspace, "raw"));
    writeFileSync(join(workspace, "raw", "articles.jsonl"), [
      "\ufeff" + JSON.stringify({ text: "first raw line after a byte order mark", role: "user", source: "articles", file: "a.md", sessionId: "", timestamp: "" }),
      "not json at all",
      "null",
      JSON.stringify({ text: null, role: "user", source: "articles" }),
    ].join("\n"));
    const result = quietly(() => refine(workspace));
    expect(result).toMatchObject({ totalInput: 1, totalOutput: 1, skippedEntries: 3 });
  });
});

// ---------------------------------------------------------------------------
// raw/ files from an earlier ingest
// ---------------------------------------------------------------------------

describe("stale raw files", () => {
  const ARTICLE_TEXT = "An article long enough to be kept as one entry of the synthetic corpus.";

  function articlesSetup() {
    const workspace = tempDir();
    const articles = tempDir();
    writeFileSync(join(articles, "a.md"), ARTICLE_TEXT);
    return { workspace, articles, config: configFor(workspace, "articles", articles) };
  }

  test("a source that now gives no entries has its old raw file moved to .stale/", () => {
    const { workspace, articles, config } = articlesSetup();
    quietly(() => ingest(config, "articles"));
    expect(existsSync(join(workspace, "raw", "articles.jsonl"))).toBe(true);
    rmSync(join(articles, "a.md"));
    const summary = quietly(() => ingest(config, "articles"));
    expect(summary.staleRawMoved).toEqual(["articles.jsonl"]);
    expect(existsSync(join(workspace, "raw", "articles.jsonl"))).toBe(false);
    expect(existsSync(join(summary.staleDir!, "raw", "articles.jsonl"))).toBe(true);
  });

  test("with --no-raw nothing in raw/ is removed", () => {
    const { workspace, articles, config } = articlesSetup();
    quietly(() => ingest(config, "articles"));
    rmSync(join(articles, "a.md"));
    const summary = quietly(() => ingest(config, "articles", { writeRaw: false }));
    expect(summary.staleRawMoved).toEqual([]);
    expect(existsSync(join(workspace, "raw", "articles.jsonl"))).toBe(true);
  });

  test("raw files ingest did not write are left alone, even for a disabled source; so are imported and unknown files", () => {
    const { workspace, config } = articlesSetup();
    mkdirSync(join(workspace, "raw"));
    for (const name of ["codex.jsonl", "imported.jsonl", "hand-made.jsonl"]) {
      writeFileSync(join(workspace, "raw", name), "{}\n");
    }
    const summary = quietly(() => ingest(config));
    expect(summary.staleRawMoved).toEqual([]);
    expect(summary.sources.codex.errors).toEqual(["codex: disabled in config"]);
    for (const name of ["codex.jsonl", "imported.jsonl", "hand-made.jsonl", "articles.jsonl"]) {
      expect(existsSync(join(workspace, "raw", name))).toBe(true);
    }
  });

  test("the ingest summary carries the number of skipped lines", () => {
    const summary = quietly(() => ingest(configFor(tempDir(), "cc", join(boundary, "cc-bad-lines")), "cc", { writeRaw: false }));
    expect(summary.sources.cc.skippedLines).toBe(4);
    expect(summary.sources.cc.errors).toEqual([
      "session.jsonl: skipped 4 malformed lines",
      "session.jsonl: skipped 2 non-string text values",
    ]);
  });
});
