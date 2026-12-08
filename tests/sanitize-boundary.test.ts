/**
 * Boundary tests for src/sanitize.ts: what the redactor catches, what slips
 * through (misses) and what it wrongly removes (false positives).
 *
 * Every privacy sample is synthetic and obviously fake: phone numbers are
 * 1380013 8000 (the textbook example number); North American numbers use the
 * fictional 555-01xx range; ID numbers use region code 99 (no such province);
 * card numbers start with 9 (no card network) or are the public test number
 * 4242 4242 4242 4242; key-shaped strings carry EXAMPLE and are assembled from
 * pieces so no complete credential-looking literal sits in the source.
 */

import { describe, expect, test } from "bun:test";
import { sanitizeCorpusEntries, sanitizeCorpusEntry, sanitizeSensitiveText } from "../src/sanitize.js";

const A = (...parts: string[]) => parts.join("");

function redact(text: string): string {
  return sanitizeSensitiveText(text).value;
}

// Fake values ---------------------------------------------------------------
const PHONE = "13800138000"; // 1380013 8000
const ID_FAKE = "990101199001010019"; // region 99 does not exist; check digit valid
const ID_FAKE_X = "99010119900101006X";
const ID_BAD_CHECK = "990101199001010010"; // wrong check digit: kept
const ID_BAD_CHECK_X = "99010119900101001X";
const CARD_FAKE = "9000000000000000001"; // starts with 9 (no card network), passes Luhn
const CARD_FAKE_16 = "4242424242424242"; // public card-network test number
const CARD_BAD_LUHN = "9000000000000000002"; // fails Luhn: kept
const CARD_BAD_LUHN_16 = "4242424242424241";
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
  ["tel: link", `tel:${PHONE}`, PHONE],
  ["North American number", "call +1 (415) 555-0123", "555-0123"],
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
    const once = redact(`${EMAIL} ${PHONE} api_key=${PASS} ${JWT} 身份证${ID_FAKE} 卡号${CARD_FAKE} 密码：${PASS} 住在北京市朝阳区建国路88号 lives at 123 Main Street call 4155550123`);
    expect(once).not.toMatch(/\d{4}/);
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

  test("a numeric sessionId is treated as text instead of throwing", () => {
    const entry = {
      text: "hello",
      role: "user" as const,
      timestamp: "2026-01-01T00:00:00Z",
      sessionId: 12345 as unknown as string,
      source: "cc" as const,
      file: "a.jsonl",
    };
    expect(sanitizeCorpusEntry(entry)).toEqual({ value: { ...entry, sessionId: "12345" }, count: 0 });
  });
});

// ---------------------------------------------------------------------------
// Left alone (ordinary numbers and words)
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
  // An 18-digit number whose ID check digit does not hold is not an ID
  // (order numbers, serials).
  `编号${ID_BAD_CHECK}`,
  `编号 ${ID_BAD_CHECK_X}`,
  // 16-19 digits that fail the Luhn check are not a card number.
  `单号${CARD_BAD_LUHN}`,
  `ref ${CARD_BAD_LUHN_16}`,
  // Wording close to the new password / key rules.
  "密码是不是太简单",
  "口令为空",
  "api key settings",
  "your api key documentation",
  // Chinese road without a house number, or a number with no administrative
  // area, is not treated as an address.
  "朝阳区建国路",
  "广州市区走了10号线",
  // English: lowercase street names are not recognised (see README).
  "PO Box 12",
  "幸福小区5栋302",
];

describe("does not touch ordinary numbers and words", () => {
  test.each(KEPT)("%s", (input) => {
    expect(sanitizeSensitiveText(input)).toEqual({ value: input, count: 0 });
  });
});

// ---------------------------------------------------------------------------
// Formerly missed (PR #2 miss table), one assertion per sample
// ---------------------------------------------------------------------------

