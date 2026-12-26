import { createHash } from "node:crypto";
import type { AccessRecord, AccountStatus, FieldState, Prisma, StagedRowDiff } from "@prisma/client";
import { inParts, LONG_WRITE, prisma } from "@/lib/db";
import { CANONICAL_BY_KEY, VENDOR_EXPOSURE_FLAG } from "@/lib/canonical-fields";
import type { FieldChange } from "@/lib/audit";
import { createPersonMatcher, normaliseEmail } from "@/lib/matching";
import { getSettings } from "@/lib/settings";
import { accountFinder, heldAddress } from "@/lib/import/accounts";
import { parseTable, type ParsedTable } from "@/lib/import/parse";
import { findOwners, type Claim } from "@/lib/import/whose";
import type { DateOrder } from "@/lib/import/dates";
import {
  mergeChoices,
  profileInTurns,
  settleColumns,
  validateMapping,
  type ColumnChoices,
  type ColumnReading,
  type EmptyMeaning,
  type SettledColumns,
} from "@/lib/import/columns";
import {
  combineRows,
  diffAgainst,
  readRow,
  settleRow,
  type RowReading,
  type SettledRow,
  type VendorExposure,
} from "@/lib/import/normalise";
import { takeTurns } from "@/lib/take-turns";

/**
 * Stage an import: parse, read, diff against the live register, and park the
 * whole thing in the staging tables. Nothing here touches AccessRecord — the
 * operator sees what is new, changed and missing first, and only a commit
 * applies it.
 */

/**
 * Bumped whenever the meaning of a staged row changes. A preview made by an
 * older version is refused at commit rather than applied under new rules.
 */
export const IMPORT_READER = 3;

export type StageInput = {
  vendorId: string;
  instanceId: string | null;
  sourceFilename: string;
  text: string;
  mapping: Record<string, string>;
  /** What a person said about how each column should be read. */
  choices?: ColumnChoices;
  mappingId?: string | null;
  userId: string;
};

export type StageResult =
  | { ok: false; errors: string[] }
  | {
      ok: true;
      batchId: string;
      summary: StageSummary;
      warnings: string[];
      /** The choices to save with the mapping, including any this file added. */
      choices: ColumnChoices;
    };

/** How the file was interpreted, kept with the batch as evidence. */
export type HowRead = {
  status: {
    header: string;
    words: { value: string; count: number; status: AccountStatus }[];
  } | null;
  dates: { label: string; header: string; order: DateOrder; proven: boolean; example: string | null }[];
  empties: { field: string; header: string; count: number; means: EmptyMeaning }[];
  combined: { accounts: number; rows: number };
};

export type StageSummary = {
  reader: number;
  rowCount: number;
  new: number;
  changed: number;
  unchanged: number;
  invalid: number;
  disappeared: number;
  /** Marked Removed here but still in the file. Each needs an answer. */
  stillListed: number;
  /** Live here, but the file's status says gone. */
  removedInFile: number;
  /** Marked Removed here, and on a row that could not be read, so still listed somehow. */
  removedUnread: number;
  /** Flagged as still listed by an earlier import. This file has them as gone, or not at all. */
  noLongerListed: number;
  unmatchedPersons: number;
  suggestedPersons: number;
  warnings: string[];
  howRead: HowRead;
  /** What the vendor was recorded as supplying, since "N/A" depends on it. */
  exposes: VendorExposure;
};

/** One staged account, as stored in StagedRow.canonical. */
export type StagedCanonical = {
  /** What the commit will write, by canonical key. Anything absent is left alone. */
  values: Record<string, string | null>;
  /** Field states to write, by column. */
  states: Record<string, FieldState>;
  personName: string;
  /** It might belong to somebody already here, so a new person is not made for it in bulk. */
  personUnclear: boolean;
  /** Where a suggestion comes from another account with the same address, which one. */
  suggestedBecause: string | null;
  /** The address its person goes by: the file's, or the register's if the file gives none. */
  email: string;
  emailHeld: boolean;
  /** Another account in this file has the same address, so they are one person. */
  samePerson: boolean;
  /** More than one row in this file gives this address, so it cannot say which account is meant. */
  addressShared: boolean;
  /** Somebody has already said that this account is not the person's it points to. */
  turnedDown: boolean;
  matchKey: string;
  rows: number[];
  /** The file's own status and last login, shown beside a status question. */
  fileStatus: AccountStatus | null;
  statusWord: string;
  lastLogin: string | null;
};

