import { randomUUID } from "node:crypto";
import { Prisma, type AccessRecord, type AccountStatus, type StagedRow } from "@prisma/client";
import { gotInTheWay, inParts, LONG_WRITE, prisma, type Tx } from "@/lib/db";
import { CANONICAL_BY_KEY, STATEFUL_FIELDS } from "@/lib/canonical-fields";
import {
  actorFrom,
  newCorrelationId,
  recordMany,
  type AuditContext,
  type AuditEntry,
  type FieldChange,
} from "@/lib/audit";
import { refreshFlagsForRecords } from "@/lib/flags";
import { buildMatchKey, createPersonMatcher, nameFromEmail } from "@/lib/matching";
import { accountFinder, heldAddress } from "@/lib/import/accounts";
import { diffAgainst, questionStatus } from "@/lib/import/normalise";
import { describeOutcome, type Outcome } from "@/lib/import/outcome";
import {
  IMPORT_READER,
  type StagedCanonical,
  type StageSummary,
  type UnreadCanonical,
} from "@/lib/import/stage";

/**
 * Commit a staged batch.
 *
 * Guarantees:
 *  - All-or-nothing. Everything runs inside one transaction; a failure part way
 *    through leaves the register exactly as it was.
 *  - Idempotent. Re-importing the same export produces no field changes and no
 *    audit events on any account.
 *  - What was previewed is what happens. If the register has moved on since the
 *    preview, nothing is written and the person is asked to load the file again.
 *  - Nobody's change is overwritten. One made while the commit is running makes
 *    the database refuse it, and the check above then sees that change.
 *  - Nothing is removed, brought back or moved to another person without
 *    somebody having said so.
 */

export type RefusalCode = "not-staged" | "old-preview" | "undecided" | "stale";

/** The commit declined to run. Nothing was written. */
export class ImportRefused extends Error {
  constructor(
    readonly code: RefusalCode,
    message: string,
  ) {
    super(message);
    this.name = "ImportRefused";
  }
}

const ATTEMPTS = 3;

export async function commitImport(args: {
  batchId: string;
  user: { id: string; fullName: string; email: string };
}): Promise<Outcome> {
  const context: AuditContext = {
    actor: actorFrom(args.user),
    source: "IMPORT",
    correlationId: newCorrelationId(),
  };
  const { outcome, touched } = await untilUndisturbed(() =>
    prisma.$transaction((tx) => applyBatch(tx, args.batchId, context), {
      // Everything is read as it stood at one moment, and writing to anything
      // that has been changed since is refused.
      isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
      ...LONG_WRITE,
    }),
  );

  // Flags are derived state, recomputed after the commit lands. Keeping this
  // outside the transaction keeps the write lock short.
  await refreshFlagsForRecords(touched);
  return outcome;
}

/**
 * Start again when somebody else changed something at the same moment. Most of
 * the time it was nothing to do with this import. When it was, the second
 * attempt sees it, and says which account it is.
 */
async function untilUndisturbed<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      // Somebody may also have created the same person or account.
      const taken = error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
      if (!taken && !gotInTheWay(error)) throw error;
    }
  }
  throw new ImportRefused("stale", "The register kept changing while this was being committed. Load the file again.");
}

