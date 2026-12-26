import { headerWords, MAX_STATUS_WORDS, type ColumnProfile, type DateQuestion, type StatusWord } from "@/lib/import/columns";
import { saysNothing, settleDateOrder, type DateOrder } from "@/lib/import/dates";
import { suggestStaffStatus, type StaffStatus, type StaffStatusMap } from "@/lib/staff/status";

/**
 * What each column of a staff list is, and what has to be asked before it can
 * be read. Only five things are ever taken from the file, because it is a list
 * of everybody's employment and the register needs very little of it.
 *
 * Like the vendor version, the screen and the server share this, so neither can
 * go ahead with something the other would refuse.
 */

export type StaffField = "email" | "number" | "name" | "status" | "leaveDate";

type FieldDefinition = {
  key: StaffField;
  label: string;
  help: string;
  /** May be fed by more than one column. */
  several?: boolean;
  aliases: string[];
  /** These point to it inside a longer heading too, if the rest of that is only `PLAIN` words. */
  phrases?: string[];
};

/** "Primary Work Email Address" is theirs. "Reports To Work Email" is somebody else's. */
const PLAIN = new Set([
  "primary", "main", "business", "work", "contact", "employee", "staff", "worker", "associate", "person", "user",
  "address", "s",
]);

export const STAFF_FIELDS: FieldDefinition[] = [
  {
    key: "email",
    label: "Work email",
    help: "How most people are recognised. Every address in the row is tried, except old ones in a Microsoft 365 list of addresses.",
    several: true,
    aliases: [
      "email", "e mail", "mail", "email address", "e mail address", "upn", "user principal name",
      "email primary work",
    ],
    phrases: ["work email", "work e mail", "company email"],
  },
  {
    key: "number",
    label: "Employee number",
    help: "Recognises somebody whose address has changed.",
    aliases: [
      "employee number", "employee no", "employee id", "staff number", "staff id", "person number",
      "personnel number", "payroll number", "payroll no", "payroll id", "payroll reference", "personal reference",
      "associate id", "worker id", "empid", "personalnummer",
    ],
  },
  {
    key: "name",
    label: "Name",
    help: "Only used to point out people who may be the same. Never enough by itself.",
    several: true,
    aliases: ["name", "full name", "display name", "employee name", "worker", "team member name", "payroll name"],
  },
  {
    key: "status",
    label: "Employment status",
    help: "Whether they still work here.",
    aliases: [
      "status", "employment status", "employee status", "empl status", "hr status", "worker status",
      "assignment status", "position status", "lifecycle status", "active", "active status", "is active",
      "active y n", "current employee", "currently employed", "leaver", "is leaver", "leaver indicator",
      "terminated", "account enabled", "block credential",
    ],
  },
  {
    key: "leaveDate",
    label: "Leave date",
    help: "The day their employment ends. Not a contract, probation or notice end date.",
    aliases: [
      "leave date", "leaving date", "leaver date", "date left", "date of leaving", "termination date",
      "actual termination date", "employment end date", "employee leave date time", "exit date", "separation date",
    ],
  },
];

const FIELD = new Map(STAFF_FIELDS.map((field) => [field.key as string, field]));

export const takesSeveral = (key: string) => FIELD.get(key)?.several ?? false;

const GIVEN_NAME = new Set(["first name", "given name", "forename", "preferred name", "known as"]);
const FAMILY_NAME = new Set(["last name", "surname", "family name"]);
/** Which part of a name a column has: 0 for all of it, then the order the parts are put together in. */
export const namePart = (header: string) =>
  GIVEN_NAME.has(headerWords(header)) ? 1 : FAMILY_NAME.has(headerWords(header)) ? 2 : 0;
export const isWholeName = (value: string) => /\S[\s,]+\S/.test(value);

export function suggestStaffMapping(profiles: ColumnProfile[]): Record<string, StaffField> {
  const mapping: Record<string, StaffField> = {};
  for (const { key, several } of STAFF_FIELDS) {
    const could = profiles.filter((p) => !mapping[p.header] && points(p, key));
    // Of two columns that could be it, the one with something in it is the one in use.
    const filled = could.filter((p) => p.samples.length);
    const best = filled.length ? filled : could;
    const chosen = key === "name" ? suggestName(best) : several ? could : best.slice(0, 1);
    for (const { header } of chosen) mapping[header] = key;
  }
  return mapping;
}

