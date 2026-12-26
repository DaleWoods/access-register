/**
 * Reading dates out of vendor exports.
 *
 * Two rules, both learned from getting it wrong:
 *
 *  - Day/month order belongs to a column, never to a single value. Judging each
 *    cell on its own makes a US export half right and half wrong: 08/25/2026
 *    can only be August, while 08/05/2026 on the next line quietly becomes
 *    8 May. So the order is settled once for the column, and a value that does
 *    not fit it is reported rather than swapped.
 *  - A cell that cannot be read is not an empty cell. Treating it as one erased
 *    good last-login dates and called accounts dormant that were in daily use.
 *
 * Nothing here falls back to `Date.parse`. V8 accepts almost anything —
 * "Version 2" comes back as 1 February 2001 — so only formats listed below are
 * read, and everything else is handed to a person.
 *
 * Pure and dependency-free, because the mapping screen uses it in the browser.
 */

export type DateOrder = "DMY" | "MDY";

/** What a date cell is actually telling us. Six answers, not two. */
export type DateReading =
  | { kind: "date"; date: Date }
  /** Nothing in the cell. */
  | { kind: "blank" }
  /** The vendor says there is no such date: "Never logged in", "No expiry". */
  | { kind: "never" }
  /** 31/12/9999, 31/12/2999 and the like: "no end", which only makes sense for an expiry. */
  | { kind: "no-end" }
  /** The vendor says it does not know: "N/A", "Unknown". */
  | { kind: "unknown" }
  /** Something is there and it is not a date we can be sure of. */
  | { kind: "unreadable" };

const BLANK_WORDS = new Set(["", "-", "--", "–", "—", "none", "null", "nil", "blank", "empty", "not set"]);

const UNKNOWN_WORDS = new Set([
  "n/a", "#n/a", "na", "n.a.", "n.a", "unknown", "unavailable", "not available", "not applicable",
  "not recorded", "not tracked", "no data", "?",
]);

/** What Excel leaves behind when a formula fails. #N/A is above, with the words people type. */
const EXCEL_ERROR = /^#(?:ref|value|div\/0|num|null|spill|calc|name)[!?]$/;

/**
 * Does a cell say, in as many words, that there is nothing to put in it?
 *
 * "N/A" in an email column is not an address. Taken as one, everybody who had
 * it became the same person.
 */
export function saysNothing(value: string): boolean {
  const words = plainWords(value);
  return BLANK_WORDS.has(words) || UNKNOWN_WORDS.has(words) || EXCEL_ERROR.test(words);
}

/** Lower case, single spaces, and without brackets around the whole of it. */
function plainWords(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, " ").replace(/^\((.*)\)$/, "$1");
}

/** Anything starting with the word "never" counts too: "Never accessed", "Never expires". */
const NEVER_WORDS = new Set([
  "no login", "no logins", "no sign-in", "no sign in", "not logged in", "not signed in",
  "not yet logged in", "not yet signed in", "has not logged in", "hasn't logged in",
  "no expiry", "no expiration", "does not expire", "doesn't expire", "non-expiring",
  "unlimited", "permanent", "indefinite",
]);

const MONTHS: Record<string, number> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5,
  jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9, september: 9,
  oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
};

const WEEKDAY = /^(?:mon|tue|tues|wed|wednes|thu|thur|thurs|fri|sat|satur|sun)(?:day)?\.?,?\s+/i;

/** 05/08/2026, 5-8-26, 05.08.2026 — order unknown until the column settles it. */
const NUMERIC = /^(\d{1,2})([/.-])(\d{1,2})\2(\d{4}|\d{2})(?!\d)(.*)$/s;
/** 2026-08-05, 2026/8/5, 2026.08.05. */
const YEAR_FIRST = /^(\d{4})([/.-])(\d{1,2})\2(\d{1,2})(?!\d)(.*)$/s;
/** 5 Aug 2026, 5-Aug-26, 5th August, 2026. */
const DAY_NAME_MONTH = /^(\d{1,2})(?:st|nd|rd|th)?[\s\-/.,]+([a-z]{3,9})\.?[\s\-/.,]+'?(\d{4}|\d{2})(?!\d)(.*)$/is;
/** Aug 5, 2026. */
const NAME_DAY_YEAR = /^([a-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})(?!\d)(.*)$/is;
/** Aug  5 14:33:00 UTC 2026 — the Unix `date` layout. */
const UNIX_DATE = /^([a-z]{3})\s+(\d{1,2})\s+(\d{1,2}:\d{2}(?::\d{2})?)\s+(?:[a-z]{2,5}\s+)?(\d{4})$/i;
/** 20260805 and 20260805143300. */
const COMPACT = /^(\d{4})(\d{2})(\d{2})(?:(\d{2})(\d{2})(\d{2})(?:\.\d+)?Z?)?$/;

