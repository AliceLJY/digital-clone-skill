/**
 * Sensitive-data sanitization shared by ingest and refine.
 *
 * Ingest must call this module before serializing corpus entries so plaintext
 * secrets are never staged in clone-workspace/raw/ and overwritten later.
 *
 * This is a best-effort, rule-based redactor. It recognises the formats listed
 * in README.md ("Privacy boundary") and nothing else; text must still be
 * checked by a person before it is shared or uploaded.
 *
 * Performance: rules are written so that one scan does a bounded amount of
 * work per character (no nested open-ended quantifiers; runs that can be long
 * are anchored at the start of the run with a lookbehind; private keys and
 * Chinese addresses are found by code instead of one regex). This is a design
 * goal checked by the adversarial inputs in tests/sanitize-boundary.test.ts
 * ("performance"), not a proof: an earlier version claimed to be fully
 * linear and was not (a 400,000-character dotted string took seconds). Some
 * rules still backtrack over one run of characters, which stays roughly
 * linear in practice but is not guaranteed for every input.
 */

import type { CorpusEntry } from "./parsers.js";

export interface SanitizationResult<T> {
  value: T;
  count: number;
}

interface RegexRule {
  regex: RegExp;
  replacement: string;
  /**
   * Optional check on a match. Return the text to put in place of the match,
   * or null to leave the match unchanged (and not count it).
   */
  redact?: (match: string, groups: string[]) => string | null;
}

/** A rule written as code, for formats a single regex cannot handle well. */
interface CodeRule {
  apply: (text: string) => SanitizationResult<string>;
}

type SensitiveRule = RegexRule | CodeRule;

// ASCII and fullwidth digits.
const D = "[0-9\\uFF10-\\uFF19]";
const NOT_D_BEFORE = "(?<![0-9\\uFF10-\\uFF19])";
const NOT_D_AFTER = "(?![0-9\\uFF10-\\uFF19])";
// CJK unified ideographs (basic block and extension A).
const CJK = "[\\u3400-\\u9fff]";

function toAsciiDigits(text: string): string {
  return text.replace(/[０-９Ｘｘ]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
}

/** GB 11643-1999 check digit for an 18-character mainland ID number. */
function isValidMainlandId(raw: string): boolean {
  const id = toAsciiDigits(raw).replace(/[\s-]/g, "").toUpperCase();
  if (!/^[1-9]\d{16}[\dX]$/.test(id)) return false;
  const year = Number(id.slice(6, 10));
  const month = Number(id.slice(10, 12));
  const day = Number(id.slice(12, 14));
  if (year < 1900 || year > 2099 || month < 1 || month > 12 || day < 1) return false;
  // A real calendar day: no 31 April, 30 February or 29 February 2023.
  if (day > new Date(Date.UTC(year, month, 0)).getUTCDate()) return false;
  const weights = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  let sum = 0;
  for (let i = 0; i < 17; i++) sum += Number(id[i]) * weights[i];
  return "10X98765432"[sum % 11] === id[17];
}

/** 16-19 digits that pass the Luhn check (and are not one repeated digit). */
function isLuhnCardNumber(raw: string): boolean {
  const digits = toAsciiDigits(raw).replace(/[\s-]/g, "");
  if (!/^\d{16,19}$/.test(digits) || /^(\d)\1+$/.test(digits)) return false;
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let digit = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
  }
  return sum % 10 === 0;
}

/**
 * A run of digit groups split by single spaces or dashes, such as
 * "2000 9000 0000 0000 0000 001 12" (an amount, a card, an expiry month).
 * Matching the whole run and checking it as one number would fail Luhn and
 * let the card through, so the run is cut at its group boundaries instead:
 *
 * - A run with no separator is a card when it has 16-19 digits and passes Luhn.
 * - Otherwise every window of 4 or 5 consecutive groups whose groups are four
 *   digits each (the last may have 1-4) and that holds 16-19 digits is a
 *   candidate when it passes Luhn, and so is any single group of 16-19 digits
 *   that passes Luhn (a card written together, next to an expiry date, a
 *   security code or an amount).
 * - A window of groups must have at least one end at the run's edge, next
 *   to a group that is not four digits, or next to a card already taken:
 *   inside a row of four-digit numbers ("6500 5090 9227 6691 7184 5796") a
 *   window in the middle is a run of numbers, not a card, while several
 *   cards written one after another are all found. Exactly four four-digit
 *   groups on their own are a card whenever they pass Luhn, as before.
 * - Candidates are taken longest first; between two of the same length, one
 *   whose ends sit at the run's ends or next to a group that is not four
 *   digits wins. Taken windows never overlap.
 *
 * Digits outside the taken windows stay as they are. Returns null when
 * nothing in the run is a card.
 */
function redactCardRun(run: string): string | null {
  const groups = run.split(/[ -]/);
  const seps = run.match(/[ -]/g) ?? [];
  const lengths = groups.map((g) => g.length);
  if (groups.length === 1) return isLuhnCardNumber(run) ? "[CARD_REDACTED]" : null;

  interface Window { from: number; to: number; digits: number; natural: number }
  const candidates: Window[] = [];
  for (let from = 0; from < groups.length; from++) {
    let digits = 0;
    for (let to = from; to < groups.length && to < from + 5; to++) {
      const len = lengths[to];
      digits += len;
      const count = to - from + 1;
      const grouped = count >= 4 && len >= 1 && len <= 4;
      // A card written without separators next to another number
      // ("9000123456789016 12/28", "转 5000 9000987654321099"): the one group
      // is the whole candidate.
      const compact = count === 1 && len >= 16 && len <= 19;
      if ((grouped || compact) && digits >= 16 && digits <= 19 && isLuhnCardNumber(groups.slice(from, to + 1).join(""))) {
        const naturalStart = from === 0 || lengths[from - 1] !== 4 ? 1 : 0;
        const naturalEnd = to === groups.length - 1 || lengths[to + 1] !== 4 ? 1 : 0;
        candidates.push({ from, to, digits, natural: compact ? 2 : naturalStart + naturalEnd });
      }
      // Only the last group of a card may be shorter than four digits.
      if (len !== 4) break;
    }
  }
  if (candidates.length === 0) return null;

  const longestFirst = (a: Window, b: Window) => b.digits - a.digits || b.natural - a.natural || a.from - b.from;
  const taken: Window[] = [];
  const used = new Array<boolean>(groups.length).fill(false);
  const queue: Window[] = [];
  const take = (c: Window): boolean => {
    for (let g = c.from; g <= c.to; g++) if (used[g]) return false;
    for (let g = c.from; g <= c.to; g++) used[g] = true;
    taken.push(c);
    queue.push(c);
    return true;
  };
  // Anchored windows first: at the run's edge or next to a group that is not
  // four digits. A window with four-digit groups on both sides is only taken
  // when it sits right next to a card already taken (several cards written
  // one after another); otherwise it is a row of numbers, not a card.
  for (const c of candidates.filter((w) => w.natural > 0).sort(longestFirst)) take(c);
  const byFrom = new Map<number, Window[]>();
  const byTo = new Map<number, Window[]>();
  for (const c of [...candidates].sort(longestFirst)) {
    if (!byFrom.has(c.from)) byFrom.set(c.from, []);
    byFrom.get(c.from)!.push(c);
    if (!byTo.has(c.to)) byTo.set(c.to, []);
    byTo.get(c.to)!.push(c);
  }
  for (let t = queue.pop(); t; t = queue.pop()) {
    for (const c of byFrom.get(t.to + 1) ?? []) if (take(c)) break;
    for (const c of byTo.get(t.from - 1) ?? []) if (take(c)) break;
  }
  if (taken.length === 0) return null;
  taken.sort((a, b) => a.from - b.from);

  let out = "";
  let i = 0;
  for (const t of taken) {
    for (; i < t.from; i++) out += groups[i] + seps[i];
    out += "[CARD_REDACTED]";
    i = t.to + 1;
    if (i < groups.length) out += seps[t.to];
  }
  for (; i < groups.length; i++) out += groups[i] + (i < seps.length ? seps[i] : "");
  return out;
}

