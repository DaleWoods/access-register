import { createHash } from "node:crypto";
import {
  Prisma,
  type Person,
  type StaffDecision,
  type StaffFinding,
  type StaffListPerson,
} from "@prisma/client";
import { inParts, LONG_WRITE, prisma, type Tx } from "@/lib/db";
import {
  actorFrom,
  newCorrelationId,
  recordMany,
  serialiseValue,
  type AuditContext,
  type AuditEntry,
} from "@/lib/audit";
import { hasLeft, peopleWhoLeft, refreshFlagsForPeople } from "@/lib/flags";
import { profileInTurns } from "@/lib/import/columns";
import type { DateOrder } from "@/lib/import/dates";
import { parseTable } from "@/lib/import/parse";
import { normaliseEmail } from "@/lib/matching";
import { getSettings } from "@/lib/settings";
import {
  mergeStaffChoices,
  settleStaffColumns,
  validateStaffMapping,
  type StaffChoices,
  type StaffField,
} from "@/lib/staff/columns";
import { matchList, numberKey, type PersonFinding } from "@/lib/staff/match";
import { describeEffects } from "@/lib/staff/preview";
import { fromDay, MAX_STAFF_ROWS, readEntries, spellDay, toDay, type Day, type ListEntry } from "@/lib/staff/read";
import {
  belongsOnList,
  employmentKey,
  findingAfterAnswer,
  identityOf,
  settlePerson,
  type Effect,
  type PersonChanges,
  type Section,
} from "@/lib/staff/settle";
import type { StaffStatus } from "@/lib/staff/status";

/**
 * Checking the register against a list of current staff.
 *
 * The register cannot know that somebody has left unless it is told, and the
 * accounts of people who have left are what it exists to find. A list from HR
 * tells it about everybody at once.
 *
 * The list is personal data about people the register mostly has nothing to do
 * with, so it is read, compared and forgotten. What is kept is what it said
 * about people who are already here.
 */

/** Matching suggestions name people who may not be in the register, so they do not last. */
const NAMES_KEPT_FOR_MS = 24 * 60 * 60 * 1000;

const LIVE = { accountStatus: { not: "REMOVED" } } as const;

export type StaffListSummary = {
  columns: {
    header: string;
    field: StaffField;
    order: DateOrder | null;
    statuses: { value: string; means: StaffStatus; count: number }[];
  }[];
  /** Somebody confirmed that everybody on the list works here. */
  everybodyIsCurrent: boolean;
  /** People on the list with nothing to do with the register. */
  strangers: number;
  /** Rows with no address or number that anybody could be recognised by. */
  unidentified: number;
  /** Rows that could not be read at all, numbered as a spreadsheet would. */
  unreadable: number[];
  sharedOnList: number;
  sharedNumbers: number;
  /** People who are not on the list either, but have no live account to worry about. */
  withoutAccounts: number;
  /** Live accounts that belong to nobody in particular, so could not be checked. */
  unlinked: number;
  /** Those of them whose address the list says has left. */
  unlinkedLeft: string[];
};

export type LoadResult =
  | { ok: true; checkId: string; choices: StaffChoices }
  | { ok: false; errors: string[] };

