<div align="center">

# Digital Clone

**Corpus-Driven Digital Clone Skill for Claude Code**

*Collect your AI conversations, extract your personality, deploy a clone that talks like you.*

A Claude Code Skill that turns conversation history and writings into a digital clone — guiding you through corpus collection, cleaning, personality extraction, system prompt generation, and verification. Optional Bun-based CLI/MCP tools are included for mechanical data preprocessing.

[![MIT License](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)
[![Claude Code](https://img.shields.io/badge/Claude_Code-Skill-blueviolet)](https://claude.com/claude-code)

**English** | [简体中文](README_CN.md)

</div>

> **Status:** maintenance-only · last verified 2026-10. The code is stable and CI is green, but the author stopped running it day-to-day in June 2026; known issues on paths nobody uses are not actively fixed. Its live descendant is [etwin-bot](https://github.com/AliceLJY/etwin-bot).

---

## What It Does

**Who it's for:** people with a large body of their own writing and AI conversations who want a *style calibrator* — a system prompt that answers the way they would — rather than another generic assistant. That is how the author used it, with herself as the first clone target. Outside users have been rare so far. The longer back story is in [docs/story.md](docs/story.md) (Chinese).

The Skill walks you through a 6-stage pipeline, entirely conversational — no runtime dependencies required:

| Stage | Name | What Happens |
|-------|------|--------------|
| 1 | Target Profiling | Identify the clone target and map data sources |
| 2 | Data Hunting | Collect privacy-sanitized corpus (transcripts, articles, research) |
| 3 | Data Refining | Clean, dedup, second-pass sanitization, corpus-readiness assessment |
| 4 | Soul Forging | Extract personality, generate System Prompt |
| 5 | Verification | Trap-question testing with pass criteria (target: ≥80%) |
| 6 | Deployment | Platform-specific deploy guide (NotebookLM / bot / generic LLM) |

### Two Modes

- **Self Mode** — clone yourself from local AI conversations and writings
- **Mentor Mode** — clone a public figure via 6-angle parallel research (primary voice, live reactions, external views, decisions, social fragments, timeline)

---

## Quick Start

Install the Skill (this is the whole installation):

```bash
mkdir -p ~/.claude/skills/digital-clone
curl -o ~/.claude/skills/digital-clone/SKILL.md \
  https://raw.githubusercontent.com/AliceLJY/digital-clone-skill/main/SKILL.md
```

Then in Claude Code:

> 帮我克隆自己 / "Clone myself from my articles and CC transcripts"
> 帮我克隆纳瓦尔做数字导师 / "Clone Naval as my digital mentor"

The Skill handles everything conversationally, stage by stage, with your approval at each step. All outputs go to `./clone-workspace/` in your current directory.

---

## Optional: CLI Preprocessing Tools

> **Requires [Bun](https://bun.sh).** The CLI does not run on Node.js (it uses Bun's TypeScript module resolution). If you don't use Bun, skip this section entirely — the Skill covers the full pipeline on its own.

For large corpora (thousands of transcript files), the CLI does the mechanical work faster than in-conversation processing:

```bash
git clone https://github.com/AliceLJY/digital-clone-skill.git
cd digital-clone-skill
bun install   # or: npm ci (CI uses the committed package-lock.json); the CLI itself still runs under Bun

bun run src/cli.ts init --target "Your Name" --mode self
bun run src/cli.ts ingest --source all
bun run src/cli.ts refine
bun run src/cli.ts readiness
```

![CLI run on a four-article fictional sample: an email address is redacted before the first write, and the readiness check reports INSUFFICIENT because four short articles are far too little corpus.](docs/assets/cli-sample-run.png)

**Important:** the workspace path is relative to where you run the commands. If you preprocess with the CLI, start your Claude Code session in the same directory so the Skill finds `./clone-workspace/`. The refined corpus separates `*-user.md` (your voice — used for personality extraction) from `*-assistant.md` (AI replies — reference only, excluded from Soul Forging).

**Privacy boundary:** ingest/import applies best-effort sensitive-value redaction in memory before the first `raw/*.jsonl` write; it never writes an unfiltered copy and then overwrites it. Persisted `raw/` files still contain private conversation text and redaction cannot recognize every credential or personal detail, so inspect them before sharing or uploading. Add `--no-raw` to scan and report without writing any raw corpus artifact. Refinement performs a second sanitization pass for legacy or manually supplied files. Original source files are never modified.

What the redactor recognises (rule-based, `src/sanitize.ts`):

- **Recognised:** private-key blocks; credentials in URLs; JWTs; AWS, Google, GitHub, GitLab, Hugging Face, Slack and bot tokens; `sk-`/`pk-` keys (also when wrapped onto a second line) and Stripe-style `sk_live_`/`sk_test_`, `rk_live_`/`rk_test_` and `whsec_` keys in any case; `Authorization: Bearer …` and `Authorization: Basic …` (also url-safe base64 and `headers.set('Authorization', 'Basic …')`); `password`/`token`/`secret`/`api key` (also `apikey`, `api_key`, `api-key`) followed by `=`, `:` or `is`, including a quoted value with spaces; `pass:`/`passcode:` with a value that has a digit; `password VALUE` after a bare space when the value has 8+ characters with an upper-case letter, a lower-case letter and a digit; `api key VALUE` or `api key 是 VALUE` when the value has 8+ characters and a digit, or is 16+ upper-case letters (not a lowercase word ending in 1–4 digits such as `rotation2024`, not `v2…`, not digits only); JSON/dict-style keys ending in a secret word, such as `"password": "…"`, `'api_key': '…'` or `"Authorization": "Basic …"` (only the value is replaced; the value may hold escapes or the other kind of quote); `密码`/`密碼`/`口令` followed by `：`, `是`, `就是`, `为`/`為`, `改成了`/`改为`/`设为`/`换成` or just a space, when the value is concrete (4+ non-Chinese characters, not a length rule like `密码为8-16位` and not a link; after a bare space it needs 6+ characters and a digit and must not be a date or an algorithm name (`SHA256`, `bcrypt12`) or be followed by a verb such as `报错` or `改过`), or written right after `密码` with 8+ characters including a letter and a digit; email addresses, including a fullwidth `＠`, `%40` in a URL and `name [at] example.test`; mainland mobile numbers written together (anywhere on one line; with one line break inside only when not in a column of numbers), as 3-4-4 with dashes, fullwidth dashes, dots, long dashes, middle dots or underscores, as 3-4-4 with one or two spaces when `+86`/`0086` or a phone word (`电话`, `手机`, `号码`, `tel`, `call` …) comes shortly before and no other number sits right next to it, as 3-4-4 with single spaces and no phone word when the first group is a mainland mobile prefix in use and the last two groups are neither both multiples of 50 nor both common pixel sizes (`138 0013 8000` is redacted; `139 2000 3000`, `分辨率 192 1080 1920` and `138 1024 2048` stay), with a `+86`/`0086`/bare `86` prefix, or in fullwidth digits; mainland landlines with a dashed area code (`020-12345678`); North American numbers written with separators (`415-555-0123`, `(415) 555-0123`), or a bare 10-digit number right after a phone word; 18-character mainland ID numbers with a real birth date (1900–2099) and a valid check digit, also grouped 6-8-4, in fullwidth digits or with letters right after them; 16–19 digit card numbers that pass the Luhn check, together (also right next to another number) or in groups of four split by a space, a dash, two or three spaces or a dot, also when an amount or an expiry date sits right next to it (inside a row of four-digit numbers only a card that touches an end of the row or another card counts, so a grouped card with a four-digit number on both sides, like `5000 4242 4242 4242 4242 2028`, is not recognised); Chinese addresses from the road to the house number, with any administrative units in front (`北京市朝阳区建国路88号院3号楼2单元501室`, `中山路10号`, `某某路12弄3号`, `某某路二段8号`, `某某路88号某某花园3栋2单元501室`, `某某南一道8号`, `某某大街甲6号`, `某某路八十八号`, `某某大道中99号`, `某某路103号某某广场A座1201`, traditional characters such as `某某區某某路103號`, a space before `号`); English street addresses with capitalised name words and a capitalised suffix (`123 Main Street`, `350 5th Ave`, also Parkway, Circle, Square, Crescent, Close and Gardens), capitalised name words with a lowercase strong suffix (`123 Main street`), or all lowercase with a strong suffix (`123 main street`, `42 oak ln`). Before a strong suffix (Street, Road, Avenue, Lane, Boulevard, Parkway and their short forms) a preposition or article in front does not matter (`moved from 12 Oak Road`, `ship to 2020 Main Street` are redacted); only a counting word in front (`top 10`, `version 2`, `chapter 3`, `bought 2`), a year after a time preposition (`in 2024 main street`) or a unit right after the number (`2 hour road trip`, `24 hour street parking`) makes it not an address. Before a weak suffix (Drive, Court, Way, Place …) many more words in front, such as `in`, `on`, `from`, `the`, `for`, `of`, `have`, make it not an address (`I have 2 Google Drive accounts`).
- **Not recognised (examples):** 15-digit legacy ID numbers; an 18-digit number whose ID check digit or birth date does not hold, or 16–19 digits that fail the Luhn check (left alone on purpose, so order numbers survive); a Chinese address with no house number (`朝阳区建国路`) or with no road (`幸福小区5栋302`, `某某镇某某村12号`); English addresses with no street suffix (`PO Box 12`, `1 Infinite Loop`), with a lowercase suffix outside street/st/avenue/ave/boulevard/blvd/road/rd/lane/ln, with a comma after the number (`123, Main Street`), with a line break before the suffix, or with Chinese written against the suffix (`88 中山Road`); a mobile number split 3-4-4 by spaces with no `+86` and no phone word in front when its first group is not a prefix in use, or its last two groups are both multiples of 50 or both common pixel sizes (`139 2000 3000` reads like three numbers; about 4 real numbers in 10,000 are missed this way); an `api key` value after a bare space that is a lowercase word ending in 1–4 digits (with `=` or `:` it is still caught); an English address with a weak suffix (Drive, Court, Way, Place …) right after `in`, `on`, `from`, `the`, `for`, `of` and similar words (`parcel for 40 Demo Court`); a grouped card number with a four-digit number on both sides; a Chinese "address" whose road name is a common noun (`高速公路3号出口`, `思路3号方案` are left alone on purpose); a bare 10-digit number with no phone word (`created_at 1733650000` is left alone on purpose); passwords and keys with none of the keywords above; names, dates of birth and anything else not listed.

Known side effects: about one in ten random 16–19 digit numbers passes the Luhn check by chance, so a long order or tracking number is sometimes replaced with `[CARD_REDACTED]`; about 6% of random three-number groups that look like 3-4-4 (`150 2333 4567`) are taken for a phone number; a row of four-digit numbers or years can still lose a card-length window at its ends; capitalised phrases such as `2 Supreme Court rulings` or `Windows 11 Pro Drive` can be taken for an address; bare 10-digit numbers after a word containing `call` or `手机`/`电话` (`tool call id 1234567890`) are taken for phone numbers; and a Chinese road name is taken as up to ten characters in front of the road suffix, so a phrase with no function word before the road (for example `老店北京市…`) can be redacted with it. The rules are written to stay fast on very long or adversarial input (each is tested on 400,000-character constructions), but this is checked by tests, not proven.

Because the rules only cover these formats, **inspect `raw/` and `refined/` by hand before sharing or uploading them.**

| Command | Description |
|---------|-------------|
| `bun run src/cli.ts init` | Initialize workspace and config |
| `bun run src/cli.ts ingest --source <src> [--no-raw]` | Scan corpus, redact before writing, optionally write nothing |
| `bun run src/cli.ts import <path> [--no-raw]` | Import external files with the same privacy behavior (Mentor Mode) |
| `bun run src/cli.ts refine` | Clean, dedup, sanitize |
| `bun run src/cli.ts readiness` | Generate corpus-readiness report |
| `bun run src/cli.ts stats` | Show corpus statistics |
| `bun run src/cli.ts verify-template` | Generate test case template |
| `bun run src/cli.ts deploy-guide --platform <p>` | Generate deployment guide |
| `bun run src/cli.ts refresh` | Re-scan sources and merge new content into the refined corpus |


### Supported corpus sources

`ingest --source <src>` has built-in parsers for:

| Source | Reads | Notes |
|--------|-------|-------|
| `cc` | Claude Code transcripts (`~/.claude/projects`) | Auto-detected |
| `codex` | Codex CLI sessions (`~/.codex/sessions`) | |
| `gemini` | Gemini CLI history (`~/.gemini/tmp`) | Old history only — Google retired the personal-account Gemini CLI on 2026-06-18 |
| `memory` | Claude Code memory files (`~/.claude/projects/*/memory`) | Auto-detected |
| `articles` | A folder of your own `.md` / `.txt` / `.html` writing | Off by default; set `sources.articles.path` and `enabled` in `config.json` (written by `init`) or `~/.config/digital-clone/config.json` |

There is no built-in parser for Kimi, Antigravity, ChatGPT, or other tools. Export those conversations to `.md` / `.txt` / `.html` and bring them in with `import <path>`. `refresh` can additionally pull recent memories from RecallNest (see below).

Set `CLONE_WORKSPACE` to pin the workspace to a fixed path shared between CLI and Skill sessions.

**Re-running commands:**
- Nothing is deleted. `ingest` and `refine` each keep a list of the files they wrote (`.ingest-manifest.json` and `.refine-manifest.json` in the workspace root, never uploaded). When a file on that list no longer reflects its source, it is moved to `.stale/<time>/raw/` or `.stale/<time>/refined/` in the workspace, and the output says where; move it back to undo. A file that is not on the list is never moved, even if it has a built-in name like `cc.jsonl` or `codex-user.md`; if the tool needs to write a file with that name, your file is moved to `.stale/` first instead of being overwritten. `.stale/` is never read as corpus and is not part of what you upload; delete it when you no longer need it. If a file cannot be moved, the run names it, leaves it in place and exits non-zero.
- Files on those lists are the tool's own output and are written again on each run. If you edit one by hand (for example `refined/cc-user.md`), the next `refine` or `ingest` that still produces it replaces it, and your edits are not kept. To keep an edited copy, rename it or move it out of `raw/` and `refined/` first.
- A workspace from before these lists existed has no `.refine-manifest.json` yet: the first `refine` moves nothing and only names `refined/` files with built-in names that may be out of date.
- `ingest` moves `raw/<source>.jsonl` to `.stale/` when that source is read without problems and now gives no entries. A source set to `"enabled": false` has its `raw/` file and the `refined/` files made from it moved to `.stale/`, so turning a source off takes its old corpus out of what you upload.
- When a source could not be read this run (no `path`, directory missing, not a directory, or files or lines it could not read and no entries), its last `raw/` file is kept and the output says so: "not read this run … keeping the N entries". `refine` then names every `raw/` file the last `ingest` did not update. A source that is enabled with no `path` is named in the output instead of stopping the run. Lines that cannot be parsed are skipped and counted.
- When only some files of a source could be read, `raw/<source>.jsonl` is rewritten with what was read. If the earlier file still held entries from the files that could not be read, it is moved to `.stale/<time>/raw/` first, and the closing summary says so: "Partly read: … the earlier raw/<source>.jsonl is kept at …". Move it back to restore those entries.
- `refine` moves to `.stale/` the files it wrote last time that this run does not rewrite. Files in `refined/` that are not on its list are left in place and named.
- `refine` with no `raw/` exits non-zero and leaves `refined/` as it is; it says that what `refined/` holds is from an earlier refine.
- `refine` names its output after each raw line's `source`, so it only accepts letters, digits, `-` and `_` there; other lines are skipped and counted. A raw line with no `file` field gets `<source>:<line number>`. A message whose text is not a string (an object, a number) is left out and counted, never written as `[object Object]`.
- `readiness` counts each distinct text once, so copies of one entry are not more corpus. English topic keywords match whole words only; a plural (`agents`, `APIs`) or a version number (`GPT4`) still counts.
- When the workspace is also the `articles` folder (however the two paths are written: a symlink, `..`, or different letter case on a case-insensitive disk), `ingest` leaves out the tool's own `corpus-readiness-report.md`, `test-cases.md` and `deploy-guide.md`.
- `verify-template` will not replace an existing `test-cases.md` (it may hold your scores); add `--force` to replace it.
- `init` without `--target` or `--mode` keeps what `config.json` already says.
- A `config.json` that exists but cannot be used (not valid JSON, not an object) stops every command with its path and the reason, instead of silently falling back to the default sources; `init` does not overwrite it. A file saved with a byte order mark (BOM) is read normally.

`bun run src/cli.ts quality` remains a compatibility alias for `readiness`; output and report naming use corpus readiness because these signals measure corpus sufficiency, not clone quality.

> `refresh` can optionally pull recent memories from a [RecallNest](https://github.com/AliceLJY/recallnest) install (the author's memory system; set `RECALLNEST_CLI` or place it at `~/recallnest/lm`). The export is captured from stdout, sanitized in memory, and only then written to `refreshed/`. Without RecallNest, use `--skip-recallnest`.

<details>
<summary><strong>MCP Tools (6 including one compatibility alias, also requires Bun)</strong></summary>

| Tool | Description |
|------|-------------|
| `clone_ingest` | Scan and collect corpus |
| `clone_refine` | Clean and deduplicate |
| `clone_corpus_readiness` | Assess corpus sufficiency for personality extraction |
| `clone_quality` | Deprecated compatibility alias for `clone_corpus_readiness` |
| `clone_stats` | Show statistics |
| `clone_read_corpus` | Read refined corpus slices (defaults to user-side text) |

The MCP tools report what the CLI reports. `clone_ingest` and `clone_refine` list files moved to `.stale/` (and where), sources not read this run whose earlier entries were kept, partly read sources, skipped lines, and (`clone_refine`) raw files the last ingest did not update. Paths inside the workspace are written relative to it. Two kinds of path stay as they are: a source directory from your config that could not be read (it lies outside the workspace; the home directory is shortened to `~/`, any other location is shown in full), and the `config.json` named in a config error. A result is marked as an error (`isError`) when a file could not be moved, when `clone_refine` finds no `raw/` (then `refined/` was not updated; `clone_corpus_readiness` repeats that warning), and when a tool could not read or write a file it needs (the message keeps the system's wording, with workspace paths made relative). A `config.json` that exists but cannot be used is never replaced by defaults: the server reads it once at startup, and if it cannot be used, prints the same one-line message as the CLI to stderr and exits non-zero (restart the server after editing it). When the server is built with `createServer()` without that startup read, a tool call that finds the file unusable returns an error naming the file and the reason, and the server keeps running.

Send tool calls one at a time and wait for each reply: calls sent together are not guaranteed to run in the order they were sent, so a `clone_refine` sent along with a `clone_ingest` may run first.

**MCP Setup (Claude Code):**

```json
{
  "mcpServers": {
    "digital-clone": {
      "command": "bun",
      "args": ["run", "/path/to/digital-clone-skill/src/mcp-server.ts"],
      "cwd": "/path/to/digital-clone-skill"
    }
  }
}
```

</details>

<details>
<summary><strong>Architecture</strong></summary>

| File | Role |
|------|------|
| `SKILL.md` | Claude Code Skill — the full 6-stage pipeline (the product) |
| `src/cli.ts` | Optional CLI entry (Bun) |
| `src/mcp-server.ts` | Optional MCP tools (Bun) |
| `src/parsers.ts` | Multi-source transcript parsing |
| `src/ingest.ts` | Corpus collection pipeline |
| `src/sanitize.ts` | Shared pre-write sensitive-data redaction |
| `src/refine.ts` | Full-content hash dedup + second-pass sanitize + normalize |
| `src/readiness.ts` | Corpus-readiness assessment + report |
| `src/quality.ts` | Deprecated API compatibility shim |
| `src/templates.ts` | Verify + deploy template generation |
| `src/config.ts` | Configuration management |

</details>

---

## Credit

| Source | Contribution |
|--------|-------------|
| Claude Code | Foundation, CLI, MCP server, parsers |
| [RecallNest](https://github.com/AliceLJY/recallnest) | Transcript-parser architecture (this skill ships parsers for Claude Code, Codex, and Gemini CLI history only) |
| [@MinLiBuilds](https://x.com/MinLiBuilds) | Naval clone tutorial — original inspiration |
| alchaincyf/nuwa-skill | 6-angle research + three-pass verification |
| LvPengfei1/PersonaVault | Evidence grading + capability boundaries |

## Author

Built by **小试AI** ([@AliceLJY](https://github.com/AliceLJY)) for the WeChat public account **我的AI小木屋**.

<img src="./assets/wechat_qr.jpg" width="200" alt="WeChat QR Code">

## Ecosystem

Part of the **小试AI** open-source AI workflow:

| Project | Description |
|---------|-------------|
| [recallnest](https://github.com/AliceLJY/recallnest) | MCP memory workbench (LanceDB + Jina v5) |
| content-publisher (private) | Image generation + layout + WeChat publishing |
| [telegram-ai-bridge](https://github.com/AliceLJY/telegram-ai-bridge) | Self-hosted Telegram bridge that can drive Claude Code, Codex, Agy, or Kimi |
| [claude-code-studio](https://github.com/AliceLJY/claude-code-studio) | Multi-session collaboration platform for Claude Code |
| cc-empire *(private)* | Complete Claude Code workflow scaffold (rules + hooks + agents) |
| [etwin-bot](https://github.com/AliceLJY/etwin-bot) | E-Twin Telegram bot — this skill's 1:1 instantiation as a runnable bot |

## License

MIT
