/**
 * Tests for src/mcp-server.ts. The tool handlers are called directly with a
 * temporary workspace and synthetic corpus; no server is started and no
 * network is used. Child processes run with a temporary cwd and HOME, so no
 * real user config or transcript directory is read.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type CloneConfig } from "../src/config.js";
import {
  createServer,
  ingestTool,
  lazyConfig,
  readCorpusTool,
  readinessTool,
  refineTool,
  statsTool,
  toolHandlers,
} from "../src/mcp-server.js";

const MCP_SERVER = join(import.meta.dir, "..", "src", "mcp-server.ts");
const CLI = join(import.meta.dir, "..", "src", "cli.ts");

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dc-mcp-"));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function disabledSources(): CloneConfig["sources"] {
  return {
    cc: { path: "", enabled: false },
    codex: { path: "", enabled: false },
    gemini: { path: "", enabled: false },
    memory: { path: "", enabled: false },
    articles: { path: "", enabled: false },
  };
}

const ARTICLE = [
  "# 一篇合成的测试文章",
  "",
  "这是一段专门为 MCP 测试编写的文字，长度足够被当作一篇文章收进语料。",
  "It also has an English sentence so the corpus is long enough to keep.",
].join("\n");

/** A workspace plus an articles directory holding one synthetic article. */
function articlesSetup(): { root: string; config: CloneConfig; articles: string } {
  const root = tempDir();
  const articles = join(root, "articles");
  mkdirSync(articles);
  writeFileSync(join(articles, "post.md"), ARTICLE, "utf-8");
  const config: CloneConfig = {
    target: "",
    mode: "self",
    workspace: join(root, "ws"),
    sources: { ...disabledSources(), articles: { path: articles, enabled: true } },
  };
  return { root, config, articles };
}

function textOf(result: { content: Array<{ text: string }> }): string {
  return result.content.map((c) => c.text).join("\n");
}

/** Run a short script with bun in `cwd`, a fresh HOME and no stdin. */
function runBun(cwd: string, args: string[]) {
  const home = join(cwd, "..", "home");
  mkdirSync(home, { recursive: true });
  const result = Bun.spawnSync([process.execPath, ...args], {
    cwd,
    env: { PATH: process.env.PATH ?? "", HOME: home },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 20_000,
  });
  return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

/**
 * Start the real server in `cwd` (fresh HOME) and send the requests one at a
 * time over stdin, each after the reply to the one before. Returns every line
 * the server wrote to stdout, and its stderr.
 */
async function serve(cwd: string, requests: Array<{ id: number; method: string; params?: unknown }>) {
  const home = join(cwd, "..", "home");
  mkdirSync(home, { recursive: true });
  const proc = Bun.spawn([process.execPath, MCP_SERVER], {
    cwd,
    env: { PATH: process.env.PATH ?? "", HOME: home },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  const lines: string[] = [];
  let pending = "";
  let seen = 0;
  /** Read until a line that parses as the reply with this id has arrived. */
  async function replyTo(id: number): Promise<void> {
    for (;;) {
      for (; seen < lines.length; seen++) {
        try {
          if (JSON.parse(lines[seen]).id === id) {
            seen++;
            return;
          }
        } catch { /* not JSON: kept in `lines` for the caller to judge */ }
      }
      const { value, done } = await reader.read();
      if (done) throw new Error(`server closed stdout before replying to request ${id}`);
      pending += decoder.decode(value, { stream: true });
      const parts = pending.split("\n");
      pending = parts.pop()!;
      lines.push(...parts);
    }
  }
  const send = (message: unknown) => {
    proc.stdin.write(JSON.stringify(message) + "\n");
    proc.stdin.flush();
  };
  const timer = setTimeout(() => proc.kill(), 20_000);
  try {
    for (const request of requests) {
      send({ jsonrpc: "2.0", ...request });
      await replyTo(request.id);
      if (request.method === "initialize") send({ jsonrpc: "2.0", method: "notifications/initialized" });
    }
    proc.stdin.end();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
    }
    lines.push(...pending.split("\n").filter((line) => line !== ""));
    const stderr = await new Response(proc.stderr).text();
    return { lines, stderr, code: await proc.exited };
  } finally {
    clearTimeout(timer);
    proc.kill();
  }
}

describe("mcp-server over stdio", () => {
  test("stdout holds only JSON-RPC messages while ingest, refine and readiness run; every tool is listed", async () => {
    const { root, config } = articlesSetup();
    const cwd = join(root, "cwd");
    mkdirSync(cwd);
    writeFileSync(join(cwd, "config.json"), JSON.stringify(config), "utf-8");

    const call = (id: number, name: string, args: Record<string, unknown> = {}) =>
      ({ id, method: "tools/call", params: { name, arguments: args } });
    const run = await serve(cwd, [
      { id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "0" } } },
      { id: 2, method: "tools/list" },
      call(3, "clone_ingest", { source: "articles" }),
      call(4, "clone_refine"),
      call(5, "clone_corpus_readiness"),
    ]);

    // Every stdout line is a JSON-RPC message: no progress text in between.
    const replies = run.lines.map((line) => {
      let message: any;
      expect(() => { message = JSON.parse(line); }, `not JSON on stdout: ${line}`).not.toThrow();
      expect(message.jsonrpc).toBe("2.0");
      return message;
    });
    expect(replies.map((reply) => reply.id)).toEqual([1, 2, 3, 4, 5]);
    expect(run.code).toBe(0);

    expect(replies[1].result.tools.map((tool: { name: string }) => tool.name).sort()).toEqual([
      "clone_corpus_readiness",
      "clone_ingest",
      "clone_quality",
      "clone_read_corpus",
      "clone_refine",
      "clone_stats",
    ]);

    // The tools did run, with the schema defaults filled in by the server.
    const textOfReply = (reply: any) => reply.result.content.map((c: { text: string }) => c.text).join("\n");
    expect(replies[2].result.isError).toBeUndefined();
    expect(textOfReply(replies[2])).toContain("Ingest complete: 1 files, 1 entries");
    expect(textOfReply(replies[3])).toContain("Refine complete: 1 → 1 entries");
    expect(textOfReply(replies[4])).toContain("Volume: 1 entries");

    // The progress lines went to stderr instead.
    expect(run.stderr).toContain("articles: 1 files, 1 entries");
    expect(run.stderr).toContain("Raw entries: 1");
  });
});

