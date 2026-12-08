/**
 * Boundary tests for src/sanitize.ts: what the redactor catches, what slips
 * through (misses) and what it wrongly removes (false positives).
 *
 * Every privacy sample is synthetic: phone numbers use the 1380013xxxx range,
 * ID numbers have a wrong check digit, card numbers fail the Luhn check, and
 * key-shaped strings carry EXAMPLE and are assembled from pieces so no
 * complete credential-looking literal sits in the source.
 *
 * Suspected bugs are pinned with test.failing (the correct expectation, which
 * fails today) next to a plain test that asserts the exact current output, so
 * the pin cannot pass for an unrelated reason.
 */

import { describe, expect, test } from "bun:test";
import { sanitizeCorpusEntries, sanitizeCorpusEntry, sanitizeSensitiveText } from "../src/sanitize.js";

const A = (...parts: string[]) => parts.join("");

function redact(text: string): string {
  return sanitizeSensitiveText(text).value;
}

// Fake values ---------------------------------------------------------------
const PHONE = "13800138000"; // 1380013 8000
const PHONE_2 = "13800131234";
const ID_BAD_CHECK = "110101199003071230"; // valid check digit would be 3
const ID_BAD_CHECK_X = "11010119900307123X";
const CARD_BAD_LUHN = "6222000000000000001";
const CARD_BAD_LUHN_16 = "4000000000000001";
const EMAIL = "fixture.owner@example.test";
const SK = A("sk-", "EXAMPLE", "000000000000000");
const SK_ANT = A("sk-ant-", "api03-", "EXAMPLE", "000000000000000");
const SK_LIVE = A("sk_", "live_", "EXAMPLE", "0000000000000000");
const GHP = A("gh", "p_", "EXAMPLE", "000000000000000000000000000");
const GLPAT = A("glpat", "-", "EXAMPLE", "00000000000");
const HF = A("hf", "_", "EXAMPLE", "0000000000000000");
const AIZA = A("AI", "za", "EXAMPLE", "0000000000000000000000000");
const AKIA = A("AK", "IA", "IOSFODNN7", "EXAMPLE");
const XOXB = A("xox", "b-", "0000000000-", "EXAMPLEEXAMPLE");
const JWT = A("eyJ", "hbGciOiJFWEFNUExFIn0", ".", "eyJ", "zdWIiOiJFWEFNUExFIn0", ".", "RVhBTVBMRV9TSUdOQVRVUkU");
const PASS = "EXAMPLEPASS0000";
const BASIC = A("ZXhhbXBs", "ZTpleGFtcGxl", "MDAwMA==");

// ---------------------------------------------------------------------------
// Caught today (regression guard)
// ---------------------------------------------------------------------------

const CAUGHT: Array<[string, string, string]> = [
  ["bare mobile", `电话${PHONE}`, PHONE],
  ["mobile inside Chinese", `我的号码是${PHONE}谢谢`, PHONE],
  ["mobile after +86 and space", `电话 +86 ${PHONE}`, PHONE],
  ["mobile in URL parameter", `https://x.test/?phone=${PHONE}&a=1`, PHONE],
  ["tel: link", `tel:${PHONE_2}`, PHONE_2],
  ["North American number", "call +1 (415) 555-2671", "555-2671"],
  ["email", `邮箱 ${EMAIL}`, EMAIL],
  ["mailto", `mailto:${EMAIL}`, EMAIL],
  ["email inside Chinese", `发到${EMAIL}吧`, EMAIL],
  ["English street address", "lives at 123 Main Street", "123 Main Street"],
  ["api_key=", `api_key=${PASS}`, PASS],
  ["API_KEY: (upper case, colon)", `API_KEY: ${PASS}`, PASS],
  ["password fullwidth colon", `password：${PASS}`, PASS],
  ["token in URL query", `https://x.test/cb?access_token=${PASS}&x=1`, PASS],
  ["secret is", `the secret is ${PASS}`, PASS],
  ["sk- key", SK, SK],
  ["sk- key inside Chinese", `密钥${SK}结束`, SK],
  ["sk-ant- key", SK_ANT, SK_ANT],
  ["env assignment", `OPENAI_API_KEY=${SK}`, SK],
  ["GitHub token", GHP, GHP],
  ["GitLab token", GLPAT, GLPAT],
  ["Hugging Face token", HF, HF],
  ["Google key in URL", `https://x.test/?key=${AIZA}`, AIZA],
  ["AWS access key", AKIA, AKIA],
  ["Slack token", XOXB, XOXB],
  ["JWT", `jwt ${JWT}`, JWT],
  ["Bearer header", `Authorization: Bearer ${PASS}`, PASS],
  ["URL credentials", "https://fixture-user:fixture-pass@example.test/repo.git", "fixture-pass"],
  ["private key block", A("-----BEGIN ", "PRIVATE", " KEY-----\nRVhBTVBMRQ==\n-----END ", "PRIVATE", " KEY-----"), "RVhBTVBMRQ=="],
];