async function applyBatch(
  tx: Tx,
  batchId: string,
  context: AuditContext,
): Promise<{ outcome: Outcome; touched: string[] }> {
  const batch = await tx.importBatch.findUniqueOrThrow({
    where: { id: batchId },
    include: { vendor: true },
  });
  if (batch.status !== "STAGED") {
    throw new ImportRefused("not-staged", `This batch is already ${batch.status.toLowerCase()}`);
  }
  const summary = batch.summary as unknown as StageSummary;
  if (summary.reader !== IMPORT_READER) {
    throw new ImportRefused(
      "old-preview",
      "This preview was made by an earlier version of the import. Load the file again.",
    );
  }
  const { vendor } = batch;
  const instanceKey = batch.instanceId ?? "";

  // Written first, so that of two commits at once only one gets any further. The
  // vendor is written to as well, unchanged, so that this also holds for two
  // different files from the same vendor, and for a staff list (see applyStaffList).
  await tx.importBatch.update({ where: { id: batch.id }, data: { status: "COMMITTED" } });
  await tx.vendor.update({ where: { id: vendor.id }, data: { id: vendor.id } });

  const [allRows, ticked, records, people] = await Promise.all([
    // Without the row as it was in the file, which is most of the size and not needed.
    tx.stagedRow.findMany({
      where: { batchId: batch.id },
      omit: { raw: true },
      orderBy: { rowNumber: "asc" },
    }),
    tx.disappearedCandidate.findMany({
      where: { batchId: batch.id, confirmRemove: true },
      include: { accessRecord: { select: { matchKey: true } } },
    }),
    tx.accessRecord.findMany({ where: { vendorId: batch.vendorId, instanceKey } }),
    tx.person.findMany({
      where: { mergedIntoId: null },
      select: { id: true, fullName: true, primaryEmail: true, alternateEmails: true },
    }),
  ]);
  const readable = allRows
    .filter((row) => row.diff !== "INVALID")
    .map((row) => ({ row, canonical: row.canonical as unknown as StagedCanonical }));
  const rows = readable.filter(({ row }) => !row.skip);
  const byId = new Map(records.map((r) => [r.id, r]));

  // --- Nothing is written until all of this has passed ----------------------
  const unanswered = rows.filter(
    ({ row }) => row.statusQuestion === "STILL_LISTED" && row.applyStatus === null,
  ).length;
  if (unanswered) {
    throw new ImportRefused(
      "undecided",
      `${unanswered} account${unanswered === 1 ? "" : "s"} marked Removed ${unanswered === 1 ? "is" : "are"} ` +
        `still in this file. Say what to do with ${unanswered === 1 ? "it" : "each"} first.`,
    );
  }

  const newer = await tx.importBatch.findFirst({
    where: {
      vendorId: batch.vendorId,
      instanceId: batch.instanceId,
      status: "COMMITTED",
      importedAt: { gt: batch.createdAt },
      id: { not: batch.id },
    },
    select: { id: true },
  });
  if (newer) {
    throw new ImportRefused(
      "stale",
      "Another import for this vendor was committed after this preview was made. Load the file again.",
    );
  }

  const exposes = Object.entries(summary.exposes) as [keyof StageSummary["exposes"], boolean][];
  if (exposes.some(([field, exposed]) => vendor[field] !== exposed)) {
    throw new ImportRefused(
      "stale",
      `Which dates ${vendor.name} supplies was changed after this preview was made. Load the file again.`,
    );
  }

  // A row that could not be read still says that the vendor lists the account.
  // None of these has a readable row as well, so none is counted twice.
  const unread = allRows
    .filter((row) => row.diff === "INVALID")
    .map((row) => row.canonical as unknown as UnreadCanonical);
  const onUnreadRows = new Set(unread.flatMap(({ mentions }) => mentions));
  const removedOnUnread = new Set(unread.flatMap(({ removed }) => removed));
  const isRemoved = (id: string) => (byId.get(id)?.accountStatus ?? "REMOVED") === "REMOVED";

  const finder = accountFinder(records);
  const rowOf = new Map(readable.map(({ row, canonical }) => [row.matchedRecordId, { id: row.id, email: canonical.email }]));
  const matcher = createPersonMatcher(people);
  const personIds = new Set(people.map((p) => p.id));
  const moved = [
    ...rows
      .filter(({ row, canonical }) => {
        const owner = matcher.byEmail(canonical.email)?.id ?? null;
        if (row.decidedPersonId && !personIds.has(row.decidedPersonId)) return true;
        if (row.decidedPersonId && row.decidedPersonId === row.matchedPersonId && owner !== row.matchedPersonId) {
          return true;
        }
        if (createsPerson(row, canonical) && owner) return true;

        const found = finder.find(canonical, (id) => {
          const other = rowOf.get(id);
          return other && other.id !== row.id ? other : null;
        });
        if (found.unclear || (found.account?.id ?? null) !== row.matchedRecordId) return true;
        return found.account !== null && !matchesPreview(found.account, row, canonical);
      })
      .map(({ canonical }) => canonical.values.rawUsername || canonical.email || canonical.matchKey.slice(2)),
    ...ticked.filter((t) => isRemoved(t.accessRecordId)).map((t) => t.accessRecord.matchKey.slice(2)),
    ...[...onUnreadRows]
      .filter((id) => isRemoved(id) !== removedOnUnread.has(id))
      .map((id) => byId.get(id)?.matchKey.slice(2) ?? "an account"),
  ];
  if (moved.length) {
    const named = moved.slice(0, 5).join(", ") + (moved.length > 5 ? ` and ${moved.length - 5} more` : "");
    throw new ImportRefused(
      "stale",
      `The register has changed since this preview was made (${named}). Load the file again.`,
    );
  }

  // Written to, unchanged, so that nobody can be merged away while accounts are
  // being given to them.
  const chosen = [...new Set(rows.flatMap(({ row }) => row.decidedPersonId ?? []))];
  await tx.person.updateMany({ where: { id: { in: chosen } }, data: { mergedIntoId: null } });

  // --- Work out every write --------------------------------------------------
  const now = new Date();
  const outcome: Outcome = {
    created: 0,
    updated: 0,
    linked: 0,
    personsCreated: 0,
    removed: 0,
    reinstated: 0,
    keptRemoved: 0,
    noLongerListed: 0,
    unchanged: 0,
    skipped: readable.length - rows.length,
    unread: allRows.length - readable.length,
  };
  const newPeople: Prisma.PersonCreateManyInput[] = [];
  const newRecords: Prisma.AccessRecordCreateManyInput[] = [];
  const updates: { id: string; data: Prisma.AccessRecordUncheckedUpdateManyInput }[] = [];
  const seen: string[] = [];
  const kept: string[] = [];
  const entries: AuditEntry[] = [];
  const touched = new Set<string>();
  const createdByEmail = new Map<string, string>();
  /** The name the file gives with an address, which only one of its accounts might have. */
  const nameAt = new Map<string, string>();
  for (const { email, personName } of rows.map(({ canonical }) => canonical)) {
    if (email && personName && !nameAt.has(email)) nameAt.set(email, personName);
  }
  /** New accounts that somebody has said are not the person's who has their address. */
  const turnedDown: { row: string; id: string }[] = [];

  const personFor = (row: Omit<StagedRow, "raw">, canonical: StagedCanonical): string | null => {
    if (row.decidedPersonId) return row.decidedPersonId;
    if (!createsPerson(row, canonical)) return null;

    // Two accounts with one address are one person. Two with only a name in
    // common might not be, so each gets its own and a human can merge them.
    const known = canonical.email ? createdByEmail.get(canonical.email) : undefined;
    if (known) return known;
    const id = randomUUID();
    newPeople.push({
      id,
      fullName:
        canonical.personName || nameAt.get(canonical.email) || nameFromEmail(canonical.email) || canonical.email,
      primaryEmail: canonical.email || null,
      personType: "EMPLOYEE",
      employeeStatus: "UNKNOWN",
    });
    entries.push({
      entityType: "Person",
      entityId: id,
      newValue: `created from import of ${batch.sourceFilename}`,
    });
    if (canonical.email) createdByEmail.set(canonical.email, id);
    outcome.personsCreated += 1;
    return id;
  };

  for (const { row, canonical } of rows) {
    const personId = personFor(row, canonical);

    if (!row.matchedRecordId) {
      const id = randomUUID();
      newRecords.push({
        id,
        vendorId: batch.vendorId,
        instanceId: batch.instanceId,
        instanceKey,
        matchKey: canonical.matchKey,
        personId,
        source: vendor.captureMethod,
        firstSeen: now,
        lastSeenInSource: now,
        ...columnsToWrite(canonical),
      });
      entries.push({
        entityType: "AccessRecord",
        entityId: id,
        newValue: `created from import of ${batch.sourceFilename} (${vendor.name})`,
      });
      if (row.matchedPersonId && row.decidedPersonId !== row.matchedPersonId) turnedDown.push({ row: row.id, id });
      touched.add(id);
      outcome.created += 1;
      continue;
    }

    const record = byId.get(row.matchedRecordId)!;
    const changes: FieldChange[] = diffAgainst(record, canonical.values, canonical.states);
    const next = columnsToWrite(canonical);
    const data: Prisma.AccessRecordUncheckedUpdateManyInput = Object.fromEntries(
      changes.map(({ field }) => [field, next[field]]),
    );
    if (changes.length) outcome.updated += 1;

    if (personId && personId !== record.personId) {
      changes.push({ field: "personId", oldValue: record.personId, newValue: personId });
      data.personId = personId;
      outcome.linked += 1;
    }

    // --- Where the file and the register disagree about it existing ---------
    if (row.statusQuestion === "STILL_LISTED") {
      if (row.applyStatus) {
        const status = canonical.fileStatus ?? "ACTIVE";
        changes.push({ field: "accountStatus", oldValue: "REMOVED", newValue: status });
        entries.push({
          entityType: "AccessRecord",
          entityId: record.id,
          newValue: `put back as ${status.toLowerCase()}: still listed in import of ${batch.sourceFilename}`,
        });
        data.accountStatus = status;
        data.stillListedAt = null;
        outcome.reinstated += 1;
      } else {
        kept.push(record.id);
      }
    } else if (row.statusQuestion === "REMOVED_IN_FILE" && row.applyStatus) {
      changes.push({ field: "accountStatus", oldValue: record.accountStatus, newValue: "REMOVED" });
      entries.push({
        entityType: "AccessRecord",
        entityId: record.id,
        newValue: `confirmed removed at source: listed as “${canonical.statusWord}” in import of ${batch.sourceFilename}`,
      });
      data.accountStatus = "REMOVED" satisfies AccountStatus;
      outcome.removed += 1;
    } else if (!changes.length) {
      outcome.unchanged += 1;
    }

    // Stamped on every account the file mentions. It is bookkeeping rather than
    // a change, so it is not audited and a repeat import stays a non-event.
    seen.push(record.id);
    touched.add(record.id);
    if (changes.length) {
      // An account that has just been given a username is known by it from now on.
      const { rawUsername, rawEmail } = canonical.values;
      const matchKey = buildMatchKey(rawUsername ?? record.rawUsername, rawEmail ?? record.rawEmail);
      if (matchKey !== record.matchKey) data.matchKey = matchKey;
      updates.push({ id: record.id, data });
      for (const change of changes) {
        entries.push({ entityType: "AccessRecord", entityId: record.id, ...change });
      }
    }
  }

  // --- Missing accounts, only where confirmed ---------------------------------
  for (const { accessRecordId: id } of ticked) {
    updates.push({ id, data: { accountStatus: "REMOVED" } });
    entries.push(
      {
        entityType: "AccessRecord",
        entityId: id,
        field: "accountStatus",
        oldValue: byId.get(id)!.accountStatus,
        newValue: "REMOVED",
      },
      {
        entityType: "AccessRecord",
        entityId: id,
        newValue: `confirmed removed at source — absent from import of ${batch.sourceFilename}`,
      },
    );
    touched.add(id);
    outcome.removed += 1;
  }

  kept.push(...removedOnUnread);
  outcome.keptRemoved = kept.length;

  // Accounts kept as Removed before, that the vendor has now stopped listing.
  const stillThere = new Set(
    rows.flatMap(({ row }) => (row.statusQuestion === "STILL_LISTED" ? (row.matchedRecordId ?? []) : [])),
  );
  const settled = records
    .filter((r) => r.stillListedAt && !stillThere.has(r.id) && !onUnreadRows.has(r.id))
    .map((r) => r.id);
  if (settled.length !== summary.noLongerListed) {
    throw new ImportRefused("stale", "The register has changed since this preview was made. Load the file again.");
  }
  outcome.noLongerListed = settled.length;
  for (const id of [...kept, ...settled]) touched.add(id);

  // --- Write it all ------------------------------------------------------------
  await inParts(newPeople, (data) => tx.person.createMany({ data }));
  await inParts(newRecords, (data) => tx.accessRecord.createMany({ data }));
  const setOn = (ids: string[], data: Prisma.AccessRecordUncheckedUpdateManyInput) =>
    inParts(ids, (part) => tx.accessRecord.updateMany({ where: { id: { in: part } }, data }));
  // Accounts that change in the same way are written together. In an ordinary month
  // that is most of them: somebody signed in on one of the last thirty days.
  const alike = new Map<string, { ids: string[]; data: Prisma.AccessRecordUncheckedUpdateManyInput }>();
  for (const { id, data } of updates) {
    const change = JSON.stringify(data);
    const others = alike.get(change);
    if (others) others.ids.push(id);
    else alike.set(change, { ids: [id], data });
  }
  for (const { ids, data } of alike.values()) await setOn(ids, data);
  await setOn(seen, { lastSeenInSource: now });
  await setOn(kept, { stillListedAt: now });
  await setOn(settled, { stillListedAt: null });
  // So that the decision is still found once the account goes by another name.
  for (const { row, id } of turnedDown) await tx.stagedRow.update({ where: { id: row }, data: { matchedRecordId: id } });

  entries.push({
    entityType: "ImportBatch",
    entityId: batch.id,
    newValue: `committed ${batch.sourceFilename} for ${vendor.name}: ${describeOutcome(outcome)}`,
  });
  await recordMany({ db: tx, context, entries });

  await tx.importBatch.update({
    where: { id: batch.id },
    data: {
      importedAt: new Date(),
      summary: { ...summary, committed: outcome } as unknown as Prisma.InputJsonValue,
    },
  });
  return { outcome, touched: [...touched] };
}

