/**
 * Boundary tests for src/config.ts and src/cli.ts: missing config fields,
 * malformed config, workspace paths with spaces and Chinese, a workspace
 * inside the corpus directory, and a workspace that is an existing file.
 *
 * The CLI runs as a child process with a temporary cwd and HOME, so no real
 * user config or transcript directory is read. No network is used
 * (refresh, the only command that shells out, is not run).
 *
 * src/mcp-server.ts is not covered: it exports nothing and starts the server
 * on import.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, resolveSourcePath } from "../src/config.js";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dc-cli-"));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

interface Sandbox {
  root: string;
  cwd: string;
  home: string;
}

function sandbox(): Sandbox {
  const root = tempDir();
  const cwd = join(root, "cwd");
  const home = join(root, "home");
  mkdirSync(cwd);
  mkdirSync(home);
  return { root, cwd, home };
}

function clone(box: Sandbox, args: string[], env: Record<string, string> = {}) {
  const result = Bun.spawnSync([process.execPath, CLI, ...args], {
    cwd: box.cwd,
    env: { PATH: process.env.PATH ?? "", HOME: box.home, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

function writeConfig(box: Sandbox, config: unknown): string {
  const path = join(box.cwd, "config.json");
  writeFileSync(path, typeof config === "string" ? config : JSON.stringify(config), "utf-8");
  return path;
}

const ARTICLE = [
  "# 一篇合成的测试文章",
  "",
  "这是一段专门为边界测试编写的文字，长度足够被当作一篇文章收进语料。",
  "It also has an English sentence so the corpus is long enough to keep.",
].join("\n");

function disabledSources() {
  return {
    cc: { path: "", enabled: false },
    codex: { path: "", enabled: false },
    gemini: { path: "", enabled: false },
    memory: { path: "", enabled: false },
    articles: { path: "", enabled: false },
  };
}

// ---------------------------------------------------------------------------
// config.ts
// ---------------------------------------------------------------------------

describe("config", () => {
  test("a partial source entry replaces the whole default entry (shallow merge)", () => {
    const box = sandbox();
    const path = writeConfig(box, { sources: { codex: { enabled: false } } });
    const config = loadConfig(path);
    expect(config.sources.codex).toEqual({ enabled: false } as never);
    expect(config.sources.gemini).toEqual({ path: "~/.gemini/tmp", enabled: true });
  });

  test.failing("pinned: an enabled source with no path should be skipped, not throw", () => {
    const box = sandbox();
    const config = loadConfig(writeConfig(box, { sources: { codex: { enabled: true } } }));
    expect(resolveSourcePath(config, "codex")).toBeNull();
  });

  test("current behaviour (pinned): an enabled source with no path throws in expandHome", () => {
    const box = sandbox();
    const config = loadConfig(writeConfig(box, { sources: { codex: { enabled: true } } }));
    expect(() => resolveSourcePath(config, "codex")).toThrow(/evaluating 'p\.startsWith'/);
  });

  test("the same config makes `clone ingest` exit 1 with a TypeError", () => {
    const box = sandbox();
    writeConfig(box, { workspace: join(box.root, "ws"), sources: { ...disabledSources(), cc: { enabled: true } } });
    const run = clone(box, ["ingest"]);
    expect(run.code).toBe(1);
    expect(run.stderr).toContain("TypeError: undefined is not an object (evaluating 'p.startsWith')");
  });

  // Documented, not pinned: the source says skipping a malformed config is
  // intentional. Worth knowing: nothing is printed, and the default sources
  // (all enabled) are used instead of the ones the user wrote.
  test("a malformed config.json is ignored silently and defaults are used", () => {
    const box = sandbox();
    writeConfig(box, "{ not json");
    const run = clone(box, ["readiness"]);
    expect(run.code).toBe(0);
    expect(run.stdout + run.stderr).not.toMatch(/config/i);
    expect(existsSync(join(box.cwd, "clone-workspace", "corpus-readiness-report.md"))).toBe(true);
  });

  test("CLONE_WORKSPACE with ~/, spaces and Chinese is expanded under HOME", () => {
    const box = sandbox();
    const run = clone(box, ["readiness"], { CLONE_WORKSPACE: "~/我的 分身/work space" });
    expect(run.code).toBe(0);
    expect(existsSync(join(box.home, "我的 分身", "work space", "corpus-readiness-report.md"))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Full pipeline on paths with spaces and Chinese
// ---------------------------------------------------------------------------

describe("paths with spaces and Chinese", () => {
  test("ingest → refine → readiness all work under such paths", () => {
    const box = sandbox();
    const articles = join(box.root, "文章 目录");
    const workspace = join(box.root, "工作 区", "clone ws");
    mkdirSync(articles);
    writeFileSync(join(articles, "第一篇 文章.md"), ARTICLE);
    writeConfig(box, { workspace, sources: { ...disabledSources(), articles: { path: articles, enabled: true } } });

    for (const args of [["ingest", "--source", "articles"], ["refine"], ["readiness"]]) {
      const run = clone(box, args);
      expect({ args, code: run.code, stderr: run.stderr }).toEqual({ args, code: 0, stderr: "" });
    }
    expect(readdirSync(join(workspace, "raw"))).toEqual(["articles.jsonl"]);
    expect(readdirSync(join(workspace, "refined")).sort()).toEqual(["articles-user.md", "articles.jsonl"]);
    const raw = JSON.parse(readFileSync(join(workspace, "raw", "articles.jsonl"), "utf-8"));
    expect(raw.file).toBe("第一篇 文章.md");
  });

  // Documented: --path only applies with --source articles; otherwise it is
  // dropped without a word.
  test("ingest --path without --source articles is ignored silently", () => {
    const box = sandbox();
    const articles = join(box.root, "文章");
    mkdirSync(articles);
    writeFileSync(join(articles, "a.md"), ARTICLE);
    writeConfig(box, { workspace: join(box.root, "ws"), sources: disabledSources() });
    const run = clone(box, ["ingest", "--path", articles]);
    expect(run.code).toBe(0);
    expect(run.stdout).toContain("Done: 0 files, 0 entries");
    expect(run.stdout).not.toContain("--path");
  });
});

// ---------------------------------------------------------------------------
// Output location
// ---------------------------------------------------------------------------

describe("output location", () => {
  test("a workspace nested inside the articles directory is not read back (articles scan is not recursive)", () => {
    const box = sandbox();
    const articles = join(box.root, "articles");
    mkdirSync(articles);
    writeFileSync(join(articles, "a.md"), ARTICLE);
    writeConfig(box, { workspace: join(articles, "clone-workspace"), sources: { ...disabledSources(), articles: { path: articles, enabled: true } } });
    for (const args of [["ingest", "--source", "articles"], ["refine"], ["readiness"], ["ingest", "--source", "articles"]]) {
      expect(clone(box, args).code).toBe(0);
    }
    const raw = readFileSync(join(articles, "clone-workspace", "raw", "articles.jsonl"), "utf-8").trim().split("\n");
    expect(raw.map((line) => JSON.parse(line).file)).toEqual(["a.md"]);
  });

  function workspaceIsArticlesDir() {
    const box = sandbox();
    const articles = join(box.root, "articles");
    mkdirSync(articles);
    writeFileSync(join(articles, "a.md"), ARTICLE);
    writeConfig(box, { workspace: articles, sources: { ...disabledSources(), articles: { path: articles, enabled: true } } });
    for (const args of [["readiness"], ["verify-template", "--target", "Fixture"], ["deploy-guide"], ["ingest", "--source", "articles"]]) {
      expect(clone(box, args).code).toBe(0);
    }
    const raw = readFileSync(join(articles, "raw", "articles.jsonl"), "utf-8").trim().split("\n");
    return raw.map((line) => JSON.parse(line).file as string).sort();
  }

  test.failing("pinned: the tool's own reports should not be ingested as the user's writing", () => {
    expect(workspaceIsArticlesDir()).toEqual(["a.md"]);
  });

  test("current behaviour (pinned): with the workspace set to the articles dir, generated reports become corpus", () => {
    expect(workspaceIsArticlesDir()).toEqual(["a.md", "corpus-readiness-report.md", "deploy-guide.md", "test-cases.md"]);
  });

  test("a workspace path that is an existing file stops ingest with EEXIST (exit 1)", () => {
    const box = sandbox();
    const file = join(box.root, "already-a-file");
    writeFileSync(file, "keep me");
    const run = clone(box, ["ingest"], { CLONE_WORKSPACE: file });
    expect(run.code).toBe(1);
    expect(run.stderr).toContain("EEXIST: file already exists, mkdir");
    expect(readFileSync(file, "utf-8")).toBe("keep me");
  });

  test("a raw/ that is a file stops ingest with EEXIST and leaves the file alone", () => {
    const box = sandbox();
    const workspace = join(box.root, "ws");
    mkdirSync(workspace);
    writeFileSync(join(workspace, "raw"), "keep me");
    const run = clone(box, ["ingest"], { CLONE_WORKSPACE: workspace });
    expect(run.code).toBe(1);
    expect(run.stderr).toContain("EEXIST");
    expect(readFileSync(join(workspace, "raw"), "utf-8")).toBe("keep me");
  });

  test.failing("pinned: verify-template should not overwrite a test-cases.md the user already filled in", () => {
    const box = sandbox();
    const workspace = join(box.root, "ws");
    mkdirSync(workspace);
    writeFileSync(join(workspace, "test-cases.md"), "Pass rate: 6 / 7 (my scores)");
    clone(box, ["verify-template"], { CLONE_WORKSPACE: workspace });
    expect(readFileSync(join(workspace, "test-cases.md"), "utf-8")).toContain("my scores");
  });

  test("current behaviour (pinned): verify-template silently replaces an existing test-cases.md", () => {
    const box = sandbox();
    const workspace = join(box.root, "ws");
    mkdirSync(workspace);
    writeFileSync(join(workspace, "test-cases.md"), "Pass rate: 6 / 7 (my scores)");
    const run = clone(box, ["verify-template"], { CLONE_WORKSPACE: workspace });
    expect(run.code).toBe(0);
    const after = readFileSync(join(workspace, "test-cases.md"), "utf-8");
    expect(after).not.toContain("my scores");
    expect(after).toContain("Pass rate: ___ / 7");
  });

  test.failing("pinned: running init again without --target should keep the saved target", () => {
    const box = sandbox();
    clone(box, ["init", "--target", "合成人物"]);
    clone(box, ["init"]);
    expect(JSON.parse(readFileSync(join(box.cwd, "config.json"), "utf-8")).target).toBe("合成人物");
  });

  test("current behaviour (pinned): init without --target rewrites config.json with an empty target", () => {
    const box = sandbox();
    expect(clone(box, ["init", "--target", "合成人物"]).code).toBe(0);
    expect(JSON.parse(readFileSync(join(box.cwd, "config.json"), "utf-8")).target).toBe("合成人物");
    expect(clone(box, ["init"]).code).toBe(0);
    expect(JSON.parse(readFileSync(join(box.cwd, "config.json"), "utf-8")).target).toBe("");
  });
});
