/**
 * Cleanup of raw/ and refined/ between runs: only files listed in the
 * manifests ingest and refine keep are ever moved, nothing is deleted (it goes
 * to .stale/<timestamp>/), files the tool did not write are never overwritten,
 * and a file that cannot be moved is named instead of crashing the run.
 *
 * All corpus text here is made up.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CloneConfig } from "../src/config.js";
import { ingest, INGEST_MANIFEST } from "../src/ingest.js";
import { parseArticlesDir, parseCCDir, parseCodexDir, parseGeminiDir, parseMarkdownDir } from "../src/parsers.js";
import { refine, REFINE_MANIFEST } from "../src/refine.js";
import { STALE_DIR } from "../src/stale.js";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");

const tempDirs: string[] = [];
function tempDir(prefix = "dc-cleanup-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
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

const ARTICLE_TEXT = "A made-up article for cleanup tests, long enough to be kept as one corpus entry.";

function sources(): CloneConfig["sources"] {
  return {
    cc: { path: "", enabled: false },
    codex: { path: "", enabled: false },
    gemini: { path: "", enabled: false },
    memory: { path: "", enabled: false },
    articles: { path: "", enabled: false },
  };
}

function articlesConfig(workspace: string, articles: string): CloneConfig {
  const s = sources();
  s.articles = { path: articles, enabled: true };
  return { target: "Cleanup Fixture", mode: "self", workspace, sources: s };
}

function setup() {
  const workspace = tempDir();
  const articles = tempDir();
  writeFileSync(join(articles, "a.md"), ARTICLE_TEXT);
  return { workspace, articles, config: articlesConfig(workspace, articles) };
}

function rawLine(text: string, source = "articles"): string {
  return JSON.stringify({ text, role: "user", timestamp: "", sessionId: "", source, file: "a.md" });
}

function cli(cwd: string, args: string[]) {
  const result = Bun.spawnSync([process.execPath, CLI, ...args], {
    cwd,
    env: { PATH: process.env.PATH ?? "", HOME: cwd },
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

function staleFiles(workspace: string): string[] {
  const root = join(workspace, STALE_DIR);
  if (!existsSync(root)) return [];
  const out: string[] = [];
  for (const run of readdirSync(root)) {
    for (const area of readdirSync(join(root, run))) {
      for (const name of readdirSync(join(root, run, area))) out.push(`${area}/${name}`);
    }
  }
  return out.sort();
}

describe("raw/ cleanup follows the ingest manifest", () => {
  test("ingest writes a manifest of the raw files it wrote", () => {
    const { workspace, config } = setup();
    quietly(() => ingest(config));
    const manifest = JSON.parse(readFileSync(join(workspace, INGEST_MANIFEST), "utf-8"));
    expect(Object.keys(manifest.files)).toEqual(["articles.jsonl"]);
    expect(manifest.files["articles.jsonl"].source).toBe("articles");
  });

  test("a user's own raw/cc.jsonl with no manifest survives reruns", () => {
    const { workspace, config } = setup();
    mkdirSync(join(workspace, "raw"));
    writeFileSync(join(workspace, "raw", "cc.jsonl"), rawLine("My own hand-written line, not from the tool.", "cc") + "\n");
    quietly(() => ingest(config));
    quietly(() => ingest(config));
    expect(readFileSync(join(workspace, "raw", "cc.jsonl"), "utf-8")).toContain("hand-written");
    expect(staleFiles(workspace)).toEqual([]);
  });

  test("an enabled source that now gives nothing does not move a raw file ingest did not write", () => {
    const { workspace, config } = setup();
    mkdirSync(join(workspace, "raw"));
    writeFileSync(join(workspace, "raw", "articles.jsonl"), rawLine("Put there by hand before any ingest ran.") + "\n");
    rmSync(join(config.sources.articles.path, "a.md"));
    const summary = quietly(() => ingest(config));
    expect(summary.staleRawMoved).toEqual([]);
    expect(readFileSync(join(workspace, "raw", "articles.jsonl"), "utf-8")).toContain("by hand");
  });

  test("a raw file ingest did not write is moved aside, not overwritten", () => {
    const { workspace, config } = setup();
    mkdirSync(join(workspace, "raw"));
    writeFileSync(join(workspace, "raw", "articles.jsonl"), rawLine("Put there by hand before any ingest ran.") + "\n");
    const summary = quietly(() => ingest(config));
    expect(summary.staleRawMoved).toEqual(["articles.jsonl"]);
    expect(readFileSync(join(summary.staleDir!, "raw", "articles.jsonl"), "utf-8")).toContain("by hand");
    expect(readFileSync(join(workspace, "raw", "articles.jsonl"), "utf-8")).toContain("made-up article");
    // Written by ingest now, so a second run overwrites it in place.
    const second = quietly(() => ingest(config));
    expect(second.staleRawMoved).toEqual([]);
  });
});

describe("refined/ cleanup follows the refine manifest", () => {
  function refinedSetup() {
    const workspace = tempDir();
    mkdirSync(join(workspace, "raw"));
    mkdirSync(join(workspace, "refined"));
    writeFileSync(join(workspace, "raw", "articles.jsonl"), rawLine(ARTICLE_TEXT) + "\n");
    return workspace;
  }

  test("a refined/codex-user.md refine never wrote survives reruns", () => {
    const workspace = refinedSetup();
    writeFileSync(join(workspace, "refined", "codex-user.md"), "my own notes");
    const first = quietly(() => refine(workspace));
    const second = quietly(() => refine(workspace));
    expect(readFileSync(join(workspace, "refined", "codex-user.md"), "utf-8")).toBe("my own notes");
    expect(first.unknownFiles).toEqual(["codex-user.md"]);
    expect(second.unknownFiles).toEqual(["codex-user.md"]);
    expect(second.staleMoved).toEqual([]);
  });

  test("a refined file refine did not write is moved aside, not overwritten", () => {
    const workspace = refinedSetup();
    writeFileSync(join(workspace, "refined", "articles-user.md"), "my own version");
    const result = quietly(() => refine(workspace));
    expect(result.staleMoved).toEqual(["articles-user.md"]);
    expect(readFileSync(join(result.staleDir!, "refined", "articles-user.md"), "utf-8")).toBe("my own version");
    expect(readFileSync(join(workspace, "refined", "articles-user.md"), "utf-8")).toContain("made-up article");
  });

  test("the manifest lists only what this run wrote", () => {
    const workspace = refinedSetup();
    quietly(() => refine(workspace));
    const manifest = JSON.parse(readFileSync(join(workspace, REFINE_MANIFEST), "utf-8"));
    expect(manifest.files).toEqual(["articles-user.md", "articles.jsonl"]);
  });

  test("files moved in one run share one .stale/<timestamp> directory", () => {
    const workspace = refinedSetup();
    quietly(() => refine(workspace));
    writeFileSync(join(workspace, "raw", "articles.jsonl"), rawLine("short") + "\n");
    const second = quietly(() => refine(workspace));
    expect(second.staleMoved).toEqual(["articles-user.md", "articles.jsonl"]);
    expect(readdirSync(join(workspace, STALE_DIR))).toHaveLength(1);
    expect(staleFiles(workspace)).toEqual(["refined/articles-user.md", "refined/articles.jsonl"]);
  });
});

describe("a file that cannot be moved", () => {
  test("is named, left in place, and the command exits non-zero without a stack trace", () => {
    const workspace = tempDir();
    const articles = tempDir();
    writeFileSync(join(articles, "a.md"), ARTICLE_TEXT);
    const cwd = tempDir();
    writeFileSync(join(cwd, "config.json"), JSON.stringify(articlesConfig(workspace, articles)));
    const run = (args: string[]) => cli(cwd, args);
    expect(run(["ingest"]).code).toBe(0);
    rmSync(join(articles, "a.md"));
    // A plain file where .stale/ should be: nothing can be moved into it.
    writeFileSync(join(workspace, STALE_DIR), "in the way");
    const second = run(["ingest"]);
    expect(second.code).toBe(1);
    expect(second.stderr).toContain("raw/articles.jsonl");
    expect(second.stderr).not.toContain("    at ");
    expect(existsSync(join(workspace, "raw", "articles.jsonl"))).toBe(true);
  });

  test("a refined file that could not be moved stays on the manifest, so the next run moves it", () => {
    const workspace = tempDir();
    mkdirSync(join(workspace, "raw"));
    writeFileSync(join(workspace, "raw", "articles.jsonl"), rawLine(ARTICLE_TEXT) + "\n");
    writeFileSync(join(workspace, "raw", "codex.jsonl"), rawLine("A made-up codex line, long enough to be kept.", "codex") + "\n");
    quietly(() => refine(workspace));
    expect(existsSync(join(workspace, "refined", "codex-user.md"))).toBe(true);

    // The codex corpus is gone, but nothing can be moved: a plain file sits where .stale/ should be.
    rmSync(join(workspace, "raw", "codex.jsonl"));
    writeFileSync(join(workspace, STALE_DIR), "in the way");
    const blocked = quietly(() => refine(workspace));
    expect(blocked.moveFailures.map((f) => f.file)).toEqual(["refined/codex-user.md", "refined/codex.jsonl"]);
    expect(existsSync(join(workspace, "refined", "codex-user.md"))).toBe(true);
    expect(JSON.parse(readFileSync(join(workspace, REFINE_MANIFEST), "utf-8")).files).toEqual([
      "articles-user.md",
      "articles.jsonl",
      "codex-user.md",
      "codex.jsonl",
    ]);

    // Once the obstacle is gone, the same files are moved as usual.
    rmSync(join(workspace, STALE_DIR));
    const retried = quietly(() => refine(workspace));
    expect(retried.moveFailures).toEqual([]);
    expect(retried.staleMoved).toEqual(["codex-user.md", "codex.jsonl"]);
    expect(retried.unknownFiles).toEqual([]);
    expect(readdirSync(join(workspace, "refined")).sort()).toEqual(["articles-user.md", "articles.jsonl"]);
    expect(JSON.parse(readFileSync(join(workspace, REFINE_MANIFEST), "utf-8")).files).toEqual(["articles-user.md", "articles.jsonl"]);
  });

  test("a listed name that is now a directory is left in place, not counted as a failure", () => {
    const workspace = tempDir();
    mkdirSync(join(workspace, "raw"));
    writeFileSync(join(workspace, "raw", "articles.jsonl"), rawLine(ARTICLE_TEXT) + "\n");
    quietly(() => refine(workspace));
    writeFileSync(join(workspace, REFINE_MANIFEST), JSON.stringify({ files: ["articles.jsonl", "articles-user.md", "codex-user.md"] }));
    mkdirSync(join(workspace, "refined", "codex-user.md"));
    const result = quietly(() => refine(workspace));
    expect(result.moveFailures).toEqual([]);
    expect(result.leftInPlace.map((f) => f.file)).toEqual(["refined/codex-user.md"]);
    expect(existsSync(join(workspace, "refined", "codex-user.md"))).toBe(true);
  });
});

describe(".stale/ is never read as corpus", () => {
  test("a directory scan skips .stale/", () => {
    const dir = tempDir();
    const line = JSON.stringify({
      type: "response_item",
      payload: { role: "user", content: [{ type: "input_text", text: "A made-up codex prompt that is long enough." }] },
      note: "padding ".repeat(30),
    });
    mkdirSync(join(dir, STALE_DIR, "2026-01-01T00-00-00-000Z"), { recursive: true });
    mkdirSync(join(dir, "sessions"));
    writeFileSync(join(dir, STALE_DIR, "2026-01-01T00-00-00-000Z", "old.jsonl"), line + "\n");
    writeFileSync(join(dir, "sessions", "new.jsonl"), line + "\n");
    const result = parseCodexDir(dir);
    expect(result.filesScanned).toBe(1);
    expect(result.entries.map((e) => e.file)).toEqual(["new.jsonl"]);
  });

  test("the Gemini scan skips .stale/ at any depth too", () => {
    const dir = tempDir();
    const session = JSON.stringify({
      sessionId: "fixture-gemini",
      startTime: "2026-01-01T00:00:00Z",
      messages: [{ type: "user", content: "A made-up Gemini prompt that is long enough to keep. " + "padding ".repeat(20) }],
    });
    mkdirSync(join(dir, STALE_DIR, "2026-01-01T00-00-00-000Z", "chats"), { recursive: true });
    mkdirSync(join(dir, "project", STALE_DIR), { recursive: true });
    mkdirSync(join(dir, "project", "chats"), { recursive: true });
    writeFileSync(join(dir, STALE_DIR, "2026-01-01T00-00-00-000Z", "chats", "session-old.json"), session);
    writeFileSync(join(dir, "project", STALE_DIR, "session-older.json"), session);
    writeFileSync(join(dir, "project", "chats", "session-new.json"), session);
    const result = parseGeminiDir(dir);
    expect(result.filesScanned).toBe(1);
    expect(result.entries.map((e) => e.file)).toEqual(["session-new.json"]);
  });

  test("the scans that read one directory only (CC, memory, articles) do not look into .stale/ either", () => {
    const dir = tempDir();
    const stale = join(dir, STALE_DIR, "2026-01-01T00-00-00-000Z");
    mkdirSync(stale, { recursive: true });
    const ccLine = JSON.stringify({
      type: "user",
      sessionId: "fixture-session",
      timestamp: "2026-01-01T00:00:00Z",
      message: { content: "A made-up user message that was moved away earlier." },
      note: "padding ".repeat(80),
    });
    writeFileSync(join(stale, "old.jsonl"), ccLine + "\n");
    writeFileSync(join(stale, "old.md"), "# Old\n\n" + ARTICLE_TEXT);
    writeFileSync(join(stale, "old.txt"), ARTICLE_TEXT);
    for (const parse of [parseCCDir, parseMarkdownDir, parseArticlesDir]) {
      const result = parse(dir);
      expect(result.entries).toEqual([]);
      expect(result.filesScanned).toBe(0);
      expect(result.errors).toEqual([]);
    }
  });
});

describe("disabled and unread sources", () => {
  test("a disabled source has its raw file and refined output moved to .stale/", () => {
    const { workspace, config } = setup();
    quietly(() => ingest(config));
    quietly(() => refine(workspace));
    expect(existsSync(join(workspace, "refined", "articles-user.md"))).toBe(true);

    config.sources.articles.enabled = false;
    const summary = quietly(() => ingest(config));
    expect(summary.staleRawMoved).toEqual(["articles.jsonl"]);
    expect(summary.staleRefinedMoved).toEqual(["articles-user.md", "articles.jsonl"]);
    expect(staleFiles(workspace)).toEqual(["raw/articles.jsonl", "refined/articles-user.md", "refined/articles.jsonl"]);
    expect(readdirSync(join(workspace, "refined"))).toEqual([]);
    expect(JSON.parse(readFileSync(join(workspace, REFINE_MANIFEST), "utf-8")).files).toEqual([]);
    expect(JSON.parse(readFileSync(join(workspace, INGEST_MANIFEST), "utf-8")).files).toEqual({});
  });

  test("with --no-raw a disabled source moves nothing", () => {
    const { workspace, config } = setup();
    quietly(() => ingest(config));
    config.sources.articles.enabled = false;
    const summary = quietly(() => ingest(config, undefined, { writeRaw: false }));
    expect(summary.staleRawMoved).toEqual([]);
    expect(existsSync(join(workspace, "raw", "articles.jsonl"))).toBe(true);
  });

  test("a source whose directory is gone keeps its raw file and says how many entries it carries over", () => {
    const { workspace, articles, config } = setup();
    quietly(() => ingest(config));
    rmSync(articles, { recursive: true });
    const summary = quietly(() => ingest(config));
    expect(summary.staleRawMoved).toEqual([]);
    expect(summary.carriedOver).toEqual([
      { source: "articles", entries: 1, reason: `articles: directory not found: ${articles}` },
    ]);
    expect(existsSync(join(workspace, "raw", "articles.jsonl"))).toBe(true);
  });

  test("an enabled source with no path keeps its raw file the same way", () => {
    const { workspace, config } = setup();
    quietly(() => ingest(config));
    config.sources.articles.path = "";
    const summary = quietly(() => ingest(config));
    expect(summary.carriedOver.map((c) => c.source)).toEqual(["articles"]);
    expect(existsSync(join(workspace, "raw", "articles.jsonl"))).toBe(true);
  });

  test("one unreadable file plus one readable file with no entries keeps the raw file (same as all unreadable)", () => {
    const workspace = tempDir();
    const cc = tempDir();
    const config: CloneConfig = { target: "Cleanup Fixture", mode: "self", workspace, sources: { ...sources(), cc: { path: cc, enabled: true } } };
    const userLine = JSON.stringify({
      type: "user",
      sessionId: "fixture-session",
      timestamp: "2026-01-01T00:00:00Z",
      message: { content: "A made-up user message for the cleanup tests." },
      note: "padding ".repeat(80),
    });
    writeFileSync(join(cc, "first.jsonl"), userLine + "\n");
    quietly(() => ingest(config));
    expect(existsSync(join(workspace, "raw", "cc.jsonl"))).toBe(true);

    rmSync(join(cc, "first.jsonl"));
    // Cannot be read: a directory with a transcript name.
    mkdirSync(join(cc, "broken.jsonl"));
    // Readable, but holds nothing to keep.
    writeFileSync(join(cc, "summary.jsonl"), JSON.stringify({ type: "summary", note: "padding ".repeat(80) }) + "\n");
    const summary = quietly(() => ingest(config));
    expect(summary.sources.cc.files).toBe(1);
    expect(summary.sources.cc.entries).toBe(0);
    expect(summary.staleRawMoved).toEqual([]);
    expect(summary.carriedOver.map((c) => [c.source, c.entries])).toEqual([["cc", 1]]);
    expect(existsSync(join(workspace, "raw", "cc.jsonl"))).toBe(true);
  });

  describe("a source read only in part", () => {
    function ccLine(sessionId: string, text: string): string {
      return JSON.stringify({
        type: "user",
        sessionId,
        timestamp: "2026-01-01T00:00:00Z",
        message: { content: text },
        note: "padding ".repeat(80),
      });
    }

    /** Two transcripts ingested, then b.jsonl turned into something that cannot be read. */
    function partlyUnreadable() {
      const workspace = tempDir();
      const cc = tempDir();
      const config: CloneConfig = { target: "Cleanup Fixture", mode: "self", workspace, sources: { ...sources(), cc: { path: cc, enabled: true } } };
      writeFileSync(join(cc, "a.jsonl"), ccLine("session-a", "A made-up message from transcript a for the cleanup tests.") + "\n");
      writeFileSync(join(cc, "b.jsonl"), ccLine("session-b", "A made-up message from transcript b for the cleanup tests.") + "\n");
      quietly(() => ingest(config));
      const before = readFileSync(join(workspace, "raw", "cc.jsonl"), "utf-8");
      rmSync(join(cc, "b.jsonl"));
      mkdirSync(join(cc, "b.jsonl"));
      return { workspace, cc, config, before };
    }

    test("the earlier raw file, with the entries of the unread file, is kept whole in .stale/ before raw is rewritten", () => {
      const { workspace, config, before } = partlyUnreadable();
      expect(before).toContain("transcript a");
      expect(before).toContain("transcript b");

      const summary = quietly(() => ingest(config));
      const now = readFileSync(join(workspace, "raw", "cc.jsonl"), "utf-8");
      expect(now).toContain("transcript a");
      expect(now).not.toContain("transcript b");
      expect(summary.staleRawMoved).toEqual(["cc.jsonl"]);
      expect(readFileSync(join(summary.staleDir!, "raw", "cc.jsonl"), "utf-8")).toBe(before);
      expect(summary.partialReads).toEqual([
        { source: "cc", unreadFiles: 1, earlierRaw: join(summary.staleDir!, "raw", "cc.jsonl") },
      ]);
      expect(summary.carriedOver).toEqual([]);
    });

    test("while the file stays unreadable, later runs have nothing more to keep and move nothing", () => {
      const { workspace, config } = partlyUnreadable();
      quietly(() => ingest(config));
      const again = quietly(() => ingest(config));
      expect(again.staleRawMoved).toEqual([]);
      expect(again.staleDir).toBeNull();
      expect(again.partialReads).toEqual([{ source: "cc", unreadFiles: 1, earlierRaw: null }]);
      expect(staleFiles(workspace)).toEqual(["raw/cc.jsonl"]);
    });

    test("a source read in full reports no partial read and moves nothing", () => {
      const { workspace, articles, config } = setup();
      quietly(() => ingest(config));
      writeFileSync(join(articles, "b.md"), ARTICLE_TEXT + " A second one.");
      const summary = quietly(() => ingest(config));
      expect(summary.partialReads).toEqual([]);
      expect(existsSync(join(workspace, STALE_DIR))).toBe(false);
    });

    test("the ingest command says how many files were not read and where the earlier records are", () => {
      const { workspace, cc } = partlyUnreadable();
      const cwd = tempDir();
      writeFileSync(join(cwd, "config.json"), JSON.stringify({ workspace, sources: { ...sources(), cc: { path: cc, enabled: true } } }));
      const run = cli(cwd, ["ingest"]);
      expect(run.code).toBe(0);
      expect(run.stdout).toMatch(/Partly read: cc \(1 file\(s\) could not be read\); the earlier raw\/cc\.jsonl is kept at .*\.stale.*raw\/cc\.jsonl/);
    });
  });

  test("a disabled source whose raw file the user wrote keeps it, and the refined output made from it, run after run", () => {
    const { workspace, config } = setup();
    mkdirSync(join(workspace, "raw"));
    writeFileSync(join(workspace, "raw", "cc.jsonl"), rawLine("My own hand-written cc line, long enough to keep.", "cc") + "\n");
    for (let run = 0; run < 2; run++) {
      quietly(() => ingest(config));
      quietly(() => refine(workspace));
    }
    expect(existsSync(join(workspace, "raw", "cc.jsonl"))).toBe(true);
    expect(existsSync(join(workspace, "refined", "cc-user.md"))).toBe(true);
    expect(existsSync(join(workspace, STALE_DIR))).toBe(false);
  });

  test("refine names raw files the last ingest did not update", () => {
    const { workspace, articles, config } = setup();
    quietly(() => ingest(config));
    expect(quietly(() => refine(workspace)).notUpdatedRaw).toEqual([]);
    rmSync(articles, { recursive: true });
    quietly(() => ingest(config));
    const result = quietly(() => refine(workspace));
    expect(result.notUpdatedRaw.map((r) => r.file)).toEqual(["articles.jsonl"]);
  });
});

