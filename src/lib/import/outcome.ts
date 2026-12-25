import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import type { StagedCanonical, StageSummary } from "@/lib/import/stage";

/**
 * What committing an import does, in figures.
 *
 * Each one counts something that happens, so an account that is updated and
 * linked to a person is in both. The preview promises these figures and the
 * commit records them, and `tests/import-outcome.test.ts` holds the two together.
 */
export type Outcome = {
  created: number;
  /** Accounts already here with a detail that changes. */
  updated: number;
  /** Accounts already here that are given to a person. */
  linked: number;
  personsCreated: number;
  removed: number;
  /** Marked Removed here, still in the file, and put back as live. */
  reinstated: number;
  /** Marked Removed here, still in the file, and left as Removed. */
  keptRemoved: number;
  /** Flagged as still listed before, and now gone from the vendor's list too, or listed as gone. */
  noLongerListed: number;
  /** Accounts in the file that are left exactly as they were. */
  unchanged: number;
  skipped: number;
  unread: number;
};

const some = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const IN_WORDS: Record<keyof Outcome, (n: number) => string> = {
  created: (n) => `${some(n, "account")} added`,
  updated: (n) => `${n} updated`,
  linked: (n) => `${n} linked to a person`,
  personsCreated: (n) => some(n, "new person", "new people"),
  removed: (n) => `${n} marked Removed`,
  reinstated: (n) => `${n} put back as live`,
  keptRemoved: (n) => `${n} kept as Removed although still listed`,
  noLongerListed: (n) => `${n} no longer flagged as still listed`,
  unchanged: (n) => `${n} unchanged`,
  skipped: (n) => `${n} skipped`,
  unread: (n) => `${some(n, "row")} not read`,
};

/** The figures that are not nought, in words. Imports from before some were counted leave those out. */
export function describeOutcome(outcome: Partial<Outcome>): string {
  const keys = Object.keys(IN_WORDS) as (keyof Outcome)[];
  const parts = keys.flatMap((key) => (outcome[key] ? IN_WORDS[key](outcome[key]) : []));
  return parts.join(", ") || "nothing to change";
}

/** What committing would do, given what has been decided on the preview so far. */
export async function plannedOutcome(
  batchId: string,
  summary: Pick<StageSummary, "removedUnread" | "noLongerListed">,
): Promise<Outcome> {
  const count = (where: Prisma.StagedRowWhereInput) =>
    prisma.stagedRow.count({ where: { batchId, skip: false, ...where } });
  const creating = (samePerson: boolean) => ({
    createPerson: true,
    canonical: { path: ["samePerson"], equals: samePerson },
  });

  const [created, updated, linked, reinstated, kept, goneInFile, missing, unchanged, skipped, unread] =
    await Promise.all([
      count({ diff: "NEW" }),
      count({ diff: "CHANGED" }),
      count({
        matchedRecordId: { not: null },
        OR: [{ decidedPersonId: { not: null } }, { createPerson: true }],
      }),
      count({ statusQuestion: "STILL_LISTED", applyStatus: true }),
      count({ statusQuestion: "STILL_LISTED", applyStatus: false }),
      count({ statusQuestion: "REMOVED_IN_FILE", applyStatus: true }),
      prisma.disappearedCandidate.count({ where: { batchId, confirmRemove: true } }),
      count({
        diff: "UNCHANGED",
        decidedPersonId: null,
        createPerson: false,
        OR: [{ statusQuestion: null }, { statusQuestion: "REMOVED_IN_FILE", applyStatus: null }],
      }),
      count({ skip: true }),
      count({ diff: "INVALID" }),
    ]);

  // Accounts with one address get one person between them.
  const [alone, together] = await Promise.all([
    count(creating(false)),
    prisma.stagedRow.findMany({
      where: { batchId, skip: false, ...creating(true) },
      select: { canonical: true },
    }),
  ]);
  const addresses = new Set(together.map((row) => (row.canonical as unknown as StagedCanonical).email));

  return {
    created,
    updated,
    linked,
    personsCreated: alone + addresses.size,
    removed: goneInFile + missing,
    reinstated,
    keptRemoved: kept + summary.removedUnread,
    noLongerListed: summary.noLongerListed,
    unchanged,
    skipped,
    unread,
  };
}