/** Read a list and compare it. Nothing in the register changes until it is applied. */
export async function loadStaffList(input: {
  text: string;
  sourceFilename: string;
  listDate: Day;
  mapping: Record<string, string>;
  choices: StaffChoices;
  onlyCurrentStaff: boolean;
  userId: string;
}): Promise<LoadResult> {
  const now = new Date();
  const today = toDay(now);
  const table = parseTable(input.text, MAX_STAFF_ROWS);
  const errors = [...table.errors];
  if (!errors.length && !table.rows.length) errors.push("That file has headers but no data rows.");
  const dateProblem = await problemWithDate(input.listDate, today);
  if (dateProblem) errors.push(dateProblem);
  if (errors.length) return { ok: false, errors };

  const profiles = await profileInTurns(table, now);
  const settled = settleStaffColumns(input.mapping, profiles, input.choices, input.onlyCurrentStaff);
  errors.push(...validateStaffMapping(input.mapping), ...settled.undecided);
  if (errors.length) return { ok: false, errors };

  const entries = readEntries(table.rows, settled.columns, { listDate: input.listDate, today });
  if (!entries.length) {
    return { ok: false, errors: ["None of the columns you chose say who anybody is. Check them against the file."] };
  }

  const [people, unlinked, settings] = await Promise.all([
    prisma.person.findMany({
      where: { mergedIntoId: null },
      select: {
        id: true,
        fullName: true,
        primaryEmail: true,
        alternateEmails: true,
        hrReference: true,
        personType: true,
        employeeStatus: true,
        leaveDate: true,
        startDate: true,
        lastSeenOnStaffList: true,
        _count: { select: { accessRecords: { where: LIVE } } },
      },
    }),
    prisma.accessRecord.findMany({
      where: { ...LIVE, personId: null },
      select: { id: true, rawEmail: true },
    }),
    getSettings(),
  ]);
  const shouldBeOnIt = people.filter(
    (p) =>
      !hasLeft(p, now) &&
      belongsOnList(p) &&
      !(p.startDate && toDay(p.startDate) > input.listDate),
  );
  const expected = new Set(shouldBeOnIt.filter((p) => p._count.accessRecords > 0).map((p) => p.id));
  const { findings, ...counts } = await matchList(
    entries,
    people.map((p) => ({ ...p, expected: expected.has(p.id) })),
    settings.fuzzyMatchThreshold,
  );

  const found = new Set(findings.map((f) => f.personId));
  const addressesOf = (finding: ListEntry["finding"]) =>
    entries.filter((e) => e.finding === finding).flatMap((e) => e.emails);
  const stillUsed = new Set(addressesOf("HERE"));
  const gone = new Set(addressesOf("LEFT").filter((email) => !stillUsed.has(email)));
  const summary: StaffListSummary = {
    columns: settled.columns.map(({ header, field, order, statuses }) => {
      const words = settled.questions.find((q) => q.kind === "status" && q.header === header);
      return {
        header,
        field,
        order,
        statuses:
          words?.kind === "status"
            ? words.words.map(({ key, value, count }) => ({ value, means: statuses[key], count }))
            : [],
      };
    }),
    everybodyIsCurrent: settled.everybodyIsCurrent,
    strangers: counts.strangers,
    unidentified: table.rows.length - entries.filter((e) => e.emails.length || e.number).length,
    unreadable: table.misfits.map((m) => m.rowNumber),
    sharedOnList: counts.sharedOnList,
    sharedNumbers: counts.sharedNumbers.length,
    withoutAccounts: shouldBeOnIt.filter((p) => !expected.has(p.id) && !found.has(p.id)).length,
    unlinked: unlinked.length,
    unlinkedLeft: unlinked.filter((a) => gone.has(normaliseEmail(a.rawEmail))).map((a) => a.id),
  };

  const identities = new Map(people.map((p) => [p.id, identityOf(p)]));
  const checkId = await oneAtATime(async (tx) => {
    const answered = await answersSoFar(tx);
    await tx.staffListCheck.deleteMany({ where: { appliedAt: null } });

    const check = await tx.staffListCheck.create({
      data: {
        listDate: fromDay(input.listDate),
        sourceFilename: input.sourceFilename.slice(0, 200),
        sha256: createHash("sha256").update(input.text).digest("hex"),
        rowCount: table.rows.length + table.misfits.length,
        summary: summary as unknown as Prisma.InputJsonValue,
        loadedById: input.userId,
      },
    });
    await inParts(findings, (part) =>
      tx.staffListPerson.createMany({
        data: part.map((f) => ({
          ...staffListPerson(f, answered.get(f.personId) ?? []),
          checkId: check.id,
          identity: identities.get(f.personId)!,
        })),
      }),
    );
    return check.id;
  });
  return { ok: true, checkId, choices: mergeStaffChoices(input.choices, settled) };
}