/**
 * What is kept of a row that could not be read: the accounts it seems to be
 * about, leaving out any that have a readable row of their own, and which of
 * them were marked Removed at the time.
 */
export type UnreadCanonical = { mentions: string[]; removed: string[] };

/** A row, the account it is, and what it would change about it. */
type Matched = {
  row: RowReading;
  existing: AccessRecord | null;
  settledRow: SettledRow;
  diff: StagedRowDiff;
  changes: FieldChange[];
  addressShared: boolean;
  claim: Claim;
};

/** A share of accounts both appearing and vanishing that suggests renamed usernames. */
const RENAMED_SHARE = 0.3;
const RENAMED_MINIMUM = 5;
/** A share of last logins going backwards that suggests an old export. */
const OLDER_SHARE = 0.2;
const OLDER_MINIMUM = 3;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const nameOf = (record: AccessRecord) => `“${record.rawUsername || record.rawEmail}”`;

export async function stageImport(input: StageInput): Promise<StageResult> {
  const vendor = await prisma.vendor.findUnique({ where: { id: input.vendorId } });
  if (!vendor) return { ok: false, errors: ["Vendor not found"] };
  if (input.instanceId) {
    const { id, vendorId } = { id: input.instanceId, vendorId: input.vendorId };
    if (!(await prisma.vendorInstance.count({ where: { id, vendorId } }))) {
      return { ok: false, errors: [`That instance is not one of ${vendor.name}'s`] };
    }
  }

  const mapping = Object.fromEntries(Object.entries(input.mapping).filter(([, key]) => key));
  const mappingErrors = validateMapping(mapping);
  if (mappingErrors.length) return { ok: false, errors: mappingErrors };

  const table = parseTable(input.text);
  if (table.errors.length) return { ok: false, errors: table.errors };
  if (table.rows.length === 0) return { ok: false, errors: ["No data rows found"] };

  const unknownColumns = Object.keys(mapping).filter((c) => !table.headers.includes(c));
  if (unknownColumns.length) {
    return {
      ok: false,
      errors: [`This file has no column headed ${unknownColumns.map((c) => `“${c}”`).join(" or ")}. Load it again.`],
    };
  }

  const now = new Date();
  const turn = takeTurns();
  const profiles = await profileInTurns(table, now);
  const settled = settleColumns(mapping, profiles, input.choices);
  // The screen asks the same questions, but it is this check that holds: a
  // file is never read by guessing at a word or a date order.
  if (settled.undecided.length) return { ok: false, errors: settled.undecided };

  const settings = await getSettings();
  const instanceKey = input.instanceId ?? "";
  const [existingRecords, people] = await Promise.all([
    prisma.accessRecord.findMany({ where: { vendorId: input.vendorId, instanceKey } }),
    prisma.person.findMany({
      where: { mergedIntoId: null },
      select: { id: true, fullName: true, primaryEmail: true, alternateEmails: true },
    }),
  ]);
  const finder = accountFinder(existingRecords);
  const matcher = createPersonMatcher(people);
  const turnedDown = await linksTurnedDown(input.vendorId, input.instanceId, existingRecords);

  const stagedRows: Omit<Prisma.StagedRowCreateManyInput, "batchId">[] = [];
  const byId = new Map(existingRecords.map((record) => [record.id, record]));
  const rawByNumber = new Map<number, Record<string, string> | string[]>();
  /** Accounts the file has something to say about, readable or not. */
  const mentioned = new Set<string>();
  /** Marked Removed here, but on a readable row that has them as live. */
  const stillThere = new Set<string>();

  /** Set a row aside, still noting whose it seems to be. */
  const refused: { rowNumber: number; problems: string[]; about: AccessRecord[] }[] = [];
  const refuseRow = (rowNumber: number, problems: string[], about: AccessRecord[]) => {
    refused.push({ rowNumber, problems, about });
    for (const { id } of about) mentioned.add(id);
  };

  // --- Read every row, then gather the ones describing the same account -----
  const groups = new Map<string, RowReading[]>();
  const unusable: { row: RowReading; problems: string[] }[] = [];
  for (const [index, raw] of table.rows.entries()) {
    await turn();
    const rowNumber = table.rowNumbers[index];
    rawByNumber.set(rowNumber, raw);
    const row = readRow(raw, settled.columns, rowNumber, now);
    if (row.problem) {
      unusable.push({ row, problems: [row.problem, ...row.notes] });
      continue;
    }
    const group = groups.get(row.matchKey);
    if (group) group.push(row);
    else groups.set(row.matchKey, [row]);
  }

  const accounts: RowReading[] = [];
  const combined = { accounts: 0, rows: 0 };
  // In order of who they are rather than where they sit, so that sorting the
  // same export differently never changes the outcome.
  for (const matchKey of [...groups.keys()].sort()) {
    await turn();
    const group = groups.get(matchKey)!;
    const result = combineRows(group);
    if (!result.ok) {
      for (const row of group) unusable.push({ row, problems: [result.problem] });
      continue;
    }
    accounts.push(result.row);
    if (group.length > 1) {
      combined.accounts += 1;
      combined.rows += group.length;
    }
  }

  // --- Find the account each one is, and what would change ------------------
  const counts = { new: 0, changed: 0, unchanged: 0 };
  const logins = { compared: 0, older: 0 };
  let removedInFile = 0;
  const emailOn = (row: RowReading) => row.text.rawEmail?.[0] ?? "";
  const given = new Map<string, number>();
  for (const row of accounts) given.set(emailOn(row), (given.get(emailOn(row)) ?? 0) + 1);
  // Rows that name an account outright take it first, so one without a username
  // can never claim an account that another row already is.
  const rowOf = new Map<string, RowReading>();
  for (const row of accounts) {
    const named = finder.byKey(row.matchKey);
    if (named) rowOf.set(named.id, row);
  }
  const accountOf = (matchKey: string, email: string, own?: RowReading) => {
    const addressShared = Boolean(email) && (given.get(email) ?? 0) > 1;
    const found = finder.find({ matchKey, email, addressShared }, (id) => {
      const other = rowOf.get(id);
      return other && other !== own ? { email: emailOn(other) } : null;
    });
    return { ...found, addressShared };
  };

  const matched: Matched[] = [];
  for (const row of accounts) {
    await turn();
    const { account: existing, unclear, addressShared } = accountOf(row.matchKey, emailOn(row), row);
    if (unclear) {
      const problem =
        unclear.length > 1
          ? `Row has no username, and ${unclear.map(nameOf).join(" and ")} both have this address, so ` +
            `nothing says which it is.`
          : `Row has no username, and another row in this file is the account with this address. It may be ` +
            `part of that one.`;
      for (const rowNumber of row.rowNumbers) refuseRow(rowNumber, [problem], unclear);
      continue;
    }
    if (existing) {
      rowOf.set(existing.id, row);
      mentioned.add(existing.id);
    }

    const settledRow = settleRow(row, existing, vendor);
    const { notes, statusQuestion } = settledRow;
    if (existing?.lastLogin && row.dates.lastLogin?.kind === "date") logins.compared += 1;
    if (settledRow.olderLogin) logins.older += 1;

    let diff: StagedRowDiff = "NEW";
    let changes: FieldChange[] = [];
    if (existing) {
      changes = diffAgainst(existing, settledRow.values, settledRow.states);
      diff = changes.length ? "CHANGED" : "UNCHANGED";
    } else {
      const others = finder.atAddress(emailOn(row));
      const removed = others.filter((record) => record.accountStatus === "REMOVED");
      const nameless = others.filter((record) => !record.rawUsername && !removed.includes(record));
      if (removed.length) {
        notes.push(`${removed.map(nameOf).join(" and ")}, which has the same address, is marked Removed here.`);
      }
      if (nameless.length) {
        notes.push(
          `${nameOf(nameless[0])} is recorded here without a username. It could be this account or another in ` +
            `this file with the same address, so neither was matched to it.`,
        );
      }
    }
    counts[diff.toLowerCase() as keyof typeof counts] += 1;
    if (existing && statusQuestion === "STILL_LISTED") stillThere.add(existing.id);
    if (statusQuestion === "REMOVED_IN_FILE") removedInFile += 1;

    // The account keeps its address when the file gives none, and it is as good
    // for finding whose it is.
    const email = emailOn(row) || (existing ? heldAddress(existing) : "");
    const claim = {
      label: row.text.rawUsername?.[0] || existing?.rawUsername || email,
      name: row.text.fullName?.[0] ?? "",
      email,
      emailHeld: Boolean(existing) && !emailOn(row),
      recordId: existing?.id ?? null,
      personId: existing?.personId ?? null,
    };
    matched.push({ row, existing, settledRow, diff, changes, addressShared, claim });
  }

  // --- Find out whose each one is ---------------------------------------------
  // An account somebody has already linked stays linked. The address is only
  // allowed to speak up, not to move it.
  let unmatchedPersons = 0;
  let suggestedPersons = 0;
  const owners = await findOwners(matched.map((m) => m.claim), people, matcher, settings.fuzzyMatchThreshold);
  for (const [i, { row, existing, settledRow, diff, changes, addressShared, claim }] of matched.entries()) {
    await turn();
    const { matched: matchedPersonId, suggested, unclear, samePerson, notes } = owners[i];
    const { personId: currentPersonId, email, emailHeld } = claim;
    const pointsTo = matchedPersonId ?? suggested?.personId;
    // One that is here without a username could be this account by its new name,
    // unless the file has that one on a row of its own.
    const couldBe = existing
      ? [existing]
      : finder.atAddress(email).filter((record) => !record.rawUsername && !rowOf.has(record.id));
    const declined =
      !currentPersonId &&
      pointsTo !== undefined &&
      turnedDown(pointsTo, [row.matchKey, ...couldBe.flatMap(({ id, matchKey }) => [id, matchKey])]);
    if (!currentPersonId && !matchedPersonId) unmatchedPersons += 1;
    if (suggested) suggestedPersons += 1;

    const lastLogin = row.dates.lastLogin;
    const canonical: StagedCanonical = {
      values: Object.fromEntries(
        Object.entries(settledRow.values).map(([key, value]) => [
          key,
          value instanceof Date ? value.toISOString() : value,
        ]),
      ),
      states: settledRow.states,
      personName: claim.name,
      personUnclear: unclear,
      suggestedBecause: suggested?.because ?? null,
      email,
      emailHeld,
      samePerson,
      addressShared,
      turnedDown: declined,
      matchKey: row.matchKey,
      rows: row.rowNumbers,
      fileStatus: row.status,
      statusWord: row.statusWord,
      lastLogin: lastLogin?.kind === "date" ? lastLogin.date.toISOString() : null,
    };
    const raws = row.rowNumbers.map((n) => rawByNumber.get(n));

    stagedRows.push({
      rowNumber: row.rowNumbers[0],
      raw: (raws.length > 1 ? raws : raws[0]) as Prisma.InputJsonValue,
      canonical: canonical as unknown as Prisma.InputJsonValue,
      diff,
      changes: changes as unknown as Prisma.InputJsonValue,
      errors: [...settledRow.notes, ...notes],
      matchedRecordId: existing?.id ?? null,
      currentPersonId,
      matchedPersonId,
      suggestedPersonId: suggested?.personId ?? null,
      suggestedPersonScore: suggested?.score ?? null,
      // An exact email match is authoritative for an account nobody has linked
      // yet, unless somebody has said before that it is not theirs. Suggestions
      // stay unapplied until a human accepts them.
      decidedPersonId: currentPersonId || declined ? null : matchedPersonId,
      statusQuestion: settledRow.statusQuestion,
    });
  }

  // --- Rows that could not be read ---------------------------------------------
  // Left until every account with a row of its own is known, because what is left
  // of a row can fit more than one.
  const about = (matchKey: string, email: string) => {
    const { account, unclear } = accountOf(matchKey, email);
    return account ? [account] : (unclear ?? []);
  };
  for (const { rowNumber, cells, problem } of table.misfits) {
    rawByNumber.set(rowNumber, cells);
    refuseRow(rowNumber, [problem], accountsNamedIn(cells, table, settled.columns, about));
  }
  for (const { row, problems } of unusable) {
    refuseRow(row.rowNumbers[0], problems, about(row.matchKey, emailOn(row)));
  }
  // An account with a readable row of its own goes by that one.
  const ownRow = new Set(stagedRows.flatMap((row) => row.matchedRecordId ?? []));
  const unread = new Set<string>();
  for (const { rowNumber, problems, about } of refused) {
    const only = about.filter((record) => !ownRow.has(record.id));
    for (const { id } of only) unread.add(id);
    const removed = only.filter((record) => record.accountStatus === "REMOVED");
    if (removed.length) {
      problems.push(
        `${removed.map(nameOf).join(" and ")} ${removed.length === 1 ? "is" : "are"} marked Removed in the ` +
          `register, so this will be flagged as still listed.`,
      );
    }
    stagedRows.push({
      rowNumber,
      raw: rawByNumber.get(rowNumber) as Prisma.InputJsonValue,
      canonical: { mentions: only.map(({ id }) => id), removed: removed.map(({ id }) => id) } satisfies UnreadCanonical,
      diff: "INVALID",
      errors: problems,
    });
  }
  const invalid = refused.length;

  // --- Missing: in the register, absent from this file ------------------------
  const live = existingRecords.filter((r) => r.accountStatus !== "REMOVED");
  const missing = live.filter((r) => !mentioned.has(r.id));

  const warnings = [
    ...exposureWarnings(vendor, new Set(Object.values(mapping))),
    ...table.notices,
    ...settled.notices,
  ];
  if (invalid && missing.length) {
    warnings.push(
      `${plural(invalid, "row")} could not be read. An account on ${invalid === 1 ? "it" : "one of them"} may ` +
        `be listed below as gone when it is not, so look at ${invalid === 1 ? "that row" : "those rows"} first.`,
    );
  }
  if (!Object.values(mapping).includes("accountStatus") && counts.new) {
    warnings.push(
      `No status column was chosen, so ${counts.new === 1 ? "the new account" : `all ${counts.new} new accounts`} ` +
        `will be recorded as Active.`,
    );
  }
  if (logins.older >= OLDER_MINIMUM && logins.older >= logins.compared * OLDER_SHARE) {
    warnings.push(
      `${logins.older} of ${logins.compared} accounts have an earlier last login in this file than the ` +
        `register already holds. Check that this is the vendor's latest export.`,
    );
  }
  if (
    missing.length >= RENAMED_MINIMUM &&
    counts.new >= RENAMED_MINIMUM &&
    missing.length >= live.length * RENAMED_SHARE
  ) {
    warnings.push(
      `${counts.new} accounts are new and ${missing.length} are missing. If this vendor has changed how it ` +
        `writes usernames, these may be the same accounts under different names. Check before removing any.`,
    );
  }

  const rowCount = table.rows.length + table.misfits.length;
  const { exposesLastLogin, exposesPasswordExpiry, exposesAccountExpiry, exposesAccountCreated } = vendor;
  const summary: StageSummary = {
    reader: IMPORT_READER,
    rowCount,
    ...counts,
    invalid,
    disappeared: missing.length,
    stillListed: stillThere.size,
    removedInFile,
    removedUnread: [...unread].filter((id) => byId.get(id)?.accountStatus === "REMOVED").length,
    noLongerListed: existingRecords.filter(
      ({ id, stillListedAt }) => stillListedAt && !unread.has(id) && !stillThere.has(id),
    ).length,
    unmatchedPersons,
    suggestedPersons,
    warnings,
    howRead: describeReading(settled, combined),
    exposes: { exposesLastLogin, exposesPasswordExpiry, exposesAccountExpiry, exposesAccountCreated },
  };

  const payload = createHash("sha256");
  for (const group of groups.values()) payload.update(JSON.stringify(group));

  const batch = await prisma.$transaction(async (tx) => {
    const created = await tx.importBatch.create({
      data: {
        vendorId: input.vendorId,
        instanceId: input.instanceId,
        importedById: input.userId,
        mappingId: input.mappingId ?? null,
        status: "STAGED",
        sourceFilename: input.sourceFilename,
        rowCount,
        summary: summary as unknown as Prisma.InputJsonValue,
        payloadHash: payload.digest("hex"),
      },
    });

    await inParts(stagedRows, (part) =>
      tx.stagedRow.createMany({ data: part.map((r) => ({ ...r, batchId: created.id })) }),
    );
    await inParts(missing, (part) =>
      tx.disappearedCandidate.createMany({
        data: part.map((r) => ({
          batchId: created.id,
          accessRecordId: r.id,
          // Never pre-ticked. Removal is always an explicit human decision.
          confirmRemove: false,
        })),
      }),
    );
    return created;
  }, LONG_WRITE);

  return {
    ok: true,
    batchId: batch.id,
    summary,
    warnings,
    choices: mergeChoices(input.choices ?? {}, settled),
  };
}

