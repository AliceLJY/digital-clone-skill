/**
 * Regression gate built from the reviewer's adversarial samples
 * (tests/adversarial-samples.ts). One test per sample.
 *
 * - SHOULD_REDACT: the private fragments must be gone from the output.
 * - SHOULD_KEEP: the output must equal the input.
 *
 * KNOWN_GAPS lists, by id, the samples the redactor gets wrong today. They
 * run as test.failing, so the suite stays green while the gaps are visible,
 * and a gap that gets fixed turns its test red until the id is removed here.
 *
 * The rule when changing src/sanitize.ts:
 *   1. KNOWN_GAPS may only shrink. Never add an id to make a change pass.
 *   2. No ordinary test in this file may turn red.
 *   3. When a test.failing turns red ("expected to fail but passed"), delete
 *      that id from KNOWN_GAPS in the same commit.
 * A sample that is itself wrong can be changed, but say so in the commit
 * message; do not silently move it between the two lists.
 *
 * Some gaps are accepted for now rather than bugs to fix next (for example
 * the ten-digit phone rule and capitalised "2 Google Drive" hits that main
 * already had). They stay listed so the numbers below are honest.
 *
 * The last test prints one summary line: how many should be redacted and how
 * many are missed, how many should be kept and how many are hit.
 */

import { describe, expect, test } from "bun:test";
import { sanitizeSensitiveText } from "../src/sanitize.js";
import { SHOULD_KEEP, SHOULD_REDACT, sampleHolds, summarizeAdversarial } from "./adversarial-samples.js";

const KNOWN_GAPS = new Set<string>([
  // 手机号：该打没打（3）
  "phone-r06", "phone-r07", "phone-r08",
  // 银行卡：该打没打（2）
  "card-r12", "card-r13",
  // 手机号：不该打被打（1）
  "phone-k14",
  // 中文地址：该打没打（8）
  "cn-addr-r10", "cn-addr-r11", "cn-addr-r12", "cn-addr-r13", "cn-addr-r18", "cn-addr-r25",
  "cn-addr-r26", "cn-addr-r28",
  // 中文地址：不该打被打（2）
  "cn-addr-k08", "cn-addr-k09",
  // 密码：该打没打（6）
  "password-r15", "password-r16", "password-r17", "password-r22", "password-r23", "password-r24",
  // 密码：不该打被打（4）
  "password-k10", "password-k11", "password-k14", "password-k15",
  // 密钥：该打没打（5）
  "key-r15", "key-r16", "key-r19", "key-r20", "key-r22",
  // Basic 头：该打没打（2）
  "basic-r08", "basic-r09",
  // 密钥：不该打被打（2）
  "key-k04", "key-k05",
  // 英文地址：该打没打（13）
  "en-addr-r08", "en-addr-r14", "en-addr-r16", "en-addr-r17", "en-addr-r19", "en-addr-r20",
  "en-addr-r21", "en-addr-r22", "en-addr-r23", "en-addr-r24", "en-addr-r25", "en-addr-r26",
  "en-addr-r27",
  // 英文地址：不该打被打（14）
  "en-addr-k07", "en-addr-k08", "en-addr-k09", "en-addr-k10", "en-addr-k11", "en-addr-k12",
  "en-addr-k13", "en-addr-k14", "en-addr-k15", "en-addr-k16", "en-addr-k17", "en-addr-k24",
  "en-addr-k25", "en-addr-k26",
  // 十位数：不该打被打（7）
  "ten-digit-k04", "ten-digit-k05", "ten-digit-k06", "ten-digit-k07", "ten-digit-k08", "ten-digit-k09",
  "ten-digit-k10",
  // 规则相互作用：不该打被打（2）
  "interplay-k07", "interplay-k08",
  // 连写卡号紧邻数字：该打没打（6）
  "card-adjacent-r01", "card-adjacent-r02", "card-adjacent-r03", "card-adjacent-r04", "card-adjacent-r05", "card-adjacent-r06",
  // 手机号列与邻行数字：该打没打（5）
  "phone-column-r01", "phone-column-r02", "phone-column-r03", "phone-column-r04", "phone-column-r05",
  // 无电话词的空格手机号：该打没打（5）
  "phone-spaced-r01", "phone-spaced-r02", "phone-spaced-r03", "phone-spaced-r04", "phone-spaced-r05",
  // JSON 值带反斜杠或另一种引号：该打没打（4）
  "json-escape-r01", "json-escape-r02", "json-escape-r03", "json-escape-r04",
  // 英文地址大小写混合：该打没打（2）
  "en-addr-mixed-r01", "en-addr-mixed-r02",
  // 一行多个四位数：不该打被打（4）
  "four-digit-row-k02", "four-digit-row-k03", "four-digit-row-k06", "four-digit-row-k07",
  // 连续年份：不该打被打（6）
  "year-row-k01", "year-row-k02", "year-row-k03", "year-row-k04", "year-row-k05", "year-row-k06",
  // 小写非地址句子：不该打被打（9）
  "lower-prose-k01", "lower-prose-k02", "lower-prose-k03", "lower-prose-k04", "lower-prose-k05", "lower-prose-k06",
  "lower-prose-k07", "lower-prose-k08", "lower-prose-k09",
]);

const redact = (text: string) => sanitizeSensitiveText(text).value;
const run = (id: string) => (KNOWN_GAPS.has(id) ? test.failing : test);

describe("adversarial samples: must be redacted", () => {
  for (const sample of SHOULD_REDACT) {
    run(sample.id)(`${sample.id} [${sample.category}]${sample.note ? ` ${sample.note}` : ""}`, () => {
      const output = redact(sample.input);
      for (const part of sample.mustNotContain ?? []) expect(output).not.toContain(part);
      expect(sampleHolds(sample, "redact", output)).toBe(true);
    });
  }
});

describe("adversarial samples: must be kept", () => {
  for (const sample of SHOULD_KEEP) {
    run(sample.id)(`${sample.id} [${sample.category}]${sample.note ? ` ${sample.note}` : ""}`, () => {
      expect(redact(sample.input)).toBe(sample.input);
    });
  }
});

describe("adversarial samples: bookkeeping", () => {
  test("ids are unique and every KNOWN_GAPS id names a sample", () => {
    const ids = [...SHOULD_REDACT, ...SHOULD_KEEP].map((sample) => sample.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect([...KNOWN_GAPS].filter((id) => !ids.includes(id))).toEqual([]);
  });

  test("KNOWN_GAPS matches what the redactor gets wrong today", () => {
    const summary = summarizeAdversarial(redact);
    const wrong = [...summary.missed, ...summary.falsePositives].sort();
    console.log(
      `adversarial samples: should redact ${summary.shouldRedact}, missed ${summary.missed.length}; ` +
        `should keep ${summary.shouldKeep}, false positives ${summary.falsePositives.length}`,
    );
    expect(wrong).toEqual([...KNOWN_GAPS].sort());
  });
});