// [label, input, text that must be gone, expected output]
const FORMER_MISSES: Array<[string, string, string, string]> = [
  ["phone: spaces 3-4-4", "电话 138 0013 8000", "0013", "电话 [PHONE_REDACTED]"],
  ["phone: dashes 3-4-4", "电话 138-0013-8000", "0013", "电话 [PHONE_REDACTED]"],
  ["phone: +86 with no space", `电话+86${PHONE}`, PHONE, "电话[PHONE_REDACTED]"],
  ["phone: 0086 with no space", `电话0086${PHONE}`, PHONE, "电话[PHONE_REDACTED]"],
  ["phone: +86 with dashes", "电话 +86-138-0013-8000", "0013", "电话 [PHONE_REDACTED]"],
  ["phone: fullwidth digits", "电话１３８００１３８０００", "１３８００", "电话[PHONE_REDACTED]"],
  ["phone: fullwidth 0086 prefix", "电话００８６１３８００１３８０００", "１３８００", "电话[PHONE_REDACTED]"],
  ["phone: split by a line break", "电话138001\n38000", "138001", "电话[PHONE_REDACTED]"],
  ["phone: mainland landline", "电话区号 020-12345678", "12345678", "电话区号 [PHONE_REDACTED]"],
  ["ID: 18 digits", `身份证${ID_FAKE}`, ID_FAKE, "身份证[ID_REDACTED]"],
  ["ID: ending in X", `身份证 ${ID_FAKE_X}`, ID_FAKE_X, "身份证 [ID_REDACTED]"],
  ["ID: grouped with spaces", "身份证 990101 19900101 0019", "19900101", "身份证 [ID_REDACTED]"],
  ["ID: fullwidth digits", "身份证９９０１０１１９９００１０１００１９", "９９０１０１", "身份证[ID_REDACTED]"],
  ["card: 19 digits", `卡号${CARD_FAKE}`, CARD_FAKE, "卡号[CARD_REDACTED]"],
  ["card: grouped 4-4-4-4-3", "卡号 9000 0000 0000 0000 001", "9000", "卡号 [CARD_REDACTED]"],
  ["card: dashes", "卡号 9000-0000-0000-0000-001", "9000", "卡号 [CARD_REDACTED]"],
  ["card: 16 digits", `card ${CARD_FAKE_16}`, CARD_FAKE_16, "card [CARD_REDACTED]"],
  ["email: fullwidth at sign", "邮箱 fixture.owner＠example.test", "fixture.owner", "邮箱 [EMAIL_REDACTED]"],
  ["email: percent-encoded in URL", "https://x.test/?email=fixture.owner%40example.test", "fixture.owner", "https://x.test/?email=[EMAIL_REDACTED]"],
  ["email: [at] spelling", "邮箱 fixture.owner [at] example.test", "fixture.owner", "邮箱 [EMAIL_REDACTED]"],
  ["address: street + compound + unit", "住在北京市朝阳区建国路88号院3号楼2单元501室", "建国路", "住在[ADDRESS_REDACTED]"],
  ["address: labelled", "地址：广州市天河区珠江新城华夏路10号", "华夏路", "地址：[ADDRESS_REDACTED]"],
  ["password: 密码 with colon", `密码：${PASS}`, PASS, "[SECRET_REDACTED]"],
  ["password: 密码是", `密码是 ${PASS}`, PASS, "[SECRET_REDACTED]"],
  ["password: 口令为", "口令为 abcd1234", "abcd1234", "[SECRET_REDACTED]"],
  ["key: apikey with a space", `apikey ${PASS}`, PASS, "[SECRET_REDACTED]"],
  ["key: api key with a space", `api key ${PASS}`, PASS, "[SECRET_REDACTED]"],
  ["key: api-key with a colon", `api-key: ${PASS}`, PASS, "[SECRET_REDACTED]"],
  ["password: quoted value with spaces", "password=\"EXAMPLE pass 0000\"", "EXAMPLE pass", "[SECRET_REDACTED]"],
  ["key: Stripe-style sk_live_", SK_LIVE, SK_LIVE, "[API_KEY_REDACTED]"],
  ["key: Stripe-style sk_test_", A("sk_", "test_", "EXAMPLE", "00000000"), "EXAMPLE", "[API_KEY_REDACTED]"],
  ["auth: Basic header", `Authorization: Basic ${BASIC}`, BASIC, "Authorization: Basic [TOKEN_REDACTED]"],
  ["key: wrapped across two lines", A("sk-", "EXAMPLE", "0000\n0000000000"), "EXAMPLE", "[API_KEY_REDACTED]"],
];

describe("formerly missed formats are redacted", () => {
  test.each(FORMER_MISSES)("%s", (_label, input, secret, output) => {
    const result = sanitizeSensitiveText(input);
    expect(result.value).not.toContain(secret);
    expect(result.value).toBe(output);
    expect(result.count).toBe(1);
  });

  test("more address forms: verbs before the address stay, English with CJK street names is caught", () => {
    expect(redact("我昨天去了北京市朝阳区建国路88号")).toBe("我昨天去了[ADDRESS_REDACTED]");
    expect(redact("lives at 88 中山 Road")).toBe("lives at [ADDRESS_REDACTED]");
    expect(redact("350 5th Ave")).toBe("[ADDRESS_REDACTED]");
    expect(redact("12B Baker Street")).toBe("[ADDRESS_REDACTED]");
  });

  test("a ten-digit number after a phone word is redacted and the word stays", () => {
    expect(redact("call me at 4155550123")).toBe("call me at [PHONE_REDACTED]");
    expect(redact("tel:4155550123")).toBe("tel:[PHONE_REDACTED]");
    expect(redact("电话 4155550123")).toBe("电话 [PHONE_REDACTED]");
    expect(redact("415-555-0123")).toBe("[PHONE_REDACTED]");
  });

  test("a wrapped key does not swallow an ordinary next line", () => {
    expect(redact(A("sk-", "EXAMPLE", "000000000000000\nThen 2024 went"))).toBe("[API_KEY_REDACTED]\nThen 2024 went");
  });

  test("a short sk- word is not a key", () => {
    expect(redact("we use sk-learn here")).toBe("we use sk-learn here");
  });
});

// ---------------------------------------------------------------------------
// Former false positives (PR #2 false-positive table), one assertion each
// ---------------------------------------------------------------------------

const FORMER_FALSE_POSITIVES = [
  // Address rule: suffix must be a whole word after capitalised name words on
  // the same line.
  "Read 3 books last week",
  "Top 10 best tools",
  "step 2 is the hard part",
  "I have 2 dogs and 3 cats at least",
  "In 2024 I moved to a new Court",
  "Chapter 1\nThe first",
  "We shipped 3 features in the first week",
  // Ten-digit rule: needs separators or a phone word.
  "created_at 1733650000 ok",
  "订单量 1234567890 单",
  "2025-12-08 13:45:00 1234567890",
];

describe("former false positives are left alone", () => {
  test.each(FORMER_FALSE_POSITIVES)("%s", (input) => {
    expect(sanitizeSensitiveText(input)).toEqual({ value: input, count: 0 });
  });
});

// ---------------------------------------------------------------------------
// Performance
// ---------------------------------------------------------------------------