describe("redacts the formats it claims", () => {
  test.each(CAUGHT)("%s", (_label, input, secret) => {
    const result = sanitizeSensitiveText(input);
    expect(result.value).not.toContain(secret);
    expect(result.count).toBeGreaterThanOrEqual(1);
  });

  test("count matches the number of replacements across patterns", () => {
    const result = sanitizeSensitiveText(`${EMAIL} ${PHONE} ${SK} ${GHP}`);
    expect(result.value).toBe("[EMAIL_REDACTED] [PHONE_REDACTED] [API_KEY_REDACTED] [GITHUB_TOKEN_REDACTED]");
    expect(result.count).toBe(4);
  });

  test("is idempotent: redacting twice changes nothing more", () => {
    const once = redact(`${EMAIL} ${PHONE} api_key=${PASS} ${JWT}`);
    const twice = sanitizeSensitiveText(once);
    expect(twice.value).toBe(once);
    expect(twice.count).toBe(0);
  });

  test("empty and whitespace input", () => {
    expect(sanitizeSensitiveText("")).toEqual({ value: "", count: 0 });
    expect(sanitizeSensitiveText(" \n\t")).toEqual({ value: " \n\t", count: 0 });
  });

  test("entry helpers redact text, file and sessionId and keep other fields", () => {
    const entry = {
      text: `call ${PHONE}`,
      role: "assistant" as const,
      timestamp: "2026-01-01T00:00:00Z",
      sessionId: `session-${EMAIL}`,
      source: "cc" as const,
      file: `${PHONE}.jsonl`,
    };
    const one = sanitizeCorpusEntry(entry);
    expect(one.value).toEqual({
      ...entry,
      text: "call [PHONE_REDACTED]",
      sessionId: "[EMAIL_REDACTED]", // the email rule also eats the "session-" prefix
      file: "[PHONE_REDACTED].jsonl",
    });
    expect(one.count).toBe(3);
    const many = sanitizeCorpusEntries([entry, entry]);
    expect(many.count).toBe(6);
    expect(entry.text).toBe(`call ${PHONE}`); // input not mutated
  });
});

// ---------------------------------------------------------------------------
// Left alone today (ordinary numbers and words)
// ---------------------------------------------------------------------------

const KEPT = [
  "2026年12月8日",
  "年份 1990 2026",
  "共计 12345678 元",
  "金额 ¥13,800,138,000",
  "版本 1.38.0013",
  "毫秒时间戳 1758176000000",
  "订单号 202612081234567",
  "ISBN 978-7-111-12345-6",
  "坐标 113.264385,23.129112",
  "价格 123 4567 890",
  "第 1 2 3 4 5 6 7 8 9 0 页",
  "v2 is the latest",
  "The token is fine",
  "password reset email",
  "the secret ingredient is love",
  "我们的 token 用量是 12345678",
  "order=1380013800012",
];

