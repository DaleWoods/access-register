import type { AccountStatus, FieldState, StagedStatusQuestion } from "@prisma/client";
import { serialiseValue, type FieldChange } from "@/lib/audit";
import { CANONICAL_BY_KEY, STATEFUL_FIELDS, VENDOR_EXPOSURE_FLAG } from "@/lib/canonical-fields";
import type { ColumnReading } from "@/lib/import/columns";
import { readDate, saysNothing } from "@/lib/import/dates";
import { statusKey } from "@/lib/import/status";
import { buildMatchKey, couldBeOnePerson, isEmailAddress, normaliseEmail } from "@/lib/matching";

/**
 * From source rows to what an import would write.
 *
 *   readRow      one row of the file, on its own terms
 *   combineRows  several rows for the same account, folded into one
 *   settleRow    that, against what the register already holds
 *
 * One rule runs through all three: an import may add to what the register knows
 * or correct it, but a cell that says nothing never erases something. A field
 * the file has no usable answer for is left out of `values` altogether, so
 * neither the diff nor the commit can touch it.
 *
 * An empty role or permission level is an answer: the vendor says the account
 * has none. That is a change like any other, and the preview shows it as one.
 */

export type DateKey = "accountCreated" | "accountExpiry" | "passwordExpiry" | "lastLogin";

export type DateCell = (
  | { kind: "date"; date: Date }
  /** The file says there is no such date: never signed in, does not expire. */
  | { kind: "never" }
  /** The file gives no usable answer. */
  | { kind: "unread" }
) & {
  /** The cell was empty, so this is only what somebody said an empty one means. */
  empty?: true;
};

export type RowReading = {
  /** Rows as a spreadsheet numbers them, with the headings on row 1. */
  rowNumbers: number[];
  /** Why the row cannot be used, or null. */
  problem: string | null;
  matchKey: string;
  /** Mapped text fields. An empty list means mapped but blank. */
  text: Partial<Record<string, string[]>>;
  /** Null when no status column is mapped. */
  status: AccountStatus | null;
  /** The vendor's own word for it. */
  statusWord: string;
  dates: Partial<Record<DateKey, DateCell>>;
  notes: string[];
};

/** Things that have already happened, so a date ahead of us is a misreading. */
const PAST_ONLY = new Set<DateKey>(["lastLogin", "accountCreated"]);
/** Allows for exports stamped in a time zone ahead of ours. */
const FUTURE_TOLERANCE_MS = 2 * 86_400_000;

/** A long number as Excel displays it. The digits it left out are gone. */
const SHORTENED_NUMBER = /^\d(?:[.,]\d+)?E\+\d{2,}$/i;

/** "NA" could be somebody's initials, so as a username or a name it is taken as one. */
const isNobody = (value: string) => saysNothing(value) && value.toLowerCase() !== "na";

/**
 * Half a name that is only filler. Narrower than `saysNothing`, because Null and
 * Blank are surnames.
 */
