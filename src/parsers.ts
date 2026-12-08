/**
 * Corpus parsers — extract text from various AI conversation formats.
 * Adapted from RecallNest's ingest.ts, stripped of embedding/store dependencies.
 */

import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { STALE_DIR } from "./stale.js";
import { join, basename } from "node:path";
import { expandHome, isDirectory } from "./config.js";

export interface CorpusEntry {
  text: string;
  role: "user" | "assistant";
  timestamp: string;
  sessionId: string;
  source: "cc" | "codex" | "gemini" | "memory" | "articles";
  file: string;
}

export interface ParseResult {
  entries: CorpusEntry[];
  filesScanned: number;
  errors: string[];
  /** Lines (or whole JSON files) that could not be parsed and were skipped. */
  skippedLines: number;
  /**
   * Names of files that could not be read at all this run (as in the entries'
   * `file` field). Only set when there are any; each also has a line in `errors`.
   */
  unreadFiles?: string[];
}

/** Record a file that gave nothing because it could not be read. */
function noteUnread(result: ParseResult, file: string): void {
  (result.unreadFiles ??= []).push(file);
}

export interface ParseOptions {
  /** File names in the scanned directory to leave out (the tool's own reports). */
  excludeFiles?: ReadonlySet<string>;
}

/** Read a UTF-8 text file and drop a leading byte order mark. */
export function readTextFile(filePath: string): string {
  const content = readFileSync(filePath, "utf-8");
  return content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Join the string `text` values of a message's content items. Any other
 * value (an object, a number, a boolean) is not text: it is left out and
 * counted, instead of being written as "[object Object]".
 */
function contentText(content: unknown[], wanted: (item: Record<string, any>) => boolean): { text: string; nonString: number } {
  const parts: string[] = [];
  let nonString = 0;
  for (const item of content) {
    if (!isRecord(item) || !wanted(item)) continue;
    if (typeof item.text === "string") parts.push(item.text);
    else if (item.text !== undefined && item.text !== null) nonString++;
  }
  return { text: parts.join("\n"), nonString };
}

function nonStringNote(file: string, count: number): string {
  return `${file}: skipped ${count} non-string text value${count === 1 ? "" : "s"}`;
}

/**
 * Whether a listed transcript is something that can be read as a file. A
 * directory (or a pipe, a socket) with a transcript name is a read problem,
 * reported like any other; its size says nothing, so it must be checked
 * before the "too small to matter" test, which differs between filesystems.
 */
function assertRegularFile(stat: { isFile(): boolean }): void {
  if (!stat.isFile()) throw new Error("not a regular file");
}

function skippedNote(file: string, count: number): string {
  return `${file}: skipped ${count} malformed line${count === 1 ? "" : "s"}`;
}

// ============================================================================
// CC Transcript Parser
// ============================================================================

function parseCCTranscript(filePath: string): { entries: CorpusEntry[]; skipped: number; nonString: number } {
  const entries: CorpusEntry[] = [];
  const content = readTextFile(filePath);
  const lines = content.split("\n").filter((l) => l.trim());
  const file = basename(filePath);
  let sessionId = "";
  let skipped = 0;
  let nonString = 0;

  for (const line of lines) {
    let obj: unknown;
    try {
      obj = JSON.parse(line);
    } catch {
      skipped++;
      continue;
    }
    if (!isRecord(obj)) {
      skipped++;
      continue;
    }
    try {
      if (!sessionId && obj.sessionId) sessionId = obj.sessionId;

      if ((obj.type === "user" || obj.type === "assistant") && obj.message) {
        const msg = obj.message;
        let text = "";
        if (typeof msg.content === "string") {
          text = msg.content;
        } else if (Array.isArray(msg.content)) {
          // Skip null or non-object items, keep the text next to them.
          const joined = contentText(msg.content, (c) => c.type === "text");
          text = joined.text;
          nonString += joined.nonString;
        } else if (msg.content !== undefined && msg.content !== null) {
          nonString++;
        }

        const minLen = obj.type === "user" ? 10 : 20;
        if (text.trim().length > minLen) {
          entries.push({
            text: text.trim(),
            role: obj.type as "user" | "assistant",
            timestamp: obj.timestamp || "",
            sessionId,
            source: "cc",
            file,
          });
        }
      }
    } catch {
      skipped++;
    }
  }

  return { entries, skipped, nonString };
}

export function parseCCDir(dirPath: string): ParseResult {
  const result: ParseResult = { entries: [], filesScanned: 0, errors: [], skippedLines: 0 };
  const dir = expandHome(dirPath);
  if (!existsSync(dir)) {
    result.errors.push(`Directory not found: ${dir}`);
    return result;
  }
  if (!isDirectory(dir)) {
    result.errors.push(`Not a directory: ${dir}`);
    return result;
  }

  const files = readdirSync(dir).filter((f) => f.endsWith(".jsonl")).sort();
  for (const file of files) {
    const filePath = join(dir, file);
    try {
      const stat = statSync(filePath);
      assertRegularFile(stat);
      if (stat.size < 500) continue;
      const { entries, skipped, nonString } = parseCCTranscript(filePath);
      result.entries.push(...entries);
      result.filesScanned++;
      if (skipped > 0) {
        result.skippedLines += skipped;
        result.errors.push(skippedNote(file, skipped));
      }
      if (nonString > 0) result.errors.push(nonStringNote(file, nonString));
    } catch (err: any) {
      result.errors.push(`Error parsing ${file}: ${err.message}`);
      noteUnread(result, file);
    }
  }

  return result;
}

// ============================================================================
// Codex Session Parser
// ============================================================================

function parseCodexSession(filePath: string): { entries: CorpusEntry[]; skipped: number } {
  const entries: CorpusEntry[] = [];
  const content = readTextFile(filePath);
  const lines = content.split("\n").filter((l) => l.trim());
  const file = basename(filePath);
  let sessionId = "";
  let skipped = 0;

  for (const line of lines) {
    let obj: unknown;
    try {
      obj = JSON.parse(line);
    } catch {
      skipped++;
      continue;
    }
    if (!isRecord(obj)) {
      skipped++;
      continue;
    }
    try {
      const payload = obj.payload;
      const timestamp = obj.timestamp || "";

      if (obj.type === "session_meta" && payload?.id) sessionId = payload.id;

      if (obj.type === "response_item" && payload) {
        const role = payload.role;
        const content = payload.content;
        if (Array.isArray(content)) {
          for (const c of content) {
            if (!isRecord(c)) continue;
            if (c.type === "input_text" && c.text && c.text.length > 10) {
              if (role === "developer" || c.text.includes("<permissions instructions>")) continue;
              entries.push({ text: c.text.trim(), role: "user", timestamp, sessionId, source: "codex", file });
            }
            if (c.type === "output_text" && c.text && c.text.length > 20) {
              entries.push({ text: c.text.trim(), role: "assistant", timestamp, sessionId, source: "codex", file });
            }
          }
        }
      }

      if (obj.type === "event_msg" && payload?.type === "user_message") {
        const msg = payload.message;
        if (msg && typeof msg === "string" && msg.length > 10) {
          const last = entries[entries.length - 1];
          if (!last || last.text !== msg.trim()) {
            entries.push({ text: msg.trim(), role: "user", timestamp, sessionId, source: "codex", file });
          }
        }
      }
    } catch {
      skipped++;
    }
  }

  return { entries, skipped };
}

export function parseCodexDir(dirPath: string): ParseResult {
  const result: ParseResult = { entries: [], filesScanned: 0, errors: [], skippedLines: 0 };
  const dir = expandHome(dirPath);
  if (!existsSync(dir)) {
    result.errors.push(`Directory not found: ${dir}`);
    return result;
  }
  if (!isDirectory(dir)) {
    result.errors.push(`Not a directory: ${dir}`);
    return result;
  }

  const allFiles: string[] = [];
  function walk(d: string) {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const full = join(d, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== STALE_DIR) walk(full);
      } else if (entry.name.endsWith(".jsonl")) allFiles.push(full);
    }
  }
  walk(dir);

  for (const filePath of allFiles) {
    try {
      const stat = statSync(filePath);
      assertRegularFile(stat);
      if (stat.size < 200) continue;
      const { entries, skipped } = parseCodexSession(filePath);
      result.entries.push(...entries);
      result.filesScanned++;
      if (skipped > 0) {
        result.skippedLines += skipped;
        result.errors.push(skippedNote(basename(filePath), skipped));
      }
    } catch (err: any) {
      result.errors.push(`Error parsing ${basename(filePath)}: ${err.message}`);
      noteUnread(result, basename(filePath));
    }
  }

  return result;
}