// Every rule now does bounded work per character, so eight times the input
// should cost about eight times the time (it used to cost 55-70x because the
// old address rule backtracked over every following word for every digit).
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
  test("redaction time grows roughly linearly with input made of many numbers", () => {
    expect(scalingRatio()).toBeLessThan(24);
  }, 30_000);

  test("400,000 characters of plain digits are redacted in under 2 seconds", () => {
    const text = "1".repeat(400_000);
    const start = performance.now();
    sanitizeSensitiveText(text);
    expect(performance.now() - start).toBeLessThan(2_000);
  }, 30_000);

  test("400,000 characters of '1 1 1 ...' are redacted in under 2 seconds", () => {
    const text = "1 ".repeat(200_000);
    const start = performance.now();
    sanitizeSensitiveText(text);
    expect(performance.now() - start).toBeLessThan(2_000);
  }, 30_000);

  test("400,000 characters of address-like Chinese are redacted in under 2 seconds", () => {
    const text = "市区县路".repeat(100_000);
    const start = performance.now();
    sanitizeSensitiveText(text);
    expect(performance.now() - start).toBeLessThan(2_000);
  }, 30_000);

  test("ordinary prose of the same size stays fast", () => {
    const text = "我今天写了一篇文章，讲 AI 工具怎么用。".repeat(20_000);
    const start = performance.now();
    sanitizeSensitiveText(text);
    expect(performance.now() - start).toBeLessThan(2_000);
  });
});

// Round 2 ---------------------------------------------------------------------
const TEST_CARD = CARD_FAKE_16;
const TEST_CARD_GROUPED = "4242 4242 4242 4242";

describe("round 2: grouped card numbers next to other numbers", () => {
  test.each([
    ["expiry after the card", `卡号 ${TEST_CARD_GROUPED} 12/28`, "卡号 [CARD_REDACTED] 12/28"],
    ["expiry month after the card, space only", `卡号 ${TEST_CARD_GROUPED} 12 28`, "卡号 [CARD_REDACTED] 12 28"],
    ["amount before the card", `金额 2000 ${TEST_CARD_GROUPED}`, "金额 2000 [CARD_REDACTED]"],
    ["amount before and expiry after", `2000 ${TEST_CARD_GROUPED} 12/28`, "2000 [CARD_REDACTED] 12/28"],
    ["dash-grouped card with a dashed amount before", `1000-${TEST_CARD.slice(0, 4)}-4242-4242-4242`, "1000-[CARD_REDACTED]"],
    ["two cards in one run", `${TEST_CARD_GROUPED} ${TEST_CARD_GROUPED}`, "[CARD_REDACTED] [CARD_REDACTED]"],
  ])("%s", (_label, input, output) => {
    expect(redact(input)).toBe(output);
  });

  test.each([
    ["four-digit groups that fail Luhn", "4242 4242 4242 4241 12/28"],
    ["short groups of digits", "价格 123 4567 890"],
    ["single digits", "1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6"],
    ["dates and times", "2026 12 08 0610 0611"],
  ])("keeps %s", (_label, input) => {
    expect(redact(input)).toBe(input);
  });

  test("many four-digit groups in one run stay fast", () => {
    const text = `${TEST_CARD_GROUPED} `.repeat(25_000);
    const start = performance.now();
    const out = redact(text);
    expect(performance.now() - start).toBeLessThan(2_000);
    expect(out).not.toContain("4242");
  }, 30_000);
});

describe("round 2: mobile numbers without catching rows and columns of numbers", () => {
  test.each([
    ["one line break inside", `电话138001\n38000`, "电话[PHONE_REDACTED]"],
    ["spaced 3-4-4 after a phone word", "手机 138 0013 8000", "手机 [PHONE_REDACTED]"],
    ["spaced 3-4-4 after +86", "+86 138 0013 8000", "[PHONE_REDACTED]"],
    ["spaced 3-4-4 after an English phone word", "call me: 138 0013 8000", "call me: [PHONE_REDACTED]"],
    ["dashed 3-4-4 with no phone word", "138-0013-8000", "[PHONE_REDACTED]"],
  ])("%s", (_label, input, output) => {
    expect(redact(input)).toBe(output);
  });

  test.each([
    ["a column of small numbers (six lines, eleven digits)", "13\n50\n20\n10\n80\n6"],
    ["a column where two lines add up to 11 digits", "12\n13800\n138000\n40\n50\n60"],
    ["two line breaks inside eleven digits", "13\n8001\n38000"],
    ["three numbers side by side", "150 2000 3000"],
    ["a row of numbers after a phone word", "电话费 150 2000 3000 4000"],
    ["a phone-shaped run after other numbers", "1000 2000 3000 138 0013 8000"],
    ["3-3-5 spacing", "电话 138 001 38000"],
  ])("keeps %s", (_label, input) => {
    expect(redact(input)).toBe(input);
  });
});

describe("round 3: the column limit applies only to a number with a line break inside", () => {
  test.each([
    ["a column of phone numbers, one per line", "13800138000\n13800138001", "[PHONE_REDACTED]\n[PHONE_REDACTED]"],
    ["a phone on the line after a number", "订单 12345\n13800138000", "订单 12345\n[PHONE_REDACTED]"],
    ["a phone on the line before a number", "13800138000\n2 点以后打", "[PHONE_REDACTED]\n2 点以后打"],
    ["a wrapped phone with words around it", "名单\n13800\n138000\n以上", "名单\n[PHONE_REDACTED]\n以上"],
  ])("redacts %s", (_label, input, output) => {
    expect(redact(input)).toBe(output);
  });

  test.each([
    ["a wrapped eleven digits with a number on the line before", "7\n13800\n138000"],
    ["a wrapped eleven digits with a number on the line after", "13800\n138000\n12"],
  ])("keeps %s", (_label, input) => {
    expect(redact(input)).toBe(input);
  });
});

