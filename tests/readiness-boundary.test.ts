/**
 * Boundary tests for src/readiness.ts and src/quality.ts: empty, single-entry,
 * all-duplicate and all-filtered corpora. The rule under test: a corpus with
 * nothing usable in it must never be judged "ready".
 *
 * Suspected bugs are pinned with test.failing (the correct expectation).
 * Fixed ones are plain tests of the correct behaviour.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assessQuality } from "../src/quality.js";
import { assessCorpusReadiness, CORPUS_READINESS_REPORT } from "../src/readiness.js";
import { refine } from "../src/refine.js";

const boundary = join(import.meta.dir, "fixtures", "boundary");

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dc-readiness-"));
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

function entry(text: string, extra: Record<string, unknown> = {}) {
  return { text, role: "user", timestamp: "2026-01-01T00:00:00Z", sessionId: "s", source: "articles", file: "a.md", ...extra };
}

function writeJsonl(path: string, rows: unknown[]): void {
  writeFileSync(path, rows.map((row) => JSON.stringify(row)).join("\n") + "\n", "utf-8");
}

function refinedWorkspace(rows: unknown[]): string {
  const workspace = tempDir();
  mkdirSync(join(workspace, "refined"));
  writeJsonl(join(workspace, "refined", "articles.jsonl"), rows);
  return workspace;
}

// One paragraph that touches four topics (Writing, AI/ML, Programming, Business).
const PARAGRAPH = "我在写作一篇文章，讨论 AI 模型怎样帮我调试代码，也聊产品增长。";
// 1,500 characters: one entry worth about 1,000 estimated tokens.
const ARTICLE = PARAGRAPH.repeat(Math.ceil(1500 / PARAGRAPH.length)).slice(0, 1500);
// 90,000 characters: about 60,000 estimated tokens, over the 50K "ready" bar.
const BIG_ARTICLE = PARAGRAPH.repeat(Math.ceil(90_000 / PARAGRAPH.length)).slice(0, 90_000);

// ---------------------------------------------------------------------------
// Empty and tiny corpora
// ---------------------------------------------------------------------------

describe("empty and tiny corpora", () => {
  test("no refined/ directory: insufficient, zero entries, unknown dates", () => {
    const report = assessCorpusReadiness(tempDir());
    expect(report.readiness).toBe("insufficient");
    expect(report.volume).toEqual({
      totalEntries: 0,
      totalTokensEstimate: 0,
      userEntries: 0,
      assistantEntries: 0,
      sufficient: false,
      duplicatesIgnored: 0,
      skippedEntries: 0,
    });
    expect(report.purity).toEqual({ firstHand: 0, secondHand: 0, ratio: 0 });
    expect(report.coverage.topicCount).toBe(0);
    expect(report.recency).toEqual({ earliest: "unknown", latest: "unknown", dateRange: "unknown" });
  });

  test("an empty refined/*.jsonl file is the same as no corpus", () => {
    const workspace = tempDir();
    mkdirSync(join(workspace, "refined"));
    writeFileSync(join(workspace, "refined", "cc.jsonl"), "");
    expect(assessCorpusReadiness(workspace).readiness).toBe("insufficient");
  });

  test("one entry is insufficient even when it covers many topics", () => {
    const report = assessCorpusReadiness(refinedWorkspace([entry(ARTICLE)]));
    expect(report.volume.totalEntries).toBe(1);
    expect(report.coverage.topicCount).toBeGreaterThanOrEqual(3);
    expect(report.readiness).toBe("insufficient");
  });

  test("malformed refined lines are skipped, not counted", () => {
    const workspace = tempDir();
    mkdirSync(join(workspace, "refined"));
    writeFileSync(join(workspace, "refined", "x.jsonl"), `not json\n${JSON.stringify(entry("a short real entry"))}\n{"text":"cut`);
    expect(assessCorpusReadiness(workspace).volume.totalEntries).toBe(1);
  });

  test("assessQuality maps an empty corpus to the legacy 'insufficient'", () => {
    const report = assessQuality(tempDir());
    expect(report.overall).toBe("insufficient");
    expect(report.consistency).toEqual({ contradictions: [] });
  });

  // Documented side effect: a readiness check creates the workspace directory
  // and writes a report into it, even when the path did not exist.
  test("readiness creates a missing workspace and writes the report into it", () => {
    const workspace = join(tempDir(), "not-yet-created");
    assessCorpusReadiness(workspace);
    expect(existsSync(join(workspace, CORPUS_READINESS_REPORT))).toBe(true);
    expect(readFileSync(join(workspace, CORPUS_READINESS_REPORT), "utf-8")).toContain("**INSUFFICIENT**");
  });

  test("a big single article does reach ready (control for the tests below)", () => {
    expect(assessCorpusReadiness(refinedWorkspace([entry(BIG_ARTICLE)])).readiness).toBe("ready");
  });
});

// ---------------------------------------------------------------------------
// All duplicates
// ---------------------------------------------------------------------------

describe("all duplicates", () => {
  const copies = () => Array.from({ length: 60 }, () => entry(ARTICLE));

  test("sixty copies of one entry count as one entry, not 'ready'", () => {
    const report = assessCorpusReadiness(refinedWorkspace(copies()));
    expect(report.readiness).toBe("insufficient");
    expect(report.volume.totalEntries).toBe(1);
    expect(report.volume.duplicatesIgnored).toBe(59);
    expect(report.volume.totalTokensEstimate).toBeLessThan(50_000);
  });

  test("copies spread over two refined files are also counted once", () => {
    const workspace = refinedWorkspace(copies().slice(0, 30));
    writeJsonl(join(workspace, "refined", "memory.jsonl"), copies().slice(0, 30).map((row) => ({ ...row, source: "memory" })));
    const report = assessCorpusReadiness(workspace);
    expect(report.volume.totalEntries).toBe(1);
    expect(report.readiness).toBe("insufficient");
  });

  test("refine itself collapses the copies, so the normal pipeline stays insufficient", () => {
    const workspace = tempDir();
    mkdirSync(join(workspace, "raw"));
    writeJsonl(join(workspace, "raw", "articles.jsonl"), copies());
    expect(quietly(() => refine(workspace)).totalOutput).toBe(1);
    expect(assessCorpusReadiness(workspace).readiness).toBe("insufficient");
  });
});

// ---------------------------------------------------------------------------
// Everything filtered out
// ---------------------------------------------------------------------------

describe("everything filtered out", () => {
  test("raw with only short entries: refine outputs nothing and readiness is insufficient", () => {
    const workspace = tempDir();
    mkdirSync(join(workspace, "raw"));
    writeJsonl(join(workspace, "raw", "articles.jsonl"), [entry("too short"), entry("          "), entry("ok")]);
    expect(quietly(() => refine(workspace))).toMatchObject({ totalInput: 3, totalOutput: 0 });
    expect(assessCorpusReadiness(workspace).readiness).toBe("insufficient");
  });

  function staleWorkspace(): { workspace: string; second: ReturnType<typeof refine> } {
    const workspace = tempDir();
    mkdirSync(join(workspace, "raw"));
    writeJsonl(join(workspace, "raw", "articles.jsonl"), [entry(BIG_ARTICLE)]);
    quietly(() => refine(workspace));
    // The source is cleaned out; a second refine keeps nothing.
    writeJsonl(join(workspace, "raw", "articles.jsonl"), [entry("too short")]);
    const second = quietly(() => refine(workspace));
    return { workspace, second };
  }

  test("after a refine that keeps nothing, readiness does not still say 'ready'", () => {
    const { workspace, second } = staleWorkspace();
    expect(second.totalOutput).toBe(0);
    expect(second.staleMoved).toEqual(["articles-user.md", "articles.jsonl"]);
    expect(existsSync(join(workspace, "refined", "articles.jsonl"))).toBe(false);
    // Moved, not deleted.
    expect(existsSync(join(second.staleDir!, "refined", "articles.jsonl"))).toBe(true);
    expect(assessCorpusReadiness(workspace).readiness).toBe("insufficient");
  });

  test("without a manifest refine moves nothing; older built-in names are only listed", () => {
    const workspace = tempDir();
    mkdirSync(join(workspace, "raw"));
    mkdirSync(join(workspace, "refined"));
    writeJsonl(join(workspace, "raw", "articles.jsonl"), [entry(ARTICLE)]);
    // Left by an earlier run for a source that is gone now.
    writeFileSync(join(workspace, "refined", "codex-assistant.md"), "old output");
    // Put there by hand: not this tool's.
    writeFileSync(join(workspace, "refined", "my-notes.md"), "keep me");
    const result = quietly(() => refine(workspace));
    expect(result.staleMoved).toEqual([]);
    expect(result.staleDir).toBeNull();
    expect(result.unknownFiles).toEqual(["codex-assistant.md", "my-notes.md"]);
    expect(readFileSync(join(workspace, "refined", "codex-assistant.md"), "utf-8")).toBe("old output");
    expect(readFileSync(join(workspace, "refined", "my-notes.md"), "utf-8")).toBe("keep me");
    expect(existsSync(join(workspace, "refined", "articles.jsonl"))).toBe(true);
  });

  test("a source name refine wrote last time is moved away by the next run even if it is not a built-in one", () => {
    const workspace = tempDir();
    mkdirSync(join(workspace, "raw"));
    writeJsonl(join(workspace, "raw", "imported.jsonl"), [entry(ARTICLE, { source: "fixture-source" })]);
    quietly(() => refine(workspace));
    expect(existsSync(join(workspace, "refined", "fixture-source.jsonl"))).toBe(true);
    writeJsonl(join(workspace, "raw", "imported.jsonl"), [entry("too short", { source: "fixture-source" })]);
    const second = quietly(() => refine(workspace));
    expect(second.staleMoved).toEqual(["fixture-source-user.md", "fixture-source.jsonl"]);
    expect(second.unknownFiles).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Bad fields and topic detection
// ---------------------------------------------------------------------------

describe("bad fields and topics", () => {
  test("a refined entry without text is skipped and counted, not a crash", () => {
    const workspace = tempDir();
    mkdirSync(join(workspace, "refined"));
    writeFileSync(join(workspace, "refined", "articles.jsonl"), readFileSync(join(boundary, "raw-missing-text", "articles.jsonl")));
    const report = assessCorpusReadiness(workspace);
    expect(report.volume.totalEntries).toBe(1);
    expect(report.volume.skippedEntries).toBe(1);
    expect(report.readiness).toBe("insufficient");
  });

  // Before the fix keywords were matched as substrings, so short English
  // keywords hit inside ordinary words and 家 hit inside 大家.
  const SUBSTRING_HITS: Array<[string, string]> = [
    ["We said it again.", "AI/ML"], // "ai" in said, again
    ["A digital camera.", "Programming"], // "git" in digital
    ["The rapid growth of capital.", "Programming"], // "api" in rapid, capital
    ["He replied promptly.", "AI/ML"], // "prompt" in promptly
    ["大家好。", "Personal"], // 家 in 大家
    ["The agency sent a bill.", "AI/ML"], // "agent" in agency
    ["She is very aimless.", "AI/ML"], // "ai" + s, then more letters
    ["Two gitsy4x builds.", "Programming"], // digits followed by more letters
  ];

  test.each(SUBSTRING_HITS)("keywords inside unrelated words do not count as a topic: %p (was %p)", (text) => {
    expect(assessCorpusReadiness(refinedWorkspace([entry(text)])).coverage.topics).toEqual({});
  });

  const WHOLE_WORD_HITS: Array<[string, string]> = [
    ["We use AI every day.", "AI/ML"],
    ["用AI写东西", "AI/ML"], // next to Chinese, still a whole word
    ["I pushed it with git.", "Programming"],
    ["Call the API, then retry.", "Programming"],
    ["The prompt was short.", "AI/ML"],
    ["周末回家看看。", "Personal"],
    // Plurals and version numbers are still the word.
    ["Two agents talked.", "AI/ML"],
    ["These APIs are slow.", "Programming"],
    ["We tried GPT4 last week.", "AI/ML"],
    ["Fixed three bugs today.", "Programming"],
    ["Write better prompts.", "AI/ML"],
    ["Many AIs now.", "AI/ML"],
    ["Ran it on Python3.", "Programming"],
  ];

  test.each(WHOLE_WORD_HITS)("a keyword standing as a word still counts: %p → %p", (text, topic) => {
    expect(assessCorpusReadiness(refinedWorkspace([entry(text)])).coverage.topics).toEqual({ [topic]: 1 });
  });
});