/**
 * What somebody has already said, by the person it was about, and the latest of it first.
 * A list is often loaded again, after an address has been put right. And when the last one
 * was wrong that somebody had left, this one is likely to be wrong in the same way.
 */
async function answersSoFar(tx: Tx): Promise<Map<string, StaffListPerson[]>> {
  const last = await lastStaffList(tx);
  const waiting = await tx.staffListPerson.findMany({ where: { check: { appliedAt: null } } });
  const overruled = await tx.staffListPerson.findMany({
    where: { checkId: last?.id ?? "", finding: "LEFT", decision: { in: ["HERE", "CONTRACTOR", "PARTNER", "SERVICE_ACCOUNT"] } },
  });
  // What was said about a duplicate was said about whoever it has been merged into.
  const merged = await tx.person.findMany({ where: { mergedIntoId: { not: null } }, select: { id: true, mergedIntoId: true } });
  const into = new Map(merged.map((p) => [p.id, p.mergedIntoId!]));
  const survivor = (id: string): string => (into.has(id) ? survivor(into.get(id)!) : id);

  const answers = new Map<string, StaffListPerson[]>();
  for (const row of [...waiting, ...overruled]) {
    const id = survivor(row.personId);
    answers.set(id, [...(answers.get(id) ?? []), row]);
  }
  return answers;
}

/**
 * An answer stands if the list says exactly the same as when it was given. If a list loaded in
 * between did not, that was the wrong file, or is not what this one says.
 */
function staffListPerson({ candidate, leaveDate: day, ...finding }: PersonFinding, answers: StaffListPerson[]) {
  const leaveDate = day ? fromDay(day) : null;
  const before = answers.find(
    (row) =>
      row.finding === finding.finding &&
      row.why === finding.why &&
      row.leaveDate?.getTime() === leaveDate?.getTime() &&
      whoItIs(row.candidate) === whoItIs(candidate),
  );
  return {
    ...finding,
    leaveDate,
    candidate: (candidate as Prisma.InputJsonValue | null) ?? Prisma.DbNull,
    samePerson: before?.samePerson ?? null,
    decision: before?.decision ?? null,
    note: before?.note ?? "",
    employment: before?.employment ?? "",
  };
}

/** Somebody on the list, and anything about them that whoever answered was told. */
function whoItIs(candidate: unknown): string {
  const { name, emails, number, why } = (candidate ?? {}) as Partial<ListEntry>;
  return JSON.stringify([name, emails, number, why]);
}

/** Why a list cannot be for that day, or null if it can. */
export async function problemWithDate(listDate: Day, today: Day = toDay(new Date())): Promise<string | null> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(listDate) || Number.isNaN(fromDay(listDate).getTime())) {
    return "Say which day the list is for.";
  }
  if (listDate > today) return "The list cannot be for a day that has not come yet.";
  const last = await lastStaffList();
  if (last && listDate < toDay(last.listDate)) {
    return (
      `The register has already been checked against a list for ${spellDay(last.listDate)}, ` +
      `so an older one would undo what that found.`
    );
  }
  return null;
}

/** The latest list the register has been checked against. */
export async function lastStaffList(db: Tx = prisma) {
  return db.staffListCheck.findFirst({
    where: { appliedAt: { not: null } },
    orderBy: [{ listDate: "desc" }, { appliedAt: "desc" }],
    select: { id: true, listDate: true, appliedAt: true, rowCount: true },
  });
}