/** A time after the date, with any zone ignored: the register keeps the day the vendor printed. */
const TIME =
  /^[T,\s]+(?:at\s+)?(\d{1,2})[:.](\d{2})(?:[:.](\d{2})(?:[.,]\d+)?)?\s*(?:([ap])\.?m\.?)?\s*(?:Z|[a-z]{2,5})?\s*(?:[+-]\d{1,2}(?::?\d{2})?)?\s*(?:\([^)]*\))?$/i;

type Clock = { hours: number; minutes: number; seconds: number };

function readClock(rest: string): Clock | null {
  if (!rest.trim()) return { hours: 0, minutes: 0, seconds: 0 };
  const match = TIME.exec(rest.startsWith("T") ? rest : ` ${rest}`);
  if (!match) return null;
  const [, h, m, s = "0", meridiem] = match;
  let hours = +h;
  if (meridiem) {
    if (hours < 1 || hours > 12) return null;
    hours = (hours % 12) + (meridiem.toLowerCase() === "p" ? 12 : 0);
  }
  if (hours > 23 || +m > 59 || +s > 59) return null;
  return { hours, minutes: +m, seconds: +s };
}

function fullYear(text: string): number {
  if (text.length === 4) return +text;
  return +text < 70 ? 2000 + +text : 1900 + +text;
}

/**
 * The exact dates systems write when they have none: .NET, Windows, Excel and
 * Unix each have their own zero. Only these mean "never" — any other date that
 * old is a number being misread, not a fact about an account.
 */
const NO_DATE = new Set([
  "1-1-1", "1601-1-1", "1899-12-30", "1899-12-31", "1900-1-0", "1900-1-1", "1969-12-31", "1970-1-1",
]);

function build(year: number, month: number, day: number, clock: Clock | null): DateReading {
  if (!clock) return { kind: "unreadable" };
  if (NO_DATE.has(`${year}-${month}-${day}`)) return { kind: "never" };
  if (year >= 2900) return { kind: "no-end" };

  const date = new Date(0);
  // setUTCFullYear rather than Date.UTC, which reads years 0-99 as 1900-1999.
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(clock.hours, clock.minutes, clock.seconds, 0);

  // Reject roll-over such as 31 February.
  if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return { kind: "unreadable" };

  if (year < 1971 || year > 2200) return { kind: "unreadable" };
  return { kind: "date", date };
}

/** Year-month-day digits that spell a placeholder, not a real calendar day. */
const ZERO_DATE = /^0{4}[/.-]?0{1,2}[/.-]?0{1,2}(?:\D.*)?$|^0{1,2}[/.-]0{1,2}[/.-]0{4}(?:\D.*)?$/s;

/**
 * Read one cell. `order` is only consulted for all-number dates such as
 * 05/08/2026; pass null when the column's order is not settled, and those come
 * back unreadable unless the value itself allows only one reading.
 */
export function readDate(value: string, order: DateOrder | null): DateReading {
  // Runs of spaces are folded first. `TIME` allows a space in several places, and
  // 500 in a row had it trying every way of sharing them out for half a minute.
  const text = value.replace(/\s+/g, " ").trim();
  const words = plainWords(text);

  if (BLANK_WORDS.has(words)) return { kind: "blank" };
  if (UNKNOWN_WORDS.has(words) || EXCEL_ERROR.test(words)) return { kind: "unknown" };
  if (/^never\b/.test(words) || NEVER_WORDS.has(words)) return { kind: "never" };
  if (ZERO_DATE.test(text)) return { kind: "never" };

  let match = YEAR_FIRST.exec(text);
  if (match) return build(+match[1], +match[3], +match[4], readClock(match[5]));

  match = NUMERIC.exec(text);
  if (match) {
    const first = +match[1];
    const second = +match[3];
    const settled = order ?? onlyPossibleOrder(first, second);
    if (!settled) return { kind: "unreadable" };
    const [day, month] = settled === "DMY" ? [first, second] : [second, first];
    if (month < 1 || month > 12) return { kind: "unreadable" };
    return build(fullYear(match[4]), month, day, readClock(match[5]));
  }

  match = COMPACT.exec(text);
  if (match && +match[1] >= 1971 && +match[1] <= 2200) {
    const [, y, m, d, hh = "00", mm = "00", ss = "00"] = match;
    return build(+y, +m, +d, readClock(` ${hh}:${mm}:${ss}`));
  }

  // Seconds or milliseconds since 1970, between 2001 and 2033.
  if (/^1\d{9}(?:\.\d+)?$/.test(text)) return fromEpoch(Number(text) * 1000);
  if (/^1\d{12}$/.test(text)) return fromEpoch(Number(text));

  // A bare Excel date: days since 30 December 1899. Kept to 1982-2064, so that
  // small numbers ("45 days since last login") are never mistaken for one.
  if (/^\d{5}(?:\.\d+)?$/.test(text)) {
    const days = Number(text);
    if (days < 30_000 || days > 60_000) return { kind: "unreadable" };
    return fromEpoch(Date.UTC(1899, 11, 30) + Math.round(days * 86_400) * 1000);
  }

  const dated = text.replace(WEEKDAY, "");

  match = DAY_NAME_MONTH.exec(dated);
  if (match && MONTHS[match[2].toLowerCase()]) {
    return build(fullYear(match[3]), MONTHS[match[2].toLowerCase()], +match[1], readClock(match[4]));
  }
  match = NAME_DAY_YEAR.exec(dated);
  if (match && MONTHS[match[1].toLowerCase()]) {
    return build(+match[3], MONTHS[match[1].toLowerCase()], +match[2], readClock(match[4]));
  }
  match = UNIX_DATE.exec(dated);
  if (match && MONTHS[match[1].toLowerCase()]) {
    return build(+match[4], MONTHS[match[1].toLowerCase()], +match[2], readClock(` ${match[3]}`));
  }

  return { kind: "unreadable" };
}