const MOBILE_FIRST = "[1\\uFF11]";
const MOBILE_SECOND = "[3-9\\uFF13-\\uFF19]";
/** +86 / 0086 / bare 86 right before the number, with at most one space or dash. */
const MOBILE_PREFIX = `(?<![0-9\\uFF10-\\uFF19+\\uFF0B])(?:[+\\uFF0B]|00|\\uFF10\\uFF10)?(?:86|\\uFF18\\uFF16)[ \\t\\-\\uFF0D]?`;
/** +86 / 0086 only (a bare 86 is too weak a sign before a spaced number). */
const MOBILE_PREFIX_EXPLICIT = `(?<![0-9\\uFF10-\\uFF19+\\uFF0B])(?:[+\\uFF0B]|00|\\uFF10\\uFF10)(?:86|\\uFF18\\uFF16)[ \\t\\-\\uFF0D]?`;
const MOBILE_PREFIX_OR_EDGE = `(?:${MOBILE_PREFIX}|${NOT_D_BEFORE})`;
/** 11 digits written together. */
const MOBILE_COMPACT = `${MOBILE_FIRST}${MOBILE_SECOND}${D}{9}`;
/** 11 digits with one line break inside, which may fall after any digit. */
const MOBILE_WRAPPED = (() => {
  const cells = [MOBILE_FIRST, MOBILE_SECOND, ...Array<string>(9).fill(D)];
  const forms: string[] = [];
  for (let k = 1; k < 11; k++) forms.push(cells.slice(0, k).join("") + "\\r?\\n" + cells.slice(k).join(""));
  return `(?:${forms.join("|")})`;
})();
/**
 * 3-4-4 split by the same separator both times: a dash, fullwidth dash, dot,
 * long dash (— or –) or middle dot (· or ・). Underscores are in
 * MOBILE_UNDERSCORED, which also needs no word character around it.
 */
const MOBILE_DASHED = `${MOBILE_FIRST}${MOBILE_SECOND}${D}(?:-${D}{4}-|\\uFF0D${D}{4}\\uFF0D|\\.${D}{4}\\.|\\u2014${D}{4}\\u2014|\\u2013${D}{4}\\u2013|\\u00B7${D}{4}\\u00B7|\\u30FB${D}{4}\\u30FB)${D}{4}`;
/** 138_0013_8000, but not inside a file name or identifier (img_138_0013_8000). */
const MOBILE_UNDERSCORED = `(?<![A-Za-z0-9_\\uFF10-\\uFF19])${MOBILE_FIRST}${MOBILE_SECOND}${D}_${D}{4}_${D}{4}(?![A-Za-z0-9_\\uFF10-\\uFF19])`;
/** 3-4-4 split by one or two spaces. */
const MOBILE_SPACED = `${MOBILE_FIRST}${MOBILE_SECOND}${D}[ \\t]{1,2}${D}{4}[ \\t]{1,2}${D}{4}`;
/**
 * For a number with a line break inside only: not part of a column of
 * numbers, so no number on the line right before or after ("12\n13800\n138000"
 * is a column). A number written on one line is a phone wherever it stands,
 * including in a column of phone numbers or a CSV row.
 */
const MOBILE_NOT_IN_COLUMN_BEFORE = `(?<![0-9\\uFF10-\\uFF19][ \\t]{0,4}\\r?\\n)`;
const MOBILE_NOT_IN_COLUMN_AFTER = `(?!\\r?\\n[ \\t]{0,4}[0-9\\uFF10-\\uFF19])`;
/** No other number may sit right before or after a spaced or dashed form. */
const MOBILE_SPACED_BEFORE = `(?<![0-9\\uFF10-\\uFF19][ \\t.\\-\\uFF0D\\u2013\\u2014\\u00B7\\u30FB_]{0,2})`;
const MOBILE_SPACED_AFTER = `(?![ \\t\\-\\uFF0D\\u2013\\u2014\\u00B7\\u30FB_]{0,2}[0-9\\uFF10-\\uFF19]|\\.[0-9\\uFF10-\\uFF19])`;
/**
 * Mainland mobile prefixes in use for 11-digit numbers, for the spaced 3-4-4
 * rule that has no phone word to lean on. Compiled 2026-12-08 from the MIIT
 * numbering plan as summarised in Wikipedia "Telephone numbers in China"
 * (mobile section) and a Sina Finance article on first activation years
 * (2026-08-04). Left out: 140/141/144 (13-digit IoT numbers), 154, 160/161,
 * 163/164, 168/169, 174 (satellite), 179, 194, which carry no 11-digit
 * mobile numbers.
 */
const MOBILE_PREFIXES = new Set([
  "130", "131", "132", "133", "134", "135", "136", "137", "138", "139",
  "145", "146", "147", "148", "149",
  "150", "151", "152", "153", "155", "156", "157", "158", "159",
  "162", "165", "166", "167",
  "170", "171", "172", "173", "175", "176", "177", "178",
  "180", "181", "182", "183", "184", "185", "186", "187", "188", "189",
  "190", "191", "192", "193", "195", "196", "197", "198", "199",
]);
/** 3-4-4 split by single spaces, with no phone word: the three groups. */
const MOBILE_SPACED_BARE = `(${MOBILE_FIRST}${MOBILE_SECOND}${D})[ \\t](${D}{4})[ \\t](${D}{4})`;
/**
 * Four-digit widths and heights of common screens, images and video frames
 * (1024x768, 1280x720, 1366x768, 1920x1080, 2560x1440, 3840x2160, phone and
 * tablet panels, power-of-two texture sizes). Compiled 2026-12-08 from the
 * display resolutions listed in Wikipedia "Display resolution standards" and
 * "List of common display resolutions", plus the panel sizes of current
 * phones and tablets. Used only to tell "192 1080 1920" (sizes) from a spaced
 * mobile number: both later groups must be on this list.
 */