describe("mcp-server module", () => {
  test("importing it reads no config, starts no server and prints nothing", () => {
    const root = tempDir();
    const cwd = join(root, "cwd");
    mkdirSync(cwd);
    // A config.json that would fail if anything read it.
    writeFileSync(join(cwd, "config.json"), "{ not json", "utf-8");
    const run = runBun(cwd, ["-e", `const m = await import(${JSON.stringify(MCP_SERVER)}); console.error("exports:" + Object.keys(m).sort().join(","));`]);
    expect(run.code).toBe(0);
    expect(run.stdout).toBe("");
    // Only the line the script itself wrote: no stack trace, no config error.
    expect(run.stderr.trim().split("\n")).toEqual([
      expect.stringMatching(/^exports:.*createServer.*ingestTool.*main.*refineTool/),
    ]);
  });

  test("createServer reads no config until a tool is called", () => {
    let reads = 0;
    createServer(() => {
      reads++;
      throw new Error("config should not be read");
    });
    expect(reads).toBe(0);
  });

  test("lazyConfig reads once and keeps it; a failed read is tried again", () => {
    let calls = 0;
    const config: CloneConfig = { target: "", mode: "self", workspace: "ws", sources: disabledSources() };
    const getConfig = lazyConfig(() => {
      calls++;
      if (calls === 1) throw new Error("first read fails");
      return config;
    });
    expect(() => getConfig()).toThrow("first read fails");
    expect(getConfig()).toBe(config);
    expect(getConfig()).toBe(config);
    expect(calls).toBe(2);
  });
});

