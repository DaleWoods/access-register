import type { AccountStatus } from "@prisma/client";
import { CANONICAL_BY_KEY, CANONICAL_FIELDS } from "@/lib/canonical-fields";
import {
  profileDates,
  readDate,
  settleDateOrder,
  type DateOrder,
  type DateProfile,
  type OrderVerdict,
} from "@/lib/import/dates";
import { statusKey, suggestStatus, type StatusMap } from "@/lib/import/status";
import { takeTurns } from "@/lib/take-turns";

/**
 * What a file's columns contain, what each one probably is, and which of them
 * need a person to say how they should be read.
 *
 * The mapping screen and the server both call `settleColumns`, so the screen
 * cannot offer to continue with something the server would refuse, and the
 * server never has to take the screen's word for it.
 *
 * Pure, because it runs in the browser too.
 */

/** More distinct values than this and the column is not a status. */
export const MAX_STATUS_WORDS = 40;

export type StatusWord = {
  key: string;
  /** As first written in the file; "" for an empty cell. */
  value: string;
  count: number;
};

export type ColumnProfile = {
  header: string;
  samples: string[];
  /** Cells with nothing in them, counting "-" and "none" as nothing. */
  empty: number;
  /** Distinct values, ignoring case and punctuation. Null when there are too many. */
  words: StatusWord[] | null;
  dates: DateProfile;
};

export function profileColumns(
  table: { headers: string[]; rows: Record<string, string>[] },
  now: Date,
): ColumnProfile[] {
  return table.headers.map((header) => {
    // A row that stops before this column says nothing about it, not even blank.
    const values = table.rows.flatMap((row) => row[header] ?? []);
    const words = new Map<string, StatusWord>();
    for (const value of values) {
      const key = statusKey(value);
      const seen = words.get(key);
      if (seen) seen.count += 1;
      else if (words.size <= MAX_STATUS_WORDS) words.set(key, { key, value: value.trim(), count: 1 });
    }
    return {
      header,
      samples: values.filter(Boolean).slice(0, 3),
      empty: values.filter((value) => readDate(value, null).kind === "blank").length,
      words:
        words.size > MAX_STATUS_WORDS
          ? null
          : [...words.values()].sort((a, b) => b.count - a.count || (a.key < b.key ? -1 : 1)),
      dates: profileDates(values, now),
    };
  });
}

/** The same, for the server, which has to answer other requests during a big file. */
export async function profileInTurns(
  { headers, rows }: Parameters<typeof profileColumns>[0],
  now: Date,
): Promise<ColumnProfile[]> {
  const turn = takeTurns();
  const profiles: ColumnProfile[] = [];
  for (const header of headers) {
    await turn();
    profiles.push(...profileColumns({ headers: [header], rows }, now));
  }
  return profiles;
}

// ---------------------------------------------------------------------------
// Suggesting a mapping
// ---------------------------------------------------------------------------