/**
 * The accounts a line that does not fit the headings is about. A stray comma
 * pushes the later values along, so the username is either where it should be
 * or as far along as the line is too long.
 */
function accountsNamedIn(
  cells: string[],
  table: ParsedTable,
  columns: ColumnReading[],
  about: (matchKey: string, email: string) => AccessRecord[],
): AccessRecord[] {
  const extra = Math.max(0, cells.length - table.width);
  for (const field of ["rawUsername", "rawEmail"]) {
    for (const { header } of columns.filter((c) => c.field === field)) {
      const at = table.positions.get(header) ?? 0;
      for (const cell of [cells[at], cells[at + extra]]) {
        if (!cell) continue;
        const name = normaliseEmail(cell);
        const found = field === "rawUsername" ? about(`u:${name}`, "") : about(`e:${name}`, name);
        if (found.length) return found;
      }
    }
  }
  return [];
}

/**
 * Whether somebody has already said that an account does not belong to a person:
 * by choosing otherwise on an earlier import, or by unlinking or moving the account
 * since. Without this the next import would quietly link the two again.
 *
 * An account can come back under a new name, and a person can be merged into
 * another, so both are followed to what they are called now.
 */
async function linksTurnedDown(
  vendorId: string,
  instanceId: string | null,
  records: AccessRecord[],
): Promise<(personId: string, account: string[]) => boolean> {
  const unlinked = records.filter((record) => !record.personId).map((record) => record.id);
  const [choices, moves, merged] = await Promise.all([
    prisma.stagedRow.findMany({
      where: {
        batch: {
          vendorId,
          instanceId,
          status: "COMMITTED",
          // Before this version a match had no decision recorded beside it, so
          // the lack of one doesn't say that anybody cleared it.
          summary: { path: ["reader"], gte: 2 },
        },
        diff: { not: "INVALID" },
        skip: false,
        currentPersonId: null,
        matchedPersonId: { not: null },
        OR: [
          { decidedPersonId: null },
          { NOT: { decidedPersonId: { equals: prisma.stagedRow.fields.matchedPersonId } } },
        ],
      },
      select: { matchedRecordId: true, matchedPersonId: true, canonical: true },
    }),
    prisma.auditEvent.findMany({
      where: { entityType: "AccessRecord", entityId: { in: unlinked }, field: "personId", oldValue: { not: null } },
      select: { entityId: true, oldValue: true, newValue: true },
    }),
    prisma.person.findMany({ where: { mergedIntoId: { not: null } }, select: { id: true, mergedIntoId: true } }),
  ]);
  const heirs = new Map(merged.map(({ id, mergedIntoId }) => [id, mergedIntoId!]));
  const now = (personId: string): string => {
    const heir = heirs.get(personId);
    return heir ? now(heir) : personId;
  };

  const said = new Set<string>();
  for (const { matchedRecordId, matchedPersonId, canonical } of choices) {
    const { matchKey } = canonical as unknown as StagedCanonical;
    for (const account of [matchKey, matchedRecordId]) said.add(`${account}|${now(matchedPersonId!)}`);
  }
  for (const { entityId, oldValue, newValue } of moves) {
    // Moving because the person was merged says nothing about whose it is.
    if (newValue && now(oldValue!) === now(newValue)) continue;
    said.add(`${entityId}|${now(oldValue!)}`);
  }
  return (personId, account) => account.some((name) => said.has(`${name}|${personId}`));
}