describe("does not touch ordinary numbers and words", () => {
  test.each(KEPT)("%s", (input) => {
    expect(sanitizeSensitiveText(input)).toEqual({ value: input, count: 0 });
  });
});

// ---------------------------------------------------------------------------
// Misses (pinned). Each group: the samples pass through unchanged today.
// ---------------------------------------------------------------------------

const MISSES: Record<string, Array<[string, string]>> = {
  "phone formats": [
    ["spaces 3-4-4", "电话 138 0013 8000"],
    ["dashes 3-4-4", "电话 138-0013-8000"],
    ["+86 with no space", `电话+86${PHONE}`],
    ["+86 with dashes", "电话 +86-138-0013-8000"],
    ["fullwidth digits", "电话１３８００１３８０００"],
    ["split by a line break", "电话138001\n38000"],
    ["mainland landline", "电话区号 020-12345678"],
  ],
  "ID card (no rule)": [
    ["18 digits", `身份证${ID_BAD_CHECK}`],
    ["ending in X", `身份证 ${ID_BAD_CHECK_X}`],
    ["grouped with spaces", "身份证 110101 19900307 1230"],
    ["fullwidth digits", "身份证１１０１０１１９９００３０７１２３０"],
  ],
  "bank card (no rule)": [
    ["19 digits", `卡号${CARD_BAD_LUHN}`],
    ["grouped 4-4-4-4-3", "卡号 6222 0000 0000 0000 001"],
    ["dashes", "卡号 6222-0000-0000-0000-001"],
    ["16 digits", `card ${CARD_BAD_LUHN_16}`],
  ],
  "email variants": [
    ["fullwidth at sign", "邮箱 fixture.owner＠example.test"],
    ["percent-encoded in URL", "https://x.test/?email=fixture.owner%40example.test"],
    ["[at] spelling", "邮箱 fixture.owner [at] example.test"],
  ],
  "Chinese address": [
    ["street + compound + unit", "住在北京市朝阳区建国路88号院3号楼2单元501室"],
    ["labelled address", "地址：广州市天河区珠江新城华夏路10号"],
  ],
  "password and key wording": [
    ["密码 with colon", `密码：${PASS}`],
    ["密码是", `密码是 ${PASS}`],
    ["apikey with a space", `apikey ${PASS}`],
    ["quoted password with spaces", "password=\"EXAMPLE pass 0000\""],
    ["Stripe-style sk_live_", SK_LIVE],
    ["Basic auth header", `Authorization: Basic ${BASIC}`],
  ],
};

describe("misses", () => {
  for (const [group, samples] of Object.entries(MISSES)) {
    test.failing(`pinned miss: ${group} should be redacted`, () => {
      for (const [, input] of samples) expect(sanitizeSensitiveText(input).count).toBeGreaterThan(0);
    });

    test(`current behaviour (pinned miss): ${group} passes through unchanged`, () => {
      for (const [label, input] of samples) {
        expect({ label, ...sanitizeSensitiveText(input) }).toEqual({ label, value: input, count: 0 });
      }
    });
  }

  // A key wrapped across two lines leaks its first half; the second half is
  // only hidden because the 10-digit tail happens to look like a phone number.
  test.failing("pinned miss: a key wrapped across lines should be fully redacted", () => {
    expect(redact(A("sk-", "EXAMPLE", "0000\n0000000000"))).not.toContain("EXAMPLE");
  });

  test("current behaviour (pinned miss): wrapped key keeps its first line", () => {
    expect(redact(A("sk-", "EXAMPLE", "0000\n0000000000"))).toBe(A("sk-", "EXAMPLE", "0000\n[PHONE_REDACTED]"));
  });
});

// ---------------------------------------------------------------------------
// False positives (pinned)
// ---------------------------------------------------------------------------

