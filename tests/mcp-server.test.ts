/**
 * Tests for src/mcp-server.ts. The tool handlers are called directly with a
 * temporary workspace and synthetic corpus; no server is started and no
 * network is used. Child processes run with a temporary cwd and HOME, so no
 * real user config or transcript directory is read.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CloneConfig } from "../src/config.js";
import {
  createServer,
  ingestTool,
  lazyConfig,
  readCorpusTool,
  readinessTool,
  refineTool,
  statsTool,
} from "../src/mcp-server.js";

const MCP_SERVER = join(import.meta.dir, "..", "src", "mcp-server.ts");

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