/** A column the vendor is recorded as not supplying is worth pointing out. */
function exposureWarnings(vendor: VendorExposure, mapped: Set<string>): string[] {
  return Object.entries(VENDOR_EXPOSURE_FLAG).flatMap(([key, flag]) =>
    mapped.has(key) && !vendor[flag as keyof VendorExposure]
      ? [
          `This export includes ${CANONICAL_BY_KEY.get(key)?.label}, but the vendor is set up as not ` +
            `supplying it. The values will be recorded. Consider updating the vendor's settings.`,
        ]
      : [],
  );
}

function describeReading(settled: SettledColumns, combined: HowRead["combined"]): HowRead {
  const how: HowRead = { status: null, dates: [], empties: [], combined };
  for (const question of settled.questions) {
    if (question.kind === "status") {
      how.status = {
        header: question.header,
        words: question.words.flatMap((w) =>
          w.status ? [{ value: w.value, count: w.count, status: w.status }] : [],
        ),
      };
    } else if (question.kind === "date" && question.order) {
      how.dates.push({
        label: question.label,
        header: question.header,
        order: question.order,
        proven: question.proven,
        example: question.profile.example,
      });
    } else if (question.kind === "empty") {
      const { field, header, count, emptyMeans } = question;
      how.empties.push({ field, header, count, means: emptyMeans });
    }
  }
  return how;
}
