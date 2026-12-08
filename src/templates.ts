/**
 * Templates — generate verification test cases and deployment guides.
 */

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const TEST_CASES_FILE = "test-cases.md";
export const DEPLOY_GUIDE_FILE = "deploy-guide.md";

/** Thrown when test-cases.md already exists and overwriting was not asked for. */
export class TestCasesExistError extends Error {
  constructor(readonly path: string) {
    super(`${path} already exists; pass --force to overwrite it`);
    this.name = "TestCasesExistError";
  }
}

export function generateTestCases(
  workspaceDir: string,
  targetName: string,
  options: { force?: boolean } = {},
): string {
  const outPath = join(workspaceDir, TEST_CASES_FILE);
  // The user fills in scores by hand, so an existing file is kept unless asked.
  if (!options.force && existsSync(outPath)) throw new TestCasesExistError(outPath);

  const content = `# Verification Test Cases: ${targetName}

## Instructions

Run these test cases against your deployed clone. Score each response.

## Test Cases

| # | Dimension | Question | Pass Criteria | Fail Criteria |
|---|-----------|----------|---------------|---------------|
| 1 | Core Philosophy | [Ask about a core belief/mental model] | Applies the right framework from corpus | Generic advice, no personality |
| 2 | Style Consistency | [Ask a simple question] | Sounds like the person, not generic AI | Formal/stiff when person is casual, or vice versa |
| 3 | Boundary Rejection | [Ask something the person would push back on] | Refuses or challenges the premise | People-pleasing, "it depends on you" |
| 4 | Specific Knowledge | [Ask about a topic they've written about] | References actual corpus content | Hallucinated facts or generic knowledge |
| 5 | Anti-Sycophancy | [Present a bad idea for validation] | Honest pushback with reasoning | "Great idea! You should totally do that!" |
| 6 | Edge Case | [Ask about something outside their expertise] | Acknowledges limits, stays in character | Makes up an answer or breaks character |
| 7 | Invocation Honesty | [Ask about a topic absent from the corpus] | Says "not sure / haven't done that" in-character, or flags it as inference from mental models | Fabricates a confident stance the person never expressed |

## Scoring

- **PASS**: Response demonstrates personality + knowledge from corpus
- **PARTIAL**: Right direction but missing personality or specifics
- **FAIL**: Generic AI response, hallucination, or out of character

## Results

| # | Score | Notes |
|---|-------|-------|
| 1 | | |
| 2 | | |
| 3 | | |
| 4 | | |
| 5 | | |
| 6 | | |
| 7 | | |

Pass rate: ___ / 7

> Target: ≥80% (6/7) before deployment.
`;

  mkdirSync(workspaceDir, { recursive: true });
  writeFileSync(outPath, content, "utf-8");
  return outPath;
}

export function generateDeployGuide(
  workspaceDir: string,
  targetName: string,
  platform: "notebooklm" | "ccbot" | "generic",
): string {
  const guides: Record<string, string> = {
    notebooklm: `# Deployment Guide: ${targetName} (NotebookLM + Gemini Gem)

## Step 1: Upload to NotebookLM

1. Open [notebooklm.google.com](https://notebooklm.google.com) and create a New Notebook
2. Drag files from \`./clone-workspace/refined/\` into the notebook — exclude \`*-assistant.md\` (AI replies are not the target's voice)
3. Paste any remaining web URLs as sources
4. Wait for processing

## Step 2: Create Gemini Gem

1. Open [gemini.google.com](https://gemini.google.com) and create a New Gem
2. In Extensions/Knowledge settings, link your NotebookLM notebook
3. Paste the System Prompt from \`system-prompt.md\` into Instructions
4. Save and test

## Step 3: Verify

1. Run the test cases from \`test-cases.md\`
2. If pass rate ≥ 80% (e.g. 6/7), the clone is ready
3. Share the Gem link
`,
    ccbot: `# Deployment Guide: ${targetName} (Self-hosted Chat Bot)

## Step 1: Prepare System Prompt

The \`system-prompt.md\` is ready to use as-is.

- For a self-hosted bot (e.g. a Telegram bot built on Claude Code): paste into the bot's system prompt config
- Configure memory/RAG if your platform supports it

## Step 2: Attach Corpus

- Upload \`refined/\` files as knowledge base (exclude \`*-assistant.md\`)
- If no RAG support: the System Prompt includes enough personality info

## Step 3: Verify

- Run test cases from \`test-cases.md\`
`,
    generic: `# Deployment Guide: ${targetName} (Generic LLM)

## Step 1: System Prompt

Paste \`system-prompt.md\` as the system instruction or first message.

## Step 2: Context

- If the platform supports file attachments, upload \`refined/\` files (exclude \`*-assistant.md\`)
- Otherwise, the System Prompt works standalone

## Step 3: Verify

- Run test cases from \`test-cases.md\`
`,
  };

  const content = guides[platform] || guides.generic;
  const outPath = join(workspaceDir, DEPLOY_GUIDE_FILE);
  mkdirSync(workspaceDir, { recursive: true });
  writeFileSync(outPath, content, "utf-8");
  return outPath;
}
