/**
 * Corpus-readiness assessment — measures whether the refined corpus is
 * sufficient for personality extraction. It does not measure clone quality.
 */

import { readdirSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { readTextFile, type CorpusEntry } from "./parsers.js";
import { deduplicateEntries } from "./refine.js";

export const CORPUS_READINESS_REPORT = "corpus-readiness-report.md";

export type CorpusReadinessLevel = "high" | "ready" | "developing" | "insufficient";

export interface CorpusReadinessReport {
  volume: {
    totalEntries: number;
    totalTokensEstimate: number;
    userEntries: number;
    assistantEntries: number;
    sufficient: boolean;
    /** Entries left out because the same text was already counted. */
    duplicatesIgnored: number;
    /** Lines left out because they were not JSON or had no text. */
    skippedEntries: number;
  };
  purity: { firstHand: number; secondHand: number; ratio: number };
  coverage: { topics: Record<string, number>; topicCount: number; blindSpots: string[] };
  recency: { earliest: string; latest: string; dateRange: string };
  readiness: CorpusReadinessLevel;
}

function estimateTokens(text: string): number {
  // Rough: 1 token ~ 1.5 chars for mixed Chinese/English
  return Math.round(text.length / 1.5);
}

/**
 * Simple keyword-based topic detection.
 * This is a corpus-coverage signal, not an evaluation of the resulting clone.
 *
 * English keywords match whole words only (case-insensitive), so "said" does
 * not count as AI and "digital" does not count as git. A plural ending (-s,
 * -es) or trailing digits still count: "agents", "APIs", "GPT4". Chinese keywords match
 * as substrings; single characters that sit inside common words are avoided
 * (家 alone would hit 大家, so Personal lists 家人/家庭/... instead).
 */
const TOPIC_KEYWORDS: Record<string, string[]> = {
  "AI/ML": ["AI", "模型", "GPT", "Claude", "LLM", "machine learning", "embedding", "prompt", "agent"],
  "Programming": ["代码", "bug", "API", "函数", "TypeScript", "Python", "Docker", "git", "npm", "bun"],
  "Writing": ["写作", "文章", "公众号", "标题", "风格", "文案", "排版"],
  "Philosophy": ["思考", "价值", "信念", "原则", "意义", "哲学"],
  "Business": ["产品", "用户", "增长", "商业", "创业", "市场"],
  "Personal": ["生活", "感受", "经历", "记忆", "朋友", "家人", "家庭", "回家", "老家", "在家", "家里"],
  "Tools": ["工具", "配置", "设置", "安装", "部署", "脚本"],
};

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function keywordMatcher(keyword: string): (text: string) => boolean {
  if (/^[\x20-\x7e]+$/.test(keyword)) {
    // A plural ("agents", "APIs") or a version number ("GPT4") is still the word.
    const pattern = new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(keyword)}(?:s|es)?[0-9]*(?![A-Za-z0-9])`, "i");
    return (text) => pattern.test(text);
  }
  return (text) => text.includes(keyword);
}

const TOPIC_MATCHERS: Array<[string, Array<(text: string) => boolean>]> = Object.entries(TOPIC_KEYWORDS)
  .map(([topic, keywords]) => [topic, keywords.map(keywordMatcher)]);

function detectTopics(entries: CorpusEntry[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const [topic, matchers] of TOPIC_MATCHERS) {
    let count = 0;
    for (const entry of entries) {
      if (matchers.some((matches) => matches(entry.text))) count++;
    }
    if (count > 0) counts[topic] = count;
  }
  return counts;
}

export function assessCorpusReadiness(workspaceDir: string): CorpusReadinessReport {
  mkdirSync(workspaceDir, { recursive: true });
  const refinedDir = join(workspaceDir, "refined");

  const readEntries: CorpusEntry[] = [];
  let skippedEntries = 0;
  if (existsSync(refinedDir)) {
    const files = readdirSync(refinedDir).filter((f) => f.endsWith(".jsonl")).sort();
    for (const file of files) {
      const lines = readTextFile(join(refinedDir, file)).split("\n").filter((line) => line.trim());
      for (const line of lines) {
        let row: any;
        try {
          row = JSON.parse(line);
        } catch {
          skippedEntries++;
          continue;
        }
        // An entry without a string text has nothing to count.
        if (!row || typeof row !== "object" || typeof row.text !== "string" || !row.text.trim()) {
          skippedEntries++;
          continue;
        }
        readEntries.push(row as CorpusEntry);
      }
    }
  }

  // Count each distinct text once: copies of one entry are not more corpus.
  const { kept: allEntries, removed: duplicatesIgnored } = deduplicateEntries(readEntries);

  const userEntries = allEntries.filter((entry) => entry.role === "user");
  const assistantEntries = allEntries.filter((entry) => entry.role === "assistant");
  const allText = allEntries.map((entry) => entry.text).join("\n");
  const totalTokens = estimateTokens(allText);

  const firstHand = allEntries.filter((entry) => entry.role === "user" || entry.source === "memory" || entry.source === "articles").length;
  const secondHand = allEntries.filter((entry) => entry.role === "assistant").length;

  const topics = detectTopics(userEntries.length > 0 ? userEntries : allEntries);
  const coveredTopics = Object.keys(topics);
  const allTopics = Object.keys(TOPIC_KEYWORDS);
  const blindSpots = allTopics.filter((topic) => !coveredTopics.includes(topic));

  const timestamps = allEntries
    .map((entry) => entry.timestamp)
    .filter((timestamp) => timestamp && timestamp.length >= 10)
    .sort();
  const earliest = timestamps[0] || "unknown";
  const latest = timestamps[timestamps.length - 1] || "unknown";

  const purityRatio = firstHand / Math.max(1, firstHand + secondHand);
  let readiness: CorpusReadinessLevel = "insufficient";
  if (allEntries.length === 0) {
    readiness = "insufficient";
  } else if (totalTokens >= 200000 && purityRatio > 0.4 && coveredTopics.length >= 4) {
    readiness = "high";
  } else if (totalTokens >= 50000 && purityRatio > 0.4 && coveredTopics.length >= 3) {
    readiness = "ready";
  } else if (totalTokens >= 20000) {
    readiness = "developing";
  }

  const report: CorpusReadinessReport = {
    volume: {
      totalEntries: allEntries.length,
      totalTokensEstimate: totalTokens,
      userEntries: userEntries.length,
      assistantEntries: assistantEntries.length,
      sufficient: totalTokens >= 50000,
      duplicatesIgnored,
      skippedEntries,
    },
    purity: {
      firstHand,
      secondHand,
      ratio: purityRatio,
    },
    coverage: {
      topics,
      topicCount: coveredTopics.length,
      blindSpots,
    },
    recency: {
      earliest: earliest.slice(0, 10),
      latest: latest.slice(0, 10),
      dateRange: earliest !== "unknown" && latest !== "unknown"
        ? `${earliest.slice(0, 10)} ~ ${latest.slice(0, 10)}`
        : "unknown",
    },
    readiness,
  };

  writeFileSync(join(workspaceDir, CORPUS_READINESS_REPORT), formatCorpusReadinessReport(report), "utf-8");
  return report;
}

export function formatCorpusReadinessReport(report: CorpusReadinessReport): string {
  const purityPct = (report.purity.ratio * 100).toFixed(1);
  const topicLines = Object.entries(report.coverage.topics)
    .sort((a, b) => b[1] - a[1])
    .map(([topic, count]) => `| ${topic} | ${count} |`);

  return `# Corpus Readiness Report

This report measures corpus sufficiency for personality extraction. It does not score the quality or fidelity of a generated clone.

## Volume

| Metric | Value |
|--------|-------|
| Total entries | ${report.volume.totalEntries} |
| Estimated tokens | ${report.volume.totalTokensEstimate.toLocaleString()} |
| User entries | ${report.volume.userEntries} |
| Assistant entries | ${report.volume.assistantEntries} |
| Sufficient (>50K tokens) | ${report.volume.sufficient ? "Yes" : "No"} |
${report.volume.duplicatesIgnored > 0 ? `| Duplicates ignored | ${report.volume.duplicatesIgnored} |\n` : ""}${report.volume.skippedEntries > 0 ? `| Skipped (malformed or no text) | ${report.volume.skippedEntries} |\n` : ""}
## First-hand Share

| Metric | Value |
|--------|-------|
| First-hand (user/memory/articles) | ${report.purity.firstHand} |
| Second-hand (assistant) | ${report.purity.secondHand} |
| First-hand ratio | ${purityPct}% |

## Coverage

| Topic | Entries |
|-------|---------|
${topicLines.join("\n")}

Covered topics: ${report.coverage.topicCount} / ${Object.keys(TOPIC_KEYWORDS).length}
${report.coverage.blindSpots.length > 0 ? `\nBlind spots: ${report.coverage.blindSpots.join(", ")}` : ""}

## Recency

Date range: ${report.recency.dateRange}

## Overall Corpus Readiness

**${report.readiness.toUpperCase()}**

${report.readiness === "insufficient" ? "Recommendation: collect more corpus material before proceeding to Soul Forging." : ""}
${report.readiness === "developing" ? "Recommendation: supplement the corpus with more first-hand material and topic coverage." : ""}
${report.readiness === "ready" || report.readiness === "high" ? "The corpus has enough material to proceed to Soul Forging (Stage 4); final clone fidelity still requires verification." : ""}
`;
}
