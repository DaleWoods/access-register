import { beforeAll, expect, it, vi } from "vitest";
import type { AccessRecord } from "@prisma/client";
import { bulkStagedDecision, removeMissing, updateStagedRow } from "@/app/actions/imports";
import { commitImport } from "@/lib/import/commit";
import { plannedOutcome, type Outcome } from "@/lib/import/outcome";
import { stageImport } from "@/lib/import/stage";
import { STANDARD_MAPPING, TEST_USER, makeVendor, press, prisma, resetDatabase, sequence } from "./helpers";

/**
 * What the preview says a commit will do, what the commit says it did, and what
 * has actually changed in the register. Month after month of random files,
 * decisions and changes by hand, and all three have to agree every time.
 */

vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw Object.assign(new Error("redirect"), { url });
  },
}));
vi.mock("@/lib/auth/guards", () => ({ requireVendorEdit: async () => TEST_USER }));

const next = sequence(2026);
const chance = (percent: number) => next(100) < percent;
const pick = <T,>(list: readonly T[]): T => list[next(list.length)];

const NAMES = ["Ann Archer", "Bob Baker", "Cat Cole", "Dan Drew", "Store 1 Manager", "Store 2 Manager"];
const ACCOUNTS = 14;

/** One month's export. The accounts are always the same; how well each is described is not. */
function randomFile(): string {
  const lines = Array.from({ length: ACCOUNTS }, (_, i) => {
    if (chance(20)) return [];
    const name = NAMES[i % NAMES.length];
    const own = `${name.toLowerCase().replaceAll(" ", ".")}@wosg.example`;
    const username = chance(10) ? "" : `user${i}`;
    const email = chance(20) ? pick(["", "N/A", "shared@wosg.example"]) : own;
    const status = pick(["Active", "Active", "Active", "Disabled", "Deleted"]);
    const login = pick(["", "Never", "3 days ago", "2026-12-01", "2026-11-02", "2025-01-03"]);
    const row = (role: string) => [username, email, name, role, status, login].join(",");
    return [
      row(pick(["Admin", "User", ""])),
      ...(chance(10) ? [row("Billing")] : []),
      ...(chance(8) ? [`${username},${email},Surname, First,User,Active,`] : []),
    ];
  });
  return ["username,email,name,role,status,last_login", ...lines.flat()].join("\n");
}

async function changeSomethingByHand() {
  const record = pick(await prisma.accessRecord.findMany({ orderBy: { matchKey: "asc" } }));
  await prisma.accessRecord.update({
    where: { id: record.id },
    data: pick([{ accountStatus: "REMOVED" }, { personId: null }, { role: "Changed by hand" }, { accountStatus: "ACTIVE", stillListedAt: null }] as const),
  });
}

async function decideAtRandom(batchId: string) {
  for (const section of ["new", "changed", "people", "gone", "still"]) {
    if (chance(40)) await press(bulkStagedDecision, { batchId, section, action: "createAll" });
    if (chance(40)) await press(bulkStagedDecision, { batchId, section, action: "acceptExactNames" });
  }
  if (chance(20)) await press(bulkStagedDecision, { batchId, action: "confirmAllRemovals" });
  const actions = ["skip", "useMatch", "clearPerson", "acceptSuggestion", "createPerson", "remove"];
  for (const { id } of await prisma.stagedRow.findMany({ where: { batchId, diff: { not: "INVALID" } }, orderBy: { rowNumber: "asc" } })) {
    if (chance(40)) await press(updateStagedRow, { rowId: id, action: pick(actions), on: "1" });
    // Every one of these has to be answered, and the button does nothing on the rest.
    await press(updateStagedRow, { rowId: id, action: pick(["putBack", "keepRemoved"]) });
  }
  for (const { id } of await prisma.disappearedCandidate.findMany({ where: { batchId }, orderBy: { accessRecordId: "asc" } })) {
    if (chance(30)) await press(removeMissing, { candidateId: id, on: "1" });
  }
}