// ============================================================================
// Gemini Session Parser
// ============================================================================

/** Throws when the file is not a JSON object, so the caller can report it. */
function parseGeminiSession(filePath: string): { entries: CorpusEntry[]; nonString: number } {
  const entries: CorpusEntry[] = [];
  let nonString = 0;
  const file = basename(filePath);

  const data: unknown = JSON.parse(readTextFile(filePath));
  if (!isRecord(data)) throw new Error("not a JSON object");
  const sessionId = data.sessionId || basename(filePath, ".json");
  const messages = Array.isArray(data.messages) ? data.messages : [];

  {
    for (const msg of messages) {
      if (!isRecord(msg)) continue;
      if (msg.type === "info") continue;
      let text = "";
      if (typeof msg.content === "string") {
        text = msg.content;
      } else if (Array.isArray(msg.content)) {
        const joined = contentText(msg.content, () => true);
        text = joined.text;
        nonString += joined.nonString;
      } else if (msg.content !== undefined && msg.content !== null) {
        nonString++;
      }
      if (text.trim().length < 10) continue;

      entries.push({
        text: text.trim(),
        role: msg.type === "user" ? "user" : "assistant",
        timestamp: data.startTime || "",
        sessionId,
        source: "gemini",
        file,
      });
    }
  }

  return { entries, nonString };
}