describe("refine with no raw/", () => {
  test("exits non-zero and says refined/ is old, without touching it", () => {
    const workspace = tempDir();
    const cwd = tempDir();
    writeFileSync(join(cwd, "config.json"), JSON.stringify({ workspace, sources: sources() }));
    mkdirSync(join(workspace, "refined"));
    writeFileSync(join(workspace, "refined", "articles-user.md"), "from an earlier refine");
    const run = cli(cwd, ["refine"]);
    expect(run.code).toBe(1);
    expect(run.stderr).toContain("refined/ was not updated");
    expect(run.stdout).not.toContain("Done:");
    expect(readFileSync(join(workspace, "refined", "articles-user.md"), "utf-8")).toBe("from an earlier refine");
  });

  test("creates nothing when there is no refined/ either", () => {
    const workspace = tempDir();
    const result = quietly(() => refine(workspace));
    expect(result.rawMissing).toBe(true);
    expect(readdirSync(workspace)).toEqual([]);
  });
});

// Behaviour that is on purpose. These keep a later change from undoing it.
describe("intentional behaviour guards", () => {
  function ccConfig(workspace: string, cc: string): CloneConfig {
    return { target: "Guard Fixture", mode: "self", workspace, sources: { ...sources(), cc: { path: cc, enabled: true } } };
  }
  const CC_LINE = JSON.stringify({
    type: "user",
    sessionId: "fixture-session",
    timestamp: "2026-01-01T00:00:00Z",
    message: { content: "A made-up user message for the guard tests." },
    note: "padding ".repeat(80),
  });

  test("when every file of a source is unreadable, the old raw file is kept", () => {
    const workspace = tempDir();
    const cc = tempDir();
    writeFileSync(join(cc, "only.jsonl"), CC_LINE + "\n");
    quietly(() => ingest(ccConfig(workspace, cc)));
    const before = readFileSync(join(workspace, "raw", "cc.jsonl"), "utf-8");

    rmSync(join(cc, "only.jsonl"));
    mkdirSync(join(cc, "only.jsonl"));
    const summary = quietly(() => ingest(ccConfig(workspace, cc)));
    expect(summary.sources.cc.files).toBe(0);
    expect(summary.sources.cc.errors).toHaveLength(1);
    expect(summary.staleRawMoved).toEqual([]);
    expect(summary.carriedOver.map((c) => c.source)).toEqual(["cc"]);
    expect(readFileSync(join(workspace, "raw", "cc.jsonl"), "utf-8")).toBe(before);
  });

  test("refine with raw/ missing does not move or change anything in refined/", () => {
    const workspace = tempDir();
    mkdirSync(join(workspace, "raw"));
    writeFileSync(join(workspace, "raw", "articles.jsonl"), rawLine(ARTICLE_TEXT) + "\n");
    quietly(() => refine(workspace));
    const names = readdirSync(join(workspace, "refined")).sort();
    const manifest = readFileSync(join(workspace, REFINE_MANIFEST), "utf-8");
    expect(names).toEqual(["articles-user.md", "articles.jsonl"]);

    rmSync(join(workspace, "raw"), { recursive: true });
    const result = quietly(() => refine(workspace));
    expect(result.rawMissing).toBe(true);
    expect(result.staleMoved).toEqual([]);
    expect(readdirSync(join(workspace, "refined")).sort()).toEqual(names);
    expect(readFileSync(join(workspace, REFINE_MANIFEST), "utf-8")).toBe(manifest);
    expect(existsSync(join(workspace, STALE_DIR))).toBe(false);
  });

  test("cleanup only moves regular files: a listed name that is a symlink is left, and so is what it points to", () => {
    const workspace = tempDir();
    const outside = join(tempDir(), "outside.md");
    writeFileSync(outside, "a file outside the workspace");
    mkdirSync(join(workspace, "raw"));
    writeFileSync(join(workspace, "raw", "articles.jsonl"), rawLine(ARTICLE_TEXT) + "\n");
    quietly(() => refine(workspace));
    writeFileSync(join(workspace, REFINE_MANIFEST), JSON.stringify({ files: ["articles.jsonl", "articles-user.md", "gemini-user.md"] }));
    symlinkSync(outside, join(workspace, "refined", "gemini-user.md"));

    const result = quietly(() => refine(workspace));
    expect(result.moveFailures).toEqual([]);
    expect(result.leftInPlace.map((f) => f.file)).toEqual(["refined/gemini-user.md"]);
    expect(lstatSync(join(workspace, "refined", "gemini-user.md")).isSymbolicLink()).toBe(true);
    expect(readFileSync(outside, "utf-8")).toBe("a file outside the workspace");
    expect(existsSync(join(workspace, STALE_DIR))).toBe(false);
  });

  test("the same check applies in raw/", () => {
    const { workspace, articles, config } = setup();
    quietly(() => ingest(config));
    const outside = join(tempDir(), "outside.jsonl");
    writeFileSync(outside, rawLine("A made-up line that lives outside the workspace.") + "\n");
    rmSync(join(workspace, "raw", "articles.jsonl"));
    symlinkSync(outside, join(workspace, "raw", "articles.jsonl"));
    rmSync(join(articles, "a.md"));

    const summary = quietly(() => ingest(config));
    expect(summary.staleRawMoved).toEqual([]);
    expect(summary.leftInPlace.map((f) => f.file)).toEqual(["raw/articles.jsonl"]);
    expect(readFileSync(outside, "utf-8")).toContain("outside the workspace");
  });
});