const NAME_FILLER = /^(?:[^\p{L}\p{N}]*|#?n\/a|NULL)$/u;

const shorten = (value: string) => (value.length > 40 ? `${value.slice(0, 40)}…` : value);

/** Longer than any username or name, and short enough for the database to index. */
const LONGEST_NAME = 500;

function readDateCell(
  key: DateKey,
  label: string,
  value: string,
  column: ColumnReading,
  now: Date,
): { cell: DateCell; note?: string } {
  const reading = readDate(value, column.order);
  const past = PAST_ONLY.has(key);
  const shown = shorten(value);

  switch (reading.kind) {
    case "date":
      if (past && reading.date.getTime() > now.getTime() + FUTURE_TOLERANCE_MS) {
        return {
          cell: { kind: "unread" },
          note: `${label} “${shown}” is in the future, so it was not recorded.`,
        };
      }
      if (!past && reading.date.getUTCFullYear() < 2000 && !/\d{4}/.test(value)) {
        return {
          cell: { kind: "unread" },
          note: `${label} “${shown}” could be last century or this one, so it was not recorded.`,
        };
      }
      return { cell: { kind: "date", date: reading.date } };
    case "never":
      // An account always has a creation date, so "never" there says nothing.
      return { cell: { kind: key === "accountCreated" ? "unread" : "never" } };
    case "no-end":
      if (!past) return { cell: { kind: "never" } };
      break;
    case "blank": {
      // Whatever the person importing says this vendor means by it.
      const never = column.emptyMeans === "never" && key !== "accountCreated";
      return { cell: { kind: never ? "never" : "unread", empty: true } };
    }
    case "unknown":
      return { cell: { kind: "unread" } };
  }
  return {
    cell: { kind: "unread" },
    note: `Could not read “${shown}” as a date for ${label}, so it was not recorded.`,
  };
}

export function readRow(
  raw: Record<string, string>,
  columns: ColumnReading[],
  rowNumber: number,
  now: Date,
): RowReading {
  const row: RowReading = {
    rowNumbers: [rowNumber],
    problem: null,
    matchKey: "",
    text: {},
    status: null,
    statusWord: "",
    dates: {},
    notes: [],
  };
  const nameParts: string[] = [];
  const beyond: string[] = [];

  for (const column of columns) {
    const field = CANONICAL_BY_KEY.get(column.field);
    if (!field) continue;
    if (raw[column.header] === undefined) {
      beyond.push(`“${column.header}”`);
      if (field.kind === "accountStatus") {
        row.problem =
          `Row stops before “${column.header}”, so it does not say whether the account is active. A line ` +
          `break in the middle of a cell often does this.`;
      }
      continue;
    }
    const value = raw[column.header].trim();

    if (field.kind === "date") {
      const key = field.key as DateKey;
      const { cell, note } = readDateCell(key, field.label, value, column, now);
      if (note) row.notes.push(note);
      const other = row.dates[key];
      row.dates[key] = other ? mergeDates(key, [other, cell]) : cell;
    } else if (field.kind === "accountStatus") {
      row.status = column.statuses[statusKey(value)] ?? null;
      row.statusWord = value;
    } else if (field.key === "fullName") {
      if (!NAME_FILLER.test(value)) nameParts.push(value);
      const name = nameParts.join(" ");
      row.text.fullName = name && name.length <= LONGEST_NAME && !isNobody(name) ? [name] : [];
    } else if (field.key === "rawUsername") {
      if (value.length > LONGEST_NAME) row.problem ??= `“${shorten(value)}” is too long to be a username.`;
      if (SHORTENED_NUMBER.test(value)) {
        row.problem ??=
          `“${value}” is a long number that Excel has shortened, so the real ID is lost. Upload the ` +
          `vendor's own file instead of one saved from Excel.`;
      }
      row.text.rawUsername = value && !isNobody(value) ? [value] : [];
    } else if (field.key === "rawEmail") {
      const email = normaliseEmail(value);
      const usable = isEmailAddress(email);
      if (!usable && !saysNothing(email)) {
        row.notes.push(`“${shorten(value)}” is not an email address, so it was not recorded.`);
      }
      row.text.rawEmail = usable ? [email] : [];
    } else {
      // "None" as a role is the vendor's answer. As a justification it isn't one.
      const text = field.key === "justification" && saysNothing(value) ? "" : value;
      const list = (row.text[field.key] ??= []);
      if (text && !list.includes(text)) list.push(text);
    }
  }

  row.matchKey = buildMatchKey(row.text.rawUsername?.[0] ?? "", row.text.rawEmail?.[0] ?? "");
  if (!row.matchKey) {
    row.problem ??= "Row has neither a username nor an email address, so it cannot be identified.";
  }
  if (beyond.length && !row.problem) {
    row.notes.push(`Row stops before ${beyond.join(" and ")}, so nothing was read for ${beyond.length === 1 ? "it" : "them"}.`);
  }
  return row;
}

/**
 * One answer from several cells about the same account.
 *
 * The newest login wins, but "never" only when every cell says so: one that
 * could not tell us means we cannot tell either. For an expiry it is the other
 * way round, because one row that never expires keeps the account alive. An
 * empty cell is not such a row, so it only counts if there is nothing else.
 */
export function mergeDates(key: DateKey, cells: DateCell[]): DateCell {
  const times = cells.flatMap((cell) => (cell.kind === "date" ? [cell.date.getTime()] : []));
  const any = (kind: DateCell["kind"]) => cells.some((cell) => cell.kind === kind);

  if (PAST_ONLY.has(key)) {
    if (times.length) {
      const pick = key === "lastLogin" ? Math.max(...times) : Math.min(...times);
      return { kind: "date", date: new Date(pick) };
    }
    return any("unread") ? { kind: "unread" } : { kind: "never" };
  }
  const filled = cells.filter((cell) => !cell.empty);
  if (filled.length && filled.length < cells.length) return mergeDates(key, filled);
  const empty = filled.length ? {} : { empty: true as const };
  if (any("never")) return { kind: "never", ...empty };
  if (any("unread")) return { kind: "unread", ...empty };
  return { kind: "date", date: new Date(Math.max(...times)) };
}

/** Compared by code unit, never by locale, so the order is the same on every machine. */
function sorted(values: string[]): string[] {
  return [...new Set(values)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

const LIVENESS: AccountStatus[] = ["ACTIVE", "DISABLED", "REMOVED"];

/** "2, 3, 4", or "2, 3, 4 and 17 more" when a whole file has one username. */
export function listRows(rowNumbers: number[]): string {
  const shown = rowNumbers.slice(0, 10).join(", ");
  return rowNumbers.length > 10 ? `${shown} and ${rowNumbers.length - 10} more` : shown;
}

/**
 * Fold every row for one account into one. Vendors commonly write a row per
 * role, and keeping only the first lost whichever roles came after it.
 *
 * Nothing here depends on the order of the rows, so the same export sorted
 * differently next month is not a change.
 */
export function combineRows(
  rows: RowReading[],
): { ok: true; row: RowReading } | { ok: false; problem: string } {
  if (rows.length === 1) return { ok: true, row: rows[0] };

  const rowNumbers = rows.flatMap((r) => r.rowNumbers).sort((a, b) => a - b);
  // Could be one person with two addresses, or two people whose stores each
  // have an "admin". Guessing wrong would hide a live account.
  const refuse = (difference: string) => ({
    ok: false as const,
    problem:
      `Rows ${listRows(rowNumbers)} share the username “${rows[0].text.rawUsername?.[0] ?? ""}” but have ` +
      `different ${difference}, so they may be different accounts. None of them was read. Map a column ` +
      `that is unique to each account as the username, or import each portal as its own instance.`,
  });
  const emails = sorted(rows.flatMap((r) => r.text.rawEmail ?? []));
  if (emails.length > 1) return refuse(`email addresses (${emails.join(", ")})`);
  // An address on every row settles it, whatever name each one goes by.
  const names = sorted(rows.flatMap((r) => r.text.fullName ?? []));
  const strangers = names.some((a, i) => names.slice(i + 1).some((b) => !couldBeOnePerson(a, b)));
  if (strangers && !rows.every((r) => r.text.rawEmail?.length)) return refuse(`names (${names.join(", ")})`);

  // A row with no status of its own takes whatever the others say.
  const worded = rows.filter((r) => r.statusWord);
  const status = LIVENESS.find((s) => (worded.length ? worded : rows).some((r) => r.status === s)) ?? null;
  // A role on a row the vendor has switched off is not access anyone has, and
  // its expiry is not when the rest of the account ends.
  const current = status ? rows.filter((r) => r.status === status || !r.statusWord) : rows;
  const notes = rows.flatMap((r) => r.notes);
  if (current.length < rows.length) {
    const words = sorted(worded.map((r) => r.statusWord));
    notes.push(
      `Its rows have different statuses (${words.join(", ")}). Only the ones read as ` +
        `${status!.toLowerCase()} count towards the role and expiry.`,
    );
  }

  const text: RowReading["text"] = {};
  for (const key of new Set(rows.flatMap((r) => Object.keys(r.text)))) {
    const from = key === "role" || key === "permissionLevel" ? current : rows;
    text[key] = sorted(from.flatMap((r) => r.text[key] ?? []));
  }
  // The fullest version of a name, and one spelling of a username.
  if (text.fullName) text.fullName = [...text.fullName].sort((a, b) => b.length - a.length).slice(0, 1);
  if (text.rawUsername) text.rawUsername = text.rawUsername.slice(0, 1);

  const dates: RowReading["dates"] = {};
  for (const key of new Set(rows.flatMap((r) => Object.keys(r.dates) as DateKey[]))) {
    const cells = (PAST_ONLY.has(key) ? rows : current).flatMap((r) => r.dates[key] ?? []);
    if (cells.length) dates[key] = mergeDates(key, cells);
  }

  return {
    ok: true,
    row: {
      rowNumbers,
      problem: null,
      matchKey: rows[0].matchKey,
      text,
      status,
      statusWord: current.map((r) => r.statusWord).find(Boolean) ?? "",
      dates,
      notes: [...new Set(notes)],
    },
  };
}

// ---------------------------------------------------------------------------
// Against the register
// ---------------------------------------------------------------------------

/** The parts of an AccessRecord a diff looks at. */
export type HeldRecord = { accountStatus: AccountStatus; [column: string]: unknown };

export type VendorExposure = {
  exposesLastLogin: boolean;
  exposesPasswordExpiry: boolean;
  exposesAccountExpiry: boolean;
  exposesAccountCreated: boolean;
};

export type SettledRow = {
  /** By canonical key. Only what the commit should write. */
  values: Record<string, string | Date | null>;
  /** By state column. Only the ones to write. */
  states: Record<string, FieldState>;
  statusQuestion: StagedStatusQuestion | null;
  /** The file has an earlier last login than the register, which was kept. */
  olderLogin: boolean;
  notes: string[];
};

/**
 * When the file and the register disagree about whether an account exists at
 * all, a person decides. A status word is not enough to remove an account, and
 * is not enough to quietly bring one back.
 */
export function questionStatus(
  held: AccountStatus,
  fileStatus: AccountStatus | null,
): StagedStatusQuestion | null {
  if (held === "REMOVED") return fileStatus === "REMOVED" ? null : "STILL_LISTED";
  return fileStatus === "REMOVED" ? "REMOVED_IN_FILE" : null;
}

const day = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: "UTC",
});

export function settleRow(
  row: RowReading,
  held: HeldRecord | null,
  vendor: VendorExposure,
): SettledRow {
  const values: SettledRow["values"] = {};
  const states: SettledRow["states"] = {};
  const statusQuestion = held ? questionStatus(held.accountStatus, row.status) : null;
  let olderLogin = false;

  // The vendor says it is gone, and what is left of its row is mostly blanks.
  // They are no reason to forget what role the account had.
  if (held && row.status === "REMOVED") {
    return { values, states, statusQuestion, olderLogin, notes: [] };
  }

  const notes = [...row.notes];
  for (const [key, list] of Object.entries(row.text)) {
    if (key === "fullName" || !list) continue;
    // Someone typed the reason in, and the username and address are how the
    // account and its person are found. A blank cell is no reason to throw any
    // of them away.
    const keeps = key === "justification" || key === "rawEmail" || key === "rawUsername";
    if (held && keeps && list.length === 0) continue;
    values[key] = list.join("; ");
  }
  if (row.status && !statusQuestion) values.accountStatus = row.status;

  for (const field of STATEFUL_FIELDS) {
    const stateColumn = field.stateColumn!;
    const exposed = vendor[VENDOR_EXPOSURE_FLAG[field.key] as keyof VendorExposure];
    const nothing: FieldState = exposed ? "BLANK" : "NOT_EXPOSED";
    const heldDate = held?.[field.column] instanceof Date ? (held[field.column] as Date) : null;
    const cell = row.dates[field.key as DateKey];

    if (!cell) {
      // Not in this file. If the vendor will never supply it, say N/A rather
      // than leave a blank that looks like outstanding work.
      if (!exposed && !heldDate) states[stateColumn] = "NOT_EXPOSED";
      continue;
    }

    if (cell.kind === "date") {
      // Signing in cannot be undone, so an earlier date means an older file.
      if (field.key === "lastLogin" && heldDate && cell.date < heldDate) {
        const [given, recorded] = [day.format(cell.date), day.format(heldDate)];
        if (given === recorded) continue;
        olderLogin = true;
        notes.push(`The file says ${given} for ${field.label}, but ${recorded} is already recorded. The later date stays.`);
        continue;
      }
      values[field.key] = cell.date;
      states[stateColumn] = "CAPTURED";
      continue;
    }

    // A login or a creation date cannot un-happen, so nothing in a file takes
    // one away. Vendors do get this wrong: Atlassian has exported "Never
    // accessed" for people its own screens show signing in.
    if (heldDate && PAST_ONLY.has(field.key as DateKey)) {
      if (cell.kind === "never") {
        notes.push(
          `The file says never for ${field.label}, but ${day.format(heldDate)} is already recorded. ` +
            `The recorded date stays.`,
        );
      }
      continue;
    }

    if (cell.kind === "never") {
      values[field.key] = null;
      states[stateColumn] = "CAPTURED";
      continue;
    }

    // Unread. A new account has nothing captured. An existing one keeps what it
    // had, with two exceptions. "Never signed in" is only true until the first
    // time, so it cannot be carried over from an earlier file. And "N/A" stops
    // being true once the vendor supplies the field.
    const outdated =
      (field.key === "lastLogin" && held?.[stateColumn] === "CAPTURED") ||
      (exposed && held?.[stateColumn] === "NOT_EXPOSED");
    if (!held || (!heldDate && outdated)) states[stateColumn] = nothing;
  }

  return { values, states, statusQuestion, olderLogin, notes };
}

/** What writing these values would change, over exactly the fields given. */
export function diffAgainst(
  held: Record<string, unknown>,
  values: Record<string, unknown>,
  states: Record<string, FieldState>,
): FieldChange[] {
  const next: [string, unknown][] = [];
  for (const [key, value] of Object.entries(values)) {
    const field = CANONICAL_BY_KEY.get(key);
    if (field?.diffable) next.push([field.column, value]);
  }
  next.push(...Object.entries(states));

  return next.flatMap(([column, value]) => {
    const oldValue = serialiseValue(held[column]);
    const newValue = serialiseValue(value);
    return oldValue === newValue ? [] : [{ field: column, oldValue, newValue }];
  });
}
