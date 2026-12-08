/**
 * Boundary tests for src/parsers.ts, src/ingest.ts and the dedup step of
 * src/refine.ts: empty and tiny files, BOM, CRLF, malformed and truncated
 * lines, very long lines, wrong field types and duplicates.
 *
 * Suspected bugs are pinned with test.failing (the correct expectation) next
 * to a plain test that asserts the exact current behaviour or error message.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
      expect(parse(dir)).toEqual({ entries: [], filesScanned: 0, errors: [] });
    }
  });

  test("an empty file is skipped without an error", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "empty.jsonl"), "");
    writeFileSync(join(dir, "session-empty.json"), "");
    writeFileSync(join(dir, "empty.md"), "");
    expect(parseCCDir(dir)).toEqual({ entries: [], filesScanned: 0, errors: [] });
    expect(parseCodexDir(dir)).toEqual({ entries: [], filesScanned: 0, errors: [] });
    expect(parseGeminiDir(dir)).toEqual({ entries: [], filesScanned: 0, errors: [] });
    expect(parseMarkdownDir(dir)).toEqual({ entries: [], filesScanned: 0, errors: [] });
  });

  // Documented, not pinned: files under 500 bytes (CC), 200 (Codex) or
  // 100 (Gemini) are skipped by design. The skip is silent: it is neither
  // counted in filesScanned nor listed in errors.
  test("a one-line CC transcript under the 500-byte floor is skipped silently", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "short.jsonl"), ccLine("a real but short message from the user") + "\n");
    expect(parseCCDir(dir)).toEqual({ entries: [], filesScanned: 0, errors: [] });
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

  test.failing("pinned: a UTF-8 BOM should not drop the first CC line", () => {
    expect(texts(parseCCDir(join(boundary, "cc-bom-crlf")))).toEqual([
      "first line carries a byte order mark",
      "second line uses CRLF line endings",
      "third line uses CRLF line endings too",
    ]);
  });

  test("current behaviour (pinned): the BOM line is dropped and no error is reported", () => {
    const result = parseCCDir(join(boundary, "cc-bom-crlf"));
    expect(texts(result)).toEqual(["second line uses CRLF line endings", "third line uses CRLF line endings too"]);
    expect(result.filesScanned).toBe(1);
    expect(result.errors).toEqual([]);
  });

  test("a BOM also drops the first Codex line (the session id goes with it)", () => {
    const dir = tempDir();
    const lines = readFileSync(join(boundary, "codex-dup", "rollout.jsonl"), "utf-8");
    writeFileSync(join(dir, "bom.jsonl"), "﻿" + lines);
    const result = parseCodexDir(dir);
    expect(result.entries.map((entry) => entry.sessionId)).toEqual(["", "", ""]);
    expect(result.errors).toEqual([]);
  });

  test("a Gemini session without a BOM parses", () => {
    const result = parseGeminiDir(join(boundary, "gemini-ok"));
    expect(texts(result)).toEqual(["a gemini user message long enough", "a gemini reply made of parts"]);
  });

  test.failing("pinned: a Gemini session file with a BOM should still parse", () => {
    expect(texts(parseGeminiDir(join(boundary, "gemini-bom")))).toEqual([
      "a gemini user message long enough",
      "a gemini reply made of parts",
    ]);
  });

  test("current behaviour (pinned): a Gemini BOM file loses every entry but still counts as scanned", () => {
    expect(parseGeminiDir(join(boundary, "gemini-bom"))).toEqual({ entries: [], filesScanned: 1, errors: [] });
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
  test("good lines around bad ones are kept; non-string text is coerced", () => {
    expect(texts(parseCCDir(join(boundary, "cc-bad-lines")))).toEqual([
      "good line number one is here",
      "good line number two after the bad one",
      // {"type":"text","text":42} becomes the string "42"
      "42\nassistant reply that is long enough to keep",
      "good line number three before the cut",
    ]);
  });

  test.failing("pinned: malformed and truncated lines should be reported in errors", () => {
    expect(parseCCDir(join(boundary, "cc-bad-lines")).errors.length).toBeGreaterThan(0);
  });

  test("current behaviour (pinned): a non-JSON line and a cut-off last line vanish with no error", () => {
    const result = parseCCDir(join(boundary, "cc-bad-lines"));
    expect(result.errors).toEqual([]);
    expect(texts(result).some((text) => text.includes("truncated last line"))).toBe(false);
  });

  test.failing("pinned: one null item in a content array should not drop the valid text next to it", () => {
    expect(texts(parseCCDir(join(boundary, "cc-bad-lines")))).toContain("array with a null item inside");
  });

  test("current behaviour (pinned): c.type on the null item throws inside the try, so the whole line is skipped", () => {
    expect(texts(parseCCDir(join(boundary, "cc-bad-lines")))).not.toContain("array with a null item inside");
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

  test.failing("pinned: refine should skip a raw entry that has no text", () => {
    const workspace = tempDir();
    mkdirSync(join(workspace, "raw"));
    copyFileSync(join(boundary, "raw-missing-text", "articles.jsonl"), join(workspace, "raw", "articles.jsonl"));
    expect(quietly(() => refine(workspace)).totalOutput).toBe(1);
  });

  test("current behaviour (pinned): one raw line without text aborts refine", () => {
    const workspace = tempDir();
    mkdirSync(join(workspace, "raw"));
    copyFileSync(join(boundary, "raw-missing-text", "articles.jsonl"), join(workspace, "raw", "articles.jsonl"));
    expect(() => quietly(() => refine(workspace))).toThrow(/evaluating 'text\.replace'/);
  });
});