describe("round 3: a spaced 3-4-4 mobile number with no phone word", () => {
  // Round 2 left these alone; round 3 redacts them when the first group is a
  // mobile prefix in use (MOBILE_PREFIXES in src/sanitize.ts).
  test.each([
    ["on its own", "138 0013 8000", "[PHONE_REDACTED]"],
    ["after 我的是", "我的是 138 0013 8000", "我的是 [PHONE_REDACTED]"],
    ["one group a whole ten, the other not", "139 2000 3001", "[PHONE_REDACTED]"],
    ["a 19x prefix", "199 0013 8000", "[PHONE_REDACTED]"],
    // Two groups that merely end in 0 are a phone number: only multiples of 50
    // and common pixel sizes read as amounts or sizes.
    ["both later groups whole tens but not multiples of 50", "139 2010 3020", "[PHONE_REDACTED]"],
    ["a multiple of 50 written with a leading zero", "138 0050 8000", "[PHONE_REDACTED]"],
  ])("redacts %s", (_label, input, output) => {
    expect(redact(input)).toBe(output);
  });

  test.each([
    ["a first group that is no mobile prefix (154)", "154 0013 8000"],
    ["a first group that is a satellite prefix (174)", "174 0013 8000"],
    ["price tiers: both later groups whole hundreds", "139 2000 3000"],
    ["both later groups multiples of 50", "139 2050 3150"],
    ["pixel sizes that are not round", "配置 185 2048 4096"],
    ["a canvas size after a valid prefix", "画布 138 1024 2048"],
    ["a screen size after a valid prefix", "分辨率 192 1080 1920"],
    ["two spaces between groups with no phone word", "138  0013  8000"],
    ["another number right after", "138 0013 8000 5"],
  ])("keeps %s", (_label, input) => {
    expect(redact(input)).toBe(input);
  });
});

describe("round 3: four-digit windows inside a row of numbers", () => {
  test.each([
    ["a window in the middle of six years", "年份 1961 1962 1963 1964 1965 1966"],
    ["a window in the middle of eight numbers", "数值 6500 5090 9227 6691 7184 5796 5810 3843 等"],
  ])("keeps %s", (_label, input) => {
    expect(redact(input)).toBe(input);
  });

  test.each([
    ["two grouped cards one after another", `${TEST_CARD_GROUPED} ${TEST_CARD_GROUPED}`, "[CARD_REDACTED] [CARD_REDACTED]"],
    ["three grouped cards one after another (the middle one is found from its neighbours)", `${TEST_CARD_GROUPED} ${TEST_CARD_GROUPED} ${TEST_CARD_GROUPED}`, "[CARD_REDACTED] [CARD_REDACTED] [CARD_REDACTED]"],
    ["a grouped card after an amount", `转 5000 ${TEST_CARD_GROUPED} 收`, "转 5000 [CARD_REDACTED] 收"],
    ["a grouped card before an expiry month", `${TEST_CARD_GROUPED} 12`, "[CARD_REDACTED] 12"],
  ])("redacts %s", (_label, input, output) => {
    expect(redact(input)).toBe(output);
  });
});

describe("round 3: JSON values with escapes or the other kind of quote", () => {
  test.each([
    ["an escaped double quote", '{"password": "Fake\\"Pass0000", "user": "demo"}', '{"password": "[SECRET_REDACTED]", "user": "demo"}'],
    ["a single quote inside double quotes", `{"password": "Fake'Pass0000", "user": "demo"}`, '{"password": "[SECRET_REDACTED]", "user": "demo"}'],
    ["a double quote inside single quotes", `{'password': 'Fake"Pass0000', 'user': 'demo'}`, `{'password': '[SECRET_REDACTED]', 'user': 'demo'}`],
    ["an escaped backslash right before the closing quote", '{"password": "FakePass0000\\\\", "user": "demo"}', '{"password": "[SECRET_REDACTED]", "user": "demo"}'],
  ])("redacts only the value: %s", (_label, input, output) => {
    expect(redact(input)).toBe(output);
  });
});

describe("round 3: 密码 with only a space before the value", () => {
  test.each([
    ["a date", "密码 2024-12-08 改过"],
    ["a word followed by 报错", "密码 error123 报错"],
    ["a word followed by 过期了", "密码 token2024 过期了"],
  ])("keeps %s", (_label, input) => {
    expect(redact(input)).toBe(input);
  });

  test.each([
    ["a value followed by other words", "密码 FakePass0000 记一下", "[SECRET_REDACTED] 记一下"],
    ["a value at the end", "密码 FakePass0000", "[SECRET_REDACTED]"],
  ])("redacts %s", (_label, input, output) => {
    expect(redact(input)).toBe(output);
  });
});