const COMMON_PIXEL_SIZES = new Set([
  1024, 1050, 1080, 1125, 1136, 1152, 1170, 1179, 1200, 1206, 1242, 1260, 1280, 1284, 1290, 1320, 1334,
  1344, 1366, 1400, 1440, 1536, 1600, 1620, 1640, 1668, 1680, 1728, 1792, 1800, 1864, 1920, 2000, 2048,
  2160, 2208, 2224, 2256, 2266, 2304, 2340, 2360, 2388, 2400, 2412, 2436, 2532, 2556, 2560, 2622, 2688,
  2732, 2736, 2778, 2796, 2868, 2880, 3000, 3024, 3072, 3200, 3440, 3456, 3840, 4096, 4320, 4480, 5120,
  6016, 7680, 8192,
]);
/**
 * The last two groups of a spaced 3-4-4 read as amounts or sizes, not as
 * a phone number: both are multiples of 50 written without a leading zero
 * ("150 2000 3000", "139 1500 2050"), or both are common pixel sizes
 * ("192 1080 1920", "138 1024 2048"). An earlier version skipped any two
 * groups ending in 0, which let about 1 real number in 100 through and still
 * redacted sizes such as 1024 and 2048; this one misses about 4 real numbers
 * in 10,000 (measured on 100,000 random numbers with a prefix in use).
 */
function looksLikeAmountsOrSizes(middle: string, last: string): boolean {
  const m = toAsciiDigits(middle);
  const l = toAsciiDigits(last);
  if (m[0] === "0" || l[0] === "0") return false;
  const a = Number(m);
  const b = Number(l);
  return (a % 50 === 0 && b % 50 === 0) || (COMMON_PIXEL_SIZES.has(a) && COMMON_PIXEL_SIZES.has(b));
}
/** A phone word up to 12 characters (no digits, no line break) before the number. */
const MOBILE_CUE_BEFORE = `(?<=(?:电话|手机|号码|联系|微信|拨打|致电|打给|\\b(?:tel|phone|mobile|cell|call|contact|whatsapp)\\b)[^0-9\\uFF10-\\uFF19\\n]{0,12})`;

const STREET_SUFFIXES = [
  "Street", "St", "Avenue", "Ave", "Road", "Rd", "Boulevard", "Blvd", "Drive", "Dr",
  "Lane", "Ln", "Court", "Ct", "Way", "Place", "Pl", "Terrace", "Highway", "Hwy",
  "Parkway", "Pkwy", "Circle", "Cir", "Square", "Sq", "Crescent", "Cres", "Close", "Gardens",
];
const STREET_SUFFIX_CAPITALISED = STREET_SUFFIXES.flatMap((s) => [s, s.toUpperCase()])
  .filter((s, i, all) => all.indexOf(s) === i)
  .join("|");
/** A Chinese name word in an English address: 2+ characters, no measure word first. */
const EN_ADDRESS_CJK_NAME = `(?![个种只条张本次位件台部块些])${CJK}{2,}`;
const EN_LOWER_STRONG_SUFFIX = "street|st|avenue|ave|boulevard|blvd|road|rd|lane|ln";
/** Words that never name a street in an all-lowercase address. */
const EN_LOWER_STOPWORDS = [
  "a", "an", "the", "of", "to", "in", "on", "at", "by", "for", "from", "with", "down", "up", "over",
  "into", "onto", "and", "or", "but", "my", "your", "his", "her", "our", "their", "its", "this",
  "that", "these", "those", "is", "was", "are", "were", "be", "been", "has", "have", "had", "per",
  "blocks", "block", "miles", "mile", "km", "minutes", "mins", "hours", "times", "more", "less",
  "new", "old", "big", "small", "long", "short", "good", "bad", "few", "many", "other", "same",
  "last", "next", "first", "extra", "spare", "two", "three", "four", "five",
  "street", "st", "avenue", "ave", "boulevard", "blvd", "road", "rd", "lane", "ln", "way", "drive",
  "dr", "court", "ct", "place", "pl", "terrace", "highway", "hwy", "lanes", "roads", "streets",
];
/**
 * Words that, right before a number, show it is not a house number: a year
 * or a time ("in 2024", "after 5"), a rank ("top 10"), a version or a
 * chapter ("version 2", "Step 1"), a count ("bought 2", "need 10").
 */
const EN_NUMBER_LEAD_STOPWORDS = [
  "in", "on", "by", "since", "after", "before", "until", "till", "from", "the", "a", "an", "top",
  "version", "v", "chapter", "step", "page", "part", "level", "season", "episode",
  "need", "needs", "bought", "buy", "have", "has", "had", "about", "around", "than", "only", "just",
  "all", "every", "each", "last", "next", "first", "for", "of", "with",
];
/** Not a house number: one of the words above in front, or a year 1900-2099. */
/** A word matched in any letter case, for rules whose regex is case-sensitive. */
const anyCase = (word: string) => [...word].map((ch) => `[${ch.toUpperCase()}${ch.toLowerCase()}]`).join("");
const EN_HOUSE_NUMBER_START = `(?<!\\b(?:${EN_NUMBER_LEAD_STOPWORDS.map(anyCase).join("|")})[ \\t]+)\\b(?!(?:19|20)\\d\\d\\b)`;
/**
 * The list above is only safe for weak suffixes (Drive, Court, Way, Place
 * ...), where "I have 2 Google Drive accounts" is far more likely than an
 * address. Before a strong suffix (Street, Road, Avenue, Lane, Boulevard,
 * Parkway) it hid real addresses: "moved from 12 Oak Road", "we live on 77
 * Elm Street", "the address of 66 Mill Road", "ship to 2020 Main Street"
 * were all left alone, and main redacted every one of them. So a strong
 * suffix only skips words that count or number things (top 10, version 2,
 * chapter 3 ...), and a number shaped like a year only when a time
 * preposition stands in front of it ("in 2024 wall street fell").
 */
const EN_STRONG_LEAD_STOPWORDS = [
  "top", "version", "v", "chapter", "step", "page", "part", "level", "season", "episode", "day",
  "need", "needs", "bought", "buy",
];
const EN_YEAR_LEAD_WORDS = ["in", "since", "by", "until", "till", "before", "after", "from"];
const EN_HOUSE_NUMBER_START_STRONG =
  `(?<!\\b(?:${EN_STRONG_LEAD_STOPWORDS.map(anyCase).join("|")})[ \\t]+)\\b` +
  `(?!(?<=\\b(?:${EN_YEAR_LEAD_WORDS.map(anyCase).join("|")})[ \\t]+)(?:19|20)\\d\\d\\b)`;
