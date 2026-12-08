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
 * 2026-12-08, before merge: about fifty samples were added from the third
 * review round (forms the rules had not been tuned against), and the ones
 * the rules got wrong at that point were added to KNOWN_GAPS in the same
 * commit. That is the one allowed way for KNOWN_GAPS to grow: a new sample
 * arrives together with its gap. Two expectations changed in that commit,
 * see the header of adversarial-samples.ts.
 *
 * The last test prints one summary line: how many should be redacted and how
 * many are missed, how many should be kept and how many are hit.
 */

import { describe, expect, test } from "bun:test";
import { sanitizeSensitiveText } from "../src/sanitize.js";
import { SHOULD_KEEP, SHOULD_REDACT, sampleHolds, summarizeAdversarial } from "./adversarial-samples.js";

const KNOWN_GAPS = new Set<string>([
  // 中文地址：该打没打（3）
  "cn-addr-r25", "cn-addr-r26", "cn-addr-r32",
  // 英文地址：该打没打（6）
  "en-addr-r14", "en-addr-r16", "en-addr-r17", "en-addr-r19", "en-addr-r20", "en-addr-r26",
  // 英文地址，门牌号前是介词等：该打没打（7）
  "en-addr-lead-r01", "en-addr-lead-r02", "en-addr-lead-r03", "en-addr-lead-r04", "en-addr-lead-r05", "en-addr-lead-r06",
  "en-addr-lead-r07",
  // 英文地址，门牌号像年份：该打没打（2）
  "en-addr-year-r01", "en-addr-year-r02",
  // api key 只隔空格：该打没打（3）
  "key-space-r01", "key-space-r02", "key-space-r03",
  // 密码只隔空格：该打没打（2）
  "password-space-r01", "password-space-r02",
  // 分组卡号两边都是四位数：该打没打（2）
  "card-between-r01", "card-between-r02",
  // 手机号其他写法：该打没打（3）
  "phone-form-r01", "phone-form-r02", "phone-form-r03",
  // JSON 键 pass / passphrase：该打没打（2）
  "json-key-r05", "json-key-r06",
  // Basic 头：该打没打（1）
  "basic-r10",
  // 手机号：不该打被打（1）
  "phone-k14",
  // 密码：不该打被打（1）
  "password-k11",
  // 英文地址：不该打被打（7）
  "en-addr-k10", "en-addr-k11", "en-addr-k12", "en-addr-k14", "en-addr-k15", "en-addr-k25",
  "en-addr-k26",
  // 十位数：不该打被打（7）
  "ten-digit-k04", "ten-digit-k05", "ten-digit-k06", "ten-digit-k07", "ten-digit-k08", "ten-digit-k09",
  "ten-digit-k10",
  // 数量词加 road / lane / street：不该打被打（9）
  "en-compound-k01", "en-compound-k02", "en-compound-k03", "en-compound-k04", "en-compound-k05", "en-compound-k06",
  "en-compound-k07", "en-compound-k08", "en-compound-k09",
  // api key 只隔空格：不该打被打（2）
  "key-space-k01", "key-space-k02",
  // 密码只隔空格：不该打被打（3）
  "password-space-k01", "password-space-k02", "password-space-k03",
  // 「路」结尾的普通名词加 N 号：不该打被打（5）
  "cn-noun-road-k01", "cn-noun-road-k02", "cn-noun-road-k03", "cn-noun-road-k04", "cn-noun-road-k05",
  // 三数并列（分辨率数值）：不该打被打（2）
  "phone-triple-k01", "phone-triple-k02",
  // JSON 键：不该打被打（2）
  "json-key-k01", "json-key-k02",
  // 认证头字样的普通句子：不该打被打（2）
  "basic-k01", "basic-k02",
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