describe("round 3: English addresses with mixed case, and prose that only looks like one", () => {
  test.each([
    ["a capitalised name with a lowercase suffix", "45 Oak st", "[ADDRESS_REDACTED]"],
    ["Main street", "lives at 123 Main street", "lives at [ADDRESS_REDACTED]"],
    ["lowercase after at", "lives at 123 main street", "lives at [ADDRESS_REDACTED]"],
    ["lowercase after to", "ship to 42 oak ln please", "ship to [ADDRESS_REDACTED] please"],
    // A preposition or article before the house number does not make a strong
    // suffix less of an address (these were left alone for a while; main
    // redacted them).
    ["a house number after in", "in 24 main street fell", "in [ADDRESS_REDACTED] fell"],
    ["a house number after from", "moved from 12 Oak Road to here", "moved from [ADDRESS_REDACTED] to here"],
    ["a house number after on", "we live on 77 Elm Street", "we live on [ADDRESS_REDACTED]"],
    ["a house number after of", "the address of 66 Mill Road", "the address of [ADDRESS_REDACTED]"],
    ["a house number shaped like a year", "ship to 2020 Main Street", "ship to [ADDRESS_REDACTED]"],
    ["a street name that only starts like a unit", "12 Dayton Street", "[ADDRESS_REDACTED]"],
    ["a lowercase street name that only starts like a unit", "lives at 8 yearwood lane", "lives at [ADDRESS_REDACTED]"],
    ["a lowercase house number shaped like a year", "2024 main street fell", "[ADDRESS_REDACTED] fell"],
  ])("redacts %s", (_label, input, output) => {
    expect(redact(input)).toBe(output);
  });

  test.each([
    ["a year after in", "in 2024 main street fell"],
    ["a time unit after the number", "2 hour road trip"],
    ["a year count after the number", "10 year road map"],
    ["a day count before lane", "3 day lane closure"],
    ["round-the-clock parking", "24 hour street parking"],
    ["a percentage", "100 percent street legal"],
    ["a capitalised time unit", "A 2 Hour Road Trip"],
    ["a capitalised year count", "The 10 Year Road Map"],
    ["a year after since", "since 1999 Main Street changed"],
    ["a count before a weak suffix", "I have 2 Google Drive accounts"],
    ["a capitalised number word in front", "Chapter 2 The Road"],
    ["a time unit as the name word", "5 pm road closes"],
    ["a superlative as the name word", "3 worst road trips"],
  ])("keeps %s", (_label, input) => {
    expect(redact(input)).toBe(input);
  });
});

describe("round 3: more phone separators", () => {
  test.each([
    ["a long dash", "电话 138—0013—8000", "电话 [PHONE_REDACTED]"],
    ["an en dash", "电话 138–0013–8000", "电话 [PHONE_REDACTED]"],
    ["a middle dot", "138·0013·8000", "[PHONE_REDACTED]"],
    ["a katakana middle dot", "138・0013・8000", "[PHONE_REDACTED]"],
    ["underscores", "手机：138_0013_8000。", "手机：[PHONE_REDACTED]。"],
  ])("redacts %s", (_label, input, output) => {
    expect(redact(input)).toBe(output);
  });

  test.each([
    ["underscores inside a file name", "img_138_0013_8000.jpg"],
    ["another number after a long dash", "138—0013—8000—12"],
    ["another number before a long dash", "12—138—0013—8000"],
  ])("keeps %s", (_label, input) => {
    expect(redact(input)).toBe(input);
  });
});

describe("round 3: cards split by double spaces or dots", () => {
  test.each([
    ["double spaces", "card 4242  4242  4242  4242", "card [CARD_REDACTED]"],
    ["triple spaces", "卡号 4242   4242   4242   4242 有效期", "卡号 [CARD_REDACTED] 有效期"],
    ["dots", "card 4242.4242.4242.4242", "card [CARD_REDACTED]"],
  ])("redacts %s", (_label, input, output) => {
    expect(redact(input)).toBe(output);
  });

  test.each([
    ["dots that fail Luhn", "4242.4242.4242.4241"],
    ["a number before the dots", "1.4242.4242.4242.4242"],
    ["another group after the double spaces", "4242  4242  4242  4242  9999"],
    ["mixed separators", "4242 4242  4242  4242"],
  ])("keeps %s", (_label, input) => {
    expect(redact(input)).toBe(input);
  });
});

describe("round 3: more Stripe-style key prefixes", () => {
  test.each([
    ["a restricted rk_live_ key", A("rk_", "live_", "EXAMPLE", "0000000000")],
    ["a restricted rk_test_ key", A("rk_", "test_", "EXAMPLE", "0000000000")],
    ["a webhook whsec_ secret", A("wh", "sec_", "EXAMPLE", "0000000000")],
    ["an uppercase SK_LIVE_ key", A("SK_", "LIVE_", "EXAMPLE", "0000000000")],
  ])("redacts %s", (_label, input) => {
    expect(redact(input)).toBe("[API_KEY_REDACTED]");
  });

  test.each([
    ["a publishable pk_live_ key", A("pk_", "live_", "EXAMPLE", "0000000000")],
    ["a whsec_ word too short to be a key", "whsec_short"],
    ["whsec_ inside a longer name", A("my_", "wh", "sec_", "EXAMPLE", "0000000000")],
  ])("keeps %s", (_label, input) => {
    expect(redact(input)).toBe(input);
  });
});

describe("round 3: more Basic auth forms", () => {
  test.each([
    ["a header setter with quoted arguments", `headers.set('Authorization', 'Basic ${BASIC}')`, "headers.set('Authorization', 'Basic [TOKEN_REDACTED]')"],
    ["url-safe base64", `Authorization: Basic ${A("ZXhhbXBs", "ZTpleGFt_-MDAw")}`, "Authorization: Basic [TOKEN_REDACTED]"],
  ])("redacts %s", (_label, input, output) => {
    expect(redact(input)).toBe(output);
  });

  test("keeps prose with a comma after Authorization", () => {
    const input = "Authorization, Basic authentication and tokens";
    expect(redact(input)).toBe(input);
  });
});

describe("round 3: more password forms", () => {
  test.each([
    ["密码 with nothing in between", `密码${PASS}`, "[SECRET_REDACTED]"],
    ["密码就是", `密码就是${PASS}`, "[SECRET_REDACTED]"],
    ["密码改成了", `密码改成了${PASS}`, "[SECRET_REDACTED]"],
    ["password with only a space", `password ${A("Example", "Pass", "0000")}`, "[SECRET_REDACTED]"],
    ["pass with a colon", `pass: ${PASS}`, "[SECRET_REDACTED]"],
    ["passcode with a colon", `passcode: ${PASS}`, "[SECRET_REDACTED]"],
  ])("redacts %s", (_label, input, output) => {
    expect(redact(input)).toBe(output);
  });

  test.each([
    ["密码 with a short value and nothing in between", "密码MD5加密"],
    ["密码 with digits only and nothing in between", "密码123456789"],
    ["a link after 密码", "重置密码:https://example.test/reset 点这里"],
    ["password with a lower-case word and a year", "password reset2024"],
    ["pass with a word and no digit", "pass: everything"],
    ["boarding pass is", "boarding pass is required"],
  ])("keeps %s", (_label, input) => {
    expect(redact(input)).toBe(input);
  });
});