/** "accountEnabled", "User-ID" and "Email Address [Required]" as plain words. */
export function headerWords(header: string): string {
  return header
    .replace(/\[[^[\]]*\]/g, " ")
    .replace(/(\p{Ll}|\d)(\p{Lu})/gu, "$1 $2")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

const GIVEN_NAME = new Set(["first name", "firstname", "given name", "forename", "first names"]);
const FAMILY_NAME = new Set(["last name", "lastname", "surname", "family name"]);

/** Is there anything in this column the field could be read from? */
function valuesFit(key: string, profile: ColumnProfile, words: string): boolean {
  if (key === "accountStatus") {
    if (!profile.words) return false;
    // "State" is as likely to be part of a postal address, so the values have
    // to back it up. A column actually called a status is taken at its word.
    return (
      /\bstatus\b/.test(words) ||
      profile.words.some((word) => word.key && suggestStatus(word.value, profile.header))
    );
  }
  if (!profile.samples.length) return true;
  const field = CANONICAL_BY_KEY.get(key);

  if (field?.kind === "date") {
    return profile.samples.some((value) =>
      (["DMY", "MDY"] as const).some((order) => readDate(value, order).kind !== "unreadable"),
    );
  }
  if (key === "rawUsername") {
    // Atlassian calls the person's display name their "User name".
    const looksLikeName = profile.samples.filter((v) => /\S\s+\S/.test(v) && !v.includes("@"));
    return looksLikeName.length * 2 <= profile.samples.length;
  }
  return true;
}

/**
 * Every field each column could be, best fit first. Matches whole words only:
 * looking for fragments read "accountEnabled" as a username and "tfa_enabled"
 * as an account status.
 */
function findCandidates(profiles: ColumnProfile[]) {
  const candidates = profiles.flatMap((profile, index) => {
    const words = headerWords(profile.header);
    if (!words) return [];
    return CANONICAL_FIELDS.flatMap((field) => {
      if (field.rejects?.some((word) => ` ${words} `.includes(` ${word} `))) return [];
      const phrase = field.phrases?.find((p) => ` ${words} `.includes(` ${p} `));
      // Of two headings that both name the field, the plainer one wins, so that
      // "Status" is not passed over because "Locked" came first.
      const alias = field.aliases.indexOf(words);
      const score = alias >= 0 ? 1000 - alias : phrase ? phrase.length : 0;
      if (!score || !valuesFit(field.key, profile, words)) return [];
      // Of two that both name the field outright, the one with something in it is the
      // one in use. But when "Email" itself is empty, "Sales email" is no substitute.
      const rank = alias < 0 ? 0 : profile.samples.length ? 2 : 1;
      return [{ header: profile.header, key: field.key, score, index, rank }];
    });
  });
  return candidates.sort((a, b) => b.rank - a.rank || b.score - a.score || a.index - b.index);
}

/** A best guess at what each column is, to pre-fill the mapping screen. */
export function suggestMapping(profiles: ColumnProfile[]): Record<string, string> {
  const candidates = findCandidates(profiles);

  const mapping: Record<string, string> = {};
  const taken = new Set<string>();
  for (const { header, key } of candidates) {
    if (mapping[header]) continue;
    // Every "last seen" column counts, because the latest of them is the answer.
    if (taken.has(key) && key !== "lastLogin") continue;
    mapping[header] = key;
    taken.add(key);
  }

  // Okta sends a display name for everybody, which is empty unless somebody fills it in.
  const full = profiles.find((p) => mapping[p.header] === "fullName");
  if (!full?.samples.length) {
    const spare = profiles.filter((p) => !mapping[p.header] && (!full || p.samples.length));
    const whole = spare.find((p) => ["user name", "username", "user"].includes(headerWords(p.header)));
    const given = spare.find((p) => GIVEN_NAME.has(headerWords(p.header)));
    const family = spare.find((p) => FAMILY_NAME.has(headerWords(p.header)));
    const found = given || family ? [given, family] : [whole];
    if (full && found.some(Boolean)) delete mapping[full.header];
    for (const part of found) if (part) mapping[part.header] = "fullName";
  }
  return mapping;
}

/**
 * What the mapping screen starts with. The vendor's saved mapping wins, even where
 * it says to ignore a column. A suggestion is only used for a column they have not
 * sent before, and never adds to a field that a saved column in this file covers.
 * Last login is the exception: with "Last seen in Confluence" left out, somebody who
 * only uses Confluence would be recorded as never having signed in.
 */
export function startingMapping(
  headers: string[],
  suggestions: Record<string, string>,
  saved: Record<string, string> = {},
  /** Whether more than one column can feed a field. */
  takesSeveral = (key: string) => CANONICAL_BY_KEY.get(key)?.several ?? false,
): Record<string, string> {
  const isSaved = (header: string) => Object.hasOwn(saved, header);
  const mapping = Object.fromEntries(headers.map((h) => [h, isSaved(h) ? saved[h] : ""]));
  const covered = new Set(Object.values(mapping));
  for (const header of headers.filter((h) => !isSaved(h))) {
    const key = suggestions[header] ?? "";
    const taken = Object.values(mapping).includes(key) && !takesSeveral(key);
    if (key === "lastLogin" || (!covered.has(key) && !taken)) mapping[header] = key;
  }
  return mapping;
}

/**
 * Columns that also say something about the account's status, but are not being
 * used. Only one can be, and what the other says is worth knowing: "Locked: Yes"
 * beside "Status: Active".
 */
export function unusedStatusColumns(
  mapping: Record<string, string>,
  profiles: ColumnProfile[],
): string[] {
  if (!Object.values(mapping).includes("accountStatus")) return [];
  return findCandidates(profiles)
    .filter(({ header, key }) => key === "accountStatus" && !mapping[header])
    .map(({ header }) => header);
}

/** Validate a mapping before it is used or saved. */
export function validateMapping(mapping: Record<string, string>): string[] {
  const errors: string[] = [];
  const used = Object.values(mapping).filter(Boolean);

  const duplicates = used.filter((key, index) => used.indexOf(key) !== index);
  for (const key of new Set(duplicates)) {
    const field = CANONICAL_BY_KEY.get(key);
    if (field?.several) continue;
    errors.push(`Only one column can be used for ${field?.label ?? key}. Set the other to “Ignore”.`);
  }

  if (!used.includes("rawUsername") && !used.includes("rawEmail")) {
    errors.push("Map at least one identity column: username or email.");
  }
  return errors;
}

// ---------------------------------------------------------------------------
// Settling how each column is read
// ---------------------------------------------------------------------------

/** What an empty date cell means: the vendor does not say, or there is no such date. */
export type EmptyMeaning = "unknown" | "never";

/** What a person decided about one source column. Saved with the vendor's mapping. */
export type ColumnChoice = {
  /** The field it fed at the time. A choice made for another field does not carry over. */
  field: string;
  dateOrder?: DateOrder;
  /** The order was chosen for the file on the screen, not carried over from an earlier one. */
  orderChecked?: boolean;
  /** Last login and the expiry dates: what this vendor means by an empty cell. */
  emptyMeans?: EmptyMeaning;
  statuses?: StatusMap;
};
/** Keyed by source header, so a different column never inherits someone else's answers. */
export type ColumnChoices = Record<string, ColumnChoice>;

/** One mapped column with every question about it answered. */
export type ColumnReading = {
  header: string;
  field: string;
  order: DateOrder | null;
  emptyMeans: EmptyMeaning;
  statuses: StatusMap;
};

/** Dates that can truly be missing. An account always has the day it was created. */
const CAN_BE_EMPTY = new Set(["lastLogin", "accountExpiry", "passwordExpiry"]);

export type StatusQuestion = {
  kind: "status";
  header: string;
  words: (StatusWord & { status: AccountStatus | null })[];
};
export type DateQuestion = {
  kind: "date";
  header: string;
  label: string;
  order: DateOrder | null;
  /** Set when the file proves its own order, so there is nothing to ask. */
  proven: boolean;
  /** The file has some dates that only work each way. */
  contradictory: boolean;
  /** Which way round it looks, for whoever is choosing. Never applied for them. */
  pointer: OrderPointer | null;
  /** How it was read last time, when this file gives a reason to ask again. */
  lastTime: DateOrder | null;
  profile: DateProfile;
};
/** `why` starts in lower case, and is followed by "so day first looks right". */
type OrderPointer = { order: DateOrder; why: string };
export type EmptyQuestion = {
  kind: "empty";
  header: string;
  field: string;
  label: string;
  count: number;
  emptyMeans: EmptyMeaning;
};
export type ColumnQuestion = StatusQuestion | DateQuestion | EmptyQuestion;

export type SettledColumns = {
  columns: ColumnReading[];
  questions: ColumnQuestion[];
  /** Why the file cannot be read yet. Empty means every question is answered. */
  undecided: string[];
  notices: string[];
};

export function settleColumns(
  mapping: Record<string, string>,
  profiles: ColumnProfile[],
  choices: ColumnChoices = {},
): SettledColumns {
  const result: SettledColumns = { columns: [], questions: [], undecided: [], notices: [] };
  const choiceFor = (header: string, field: string) =>
    choices[header]?.field === field ? choices[header] : undefined;
  const orders = new Map(
    profiles.flatMap(({ header, dates }) => {
      const field = CANONICAL_BY_KEY.get(mapping[header] ?? "");
      if (field?.kind !== "date") return [];
      const cannotBeFuture = field.key === "lastLogin" || field.key === "accountCreated";
      const saved = choiceFor(header, field.key);
      const answered = (saved?.orderChecked && saved.dateOrder) || null;
      return [[header, { ...settleDateOrder(dates, { cannotBeFuture }), answered }] as const];
    }),
  );

  for (const profile of profiles) {
    const { header } = profile;
    const field = CANONICAL_BY_KEY.get(mapping[header] ?? "");
    if (!field) continue;
    const saved = choiceFor(header, field.key);
    const column: ColumnReading = {
      header,
      field: field.key,
      order: null,
      emptyMeans: saved?.emptyMeans ?? "unknown",
      statuses: {},
    };

    if (field.kind === "accountStatus") {
      if (!profile.words) {
        result.undecided.push(
          `“${header}” has more than ${MAX_STATUS_WORDS} different values, so it cannot be a status ` +
            `column. Choose another column, or ignore this one.`,
        );
      } else {
        const words = profile.words.map((word) => ({
          ...word,
          status: saved?.statuses?.[word.key] ?? suggestStatus(word.value, header),
        }));
        result.questions.push({ kind: "status", header, words });
        for (const word of words) {
          if (word.status) column.statuses[word.key] = word.status;
          else {
            const named = word.value ? `“${word.value}”` : "an empty cell";
            result.undecided.push(`Choose what ${named} in “${header}” means.`);
          }
        }
      }
    }

    const verdict = orders.get(header);
    if (verdict) {
      if (verdict.state !== "not-needed") {
        const proven = verdict.state === "proven";
        const contradictory = !proven && verdict.contradictory;
        const before = saved?.dateOrder ?? null;
        const pointer = proven ? null : pointerFor(profile, before, orders);
        // An answer from an earlier file only holds while this one does not
        // speak against it.
        const doubted =
          !proven && !saved?.orderChecked && (contradictory || (pointer !== null && pointer.order !== before));
        column.order = proven ? verdict.order : doubted ? null : before;
        result.questions.push({
          kind: "date",
          header,
          label: field.label,
          order: column.order,
          proven,
          contradictory,
          pointer,
          lastTime: doubted ? before : null,
          profile: profile.dates,
        });
        if (!column.order) {
          result.undecided.push(`Choose whether “${header}” is written day first or month first.`);
        } else if (proven && saved?.dateOrder && saved.dateOrder !== column.order) {
          result.notices.push(
            `“${header}” used to be written ${orderName(saved.dateOrder)}. This file is ` +
              `${orderName(column.order)}, so it is read that way.`,
          );
        }
      }
      if (CAN_BE_EMPTY.has(field.key) && profile.empty > 0) {
        result.questions.push({
          kind: "empty",
          header,
          field: field.key,
          label: field.label,
          count: profile.empty,
          emptyMeans: column.emptyMeans,
        });
      }
    }
    result.columns.push(column);
  }

  // Given name before family name, whichever way round the file has them.
  const rank = (column: ColumnReading) => (FAMILY_NAME.has(headerWords(column.header)) ? 1 : 0);
  result.columns.sort((a, b) => rank(a) - rank(b));
  return result;
}

/**
 * Which way round a column that reads either way looks to be written: not the way
 * that puts logins in the future, and probably like the dates beside it. A vendor's
 * other portal, or a server set to another country, writes the same report the other
 * way round, and every date up to the twelfth looks perfectly good.
 */
function pointerFor(
  { header, dates }: ColumnProfile,
  before: DateOrder | null,
  orders: Map<string, OrderVerdict & { answered: DateOrder | null }>,
): OrderPointer | null {
  const own = orders.get(header);
  if (own?.state !== "ask" || own.contradictory) return null;

  const signs: OrderPointer[] = [];
  if (own.lean) {
    const [wrong, future] =
      own.lean === "DMY" ? (["MDY", dates.futureIfMonthFirst] as const) : (["DMY", dates.futureIfDayFirst] as const);
    signs.push({ order: own.lean, why: `${orderName(wrong)} would put ${future} of these in the future` });
  }
  for (const [other, verdict] of orders) {
    if (other === header) continue;
    const known = verdict.answered ?? (verdict.state === "proven" ? verdict.order : null);
    const order = known ?? (verdict.state === "ask" ? verdict.lean : null);
    if (order) signs.push({ order, why: `“${other}” in this file ${known ? "is" : "looks"} written ${orderName(order)}` });
  }
  // Anything that speaks against last time's answer is reason to ask again. The first
  // time, signs that disagree with each other are no help to anybody.
  if (before) return signs.find(({ order }) => order !== before) ?? null;
  return signs.every(({ order }) => order === signs[0].order) ? (signs[0] ?? null) : null;
}

export function orderName(order: DateOrder): string {
  return order === "DMY" ? "day first" : "month first";
}

/**
 * Add this file's answers to the ones already saved. Merged word by word, so a
 * status that happens to be absent this month is not forgotten. That a date order
 * was checked is left out, because it was only checked against this file.
 */
export function mergeChoices(saved: ColumnChoices, settled: SettledColumns): ColumnChoices {
  const merged: ColumnChoices = Object.fromEntries(
    Object.entries(saved).map(([header, { orderChecked: _, ...choice }]) => [header, choice]),
  );
  for (const column of settled.columns) {
    const kind = CANONICAL_BY_KEY.get(column.field)?.kind;
    if (kind !== "date" && kind !== "accountStatus") continue;
    const before = saved[column.header]?.field === column.field ? saved[column.header] : undefined;
    const next: ColumnChoice = { field: column.field };
    if (kind === "accountStatus") next.statuses = { ...before?.statuses, ...column.statuses };
    const order = column.order ?? before?.dateOrder;
    if (order) next.dateOrder = order;
    if (CAN_BE_EMPTY.has(column.field)) next.emptyMeans = column.emptyMeans;
    merged[column.header] = next;
  }
  return merged;
}
