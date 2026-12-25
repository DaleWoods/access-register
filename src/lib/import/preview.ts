import type { Prisma } from "@prisma/client";
import { inParts, type Tx } from "@/lib/db";
import type { StagedCanonical } from "@/lib/import/stage";

/**
 * How the import preview is divided up, shared by the page that shows it and
 * the actions that change it. A bulk button uses the same filter as the list
 * above it, so it can only ever change what is on screen.
 */

type Where = Prisma.StagedRowWhereInput;

/** An account nothing about which changes, but it might belong to somebody. */
const MIGHT_BELONG = {
  OR: [
    {
      OR: [{ matchedPersonId: { not: null } }, { suggestedPersonId: { not: null } }],
      // Once somebody has said it is not theirs, it is not asked about again.
      canonical: { path: ["turnedDown"], equals: false },
    },
    { canonical: { path: ["personUnclear"], equals: true } },
  ],
} satisfies Where;

export const SECTIONS = {
  /** Marked Removed here, but the file still has them. */
  still: { statusQuestion: "STILL_LISTED" },
  /** The file's status says they are gone. Shown with the ones it leaves out. */
  gone: { statusQuestion: "REMOVED_IN_FILE" },
  new: { diff: "NEW" },
  changed: { diff: "CHANGED", statusQuestion: null },
  people: { diff: "UNCHANGED", statusQuestion: null, ...MIGHT_BELONG },
  /** Nothing changes, but something on the row could not be used. */
  noted: { diff: "UNCHANGED", statusQuestion: null, errors: { isEmpty: false }, NOT: MIGHT_BELONG },
  invalid: { diff: "INVALID" },
} satisfies Record<string, Where>;

export type Section = keyof typeof SECTIONS;
const SECTION_KEYS = Object.keys(SECTIONS) as Section[];

/** The rows of one section, optionally narrowed. */
export function inSection(batchId: string, section: Section, narrow: Where = {}): Where {
  return { batchId, AND: [SECTIONS[section], narrow] };
}

/** Every account on the page that nobody is linked to or chosen for. */
export function stillUnmatched(batchId: string): Where {
  const { still, gone, new: added, changed, people } = SECTIONS;
  return { batchId, AND: [{ OR: [still, gone, added, changed, people] }, NEEDS_PERSON] };
}

export function isSection(value: string): value is Section {
  return (SECTION_KEYS as string[]).includes(value);
}

/** Nobody is linked to the account, and nobody has been chosen for it. */
export const NEEDS_PERSON = {
  skip: false,
  currentPersonId: null,
  decidedPersonId: null,
  createPerson: false,
} satisfies Where;

/**
 * The file's name for them is exactly somebody's name, and nobody else's. Where the
 * row says to check whose it is, as when one address has two people's names, somebody
 * does that row by itself.
 */
export const EXACT_NAME = {
  ...NEEDS_PERSON,
  suggestedPersonId: { not: null },
  suggestedPersonScore: { gte: 1 },
  AND: ["turnedDown", "personUnclear"].map((path) => ({ canonical: { path: [path], equals: false } })),
} satisfies Where;

/** Nobody in the register could be meant. Where somebody could be, a human looks at that row by itself. */
const NOBODY_LIKE_THEM = {
  ...NEEDS_PERSON,
  matchedPersonId: null,
  suggestedPersonId: null,
  canonical: { path: ["personUnclear"], equals: false },
  OR: [
    { canonical: { path: ["personName"], not: "" } },
    { canonical: { path: ["email"], not: "" } },
  ],
} satisfies Where;

/**
 * The accounts that a new person can be made for in bulk: nobody in the register
 * could be meant, and nobody has just been chosen for another account with the same
 * address. A new person for one of those would be the same person twice.
 */
export async function canCreateFor(db: Rows, batchId: string): Promise<Where> {
  const chosen = await withOthers(db, batchId, { skip: false, matchedPersonId: null, decidedPersonId: { not: null } });
  if (!chosen.length) return NOBODY_LIKE_THEM;
  const theirs = await withOthers(db, batchId, NOBODY_LIKE_THEM, chosen.map(({ email }) => email));
  return { AND: [NOBODY_LIKE_THEM, { id: { notIn: theirs.map(({ id }) => id) } }] };
}

/**
 * Once somebody has been chosen for an account, the others with its address are the
 * same person's, so nobody new is made for them. Whose they are is still for
 * somebody to say.
 */
export async function dropNewPeople(db: Rows, batchId: string, emails: string[]): Promise<void> {
  const theirs = await withOthers(db, batchId, { createPerson: true }, emails);
  await inParts(theirs, (part) =>
    db.stagedRow.updateMany({ where: { id: { in: part.map(({ id }) => id) } }, data: { createPerson: false } }),
  );
}

type Rows = Pick<Tx, "stagedRow">;

/** The rows that share their address with another account in the file, or with one of these. */
async function withOthers(db: Rows, batchId: string, where: Where, emails?: string[]) {
  const rows = await db.stagedRow.findMany({
    where: { batchId, AND: [where, { canonical: { path: ["samePerson"], equals: true } }] },
    select: { id: true, canonical: true },
  });
  const only = emails && new Set(emails);
  return rows
    .map(({ id, canonical }) => ({ id, email: (canonical as unknown as StagedCanonical).email }))
    .filter(({ email }) => !only || only.has(email));
}

// ---------------------------------------------------------------------------
// Finding the way back after a decision
// ---------------------------------------------------------------------------

/** Which page of each section is showing. */
export type PreviewView = Record<Section, number>;

export function readView(get: (key: string) => string | null | undefined): PreviewView {
  return Object.fromEntries(
    SECTION_KEYS.map((key) => {
      const page = Number(get(key));
      return [key, Number.isSafeInteger(page) && page > 1 ? page : 1];
    }),
  ) as PreviewView;
}

export function viewQuery(view: PreviewView): string {
  return new URLSearchParams(
    SECTION_KEYS.filter((key) => view[key] > 1).map((key) => [key, String(view[key])]),
  ).toString();
}

/**
 * Back to the preview, on the same page of every section. Without this, each
 * click on page four of the new accounts sent the person back to page one.
 */
export function previewPath(
  batchId: string,
  formData: FormData,
  problem?: { code: string; row?: string },
): string {
  const sent = new URLSearchParams(String(formData.get("view") ?? ""));
  const params = new URLSearchParams(viewQuery(readView((key) => sent.get(key))));
  if (problem) params.set("problem", problem.code);
  if (problem?.row) params.set("at", problem.row);
  const query = params.toString();
  return `/import/${batchId}${query ? `?${query}` : ""}`;
}