describe("round 3: api key with only a space or 是", () => {
  test.each([
    ["是 in between", `api key 是 ${A("EXAMPLE", "KEY", "0000000000")}`, "[SECRET_REDACTED]"],
    ["an upper-case value with no digit", `apikey ${A("EXAMPLE", "KEY_NO_DIGITS")}`, "[SECRET_REDACTED]"],
    ["an 11-character value after a space", `api key ${A("EXAMPLE", "1234")}`, "[SECRET_REDACTED]"],
    ["a 12-character value after a space", `the apikey ${A("EXAMPLE", "12345")} works`, "the [SECRET_REDACTED] works"],
    ["a 12-character value after 为", `API KEY 为 ${A("EXAMPLE", "KEY99")}`, "[SECRET_REDACTED]"],
  ])("redacts %s", (_label, input, output) => {
    expect(redact(input)).toBe(output);
  });

  test.each([
    ["a short word with a year", "the api key rotation2024 policy"],
    ["a short setting name", "api key v2-settings page"],
    ["a long lower-case word", "api key internationalization"],
    ["a long word with a year", "api key management2025 guide"],
    ["a long word with one digit", "the api key authentication2 flow"],
    ["a version tag", "api key V3 documentation"],
    ["digits only", "api key 12345678 个字符以上"],
  ])("keeps %s", (_label, input) => {
    expect(redact(input)).toBe(input);
  });
});

describe("round 3: more English street suffixes", () => {
  test.each([
    ["Parkway", "77 Example Parkway"],
    ["Circle", "9 Example Circle"],
    ["Square", "9 Example Square"],
    ["Crescent", "12 Example Crescent"],
    ["Close", "12 Example Close"],
    ["Gardens", "Flat 3, 12 Example Gardens"],
  ])("redacts a %s", (_label, input) => {
    expect(redact(input)).not.toContain("Example");
  });

  test.each([
    ["Square as a plain word", "a 4 Square grid"],
    ["Close with no name word", "We came 2 Close"],
  ])("keeps %s", (_label, input) => {
    expect(redact(input)).toBe(input);
  });
});

describe("round 3: more Chinese address forms", () => {
  test.each([
    ["a numbered 一道 road", "某某市某某区某某南一道8号", "[ADDRESS_REDACTED]"],
    ["甲 before the house number", "某某市某某区某某大街甲6号", "[ADDRESS_REDACTED]"],
    ["a house number in Chinese numerals", "某某市某某区某某路八十八号", "[ADDRESS_REDACTED]"],
    ["a direction after 大道", "某某区某某大道中99号", "[ADDRESS_REDACTED]"],
    ["a lettered building with a room number", "某某市某某路103号某某广场A座1201", "[ADDRESS_REDACTED]"],
    ["a room number right after 栋", "某某市某某路12号大院3栋402", "[ADDRESS_REDACTED]"],
    ["traditional characters", "某某市某某區某某路103號", "[ADDRESS_REDACTED]"],
    ["和平街 at the start still a road", "和平街12号", "[ADDRESS_REDACTED]"],
  ])("redacts %s", (_label, input, output) => {
    expect(redact(input)).toBe(output);
  });

  test.each([
    ["a bus route number", "门口公交线路1号车改道了"],
    ["思路 after a house-number-like word and 和", "思路1号和思路2号不同"],
  ])("keeps %s", (_label, input) => {
    expect(redact(input)).toBe(input);
  });
});

describe("round 2: Chinese addresses do not swallow the sentence in front", () => {
  test.each([
    ["road and number with no city", "超市旁边的小吃店搬到和平街12号了", "超市旁边的小吃店搬到[ADDRESS_REDACTED]了"],
    ["sentence starting with 市场", "市场部在中山路10号开会", "市场部在[ADDRESS_REDACTED]开会"],
    ["sentence starting with 区别", "区别在于新店开在和平街12号", "区别在于新店开在[ADDRESS_REDACTED]"],
    ["sentence starting with 县城里的", "县城里的老店在中山路10号", "县城里的老店在[ADDRESS_REDACTED]"],
    ["full address after 我家在", "我家在某某省某某市某某区某某路100号", "我家在[ADDRESS_REDACTED]"],
    ["neighbourhood between district and road", "地址：某某市某某区某某新城某某路10号", "地址：[ADDRESS_REDACTED]"],
    ["bare road and number", "中山路10号", "[ADDRESS_REDACTED]"],
    ["超市 with a district", "超市旁边的小吃店搬到某某区和平街12号了", "超市旁边的小吃店搬到[ADDRESS_REDACTED]了"],
    ["市场 with a district", "市场部在某某区建国路88号开会", "市场部在[ADDRESS_REDACTED]开会"],
    ["区别 with a district", "区别在于新店开在某某区和平街12号", "区别在于新店开在[ADDRESS_REDACTED]"],
    ["县城里的 with a county", "县城里的老店在某某县某某路1号", "县城里的老店在[ADDRESS_REDACTED]"],
  ])("%s", (_label, input, output) => {
    expect(redact(input)).toBe(output);
  });

  test.each([
    ["road with no number", "朝阳区建国路"],
    ["metro line", "坐地铁2号线到市区"],
    ["road word with no number right after", "这条路很长，12号再走"],
    ["district words with no road", "市区县城都去过，12号见"],
  ])("keeps %s", (_label, input) => {
    expect(redact(input)).toBe(input);
  });
});