/** Nobody else can load, answer, apply or throw away a list until this is done. */
function oneAtATime<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('staff-list'))`;
    return work(tx);
  }, LONG_WRITE);
}

// ---------------------------------------------------------------------------
// What applying it would do
// ---------------------------------------------------------------------------

export type PlannedPerson = {
  id: string;
  person: Person;
  liveAccounts: number;
  leaverCaseId: string | null;
  missingSince: Date | null;
  section: Section;
  effect: Effect;
  changes: PersonChanges;
  /** What the list says, after any answer to "is this them?". */
  finding: StaffFinding;
  leaveDate: Date | null;
  why: string;
  relatedIds: string[];
  candidate: ListEntry | null;
  samePerson: boolean | null;
  decision: StaffDecision | null;
  note: string;
  /** Somebody answered for them, and it no longer counts because their record has been changed since. */
  lapsed: boolean;
  /** Saying that they still work here goes against the list. They stay flagged, so it has to say why. */
  needsReason: boolean;
};

export type StaffListPlan = {
  people: PlannedPerson[];
  /** Signs that this is not the list it should be. Each has to be accepted. */
  warnings: string[];
  /**
   * Stands for everything above. Sent back with the button that applies it, so
   * that nothing is ever written that was not on the screen.
   */
  key: string;
};

export async function planStaffList(
  check: { id: string; listDate: Date; rowCount: number; summary: unknown },
  db: Tx = prisma,
): Promise<StaffListPlan> {
  const summary = check.summary as StaffListSummary;
  const now = new Date();
  const [rows, everyone, marked, last] = await Promise.all([
    db.staffListPerson.findMany({
      where: { checkId: check.id },
      include: {
        person: {
          include: {
            leaverCases: { where: { status: "OPEN" }, select: { id: true } },
            _count: { select: { accessRecords: { where: LIVE } } },
          },
        },
      },
    }),
    db.person.findMany({
      where: { mergedIntoId: null },
      select: { primaryEmail: true, alternateEmails: true, hrReference: true },
    }),
    db.person.count({ where: { AND: [{ mergedIntoId: null }, peopleWhoLeft(now)] } }),
    lastStaffList(db),
  ]);

  const findings = rows.map(({ person, candidate, ...row }) => {
    const lapsed = row.decision !== null && row.employment !== employmentKey(person);
    const answer = lapsed ? { lapsed, decision: null, note: "" } : { lapsed };
    const finding = { ...row, ...answer, candidate: candidate as unknown as ListEntry | null };
    return { person, finding, said: findingAfterAnswer(finding) };
  });
  // The list can have one address on two people's rows. Neither gets it then.
  const list = {
    listDate: check.listDate,
    taken: {
      emails: new Set([
        ...everyone.flatMap((p) => [p.primaryEmail, ...p.alternateEmails].map(normaliseEmail)),
        ...repeated(findings.flatMap((f) => f.said.emails)),
      ]),
      numbers: new Set([
        ...everyone.map((p) => numberKey(p.hrReference)),
        ...repeated(findings.map((f) => numberKey(f.said.number))),
      ]),
    },
    now,
  };
  const people = findings
    .map(({ person, finding, said }): PlannedPerson => {
      const { candidate, ...row } = finding;
      const standing = { ...person, leaverCaseOpen: person.leaverCases.length > 0 };
      const settled = settlePerson(finding, standing, list);
      return {
        ...settled,
        id: row.id,
        person,
        liveAccounts: person._count.accessRecords,
        leaverCaseId: person.leaverCases[0]?.id ?? null,
        missingSince: person.missingFromStaffListSince,
        finding: said.finding,
        leaveDate: said.leaveDate,
        why: candidate && row.samePerson ? candidate.why : row.why,
        relatedIds: row.relatedIds,
        candidate,
        samePerson: row.samePerson,
        decision: row.decision,
        note: row.note,
        lapsed: row.lapsed,
        needsReason:
          settlePerson({ ...finding, lapsed: false, decision: "HERE" }, standing, list).effect === "flagged",
      };
    })
    // People who can still get in come first: they are what this is for. Then
    // anybody the list may have after all, because that is quickly settled.
    .sort(
      (a, b) =>
        Number(b.liveAccounts > 0) - Number(a.liveAccounts > 0) ||
        Number(b.candidate !== null) - Number(a.candidate !== null) ||
        a.person.fullName.localeCompare(b.person.fullName) ||
        (a.id < b.id ? -1 : 1),
    );

  const warnings = whatLooksWrong(people, { check, summary, marked, last });
  const key = createHash("sha256")
    .update(JSON.stringify([warnings, people.map((p) => [p.id, p.effect, p.changes, p.decision, p.note])]))
    .digest("hex");
  return { people, warnings, key };
}

function repeated(values: string[]): string[] {
  const seen = new Set<string>();
  return values.filter((value) => seen.size === seen.add(value).size);
}

/** A partial list, or one that includes past staff, would do real harm if nobody noticed. */
function whatLooksWrong(
  people: PlannedPerson[],
  context: {
    check: { rowCount: number };
    summary: StaffListSummary;
    marked: number;
    last: { rowCount: number; listDate: Date } | null;
  },
): string[] {
  const { check, summary, marked, last } = context;
  const count = (test: (p: PlannedPerson) => boolean) => people.filter(test).length;
  const missing = count((p) => p.section === "missing" && p.finding === "MISSING");
  const left = count((p) => p.section === "left");
  const back = count((p) => p.section === "back");
  const compared = missing + left + count((p) => p.section === "here");
  const warnings: string[] = [];

  if (missing >= 5 && missing > compared * 0.3) {
    warnings.push(
      `${missing} of the ${compared} people who should be on this list are not. If that is more than you ` +
        `expect, the file may be missing part of the company.`,
    );
  }
  if (left >= 5 && left > compared * 0.3) {
    warnings.push(
      `The list says that ${left} of these ${compared} people have left. If that is more than you expect, ` +
        `check how its status and leave date were read.`,
    );
  }
  if (back >= 3 && back > marked * 0.2) {
    warnings.push(
      `${back} of the ${marked} people already marked as Left are on this list as working here. ` +
        `If the file includes people who have left, somebody who has gone can look like they are still here.`,
    );
  }
  if (last && check.rowCount < last.rowCount * 0.7) {
    warnings.push(
      `This list has ${check.rowCount} ${check.rowCount === 1 ? "row" : "rows"}. ` +
        `The one for ${spellDay(last.listDate)} had ${last.rowCount}.`,
    );
  }
  const [first, ...others] = summary.unreadable;
  if (first) {
    warnings.push(
      others.length
        ? `${summary.unreadable.length} rows could not be read: ${listRows(summary.unreadable)}. Anybody on ` +
            `them looks as if they are not on the list.`
        : `Row ${first} could not be read. Anybody on it looks as if they are not on the list.`,
    );
  }
  return warnings;
}

function listRows(rows: number[]): string {
  const shown = rows.slice(0, 5).map(String);
  if (rows.length > shown.length) shown.push(`${rows.length - shown.length} more`);
  return `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}`;
}

// ---------------------------------------------------------------------------
// Answers
// ---------------------------------------------------------------------------

/** Why a list is not waiting any more: it has been replaced or thrown away, or somebody has applied it. */
export type NotWaiting = "gone" | "applied";

export type AnswerRefusal =
  | NotWaiting
  | "nobody"
  /** Overruling the list needs a reason. */
  | "reason"
  /** That entry on the list is already somebody else. */
  | "taken"
  /** The name on the list was only kept for a day. */
  | "forgotten";

/**
 * Whether a decision means anything for them. Not for somebody the list has as
 * working here, unless the register has them as gone, and not while the finding
 * itself is out of date.
 */
export function takesDecision(person: Pick<PlannedPerson, "section" | "finding" | "leaverCaseId">): boolean {
  if (person.section === "back") return !person.leaverCaseId;
  return person.finding !== "HERE" && !["here", "agreed", "edited"].includes(person.section);
}

/** Say what is going on with some of the people, or take it back with null. */
export async function decideAboutPeople(args: {
  checkId: string;
  ids: string[];
  decision: StaffDecision | null;
  note: string;
}): Promise<AnswerRefusal | null> {
  const { checkId, decision } = args;
  const note = args.note.trim().slice(0, 500);
  return oneAtATime(async (tx) => {
    const check = await tx.staffListCheck.findUnique({ where: { id: checkId } });
    if (!check) return "gone";
    if (check.appliedAt) return "applied";
    const { people } = await planStaffList(check, tx);
    const chosen = people.filter((p) => args.ids.includes(p.id) && takesDecision(p));
    if (!chosen.length) return "nobody";
    if (decision === "HERE" && !note && chosen.some((p) => p.needsReason)) return "reason";
    for (const [employment, people] of groupBy(chosen, (p) => employmentKey(p.person))) {
      await tx.staffListPerson.updateMany({
        where: { id: { in: people.map((p) => p.id) } },
        data: { decision, note: decision ? note : "", employment },
      });
    }
    return null;
  });
}

/** Say whether somebody on the list is this person, or take it back with null. One entry is only ever one person. */
export async function answerSamePerson(args: {
  checkId: string;
  id: string;
  same: boolean | null;
}): Promise<AnswerRefusal | null> {
  const { checkId, id, same } = args;
  return oneAtATime(async (tx) => {
    const check = await tx.staffListCheck.findUnique({ where: { id: checkId } });
    if (!check) return "gone";
    if (check.appliedAt) return "applied";
    const rows = await tx.staffListPerson.findMany({
      where: { checkId, candidate: { not: Prisma.DbNull } },
      select: { id: true, candidate: true, samePerson: true },
    });
    const row = rows.find((r) => r.id === id);
    if (!row) return "forgotten";
    const entry = (r: { candidate: unknown }) => (r.candidate as ListEntry).row;
    if (same && rows.some((r) => r.id !== id && r.samePerson && entry(r) === entry(row))) return "taken";
    await tx.staffListPerson.update({
      where: { id },
      data: { samePerson: same, decision: null, note: "" },
    });
    return null;
  });
}

/** Throw a list away without applying it. Nothing came of it, so nothing is kept. */
export async function discardStaffList(checkId: string): Promise<NotWaiting | null> {
  return oneAtATime(async (tx) => {
    const { count } = await tx.staffListCheck.deleteMany({ where: { id: checkId, appliedAt: null } });
    if (count) return null;
    return (await tx.staffListCheck.count({ where: { id: checkId } })) ? "applied" : "gone";
  });
}

/** Delete names from the list that nobody has linked to a person in time. */
export async function forgetOldNames(now: Date = new Date()): Promise<number> {
  const { count } = await oneAtATime((tx) =>
    tx.staffListPerson.updateMany({
      where: {
        candidate: { not: Prisma.DbNull },
        OR: [{ samePerson: null }, { samePerson: false }],
        check: { loadedAt: { lt: new Date(now.getTime() - NAMES_KEPT_FOR_MS) } },
      },
      data: { candidate: Prisma.DbNull },
    }),
  );
  return count;
}

// ---------------------------------------------------------------------------
// Applying it
// ---------------------------------------------------------------------------

export type StaffListRefusal = NotWaiting | "older" | "changed" | "warnings";

/** The list was not applied. Nothing was written. */
export class StaffListRefused extends Error {
  constructor(readonly code: StaffListRefusal) {
    super(`Staff list not applied: ${code}`);
    this.name = "StaffListRefused";
  }
}

/**
 * Write what the preview showed, all of it or none of it. If anything has moved
 * since the page was opened, nothing is written and it has to be looked at again.
 */
export async function applyStaffList(args: {
  checkId: string;
  /** From the plan that was on the screen. */
  key: string;
  warningsAccepted: boolean;
  user: { id: string; fullName: string; email: string };
}): Promise<void> {
  const { checkId, user } = args;
  const context: AuditContext = {
    actor: actorFrom(user),
    source: "STAFF_LIST",
    correlationId: newCorrelationId(),
  };

  const changed = await oneAtATime(async (tx) => {
    const check = await tx.staffListCheck.findUnique({ where: { id: checkId } });
    if (!check) throw new StaffListRefused("gone");
    if (check.appliedAt) throw new StaffListRefused("applied");
    const last = await lastStaffList(tx);
    if (last && last.listDate > check.listDate) throw new StaffListRefused("older");
    // An import writes to its vendor first. Doing the same to all of them waits for one that is
    // being committed, and any other has to wait for this. Otherwise neither would see the
    // people and addresses that the other is adding.
    await tx.vendor.updateMany({ data: { updatedAt: new Date() } });
    // Written to first, unchanged, so that nobody can edit or merge them meanwhile.
    await tx.person.updateMany({
      where: { mergedIntoId: null, staffFindings: { some: { checkId } } },
      data: { mergedIntoId: null },
    });
    const plan = await planStaffList(check, tx);
    if (plan.key !== args.key) throw new StaffListRefused("changed");
    if (plan.warnings.length && !args.warningsAccepted) throw new StaffListRefused("warnings");

    await writePeople(tx, plan.people);
    await writeFindings(tx, checkId, plan.people);
    await tx.staffListCheck.update({
      where: { id: checkId },
      data: {
        appliedAt: new Date(),
        appliedById: user.id,
        summary: { ...(check.summary as object), acceptedWarnings: plan.warnings },
      },
    });
    await recordMany({ db: tx, context, entries: auditEntries(check, plan) });
    return plan.people.filter((p) => Object.keys(p.changes).length).map((p) => p.person.id);
  });

  await refreshFlagsForPeople(changed);
}

function groupBy<T, Key>(items: T[], keyOf: (item: T) => Key): Map<Key, T[]> {
  const groups = new Map<Key, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return groups;
}

async function writePeople(tx: Tx, people: PlannedPerson[]): Promise<void> {
  // Most people change in the same way, so each kind of change is written once.
  const changing = people.filter((p) => Object.keys(p.changes).length);
  for (const alike of groupBy(changing, (p) => JSON.stringify(p.changes)).values()) {
    const [{ changes: data }] = alike;
    await inParts(alike, (part) =>
      tx.person.updateMany({ where: { id: { in: part.map((p) => p.person.id) } }, data }),
    );
  }
}

async function writeFindings(tx: Tx, checkId: string, people: PlannedPerson[]): Promise<void> {
  // An answer is good for the next list too, for as long as they stay as this one leaves them.
  const written = groupBy(people, ({ person, changes, effect, decision, lapsed }) =>
    JSON.stringify({
      outcome: effect,
      ...(decision ? { employment: employmentKey({ ...person, ...changes }) } : {}),
      ...(lapsed ? { decision: null, note: "" } : {}),
    }),
  );
  for (const [data, alike] of written) {
    await inParts(alike, (part) =>
      tx.staffListPerson.updateMany({ where: { id: { in: part.map((p) => p.id) } }, data: JSON.parse(data) }),
    );
  }
  for (const { id, finding, leaveDate, why, samePerson } of people) {
    if (samePerson) await tx.staffListPerson.update({ where: { id }, data: { finding, leaveDate, why } });
  }
  await tx.staffListPerson.updateMany({ where: { checkId }, data: { candidate: Prisma.DbNull } });
}

function auditEntries(
  check: { id: string; listDate: Date; sourceFilename: string },
  plan: StaffListPlan,
): AuditEntry[] {
  const list = `staff list for ${spellDay(check.listDate)}`;
  const count = (effect: Effect) => plan.people.filter((p) => p.effect === effect).length;
  const entries: AuditEntry[] = [
    {
      entityType: "StaffListCheck",
      entityId: check.id,
      newValue:
        `${list} applied (${check.sourceFilename}): ${describeEffects(count)}` +
        (plan.warnings.length ? `. Applied in spite of: ${plan.warnings.join(" ")}` : ""),
    },
  ];
  for (const { person, changes, note, samePerson } of plan.people) {
    const about = { entityType: "Person", entityId: person.id };
    if (samePerson) entries.push({ ...about, newValue: `recognised by hand on the ${list}` });
    for (const [field, value] of Object.entries(changes)) {
      // Everybody's is updated every time, and the check itself is the record of it.
      if (field === "lastSeenOnStaffList") continue;
      entries.push({
        ...about,
        field,
        oldValue: serialiseValue(person[field as keyof PersonChanges]),
        newValue: serialiseValue(value),
      });
    }
    if (note) entries.push({ ...about, newValue: `${list}: ${note}` });
  }
  return entries;
}