function fromEpoch(ms: number): DateReading {
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return { kind: "unreadable" };
  return build(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), {
    hours: date.getUTCHours(),
    minutes: date.getUTCMinutes(),
    seconds: date.getUTCSeconds(),
  });
}

function onlyPossibleOrder(first: number, second: number): DateOrder | null {
  if (first > 12 && second <= 12) return "DMY";
  if (second > 12 && first <= 12) return "MDY";
  // 05/05/2026 is the same day whichever way round it is read.
  if (first === second && first <= 12) return "DMY";
  return null;
}

/** What a column's all-number dates say about their own order. */
export type DateProfile = {
  /** Can only be day first, like 25/12/2026. */
  dayFirstOnly: number;
  dayFirstExample: string | null;
  /** Can only be month first, like 12/25/2026. */
  monthFirstOnly: number;
  monthFirstExample: string | null;
  /** Reads either way, like 08/05/2026. */
  either: number;
  /** Of the ones that read either way, how many would be in the future each way. */
  futureIfDayFirst: number;
  futureIfMonthFirst: number;
  /** A value from the file that reads either way, to show whoever has to choose. */
  example: string | null;
};

/** A login stamped "tomorrow" is a time zone, not evidence. */
const FUTURE_TOLERANCE_MS = 2 * 86_400_000;

export function profileDates(values: Iterable<string>, now: Date): DateProfile {
  const profile: DateProfile = {
    dayFirstOnly: 0,
    dayFirstExample: null,
    monthFirstOnly: 0,
    monthFirstExample: null,
    either: 0,
    futureIfDayFirst: 0,
    futureIfMonthFirst: 0,
    example: null,
  };
  const limit = now.getTime() + FUTURE_TOLERANCE_MS;

  for (const value of values) {
    const text = value.trim();
    const match = NUMERIC.exec(text);
    if (!match) continue;
    const first = +match[1];
    const second = +match[3];
    if (first === second) continue;

    const only = onlyPossibleOrder(first, second);
    if (only === "DMY") {
      profile.dayFirstOnly += 1;
      profile.dayFirstExample ??= text;
    } else if (only === "MDY") {
      profile.monthFirstOnly += 1;
      profile.monthFirstExample ??= text;
    } else {
      const dayFirst = readDate(text, "DMY");
      const monthFirst = readDate(text, "MDY");
      if (dayFirst.kind !== "date" || monthFirst.kind !== "date") continue;
      profile.either += 1;
      profile.example ??= text;
      if (dayFirst.date.getTime() > limit) profile.futureIfDayFirst += 1;
      if (monthFirst.date.getTime() > limit) profile.futureIfMonthFirst += 1;
    }
  }
  return profile;
}

export type OrderVerdict =
  /** No all-number dates here, so there is nothing to settle. */
  | { state: "not-needed" }
  /** The file proves its own order. */
  | { state: "proven"; order: DateOrder }
  /** Reads either way. `lean` is a pointer for the person choosing, never applied for them. */
  | { state: "ask"; lean: DateOrder | null; contradictory: boolean };

/**
 * Settle a column's order from its own values, or say that somebody must choose.
 * `cannotBeFuture` is for fields like last login: if reading day first puts more
 * of them in the future than month first does, that is worth pointing out. More,
 * not any, because one person who starts next month is really in the future.
 */
export function settleDateOrder(
  profile: DateProfile,
  opts: { cannotBeFuture?: boolean } = {},
): OrderVerdict {
  const { dayFirstOnly, monthFirstOnly, either } = profile;
  if (dayFirstOnly && monthFirstOnly) return { state: "ask", lean: null, contradictory: true };
  if (dayFirstOnly) return { state: "proven", order: "DMY" };
  if (monthFirstOnly) return { state: "proven", order: "MDY" };
  if (!either) return { state: "not-needed" };

  const { futureIfDayFirst: dayFirst, futureIfMonthFirst: monthFirst } = profile;
  const lean = !opts.cannotBeFuture || dayFirst === monthFirst ? null : dayFirst > monthFirst ? "MDY" : "DMY";
  return { state: "ask", lean, contradictory: false };
}