describe("round 2: more Chinese address forms", () => {
  test.each([
    ["lane: 路 N 弄 M 号", "住在某某路 12 弄 3 号", "住在[ADDRESS_REDACTED]"],
    ["lane with no spaces", "住在某某路12弄3号", "住在[ADDRESS_REDACTED]"],
    ["section in Chinese numerals: 路 X 段 N 号", "地址某某路二段 8 号", "地址[ADDRESS_REDACTED]"],
    ["section in digits", "某某路 3 段 18 号", "[ADDRESS_REDACTED]"],
    ["space before 号", "住在某某路10 号", "住在[ADDRESS_REDACTED]"],
    ["estate + building + unit + room", "某某路88号某某花园3栋2单元501室，谢谢", "[ADDRESS_REDACTED]，谢谢"],
    ["estate with spaces", "某某路88号 某某小区 5 号楼 1 单元 302 室", "[ADDRESS_REDACTED]"],
  ])("%s", (_label, input, output) => {
    expect(redact(input)).toBe(output);
  });

  test.each([
    ["metro line after a road", "坐到中山路2号线换乘"],
    ["section with no house number", "某某路二段很堵"],
  ])("keeps %s", (_label, input) => {
    expect(redact(input)).toBe(input);
  });
});

describe("round 2: JSON-style secret keys", () => {
  test.each([
    ["double-quoted password", `{"password": "${PASS}"}`, `{"password": "[SECRET_REDACTED]"}`],
    ["single-quoted api_key", `{'api_key': '${PASS}'}`, `{'api_key': '[SECRET_REDACTED]'}`],
    ["prefixed key, no spaces", `{"db_password":"${PASS}","user":"fixture"}`, `{"db_password":"[SECRET_REDACTED]","user":"fixture"}`],
    ["client_secret", `{"client_secret": "${PASS}"}`, `{"client_secret": "[SECRET_REDACTED]"}`],
    ["Authorization: Basic", `{"Authorization": "Basic ${BASIC}"}`, `{"Authorization": "Basic [TOKEN_REDACTED]"}`],
  ])("%s", (_label, input, output) => {
    expect(redact(input)).toBe(output);
  });

  test.each([
    ["null and boolean values", `{"password": null, "token": true}`],
    ["numbers and words that only contain 'token'", `{"max_tokens": 1000, "tokenizer": "cl100k_base"}`],
    ["a key that does not end in a secret word", `{"password_hint": "the dog"}`],
    ["a value too short to be a secret", `{"password": "abc"}`],
  ])("keeps %s", (_label, input) => {
    expect(redact(input)).toBe(input);
  });
});

describe("round 2: password forms", () => {
  test.each([
    ["space only between 密码 and the value", "密码 EXAMPLE0000", "[SECRET_REDACTED]"],
    ["traditional 密碼 with colon", "密碼：EXAMPLE0000", "[SECRET_REDACTED]"],
    ["traditional 密碼為", "密碼為 EXAMPLE0000", "[SECRET_REDACTED]"],
    ["value followed by Chinese", "密码是abcd1234你记一下", "[SECRET_REDACTED]你记一下"],
  ])("%s", (_label, input, output) => {
    expect(redact(input)).toBe(output);
  });

  test.each([
    ["a length rule", "密码为8-16位"],
    ["a length rule with spaces", "密码为 8-16 位"],
    ["密码长度", "密码长度至少8位"],
    ["密码错误", "提示密码错误"],
    ["密码学", "密码学很难"],
    ["忘记密码", "忘记密码了"],
    ["space form with no digit", "密码 abcdefg 不对"],
    ["space form with a short number", "密码 2024 年改过"],
  ])("keeps %s", (_label, input) => {
    expect(redact(input)).toBe(input);
  });
});

describe("round 2: English addresses", () => {
  test.each([
    ["all lowercase", "123 main street", "[ADDRESS_REDACTED]"],
    ["lowercase abbreviation with a dot", "lives at 42 oak ln.", "lives at [ADDRESS_REDACTED]"],
    ["lowercase ordinal", "350 5th ave", "[ADDRESS_REDACTED]"],
    ["capitalised, unchanged", "lives at 123 Main Street", "lives at [ADDRESS_REDACTED]"],
    ["Chinese name word, unchanged", "lives at 88 中山 Road", "lives at [ADDRESS_REDACTED]"],
  ])("%s", (_label, input, output) => {
    expect(redact(input)).toBe(output);
  });

  test.each([
    ["the 2 lane road", "the 2 lane road was closed"],
    ["blocks down the road", "I walked 3 blocks down the road"],
    ["Chinese measure word and lowercase 'way'", "有 2 种 way 可以做"],
    ["Chinese measure word and 'Drive'", "挂载了 2 个 Drive 盘"],
    ["adjective before 'road'", "bought 2 new road bikes"],
    ["distance before a street", "we drove 5 miles down main street"],
  ])("keeps %s", (_label, input) => {
    expect(redact(input)).toBe(input);
  });
});