export function parseGeminiDir(dirPath: string): ParseResult {
  const result: ParseResult = { entries: [], filesScanned: 0, errors: [], skippedLines: 0 };
  const dir = expandHome(dirPath);
  if (!existsSync(dir)) {
    result.errors.push(`Directory not found: ${dir}`);
    return result;
  }
  if (!isDirectory(dir)) {
    result.errors.push(`Not a directory: ${dir}`);
    return result;
  }

  const allFiles: string[] = [];
  function walk(d: string) {
    try {
      for (const entry of readdirSync(d, { withFileTypes: true })) {
        const full = join(d, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== STALE_DIR) walk(full);
        } else if (entry.name.startsWith("session-") && entry.name.endsWith(".json")) allFiles.push(full);
      }
    } catch { /* skip */ }
  }
  walk(dir);

  for (const filePath of allFiles) {
    try {
      const stat = statSync(filePath);
      assertRegularFile(stat);
      if (stat.size < 100) continue;
      let entries: CorpusEntry[];
      let nonString = 0;
      try {
        ({ entries, nonString } = parseGeminiSession(filePath));
      } catch (err: any) {
        // The whole session file is one JSON document: count it as one skipped line.
        result.skippedLines++;
        result.errors.push(`${basename(filePath)}: skipped, not valid session JSON (${err.message})`);
        noteUnread(result, basename(filePath));
        continue;
      }
      result.entries.push(...entries);
      result.filesScanned++;
      if (nonString > 0) result.errors.push(nonStringNote(basename(filePath), nonString));
    } catch (err: any) {
      result.errors.push(`Error parsing ${basename(filePath)}: ${err.message}`);
      noteUnread(result, basename(filePath));
    }
  }

  return result;
}

// ============================================================================
// Markdown Parser
// ============================================================================

export function parseMarkdownDir(dirPath: string, options: ParseOptions = {}): ParseResult {
  const result: ParseResult = { entries: [], filesScanned: 0, errors: [], skippedLines: 0 };
  const dir = expandHome(dirPath);
  if (!existsSync(dir)) {
    result.errors.push(`Directory not found: ${dir}`);
    return result;
  }
  if (!isDirectory(dir)) {
    result.errors.push(`Not a directory: ${dir}`);
    return result;
  }

  const files = readdirSync(dir).filter((f) => f.endsWith(".md") && !options.excludeFiles?.has(f));
  for (const file of files) {
    const filePath = join(dir, file);
    try {
      const content = readTextFile(filePath);
      if (content.trim().length < 30) continue;

      // Split by headings
      const sections = content.split(/^(#{1,3}\s+.+)$/m);
      let heading = basename(file, ".md");
      let sectionText = "";

      for (const section of sections) {
        if (/^#{1,3}\s+/.test(section)) {
          if (sectionText.trim().length > 30) {
            result.entries.push({
              text: `[${heading}] ${sectionText.trim()}`,
              role: "user",
              timestamp: "",
              sessionId: "",
              source: "memory",
              file,
            });
          }
          heading = section.replace(/^#+\s+/, "").trim();
          sectionText = "";
        } else {
          sectionText += section;
        }
      }
      if (sectionText.trim().length > 30) {
        result.entries.push({
          text: `[${heading}] ${sectionText.trim()}`,
          role: "user",
          timestamp: "",
          sessionId: "",
          source: "memory",
          file,
        });
      }

      result.filesScanned++;
    } catch (err: any) {
      result.errors.push(`Error parsing ${file}: ${err.message}`);
      noteUnread(result, file);
    }
  }

  return result;
}

// ============================================================================
// Articles Parser (plain text / markdown files from a user-specified dir)
// ============================================================================

export function parseArticlesDir(dirPath: string, options: ParseOptions = {}): ParseResult {
  const result: ParseResult = { entries: [], filesScanned: 0, errors: [], skippedLines: 0 };
  const dir = expandHome(dirPath);
  if (!existsSync(dir)) {
    result.errors.push(`Directory not found: ${dir}`);
    return result;
  }
  if (!isDirectory(dir)) {
    result.errors.push(`Not a directory: ${dir}`);
    return result;
  }

  const files = readdirSync(dir).filter((f) =>
    (f.endsWith(".md") || f.endsWith(".txt") || f.endsWith(".html")) && !options.excludeFiles?.has(f),
  );

  for (const file of files) {
    const filePath = join(dir, file);
    try {
      let content = readTextFile(filePath);

      // Strip HTML tags for .html files
      if (file.endsWith(".html")) {
        content = content.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
      }

      if (content.trim().length < 50) continue;

      result.entries.push({
        text: content.trim(),
        role: "user",
        timestamp: "",
        sessionId: "",
        source: "articles",
        file,
      });
      result.filesScanned++;
    } catch (err: any) {
      result.errors.push(`Error parsing ${file}: ${err.message}`);
      noteUnread(result, file);
    }
  }

  return result;
}