describe("mcp-server tool handlers", () => {
  test("ingest, refine, readiness, stats and read_corpus work on a synthetic workspace", () => {
    const { config } = articlesSetup();

    const ingested = textOf(ingestTool(config, { source: "articles", no_raw: false }));
    expect(ingested).toContain("Ingest complete: 1 files, 1 entries");
    expect(ingested).toContain("  articles: 1 files, 1 entries");

    const refined = textOf(refineTool(config, { skip_sanitize: false }));
    expect(refined).toContain("Refine complete: 1 → 1 entries");

    expect(textOf(readinessTool(config))).toContain("Volume: 1 entries");
    expect(textOf(statsTool(config))).toContain("Raw: 1 files, 1 entries");

    const read = textOf(readCorpusTool(config, { role: "user", offset: 0, limit: 5 }));
    expect(read).toContain("Showing 1 of 1 entries");
    expect(read).toContain("[articles/user]");
  });

  test("no_raw writes nothing and says so", () => {
    const { config } = articlesSetup();
    const ingested = textOf(ingestTool(config, { source: "articles", no_raw: true }));
    expect(ingested).toContain("Raw artifacts: not written (no_raw=true)");
  });
});

describe("mcp-server: config.json that cannot be used", () => {
  const BROKEN: Array<[string, string, string]> = [
    ["not JSON", "{ not json", "not valid JSON"],
    ["top level not an object", "[1, 2]", "the top level must be a JSON object"],
    ["sources not an object", JSON.stringify({ sources: "cc" }), '"sources" must be an object'],
  ];

  for (const [name, content, reason] of BROKEN) {
    test(`at startup (${name}): one stderr line like the CLI, non-zero exit, no stack`, () => {
      const root = tempDir();
      const cwd = join(root, "cwd");
      mkdirSync(cwd);
      writeFileSync(join(cwd, "config.json"), content, "utf-8");

      const server = runBun(cwd, [MCP_SERVER]);
      expect(server.code).toBe(1);
      expect(server.stdout).toBe("");
      const lines = server.stderr.trimEnd().split("\n");
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(join(cwd, "config.json"));
      expect(lines[0]).toContain(reason);
      expect(server.stderr).not.toMatch(/\bat \S+:\d+|ConfigError:/);

      // Word for word what the CLI says for the same file.
      const cli = runBun(cwd, [CLI, "stats"]);
      expect(cli.code).toBe(1);
      expect(server.stderr).toBe(cli.stderr);

      // Nothing fell back to the default workspace.
      expect(existsSync(join(cwd, "clone-workspace"))).toBe(false);
    });
  }

  test("during a request: every tool returns an MCP error naming the file and reason; the next call reads again", () => {
    const root = tempDir();
    const path = join(root, "config.json");
    writeFileSync(path, "{ not json", "utf-8");
    const handlers = toolHandlers(lazyConfig(() => loadConfig(path)));

    const results = [
      handlers.clone_ingest({ source: "all", no_raw: false }),
      handlers.clone_refine({ skip_sanitize: false }),
      handlers.clone_corpus_readiness(),
      handlers.clone_quality(),
      handlers.clone_stats(),
      handlers.clone_read_corpus({ role: "user", offset: 0, limit: 5 }),
    ];
    for (const result of results) {
      expect(result.isError).toBe(true);
      const message = textOf(result);
      expect(message).toContain(path);
      expect(message).toContain("not valid JSON");
      expect(message).not.toMatch(/\bat \S+:\d+/);
    }

    // Fixing the file is picked up without restarting the server.
    const { config } = articlesSetup();
    writeFileSync(path, JSON.stringify(config), "utf-8");
    const ok = handlers.clone_stats();
    expect(ok.isError).toBeUndefined();
    expect(textOf(ok)).toContain("Raw: not yet ingested");
  });

  test("errors other than a bad config are not swallowed", () => {
    const handlers = toolHandlers(() => {
      throw new Error("something else");
    });
    expect(() => handlers.clone_stats()).toThrow("something else");
  });
});