describe("round 2: more mobile number forms", () => {
  test.each([
    ["bare 86 prefix", `电话86${PHONE}`, "电话[PHONE_REDACTED]"],
    ["bare 86 prefix and a space", `电话 86 ${PHONE}`, "电话 [PHONE_REDACTED]"],
    ["dots", "电话 138.0013.8000", "电话 [PHONE_REDACTED]"],
    ["double spaces", "电话 138  0013  8000", "电话 [PHONE_REDACTED]"],
    ["fullwidth dashes", "电话 138－0013－8000", "电话 [PHONE_REDACTED]"],
    ["+86 with fullwidth dashes", "+86－138－0013－8000", "[PHONE_REDACTED]"],
  ])("%s", (_label, input, output) => {
    expect(redact(input)).toBe(output);
  });

  test.each([
    ["a dotted version number", "版本 1.138.0013.8000"],
    ["a dotted number with more after it", "138.0013.8000.5"],
    ["mixed separators", "电话 138-0013.8000"],
    ["86 inside a longer number", "2861380013800"],
    ["a row of numbers starting with 86", "1 86 150 2000 3000"],
  ])("keeps %s", (_label, input) => {
    expect(redact(input)).toBe(input);
  });
});

describe("round 2: ID numbers", () => {
  test.each([
    ["letters right after the ID", `身份证${ID_FAKE}abc`, "身份证[ID_REDACTED]abc"],
    ["a letter right after an ID ending in X", `${ID_FAKE_X}a`, "[ID_REDACTED]a"],
    ["29 February in a leap year", "990101200002290011", "[ID_REDACTED]"],
  ])("%s", (_label, input, output) => {
    expect(redact(input)).toBe(output);
  });

  // Each of these has a valid check digit; only the birth date is wrong.
  test.each([
    ["month 13", "990101199013010016"],
    ["30 February", "990101199002300018"],
    ["31 April", "990101199004310068"],
    ["29 February 1900 (not a leap year)", "990101190002290015"],
    ["born in 1899", "990101189901010015"],
  ])("keeps an ID with %s", (_label, input) => {
    expect(redact(input)).toBe(input);
  });
});

// Adversarial inputs, each 400,000 characters. Before round 2 the first five
// took 1.6-28 seconds on a cloud test machine.
function timed(text: string): number {
  const start = performance.now();
  sanitizeSensitiveText(text);
  return performance.now() - start;
}
const N = 400_000;

describe("round 2: performance on adversarial inputs", () => {
  test.each([
    ["dotted string with no spaces (URL credentials rule)", "a.".repeat(N / 2)],
    ["dotted scheme-like string", "a.b-c+".repeat(N / 6)],
    ["unclosed private-key headers", "-----BEGIN PRIVATE KEY-----".repeat(Math.floor(N / 27))],
    ["unclosed RSA private-key headers on separate lines", "-----BEGIN RSA PRIVATE KEY-----\n".repeat(Math.floor(N / 32))],
    ["JWT-like prefix repeated", "eyJ-".repeat(N / 4)],
    ["sk- prefix repeated", "sk-".repeat(N / 3)],
    ["Slack-like prefix repeated", "xoxb-".repeat(N / 5)],
    ["email-like domain with no TLD", `x@${"a.".repeat(N / 2)}`],
    ["Chinese: admin units with no road", `${"某市".repeat(N / 2)}路1号`],
    ["Chinese: road suffixes with numbers and no 号", "市区县路1".repeat(N / 5)],
    ["Chinese: long names before road suffixes", "区某某某某某某某某某某路1".repeat(N / 13)],
    ["Chinese: road, number, 号 repeated", "中山路1号".repeat(N / 5)],
    ["Chinese: house number then a very long estate name", `路1号${"某".repeat(N)}`],
    ["grouped digits", "4242 ".repeat(N / 5)],
    ["phone words with no number", "电话".repeat(N / 2)],
  ])("%s stays under 2 seconds", (_label, text) => {
    expect(timed(text)).toBeLessThan(2_000);
  }, 60_000);
});

describe("before merge: common nouns ending in 路 are not roads", () => {
  test.each([
    ["思路", "这条思路3号方案更好"],
    ["线路 after another word", "网络线路7号机柜断电"],
    ["电路 after another word", "主电路5号端口短路"],
    ["高速公路", "高速公路3号出口下"],
    ["一带一路", "一带一路1号工程启动"],
    ["之路", "丝绸之路1号文件"],
    ["a bare 公路", "公路3号出口"],
    ["a bare 铁路", "铁路12号道岔检修"],
  ])("keeps %s", (_label, input) => {
    expect(redact(input)).toBe(input);
  });

  test.each([
    ["a road named ...公路", "住在样例市沪太公路1888号", "住在[ADDRESS_REDACTED]"],
    ["a numbered road ...一路", "示范市科技一路12号", "[ADDRESS_REDACTED]"],
    ["an old road name ...马路", "样例市四马路5号", "[ADDRESS_REDACTED]"],
    ["an ordinary road", "寄到示范市光明路23号", "寄到[ADDRESS_REDACTED]"],
  ])("still redacts %s", (_label, input, output) => {
    expect(redact(input)).toBe(output);
  });
});

describe("before merge: what follows 密码 after a space", () => {
  test.each([
    ["a hash name", "密码 SHA256 加密存库"],
    ["a hash name with a cost", "密码 bcrypt12 轮哈希"],
    ["a cipher name", "密码 AES256 加密传输"],
    ["a value that has expired", "密码 error123 已过期"],
  ])("keeps %s", (_label, input) => {
    expect(redact(input)).toBe(input);
  });

  test.each([
    ["a value that was sent", "密码 fake97531 已发你", "[SECRET_REDACTED] 已发你"],
    ["a value that was handed over", "密码 fake97531 被我发群里了", "[SECRET_REDACTED] 被我发群里了"],
    ["an ordinary value", "密码 fake2468home 记一下", "[SECRET_REDACTED] 记一下"],
  ])("redacts %s", (_label, input, output) => {
    expect(redact(input)).toBe(output);
  });
});