/** Is a new person to be created for this row, and is there anything to create one from? */
export function createsPerson(
  row: Pick<StagedRow, "createPerson" | "currentPersonId">,
  canonical: Pick<StagedCanonical, "personName" | "email">,
): boolean {
  return row.createPerson && !row.currentPersonId && Boolean(canonical.personName || canonical.email);
}

/** Is this account still exactly as it was when the preview was made? */
function matchesPreview(
  record: AccessRecord,
  row: Omit<StagedRow, "raw">,
  canonical: StagedCanonical,
): boolean {
  if (record.personId !== row.currentPersonId) return false;
  if (canonical.emailHeld && !record.personId && heldAddress(record) !== canonical.email) return false;
  // A state is only ever staged by itself where there was no date, so that "never"
  // can become "not captured". With a date there now, it would hide it.
  const dateSince = STATEFUL_FIELDS.some(
    ({ key, column, stateColumn }) =>
      stateColumn! in canonical.states && !(key in canonical.values) && record[column as keyof AccessRecord],
  );
  if (dateSince) return false;
  if (questionStatus(record.accountStatus, canonical.fileStatus) !== row.statusQuestion) return false;
  const text = (changes: FieldChange[]) =>
    changes
      .map((c) => JSON.stringify([c.field, c.oldValue, c.newValue]))
      .sort()
      .join();
  return (
    text(diffAgainst(record, canonical.values, canonical.states)) ===
    text(row.changes as unknown as FieldChange[])
  );
}

/** Staged values as AccessRecord columns, with their field states. */
function columnsToWrite(canonical: StagedCanonical): Record<string, unknown> {
  const out: Record<string, unknown> = { ...canonical.states };
  for (const [key, value] of Object.entries(canonical.values)) {
    const field = CANONICAL_BY_KEY.get(key);
    if (!field) continue;
    out[field.column] = field.kind === "date" ? (value ? new Date(value) : null) : (value ?? "");
  }
  return out;
}

/** Throw away a staged batch without touching the register. */
export async function discardBatch(batchId: string): Promise<void> {
  await prisma.importBatch.updateMany({
    where: { id: batchId, status: "STAGED" },
    data: { status: "DISCARDED", discardedAt: new Date() },
  });
}