const STREET_SUFFIXES_STRONG = ["Street", "St", "Avenue", "Ave", "Road", "Rd", "Boulevard", "Blvd", "Lane", "Ln", "Parkway", "Pkwy"];
const STREET_SUFFIX_STRONG_CAPITALISED = STREET_SUFFIXES_STRONG.flatMap((x) => [x, x.toUpperCase()]).join("|");
/** Words that never name a street in an address whose suffix is lowercase. */
const EN_LOWER_EXTRA_STOPWORDS = [
  "am", "pm", "kb", "mb", "gb", "tb", "kbps", "mbps", "gbps", "mph", "best", "worst", "most", "least",
  "dead", "angry", "men", "women", "people", "dirt", "beta", "alpha", "network", "high",
];
/**
 * Units of time, quantity and measure. A number followed by one of these is
 * a count ("2 hour road trip", "10 year road map", "24 hour street parking",
 * "100 percent street legal", "7 figure street deal"), not a house number
 * and a street name. Listed by kind of word, not by sample: every common
 * time unit, the usual measures, and the words used for counting people
 * and things.
 */
const EN_UNIT_WORDS = [
  "second", "seconds", "sec", "secs", "minute", "minutes", "min", "mins", "hour", "hours", "hr", "hrs",
  "day", "days", "night", "nights", "week", "weeks", "month", "months", "year", "years", "yr", "yrs",
  "decade", "decades", "percent", "pct", "figure", "figures", "digit", "digits", "bit", "bits", "byte",
  "bytes", "inch", "inches", "foot", "feet", "ft", "yard", "yards", "meter", "meters", "metre", "metres",
  "kilometer", "kilometers", "kilometre", "kilometres", "acre", "acres", "pound", "pounds", "dollar",
  "dollars", "euro", "euros", "cent", "cents", "person", "persons", "people", "man", "player", "players",
  "seat", "seats", "seater", "door", "doors", "story", "storey", "bedroom", "bedrooms", "star", "stars",
  "stage", "stages", "speed", "piece", "pieces", "item", "items", "point", "points", "page", "pages",
  "line", "lines", "round", "rounds", "time", "lap", "laps",
];
const EN_LOWER_NAME_WORD = `(?:\\d{1,3}(?:st|nd|rd|th)|(?!(?:${[...EN_LOWER_STOPWORDS, ...EN_LOWER_EXTRA_STOPWORDS, ...EN_UNIT_WORDS].join("|")})\\b)[a-z]{2,20})`;
/** In a capitalised address the first name word may not be a unit ("A 2 Hour Road Trip"). */
const EN_NOT_UNIT_WORD = `(?!(?:${EN_UNIT_WORDS.map(anyCase).join("|")})\\b)`;
/** A capitalised name word before a lowercase suffix ("45 Oak st"); not a function word. */
const EN_MIXED_NAME_WORD = `(?!(?:${[...EN_LOWER_STOPWORDS, ...EN_LOWER_EXTRA_STOPWORDS, ...EN_UNIT_WORDS].map(anyCase).join("|")})\\b)[A-Z][a-z]{1,19}`;

// Chinese address, found from the road outwards so it never swallows the
// sentence in front of it:
//
// 1. Find a road suffix (路/街/巷/弄/大街/大道/胡同) followed by a house number
//    ending in 号 (optionally after a lane or section: 12 弄, 二段), then an
//    optional estate name and building/unit/room parts (3栋2单元501室).
// 2. Walk back from the suffix over the road name: 2-10 Chinese characters,
//    stopping at a function word (的/在/到/旁/了 ...) or at a character that ends
//    an administrative unit (省/市/区/县/镇 ...).
// 3. Walk back over up to four administrative units, each 2-7 Chinese
//    characters ending in 省/市/区/县/镇 (or 自治区, 特别行政区 ...), none of
//    them a function word (的/在/到/和/旁 ...).
//
// With no administrative unit only the road name and house number are
// redacted, so "超市旁边的小吃店搬到和平街12号了" keeps "超市旁边的小吃店搬到".
// Every step looks at a bounded number of characters, so the rule is linear.
// 一道/二道 ... are numbered roads (高新南一道).
const CN_ROAD_SUFFIX = /(?:大街|大道|胡同|[一二三四五六七八九十]道|路|街|巷|弄)/g;
/** Chinese numerals for a house number written in words (八十八号). */
const CN_NUMERAL = "[一二三四五六七八九十百零〇两]";
const CN_SP = "[ \\t]?";
const CN_NOT_FUNCTION = "(?![的在到旁了是和与])";
const CN_HOUSE_NUMBER = new RegExp(
  // Optional direction after the road (皇后大道中 99 号).
  `(?:[东南西北中]${CN_SP}(?=${D}|${CN_NUMERAL}|[甲乙丙丁]))?` +
  // Optional lane or section: 路 12 弄 / 路 3 巷 / 路 二段 / 路 2 段.
  `${CN_SP}(?:(?:${D}{1,5}|[一二三四五六七八九十]{1,3})${CN_SP}(?:弄|巷|段)${CN_SP})?` +
    // House number: digits or Chinese numerals, optionally after 甲/乙/丙/丁,
    // with an optional space before 号 (or traditional 號); not a metro line
    // (2号线) or a bus or vehicle (1号车).
    `(?:[甲乙丙丁]${CN_SP})?(?:${D}{1,5}|${CN_NUMERAL}{1,6})(?:[-之]${D}{1,5})?${CN_SP}[号號](?![线綫车車])(?:大院|院)?` +
    // Optional estate name, then building / unit / room numbers; a building
    // may be a letter (A座), and a room number may follow 栋/座 directly
    // (A座1201, 3栋402).
    `(?:${CN_SP}(?:${CN_NOT_FUNCTION}${CJK}){0,10}?(?:${CN_SP}(?:${D}{1,5}|[A-Za-z])${CN_SP}(?:号楼|號樓|号院|栋|棟|幢|座|单元|單元|室|层|層|楼|樓|号|號|户|戶)){1,6}` +
    `(?:(?<=[栋棟幢座元])${D}{2,5}(?![0-9\\uFF10-\\uFF19年月日元个])室?)?)?`,
  "y",
);
const CN_ADMIN_SUFFIXES = [
  "特别行政区", "特別行政區", "自治区", "自治區", "自治州", "地区", "地區", "省", "市", "区", "區", "县", "縣", "镇", "鎮", "旗", "盟",
];
/** Characters that end an administrative unit; never part of a road name. */
const CN_ADMIN_SUFFIX_CHARS = new Set("省市区區县縣镇鎮旗盟");
/** Function words that end a road name when walking back (号: "思路1号和思路2号"). */
const CN_FUNCTION_ROAD = new Set("的在到旁了是去住从把被给我你他她它这那们个吗呢吧啊于号號");
/** Function words that end an administrative unit's name when walking back. */
const CN_FUNCTION_ADMIN = new Set([...CN_FUNCTION_ROAD, ..."和与及或就也都还又着过向往对跟"]);
const isCjk = (ch: string | undefined) => ch !== undefined && /[㐀-鿿]/.test(ch);
// Words that often stand right before an address in a sentence but do not
// start any place name ("住在北京市..."); trimmed from the front of a match.
const CN_LEADING_WORD = /^(?:地址|我家|我们|我|住在|住|位于|搬到|寄到|送到|发到|去了|来到|到了|在|到|去|是|为|了|的)/;