describe("mcp-server: ingest and refine notes carried into the tool result", () => {
  /** No absolute path into the test's temp root may appear in a tool result. */
  function expectNoAbsolutePaths(message: string, root: string) {
    expect(message).not.toContain(root);
    expect(message).not.toContain(tmpdir());
  }

  test("ingest: a source disabled after an earlier run is moved to .stale/ and the result says where", () => {
    const { root, config } = articlesSetup();
    ingestTool(config, { source: "articles", no_raw: false });
    refineTool(config, { skip_sanitize: false });

    config.sources.articles.enabled = false;
    const result = ingestTool(config, { source: "articles", no_raw: false });
    const message = textOf(result);
    expect(result.isError).toBeUndefined();
    expect(message).toMatch(
      /^Moved 3 old file\(s\) to \.stale\/[^ ]+ \(move them back to undo\): raw\/articles\.jsonl, refined\/articles-user\.md, refined\/articles\.jsonl$/m,
    );
    expectNoAbsolutePaths(message, root);
  });

  test("ingest: a source that could not be read keeps its earlier entries, in the CLI's words", () => {
    const { root, config } = articlesSetup();
    ingestTool(config, { source: "articles", no_raw: false });

    config.sources.articles.path = join(root, "gone");
    const message = textOf(ingestTool(config, { source: "articles", no_raw: false }));
    expect(message).toContain("Not read this run: articles (articles: directory not found: ");
    expect(message).toContain("); kept the 1 entries from an earlier ingest");
  });

  test("ingest: a source directory under the home directory is written with ~/, not the full path", () => {
    const { config } = articlesSetup();
    ingestTool(config, { source: "articles", no_raw: false });

    // Never created: only its name is used.
    const missing = `dc-mcp-test-missing-${process.pid}-${Date.now()}`;
    config.sources.articles.path = `~/${missing}`;
    const message = textOf(ingestTool(config, { source: "articles", no_raw: false }));
    expect(message).toContain(`Not read this run: articles (articles: directory not found: ~/${missing}); kept the 1 entries from an earlier ingest`);
    expect(message).not.toContain(homedir());
  });

  test("a handler that throws becomes an error result with workspace-relative paths", () => {
    const { root, config } = articlesSetup();
    ingestTool(config, { source: "articles", no_raw: false });
    // refine cannot create refined/, and stats cannot list it: a regular file has its name.
    writeFileSync(join(config.workspace, "refined"), "in the way", "utf-8");
    const handlers = toolHandlers(() => config);

    const refined = handlers.clone_refine({ skip_sanitize: false });
    expect(refined.isError).toBe(true);
    expect(textOf(refined)).toMatch(/^EEXIST: .*'refined'$/);
    expectNoAbsolutePaths(textOf(refined), root);

    const stats = handlers.clone_stats();
    expect(stats.isError).toBe(true);
    expect(textOf(stats)).toMatch(/^ENOTDIR: .*'refined'$/);
    expectNoAbsolutePaths(textOf(stats), root);

    // The server is still usable afterwards.
    rmSync(join(config.workspace, "refined"));
    expect(handlers.clone_stats().isError).toBeUndefined();
  });

  test("ingest: a partly read source names where the earlier raw file was kept, relative to the workspace", () => {
    const { root, config, articles } = articlesSetup();
    writeFileSync(join(articles, "second.md"), ARTICLE.replace("一篇", "第二篇"), "utf-8");
    ingestTool(config, { source: "articles", no_raw: false });

    // The second article can no longer be read: a directory now has its name.
    rmSync(join(articles, "second.md"));
    mkdirSync(join(articles, "second.md"));
    const message = textOf(ingestTool(config, { source: "articles", no_raw: false }));
    expect(message).toMatch(
      /^Partly read: articles \(1 file\(s\) could not be read\); the earlier raw\/articles\.jsonl is kept at \.stale\/[^ ]+\/raw\/articles\.jsonl$/m,
    );
    expectNoAbsolutePaths(message, root);
  });

  test("ingest: skipped malformed lines are reported per source", () => {
    const root = tempDir();
    const sessions = join(root, "codex");
    mkdirSync(sessions);
    const said = (msg: string) => JSON.stringify({ type: "event_msg", timestamp: "2026-01-01T00:00:00Z", payload: { type: "user_message", message: msg } });
    writeFileSync(join(sessions, "rollout.jsonl"), [
      JSON.stringify({ type: "session_meta", payload: { id: "fixture-session" } }),
      said("A synthetic message long enough to keep in the corpus."),
      "{ this line is not json",
      said("Another synthetic message, also long enough to keep."),
    ].join("\n") + "\n", "utf-8");
    const config: CloneConfig = {
      target: "",
      mode: "self",
      workspace: join(root, "ws"),
      sources: { ...disabledSources(), codex: { path: sessions, enabled: true } },
    };
    const message = textOf(ingestTool(config, { source: "codex", no_raw: false }));
    expect(message).toContain("  codex: 1 files, 2 entries (1 errors)\n  codex: skipped 1 malformed line(s)");
  });

  test("ingest: a file that could not be moved is listed and the result is an error, like the CLI's exit code", () => {
    const { root, config } = articlesSetup();
    ingestTool(config, { source: "articles", no_raw: false });
    // .stale cannot be created: a regular file has its name.
    writeFileSync(join(config.workspace, ".stale"), "in the way", "utf-8");

    config.sources.articles.enabled = false;
    const result = ingestTool(config, { source: "articles", no_raw: false });
    const message = textOf(result);
    expect(result.isError).toBe(true);
    expect(message).toContain("Could not move 1 file(s); they are still in place:\n  raw/articles.jsonl: ");
    expectNoAbsolutePaths(message, root);
  });

  test("refine: skipped raw lines and moved refined files are reported", () => {
    const { root, config } = articlesSetup();
    ingestTool(config, { source: "articles", no_raw: false });
    refineTool(config, { skip_sanitize: false });

    // Raw now holds only a codex entry, a line that is not JSON and one with no plain source.
    const rawDir = join(config.workspace, "raw");
    rmSync(join(rawDir, "articles.jsonl"));
    writeFileSync(join(rawDir, "codex.jsonl"), [
      JSON.stringify({ text: "A synthetic codex line long enough to keep.", role: "user", source: "codex", file: "a" }),
      "{ not json",
      JSON.stringify({ text: "A line whose source is not a plain name.", role: "user", source: "../x", file: "b" }),
    ].join("\n") + "\n", "utf-8");
    // A listed refined file replaced by a directory is left in place.
    rmSync(join(config.workspace, "refined", "articles-user.md"));
    mkdirSync(join(config.workspace, "refined", "articles-user.md"));

    const result = refineTool(config, { skip_sanitize: false });
    const message = textOf(result);
    expect(result.isError).toBeUndefined();
    expect(message).toContain("Skipped 1 raw line(s) that were not JSON or had no text");
    expect(message).toContain('Skipped 1 raw line(s) whose "source" is missing or not a plain name (letters, digits, - and _ only)');
    expect(message).toMatch(/^Moved 1 old file\(s\) to \.stale\/[^ ]+ \(move them back to undo\): refined\/articles\.jsonl$/m);
    expect(message).toContain("Left in place (not regular files): refined/articles-user.md");
    expectNoAbsolutePaths(message, root);
  });

  test("ingest: a partly read source with no earlier raw file says raw/ holds only what was read", () => {
    const { root, config, articles } = articlesSetup();
    // Unreadable from the first run on: a directory has an article's name.
    mkdirSync(join(articles, "second.md"));
    const result = ingestTool(config, { source: "articles", no_raw: false });
    const message = textOf(result);
    expect(result.isError).toBeUndefined();
    expect(message).toContain(
      "\nPartly read: articles (1 file(s) could not be read); raw/articles.jsonl holds only what was read\n",
    );
    expect(message).not.toContain(".stale");
    expectNoAbsolutePaths(message, root);
  });

  test("refine: a file that could not be moved is listed and the result is an error, like the CLI's exit code", () => {
    const { root, config } = articlesSetup();
    ingestTool(config, { source: "articles", no_raw: false });
    refineTool(config, { skip_sanitize: false });

    // Raw now holds only codex, so the refined articles files are old output to move away.
    const rawDir = join(config.workspace, "raw");
    rmSync(join(rawDir, "articles.jsonl"));
    writeFileSync(join(rawDir, "codex.jsonl"), JSON.stringify({
      text: "A synthetic codex line long enough to keep.", role: "user", source: "codex", file: "a",
    }) + "\n", "utf-8");
    // .stale cannot be created: a regular file has its name.
    writeFileSync(join(config.workspace, ".stale"), "in the way", "utf-8");

    const result = refineTool(config, { skip_sanitize: false });
    const message = textOf(result);
    expect(result.isError).toBe(true);
    expect(message).toContain("Refine complete: 1 → 1 entries");
    expect(message).toContain("Could not move 2 file(s); they are still in place:\n  refined/articles-user.md: ");
    expect(message).toContain("\n  refined/articles.jsonl: ");
    expect(existsSync(join(config.workspace, "refined", "articles.jsonl"))).toBe(true);
    expectNoAbsolutePaths(message, root);
  });

  test("refine: a raw file the last ingest did not update is pointed out, in the CLI's words", () => {
    const { root, config } = articlesSetup();
    ingestTool(config, { source: "articles", no_raw: false });
    // A later ingest of another source only: raw/articles.jsonl is now from the run before.
    const sessions = join(root, "codex");
    mkdirSync(sessions);
    writeFileSync(join(sessions, "rollout.jsonl"), [
      JSON.stringify({ type: "session_meta", payload: { id: "fixture-session" } }),
      JSON.stringify({ type: "event_msg", timestamp: "2026-01-01T00:00:00Z", payload: { type: "user_message", message: "A synthetic message long enough to keep in the corpus." } }),
    ].join("\n") + "\n", "utf-8");
    config.sources.codex = { path: sessions, enabled: true };
    ingestTool(config, { source: "codex", no_raw: false });

    const manifest = JSON.parse(readFileSync(join(config.workspace, ".ingest-manifest.json"), "utf-8"));
    const result = refineTool(config, { skip_sanitize: false });
    const message = textOf(result);
    expect(result.isError).toBeUndefined();
    expect(message.split("\n")).toContain(
      `Note: raw/articles.jsonl was not updated by the last ingest (${manifest.lastRun}); it is from ${manifest.files["articles.jsonl"].updatedAt}.`,
    );
    expect(manifest.lastRun).toMatch(/^\d{4}-\d\d-\d\dT/);
    // The file the last ingest did write is not mentioned.
    expect(message).not.toContain("raw/codex.jsonl");
    expectNoAbsolutePaths(message, root);
  });

  test("a clean run adds no extra lines", () => {
    const { config } = articlesSetup();
    expect(textOf(ingestTool(config, { source: "articles", no_raw: false }))).toBe([
      "Ingest complete: 1 files, 1 entries",
      "Sensitive values redacted before write: 0",
      "Sanitized pre-refinement output: raw",
      "",
      "By source:",
      "  articles: 1 files, 1 entries",
    ].join("\n"));
    expect(textOf(refineTool(config, { skip_sanitize: false }))).toBe([
      "Refine complete: 1 → 1 entries",
      "Duplicates removed: 0",
      "PII redacted: 0",
    ].join("\n"));
  });
});