// The address rule is case-insensitive, lets [\w\s]+ run across words and
// line breaks, and has no word boundary before the street suffix, so any
// number followed by a word ending in st/rd/dr/ln/ct/ave is swallowed.
const ADDRESS_FALSE_POSITIVES: Array<[string, string]> = [
  ["Read 3 books last week", "Read [ADDRESS_REDACTED] week"],
  ["Top 10 best tools", "Top [ADDRESS_REDACTED] tools"],
  ["step 2 is the hard part", "step [ADDRESS_REDACTED] part"],
  ["I have 2 dogs and 3 cats at least", "I have [ADDRESS_REDACTED]"],
  ["In 2024 I moved to a new Court", "In [ADDRESS_REDACTED]"],
  ["Chapter 1\nThe first", "Chapter [ADDRESS_REDACTED]"],
  ["We shipped 3 features in the first week", "We shipped [ADDRESS_REDACTED] week"],
];

// Any run of exactly ten digits matches the North American phone rule,
// including Unix timestamps in seconds and plain counts.
const TEN_DIGIT_FALSE_POSITIVES: Array<[string, string]> = [
  ["created_at 1733650000 ok", "created_at [PHONE_REDACTED] ok"],
  ["订单量 1234567890 单", "订单量 [PHONE_REDACTED] 单"],
  ["2025-12-08 13:45:00 1234567890", "2025-12-08 13:45:00 [PHONE_REDACTED]"],
];

describe("false positives", () => {
  test.failing("pinned false positive: ordinary English with a number is not an address", () => {
    for (const [input] of ADDRESS_FALSE_POSITIVES) expect(redact(input)).toBe(input);
  });

  test("current behaviour (pinned false positive): address rule swallows ordinary English", () => {
    for (const [input, output] of ADDRESS_FALSE_POSITIVES) expect(redact(input)).toBe(output);
  });

  test.failing("pinned false positive: ten-digit timestamps and counts are not phone numbers", () => {
    for (const [input] of TEN_DIGIT_FALSE_POSITIVES) expect(redact(input)).toBe(input);
  });

  test("current behaviour (pinned false positive): ten-digit numbers become [PHONE_REDACTED]", () => {
    for (const [input, output] of TEN_DIGIT_FALSE_POSITIVES) expect(redact(input)).toBe(output);
  });
});

// ---------------------------------------------------------------------------
// Performance (pinned)
// ---------------------------------------------------------------------------

// The address rule backtracks over every following word for every digit, so
// text made of many short numbers ("1 2 3 ..." tables, logs) costs time that
// grows with the square of its length. Eight times the input should cost
// about 8x the time (text of the same size made of "1 word" pairs measures
// about 8.4x here); today it costs 55-70x.
let cachedRatio: number | undefined;
function scalingRatio(): number {
  if (cachedRatio !== undefined) return cachedRatio;
  const time = (chars: number) => {
    const text = "1 ".repeat(chars / 2);
    const start = performance.now();
    sanitizeSensitiveText(text);
    return performance.now() - start;
  };
  time(4_000); // warm up the regex engine
  const small = Math.min(time(10_000), time(10_000), time(10_000));
  const large = time(80_000);
  cachedRatio = large / Math.max(small, 0.5);
  return cachedRatio;
}

describe("performance", () => {
  test.failing("pinned: redaction time grows roughly linearly with input made of many numbers", () => {
    expect(scalingRatio()).toBeLessThan(24);
  }, 30_000);

  test("current behaviour (pinned): 8x more numeric text costs more than 24x the time", () => {
    expect(scalingRatio()).toBeGreaterThan(24);
  }, 30_000);

  test("ordinary prose of the same size stays fast", () => {
    const text = "我今天写了一篇文章，讲 AI 工具怎么用。".repeat(20_000);
    const start = performance.now();
    sanitizeSensitiveText(text);
    expect(performance.now() - start).toBeLessThan(2_000);
  });
});