/**
 * Common nouns that end in 路 and are not roads. "这条思路3号方案",
 * "网络线路7号机柜", "主电路5号端口", "高速公路3号出口" and "一带一路1号工程"
 * are a noun plus a numbered thing, not an address.
 *
 * - CN_NOT_A_ROAD_ENDING: the name before the number ends with one of these,
 *   whatever stands in front (网络线路, 主电路). No street is named this way.
 * - CN_NOT_A_ROAD_WHOLE: only when it is the whole name. 公路, 铁路, 马路 and
 *   一路 also end real road names (沪太公路, 四马路, 科技一路), so "某某公路12号"
 *   is still an address and a bare "公路3号" is not.
 */
const CN_NOT_A_ROAD_ENDING = [
  "思路", "线路", "綫路", "線路", "电路", "電路", "套路", "网路", "網路", "回路", "短路", "销路", "門路", "门路",
  "出路", "退路", "后路", "後路", "活路", "生路", "末路", "歧路", "弯路", "彎路", "之路", "一带一路", "一帶一路", "高速公路", "高速路",
];
const CN_NOT_A_ROAD_WHOLE = ["公路", "铁路", "鐵路", "道路", "马路", "馬路", "水路", "陆路", "陸路", "一路", "半路", "沿路", "顺路", "順路", "同路", "来路", "去路", "归路", "歸路"];
function cnIsCommonNoun(name: string): boolean {
  return CN_NOT_A_ROAD_ENDING.some((noun) => name.endsWith(noun)) || CN_NOT_A_ROAD_WHOLE.includes(name);
}

/** Start of the road name ending right before `suffixAt`, or -1 if there is none. */
function cnRoadNameStart(text: string, suffixAt: number): number {
  let i = suffixAt;
  while (i > 0 && suffixAt - i < 10) {
    const ch = text[i - 1];
    if (!isCjk(ch) || CN_FUNCTION_ROAD.has(ch) || CN_ADMIN_SUFFIX_CHARS.has(ch)) break;
    i--;
  }
  // "1号和思路2号": after a house number, 和/与/及 joins two things and does
  // not start a road name (和平街 at the start of a phrase still does).
  if (i < suffixAt && "和与及".includes(text[i]) && i > 0 && "号號".includes(text[i - 1])) i++;
  return suffixAt - i >= 2 ? i : -1;
}

/** Start of the administrative units ending right before `end` (or `end` itself). */
function cnAdminStart(text: string, end: number, floor: number): number {
  let start = end;
  for (let unit = 0; unit < 4; unit++) {
    const suffix = CN_ADMIN_SUFFIXES.find((s) => text.startsWith(s, start - s.length));
    if (!suffix) break;
    const nameEnd = start - suffix.length;
    let i = nameEnd;
    while (i > floor && nameEnd - i < 7) {
      const ch = text[i - 1];
      if (!isCjk(ch) || CN_FUNCTION_ADMIN.has(ch) || CN_ADMIN_SUFFIX_CHARS.has(ch)) break;
      i--;
    }
    if (nameEnd - i < 2) break;
    start = i;
  }
  return start;
}

function redactChineseAddresses(text: string): SanitizationResult<string> {
  let out = "";
  let count = 0;
  let copied = 0;
  CN_ROAD_SUFFIX.lastIndex = 0;
  for (let m = CN_ROAD_SUFFIX.exec(text); m; m = CN_ROAD_SUFFIX.exec(text)) {
    const suffixAt = m.index;
    if (suffixAt < copied) continue;
    CN_HOUSE_NUMBER.lastIndex = suffixAt + m[0].length;
    const house = CN_HOUSE_NUMBER.exec(text);
    if (!house) continue;
    const roadStart = cnRoadNameStart(text, suffixAt);
    if (roadStart < copied || roadStart < 0) continue;
    if (cnIsCommonNoun(text.slice(roadStart, suffixAt + m[0].length))) continue;
    let start = cnAdminStart(text, roadStart, copied);
    for (let lead = CN_LEADING_WORD.exec(text.slice(start, suffixAt)); lead; lead = CN_LEADING_WORD.exec(text.slice(start, suffixAt))) {
      if (suffixAt - (start + lead[0].length) < 2) break;
      start += lead[0].length;
    }
    const end = CN_HOUSE_NUMBER.lastIndex;
    out += text.slice(copied, start) + "[ADDRESS_REDACTED]";
    copied = end;
    count++;
    CN_ROAD_SUFFIX.lastIndex = end;
  }
  return { value: count ? out + text.slice(copied) : text, count };
}

/**
 * PEM private key blocks, from a BEGIN ... PRIVATE KEY----- line to the
 * matching END line. Written as code so a header with no END after it costs
 * one scan, not one scan per header (a regex with a lazy [\s\S]*? would read
 * to the end of the text again for every unclosed header).
 */
const PRIVATE_KEY_BEGIN = /-----BEGIN(?: [A-Z0-9]+)* PRIVATE KEY-----/g;
const PRIVATE_KEY_END = /-----END(?: [A-Z0-9]+)* PRIVATE KEY-----/g;
function redactPrivateKeys(text: string): SanitizationResult<string> {
  let out = "";
  let copied = 0;
  let count = 0;
  PRIVATE_KEY_BEGIN.lastIndex = 0;
  for (let begin = PRIVATE_KEY_BEGIN.exec(text); begin; begin = PRIVATE_KEY_BEGIN.exec(text)) {
    PRIVATE_KEY_END.lastIndex = PRIVATE_KEY_BEGIN.lastIndex;
    const end = PRIVATE_KEY_END.exec(text);
    if (!end) break; // no END after this header, so none after later ones either
    out += text.slice(copied, begin.index) + "[PRIVATE_KEY_REDACTED]";
    copied = PRIVATE_KEY_END.lastIndex;
    count++;
    PRIVATE_KEY_BEGIN.lastIndex = copied;
  }
  return { value: count ? out + text.slice(copied) : text, count };
}

/** After "密码 VALUE": a verb saying what happened, so VALUE is not the password. */
const CN_PASSWORD_EVENT_AFTER = /^[ \t]*(?:报错|出错|错误|不对|改过|改了|过期|失效|无效|失败|输错|忘了|重置|变了|被(?:改|重置|锁|盗)|已(?:过期|失效|重置|改|修改|更改|变|锁))/;
/**
 * After "密码 " a hash, cipher or encoding name says how the password is
 * stored ("密码 SHA256 加密存库", "密码 bcrypt12 轮哈希"); it is not the password.
 */
const PASSWORD_ALGORITHM_NAME = /^(?:sha-?\d{1,3}|md[245]|bcrypt\d*|scrypt|argon2\w*|pbkdf2|aes-?\d*|rsa-?\d*|des|3des|sm[234]|hmac[-\w]*|crc32|base64|base32|rot13)$/i;