describe("mcp-server: refine with no raw/", () => {
  test("refine returns an error saying refined/ was not updated; readiness carries the same warning", () => {
    const { config } = articlesSetup();
    ingestTool(config, { source: "articles", no_raw: false });
    refineTool(config, { skip_sanitize: false });
    rmSync(join(config.workspace, "raw"), { recursive: true });

    const refined = refineTool(config, { skip_sanitize: false });
    expect(refined.isError).toBe(true);
    expect(textOf(refined)).toBe([
      "Nothing refined: no raw/ in the workspace. Run ingest first.",
      "refined/ was not updated; it still holds the output of an earlier refine.",
    ].join("\n"));
    expect(textOf(refined)).not.toContain("Refine complete");

    const readiness = readinessTool(config);
    expect(readiness.isError).toBeUndefined();
    expect(textOf(readiness)).toContain("Volume: 1 entries");
    expect(textOf(readiness).split("\n").at(-1)).toBe(
      "refined/ was not updated; it still holds the output of an earlier refine.",
    );
  });

  test("with neither raw/ nor refined/, refine is still an error and readiness adds no warning", () => {
    const root = tempDir();
    const config: CloneConfig = { target: "", mode: "self", workspace: join(root, "ws"), sources: disabledSources() };

    const refined = refineTool(config, { skip_sanitize: false });
    expect(refined.isError).toBe(true);
    expect(textOf(refined)).toBe("Nothing refined: no raw/ in the workspace. Run ingest first.");
    expect(textOf(readinessTool(config))).not.toContain("refined/ was not updated");
  });

  test("readiness adds no warning when raw/ is there", () => {
    const { config } = articlesSetup();
    ingestTool(config, { source: "articles", no_raw: false });
    refineTool(config, { skip_sanitize: false });
    expect(textOf(readinessTool(config))).not.toContain("refined/ was not updated");
  });
});