/** Whether a heading says that this is what its column holds. */
function points({ header, samples }: ColumnProfile, key: StaffField): boolean {
  const words = headerWords(header);
  if (words === "employee") {
    // The number in some systems and the name in others, so go by what is under it.
    const said = samples.filter((value) => !saysNothing(value));
    return key === (said.every((value) => /\d/.test(value) && !/\p{L}[\s,]+\p{L}/u.test(value)) ? "number" : "name");
  }
  const { aliases, phrases = [] } = FIELD.get(key)!;
  if (aliases.includes(words) || (key === "name" && namePart(header))) return true;
  const phrase = phrases.find((p) => ` ${words} `.includes(` ${p} `));
  return phrase !== undefined && words.replace(phrase, " ").split(" ").every((word) => !word || PLAIN.has(word));
}

/**
 * Microsoft sends a display name and both halves of it, so one whole name if there is
 * one, or else its parts. Not what somebody is called for short, unless that is all
 * there is.
 */
function suggestName(columns: ColumnProfile[]): ColumnProfile[] {
  const whole = columns.find((c) => !namePart(c.header));
  const parts = columns.filter((c) => namePart(c.header) && !["preferred name", "known as"].includes(headerWords(c.header)));
  if (!whole) return parts.length ? parts : columns.slice(0, 1);
  // "Name" beside "Surname" is only the first of them.
  const onlyHalf = whole.samples.length > 0 && !whole.samples.some(isWholeName);
  return onlyHalf ? [whole, ...parts] : [whole];
}

export function validateStaffMapping(mapping: Record<string, string>): string[] {
  const used = Object.values(mapping).filter(Boolean);
  const errors = STAFF_FIELDS.filter((f) => !f.several && used.filter((key) => key === f.key).length > 1).map(
    (f) => `Only one column can be used for ${f.label}. Set the other to “Ignore”.`,
  );
  if (!used.includes("email") && !used.includes("number")) {
    errors.push("Choose at least one column that says who each person is: a work email or an employee number.");
  }
  return errors;
}

export type StaffChoice = {
  field: StaffField;
  dateOrder?: DateOrder;
  /** The order was chosen for the file on the screen, not carried over from last month. */
  orderChecked?: boolean;
  statuses?: StaffStatusMap;
};
/** Keyed by heading, like the vendor choices. */
export type StaffChoices = Record<string, StaffChoice>;

export type StaffColumn = {
  header: string;
  field: StaffField;
  order: DateOrder | null;
  statuses: StaffStatusMap;
};

export type StaffStatusQuestion = {
  kind: "status";
  header: string;
  words: (StatusWord & { status: StaffStatus | null })[];
};

export type SettledStaffColumns = {
  columns: StaffColumn[];
  questions: (StaffStatusQuestion | DateQuestion)[];
  /** Why the file cannot be read yet. */
  undecided: string[];
  /** Somebody in the file has a leave date. A column with nothing in it is no better than none. */
  hasLeaveDates: boolean;
  /**
   * Nothing in the file separates people who work here from people who used to,
   * so everybody on it would count as working here. Somebody has to say so.
   */
  everybodyIsCurrent: boolean;
  /** Unused columns that look as if they could tell the two apart. */
  overlooked: string[];
  notices: string[];
};

const TELLS_THEM_APART = new RegExp(
  "\\b(" +
    [
      "(?<!marital )status", "leavers?", "left", "leaving", "terminated", "termination", "end date", "finish date",
      "last (working )?day", "exit", "separation", "current(ly)? employ(ee|ed)", "active(?! directory)",
      "account enabled", "block(ed)?", "disabled", "employee leave", "soft deletion", "deleted",
    ].join("|") +
    ")\\b",
);