const SENSITIVE_PATTERNS: SensitiveRule[] = [
  { apply: redactPrivateKeys },
  {
    regex: /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]{0,30}:\/\/[^/\s:@]{1,256}:[^@\s/]{1,256}@/gi,
    replacement: "[URL_CREDENTIALS_REDACTED]@",
  },
  // HTTP Basic auth: keep the header name, hide the base64 credentials
  // (standard or url-safe). Also the quoted argument form of a header setter:
  // headers.set('Authorization', 'Basic VALUE').
  {
    regex: /\b(Authorization(?:\s*[:=]\s*["']?|["']\s*,\s*["'])Basic\s+)[A-Za-z0-9+/_-]{8,}={0,2}/gi,
    replacement: "[TOKEN_REDACTED]",
    redact: (_match, groups) => `${groups[0]}[TOKEN_REDACTED]`,
  },
  { regex: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, replacement: "[JWT_REDACTED]" },
  { regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, replacement: "[AWS_ACCESS_KEY_REDACTED]" },
  { regex: /\bAIza[0-9A-Za-z_-]{30,50}\b/g, replacement: "[GOOGLE_API_KEY_REDACTED]" },
  { regex: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, replacement: "[GITHUB_TOKEN_REDACTED]" },
  { regex: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g, replacement: "[GITHUB_TOKEN_REDACTED]" },
  { regex: /(?<![A-Za-z0-9_-])xox[baprs]-[A-Za-z0-9-]{10,}\b/g, replacement: "[SLACK_TOKEN_REDACTED]" },
  { regex: /(?<![A-Za-z0-9_-])(?:xai-|jina_|npm_|hf_|glpat-)[A-Za-z0-9_-]{16,}\b/g, replacement: "[PROVIDER_TOKEN_REDACTED]" },
  { regex: /\b\d{8,12}:[A-Za-z0-9_-]{30,}\b/g, replacement: "[BOT_TOKEN_REDACTED]" },
  { regex: /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, replacement: "Bearer [TOKEN_REDACTED]" },
  // sk-/pk- keys. A key wrapped onto the next line keeps going when that line
  // starts with a run of 8+ key characters that contains a digit.
  {
    regex: /(?<![A-Za-z0-9_-])(?:sk|pk)-(?:proj-)?[A-Za-z0-9_-]+(?:\r?\n(?=[A-Za-z0-9_-]{8})(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]+)*/gi,
    replacement: "[API_KEY_REDACTED]",
    redact: (match) => (match.replace(/^(?:sk|pk)-(?:proj-)?/i, "").replace(/\r?\n/g, "").length >= 16
      ? "[API_KEY_REDACTED]"
      : null),
  },
  // Stripe-style secret keys: secret sk_, restricted rk_ and webhook signing
  // whsec_, in any case (SK_LIVE_ also). Publishable pk_ keys are public.
  { regex: /\b(?:(?:sk|rk)_(?:live|test)_|whsec_)[A-Za-z0-9]{8,}\b/gi, replacement: "[API_KEY_REDACTED]" },
  // JSON / dict style: "password": "VALUE", 'api_key': 'VALUE',
  // "Authorization": "Basic VALUE". The key must end in a secret word; only
  // the value is replaced, the key, quotes and a Basic/Bearer word stay. The
  // value runs to its own closing quote: it may hold the other kind of quote
  // and backslash escapes (\" and \\).
  // true / false / null and values already redacted are left alone.
  {
    regex: /(["'])([A-Za-z0-9_.-]{0,40}?(?:password|passwd|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|authorization)(?:[_-]?key)?)\1(\s*:\s*)(?:"((?:Basic|Bearer|Token)\s+)?((?:[^"\\\n]|\\.){4,500})"|'((?:Basic|Bearer|Token)\s+)?((?:[^'\\\n]|\\.){4,500})')/gi,
    replacement: "[SECRET_REDACTED]",
    redact: (match, groups) => {
      const [keyQuote, key, colon, doubleScheme, doubleValue, singleScheme, singleValue] = groups;
      const valueQuote = doubleValue !== undefined ? '"' : "'";
      const scheme = (doubleValue !== undefined ? doubleScheme : singleScheme) ?? "";
      const value = doubleValue ?? singleValue;
      if (/^(?:true|false|null|none|undefined)$/i.test(value) || value.includes("_REDACTED]")) return null;
      const label = /authorization/i.test(key) || scheme ? "[TOKEN_REDACTED]" : "[SECRET_REDACTED]";
      return `${keyQuote}${key}${keyQuote}${colon}${valueQuote}${scheme}${label}${valueQuote}`;
    },
  },
  // keyword = value / keyword: value / keyword is value. A quoted value may
  // contain spaces.
  {
    regex: /\b(?:api[ _-]?key|access[_-]?token|auth[_-]?token|token|secret|password|passwd|pwd)\b(?:\s*[_=:：]\s*|\s+is\s+)(?:"[^"\n]{8,200}"|'[^'\n]{8,200}'|["']?[^\s"'`,;[\]]{8,}["']?)/gi,
    replacement: "[SECRET_REDACTED]",
  },
  // "pass: VALUE" / "passcode: VALUE": the value must contain a digit, so
  // "pass: everything" in a test report is left alone. No "is" form
  // ("boarding pass is required").
  {
    regex: /\b(?:passcode|pass)\b\s*[=:：]\s*(?=["']?[^\s"'`,;[\]]*\d)["']?[^\s"'`,;[\]]{8,}["']?/gi,
    replacement: "[SECRET_REDACTED]",
  },
  // "password VALUE" with only a space in between: the value must have 8+
  // characters with an upper-case letter, a lower-case letter and a digit,
  // so "password reset2024" or "password manager" is left alone.
  {
    regex: /\b(?:[Pp]ass(?:word|wd|code)|PASS(?:WORD|WD|CODE))\b[ \t]+(?=[^\s"'`,;[\]]*\d)(?=[^\s"'`,;[\]]*[a-z])(?=[^\s"'`,;[\]]*[A-Z])[^\s"'`,;[\]]{8,}/g,
    replacement: "[SECRET_REDACTED]",
  },
  // "apikey VALUE" / "api key VALUE" / "api key 是 VALUE" with only a space
  // or 是/为 in between: the value must have 8+ characters and a digit, or be
  // 16+ upper-case letters and underscores, so "api key settings" is left
  // alone. Three shapes are words about a key, not a key: a lowercase word
  // ending in 1-4 digits ("rotation2024", "management2025"), anything
  // starting with v and a digit ("v2-settings"), and digits only
  // ("api key 12345678 个字符"). A length threshold could not tell these
  // apart from real keys of 8-12 characters.
  {
    regex: /\bapi[ _-]?key\b(?:[ \t]*(?:是|为|為)[ \t]*|[ \t]+)([^\s"'`,;[\]（(]{8,})/gi,
    replacement: "[SECRET_REDACTED]",
    redact: (_match, groups) => {
      const value = groups[0];
      if (/^[a-z]+[-_]?\d{1,4}$/.test(value) || /^v\d/i.test(value) || /^\d+$/.test(value)) return null;
      return /\d/.test(value) || /^[A-Z_]{16,}$/.test(value) ? "[SECRET_REDACTED]" : null;
    },
  },
  // 密码：VALUE / 密码是 VALUE / 口令为 VALUE / 密碼為 VALUE / 密码 VALUE.
  // Only a concrete value is redacted. A value is concrete when it is a run
  // of 4+ non-Chinese characters (so "密码是不是太简单", "密码长度", "密码错误",
  // "密码学" and "忘记密码" have no value at all) and is not a length rule:
  // digits or a digit range followed by 位/个/字/次 ("密码为8-16位") and a bare
  // range ("8-16") are not values. With only a space between the word and
  // the value, the value must also have 6+ characters and contain a digit
  // ("密码 abc 不对" is left alone), must not be a date ("密码 2024-12-08 改过")
  // and must not be followed by a verb saying what happened ("密码 error123
  // 报错").
  {
    regex: /(?:密码|密碼|口令)(\s*(?:[:：=]|就是|是|改成了|改成|改为|改為|设为|設為|设成|换成|換成|为|為)\s*|[ \t]+|)["'“]?([^\s㐀-鿿"'“”，。、；;,[\]]{4,})["'”]?(?=([\s\S]{0,6}))/g,
    replacement: "[SECRET_REDACTED]",
    redact: (_match, groups) => {
      const [separator, value, next] = groups;
      // "重置密码:https://example.test/reset": a link is where to change it.
      if (/^[a-z][a-z0-9+.-]{0,30}:\/\//i.test(value)) return null;
      // "密码FakePass0000" with nothing in between: only a value with 8+
      // characters, a letter and a digit ("密码MD5加密", "密码123456" stay).
      if (separator === "" && (value.length < 8 || !/[A-Za-z]/.test(value) || !/\d/.test(value))) return null;
      if (/^\d+(?:[-~～]\d+)?$/.test(value) && /^[位个字次]/.test(next)) return null;
      if (/^\d+[-~～]\d+$/.test(value)) return null;
      if (/^[ \t]+$/.test(separator)) {
        if (value.length < 6 || !/\d/.test(value)) return null;
        if (PASSWORD_ALGORITHM_NAME.test(value)) return null;
        // "密码 2024-12-08 改过": a date is not a password.
        if (/^\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?$/.test(value)) return null;
        // "密码 error123 报错": a word followed by a verb tells what happened,
        // it is not the password.
        if (CN_PASSWORD_EVENT_AFTER.test(next)) return null;
      }
      return "[SECRET_REDACTED]";
    },
  },
  // Email, including a fullwidth ＠, %40 in a URL and "[at]" / "(at)".
  {
    regex: /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+(?:@|＠|%40|[ \t]*[[(（][ \t]*at[ \t]*[\])）][ \t]*)[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/gi,
    replacement: "[EMAIL_REDACTED]",
  },
  // Mainland ID number: 18 characters (6-8-4 groups may be split by one space
  // or dash), a real birth date (1900-2099) and a valid check digit. A letter
  // right after it does not stop the match ("990101199001010019abc").
  // 15-digit IDs are not handled.
  {
    regex: new RegExp(`${NOT_D_BEFORE}[1-9\\uFF11-\\uFF19]${D}{5}[ -]?${D}{8}[ -]?${D}{3}[0-9\\uFF10-\\uFF19XxＸｘ]${NOT_D_AFTER}`, "g"),
    replacement: "[ID_REDACTED]",
    redact: (match) => (isValidMainlandId(match) ? "[ID_REDACTED]" : null),
  },
  // Bank card: 16-19 digits that pass the Luhn check, written together or in
  // groups of four. See redactCardRun for numbers next to other numbers.
  {
    regex: new RegExp(`${NOT_D_BEFORE}${D}+(?:[ -]${D}+)*`, "g"),
    replacement: "[CARD_REDACTED]",
    redact: (match) => redactCardRun(match),
  },
  // Bank card in groups of four split by the same wider separator every time:
  // two or three spaces, or a dot ("4242  4242  4242  4242", "4242.4242.4242.4242").
  // Only a whole card on its own (4-4-4-4, the last group may run to 7 digits,
  // or a fifth group of 1-3); no other number right before or after.
  {
    regex: new RegExp(`(?<![0-9\\uFF10-\\uFF19][ \\t.\\-]{0,3})${D}{4}([ \\t]{2,3}|\\.)${D}{4}\\1${D}{4}\\1${D}{4,7}(?:\\1${D}{1,3})?(?![ \\t.\\-]{0,3}[0-9\\uFF10-\\uFF19])`, "g"),
    replacement: "[CARD_REDACTED]",
    redact: (match) => (isLuhnCardNumber(match.replace(/[^0-9\uFF10-\uFF19]/g, "")) ? "[CARD_REDACTED]" : null),
  },
  // Mainland mobile: optional +86 / 0086 / bare 86 prefix, then 11 digits written
  // together (anywhere, a column of phone numbers included), or with one
  // line break inside (but not inside a column of numbers), or 3-4-4 split by dashes (also fullwidth) or dots,
  // or 3-4-4 split by one or two spaces. The spaced form must have no other
  // number right before or after it (so "150 2000 3000 4000" is a row of
  // numbers, not a phone), and needs a +86 prefix or a phone word shortly
  // before it, because "150 2000 3000" alone reads just as well as three
  // amounts.
  { regex: new RegExp(`${MOBILE_PREFIX_OR_EDGE}${MOBILE_COMPACT}${NOT_D_AFTER}`, "g"), replacement: "[PHONE_REDACTED]" },
  { regex: new RegExp(`${MOBILE_NOT_IN_COLUMN_BEFORE}${MOBILE_PREFIX_OR_EDGE}${MOBILE_WRAPPED}${NOT_D_AFTER}${MOBILE_NOT_IN_COLUMN_AFTER}`, "g"), replacement: "[PHONE_REDACTED]" },
  { regex: new RegExp(`(?:${MOBILE_PREFIX}|${NOT_D_BEFORE}${MOBILE_SPACED_BEFORE})${MOBILE_DASHED}${MOBILE_SPACED_AFTER}`, "g"), replacement: "[PHONE_REDACTED]" },
  { regex: new RegExp(`${MOBILE_SPACED_BEFORE}${MOBILE_UNDERSCORED}${MOBILE_SPACED_AFTER}`, "g"), replacement: "[PHONE_REDACTED]" },
  { regex: new RegExp(`(?:${MOBILE_PREFIX_EXPLICIT}|${MOBILE_CUE_BEFORE}${MOBILE_SPACED_BEFORE})${MOBILE_SPACED}${MOBILE_SPACED_AFTER}`, "gi"), replacement: "[PHONE_REDACTED]" },
  // A spaced 3-4-4 with no phone word: the first group must be a mobile
  // prefix in use, the groups split by single spaces, and no other number
  // right before or after. When the last two groups are both multiples of
  // 50 ("150 2000 3000") or both common pixel sizes ("192 1080 1920") it
  // reads as a row of amounts or sizes and is left alone (see
  // looksLikeAmountsOrSizes). Three other numbers side by side that happen
  // to fit are redacted.
  {
    regex: new RegExp(`${NOT_D_BEFORE}${MOBILE_SPACED_BEFORE}${MOBILE_SPACED_BARE}${MOBILE_SPACED_AFTER}`, "g"),
    replacement: "[PHONE_REDACTED]",
    redact: (_match, groups) => {
      const [first, middle, last] = groups;
      if (!MOBILE_PREFIXES.has(toAsciiDigits(first))) return null;
      if (looksLikeAmountsOrSizes(middle, last)) return null;
      return "[PHONE_REDACTED]";
    },
  },
  // Mainland landline with a dashed area code: 020-12345678, 0755-1234567.
  {
    regex: /(?<![\d-])0[1-9]\d{1,2}-\d{7,8}(?![\d-])/g,
    replacement: "[PHONE_REDACTED]",
  },
  // North American number written with separators: 415-555-0123,
  // (415) 555-0123, +1 415.555.0123. Bare 10-digit runs are left alone.
  {
    regex: /(?<![\d+])(?:\+?1[-. \t]?)?(?:\(\d{3}\)[ \t]?|\d{3}[-. \t])\d{3}[-. \t]\d{4}(?!\d)/g,
    replacement: "[PHONE_REDACTED]",
  },
  // A bare 10-digit number right after a phone word (tel, phone, call,
  // 电话, 手机 ...). The word stays; only the number is hidden.
  {
    regex: /(\b(?:tel|phone|mobile|cell|call|fax)\b|电话|手机|座机|联系方式)([^\d\n]{0,12}?)(?:\+?1[-. ]?)?\d{10}(?!\d)/gi,
    replacement: "[PHONE_REDACTED]",
    redact: (_match, groups) => `${groups[0]}${groups[1]}[PHONE_REDACTED]`,
  },
  // Chinese street address down to the house number.
  { apply: redactChineseAddresses },
  // English street address: house number, one to four capitalised (or
  // Chinese, or ordinal like 5th) name words on the same line, and a
  // capitalised whole-word street suffix. A Chinese name word must have 2+
  // characters and not start with a measure word, so "有 2 种 way" and
  // "挂载了 2 个 Drive 盘" are left alone.
  // Strong suffixes first, with the short list of words that may not stand
  // before the house number; then every suffix with the long list.
  {
    regex: new RegExp(
      `${EN_HOUSE_NUMBER_START_STRONG}\\d{1,5}[A-Za-z]?[ \\t]+${EN_NOT_UNIT_WORD}(?:(?:[A-Z][A-Za-z'.-]*|\\d{1,3}(?:st|nd|rd|th)|${EN_ADDRESS_CJK_NAME})[ \\t]+){1,4}(?:${STREET_SUFFIX_STRONG_CAPITALISED})\\b\\.?`,
      "g",
    ),
    replacement: "[ADDRESS_REDACTED]",
  },
  {
    regex: new RegExp(
      `${EN_HOUSE_NUMBER_START}\\d{1,5}[A-Za-z]?[ \\t]+${EN_NOT_UNIT_WORD}(?:(?:[A-Z][A-Za-z'.-]*|\\d{1,3}(?:st|nd|rd|th)|${EN_ADDRESS_CJK_NAME})[ \\t]+){1,4}(?:${STREET_SUFFIX_CAPITALISED})\\b\\.?`,
      "g",
    ),
    replacement: "[ADDRESS_REDACTED]",
  },
  // All-lowercase English address: house number, one or two name words that
  // are not function words, and a strong suffix (street, st, avenue, ave,
  // boulevard, blvd, road, rd, lane, ln). "123 main street" is redacted;
  // "the 2 lane road was closed" and "walked 3 blocks down the road" are not.
  {
    regex: new RegExp(
      `${EN_HOUSE_NUMBER_START_STRONG}\\d{1,5}[a-z]?[ \\t]+${EN_LOWER_NAME_WORD}(?:[ \\t]+${EN_LOWER_NAME_WORD})?[ \\t]+(?:${EN_LOWER_STRONG_SUFFIX})\\b\\.?`,
      "g",
    ),
    replacement: "[ADDRESS_REDACTED]",
  },
  // Capitalised name words with a lowercase strong suffix: "45 Oak st",
  // "77 Elm avenue", "123 Main street".
  {
    regex: new RegExp(
      `${EN_HOUSE_NUMBER_START_STRONG}\\d{1,5}[A-Za-z]?[ \\t]+${EN_MIXED_NAME_WORD}(?:[ \\t]+${EN_MIXED_NAME_WORD})?[ \\t]+(?:${EN_LOWER_STRONG_SUFFIX})\\b\\.?`,
      "g",
    ),
    replacement: "[ADDRESS_REDACTED]",
  },
];

export function sanitizeSensitiveText(text: string): SanitizationResult<string> {
  let count = 0;
  let value = text;

  for (const rule of SENSITIVE_PATTERNS) {
    if ("apply" in rule) {
      const result = rule.apply(value);
      value = result.value;
      count += result.count;
      continue;
    }
    const { regex, replacement, redact } = rule;
    value = value.replace(regex, (match: string, ...rest: unknown[]) => {
      // rest = [...groups, offset, input(, namedGroups)]
      const groups = rest.slice(0, rest.findIndex((item) => typeof item === "number")) as string[];
      const out = redact ? redact(match, groups) : replacement;
      if (out === null) return match;
      count++;
      return out;
    });
  }

  return { value, count };
}

function asText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "";
  return String(value);
}

export function sanitizeCorpusEntry(entry: CorpusEntry): SanitizationResult<CorpusEntry> {
  let count = 0;

  const text = sanitizeSensitiveText(entry.text);
  count += text.count;

  const file = sanitizeSensitiveText(entry.file);
  count += file.count;

  // A session id can arrive as a number from the source file; treat it as text.
  const sessionId = sanitizeSensitiveText(asText(entry.sessionId as unknown));
  count += sessionId.count;

  return {
    value: {
      ...entry,
      text: text.value,
      file: file.value,
      sessionId: sessionId.value,
    },
    count,
  };
}

export function sanitizeCorpusEntries(entries: CorpusEntry[]): SanitizationResult<CorpusEntry[]> {
  const value: CorpusEntry[] = [];
  let count = 0;

  for (const entry of entries) {
    const sanitized = sanitizeCorpusEntry(entry);
    value.push(sanitized.value);
    count += sanitized.count;
  }

  return { value, count };
}