const DETAILS = [
  "rawUsername", "rawEmail", "role", "lastLogin", "lastLoginState", "accountCreatedState",
  "accountExpiryState", "passwordExpiryState",
] as const satisfies (keyof AccessRecord)[];

/** What happened to the register, going by nothing but the register. */
function compare(before: Map<string, AccessRecord>, after: AccessRecord[]) {
  const known = after.flatMap((now) => (before.has(now.id) ? [{ was: before.get(now.id)!, now }] : []));
  const count = (test: (was: AccessRecord, now: AccessRecord) => boolean) =>
    known.filter(({ was, now }) => test(was, now)).length;
  const gone = (record: AccessRecord) => record.accountStatus === "REMOVED";
  return {
    created: after.length - known.length,
    updated: count(
      (was, now) =>
        DETAILS.some((key) => String(was[key]) !== String(now[key])) ||
        (!gone(was) && !gone(now) && was.accountStatus !== now.accountStatus),
    ),
    linked: count((was, now) => was.personId !== now.personId),
    removed: count((was, now) => !gone(was) && gone(now)),
    reinstated: count((was, now) => gone(was) && !gone(now)),
    keptRemoved: count((was, now) => gone(now) && now.stillListedAt !== null && String(now.stillListedAt?.getTime()) !== String(was.stillListedAt?.getTime())),
    noLongerListed: count((was, now) => gone(now) && was.stillListedAt !== null && now.stillListedAt === null),
  } satisfies Partial<Outcome>;
}

let vendorId: string;
beforeAll(async () => {
  await resetDatabase();
  vendorId = (await makeVendor()).id;
  await prisma.person.createMany({
    data: [
      { fullName: "Ann Archer", primaryEmail: "ann.archer@wosg.example" },
      { fullName: "Bob Baker" },
      { fullName: "Cat Coles" },
      { fullName: "Store 1 Manager", alternateEmails: ["shared@wosg.example"] },
    ],
  });
});

it("does what the preview said, and says what it did", async () => {
  const stage = async (text: string, emptyMeans: "unknown" | "never") => {
    const staged = await stageImport({
      vendorId,
      instanceId: null,
      sourceFilename: "month.csv",
      text,
      mapping: STANDARD_MAPPING,
      choices: {
        status: { field: "accountStatus", statuses: { deleted: "REMOVED", "": "ACTIVE" } },
        last_login: { field: "lastLogin", emptyMeans },
      },
      userId: TEST_USER.id,
    });
    if (!staged.ok) throw new Error(staged.errors.join("; "));
    return staged;
  };
  const totals: Record<string, number> = {};

  for (let month = 1; month <= 25; month += 1) {
    const text = randomFile();
    const emptyMeans = pick(["unknown", "never"] as const);
    const { batchId, summary } = await stage(text, emptyMeans);
    await decideAtRandom(batchId);

    const planned = await plannedOutcome(batchId, summary);
    const before = new Map((await prisma.accessRecord.findMany()).map((record) => [record.id, record]));
    const people = await prisma.person.count();
    const outcome = await commitImport({ batchId, user: TEST_USER });
    const after = await prisma.accessRecord.findMany();

    const context = `month ${month}\n${text}`;
    expect(planned, context).toEqual(outcome);
    expect(outcome, context).toMatchObject(compare(before, after));
    expect(outcome.personsCreated, context).toBe((await prisma.person.count()) - people);
    for (const [key, n] of Object.entries(outcome)) totals[key] = (totals[key] ?? 0) + n;

    // The same file again has nothing left to say.
    if (!outcome.skipped) {
      const again = await stage(text, emptyMeans);
      const changes = await prisma.stagedRow.findMany({
        where: { batchId: again.batchId, diff: { in: ["NEW", "CHANGED"] } },
        select: { canonical: true, changes: true, matchedRecord: { select: { matchKey: true } } },
      });
      expect(changes, context).toEqual([]);
    }
    for (let i = 0; i < 2; i += 1) await changeSomethingByHand();
  }
  // Nothing here is proved about a figure that was nought every time.
  expect(Object.entries(totals).filter(([, n]) => n === 0)).toEqual([]);
}, 120_000);