export function settleStaffColumns(
  mapping: Record<string, string>,
  profiles: ColumnProfile[],
  choices: StaffChoices = {},
  onlyCurrentStaff = false,
): SettledStaffColumns {
  const result: SettledStaffColumns = {
    columns: [],
    questions: [],
    undecided: [],
    hasLeaveDates: false,
    everybodyIsCurrent: false,
    overlooked: [],
    notices: [],
  };

  for (const profile of profiles) {
    const { header } = profile;
    const field = FIELD.get(mapping[header] ?? "");
    if (!field) {
      if (TELLS_THEM_APART.test(headerWords(header))) result.overlooked.push(header);
      continue;
    }
    const saved = choices[header]?.field === field.key ? choices[header] : undefined;
    const column: StaffColumn = { header, field: field.key, order: null, statuses: {} };

    if (field.key === "status") {
      if (/\b(enabled|block(ed)?)\b/.test(headerWords(header))) {
        result.notices.push(
          `“${header}” says who can sign in, not who works here. Somebody who left without having their ` +
            `sign-in switched off will look like current staff.`,
        );
      }
      if (!profile.words) {
        result.undecided.push(
          `“${header}” has more than ${MAX_STATUS_WORDS} different values, so it cannot be a status column. ` +
            `Choose another column, or ignore this one.`,
        );
      } else {
        const words = profile.words.map((word) => ({
          ...word,
          status: saved?.statuses?.[word.key] ?? suggestStaffStatus(word.value, header),
        }));
        result.questions.push({ kind: "status", header, words });
        for (const word of words) {
          if (word.status) column.statuses[word.key] = word.status;
          else result.undecided.push(`Choose what “${word.value || "(empty)"}” in “${header}” means.`);
        }
      }
    }

    if (field.key === "leaveDate") {
      if (!profile.words || profile.words.some((word) => !saysNothing(word.value))) result.hasLeaveDates = true;
      else result.notices.push(`“${header}” has nothing in it, so this list has no leave dates.`);

      // Leave dates are often in the future, so that is no clue to their order.
      const verdict = settleDateOrder(profile.dates);
      if (verdict.state !== "not-needed") {
        const proven = verdict.state === "proven";
        const contradictory = !proven && verdict.contradictory;
        const before = saved?.dateOrder ?? null;
        // Last month's answer only holds while this month's file does not speak against it.
        const doubted = contradictory && !saved?.orderChecked;
        column.order = proven ? verdict.order : doubted ? null : before;
        result.questions.push({
          kind: "date",
          header,
          label: field.label,
          order: column.order,
          proven,
          contradictory,
          pointer: null,
          lastTime: doubted ? before : null,
          profile: profile.dates,
        });
        if (!column.order) {
          result.undecided.push(`Choose whether “${header}” is written day first or month first.`);
        }
      }
    }
    result.columns.push(column);
  }

  if (!result.columns.some((c) => c.field === "email")) {
    const addresses = profiles.filter((p) => p.samples.length && p.samples.every((value) => value.includes("@")));
    for (const { header } of addresses) {
      result.notices.push(
        `“${header}” has email addresses in it, and is not being used. If they are people's own, ` +
          `choose “Work email” for it, or most people will look as if they are not on the list.`,
      );
    }
  }

  result.everybodyIsCurrent = !result.hasLeaveDates && !result.columns.some((c) => c.field === "status");
  if (result.everybodyIsCurrent && !onlyCurrentStaff) {
    result.undecided.push("Confirm that this file lists only people who work here now.");
  }

  result.columns.sort((a, b) => namePart(a.header) - namePart(b.header));
  return result;
}

/** This file's answers, added to the ones from last time. That an order was checked was only true of this file. */
export function mergeStaffChoices(saved: StaffChoices, settled: SettledStaffColumns): StaffChoices {
  const merged: StaffChoices = Object.fromEntries(
    Object.entries(saved).map(([header, { orderChecked: _, ...choice }]) => [header, choice]),
  );
  for (const { header, field, order, statuses } of settled.columns) {
    if (field !== "status" && field !== "leaveDate") continue;
    const before = saved[header]?.field === field ? saved[header] : undefined;
    const next: StaffChoice = { field };
    if (field === "status") next.statuses = { ...before?.statuses, ...statuses };
    const keep = order ?? before?.dateOrder;
    if (keep) next.dateOrder = keep;
    merged[header] = next;
  }
  return merged;
}
