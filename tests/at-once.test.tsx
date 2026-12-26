import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import RegisterPage from "@/app/register/page";
import type { Tx } from "@/lib/db";
import { refreshFlagsForRecords } from "@/lib/flags";
import { commitImport } from "@/lib/import/commit";
import { stageImport } from "@/lib/import/stage";
import { answerSamePerson, applyStaffList, loadStaffList, planStaffList } from "@/lib/staff/check";
import { fromDay, toDay } from "@/lib/staff/read";
import { STANDARD_MAPPING, TEST_USER, makeVendor, prisma, resetDatabase } from "./helpers";

/**
 * Two things written at the same moment. On the live server a big import takes most of a
 * minute, so somebody else will be using the site while it runs.
 */

vi.mock("@/lib/auth/session", () => ({ getSession: async () => ({ ...TEST_USER, role: "ADMIN" }) }));

const TODAY = toDay(new Date());
const YESTERDAY = fromDay(toDay(new Date(Date.now() - 86_400_000)));

let vendorId: string;
beforeEach(async () => {
  await resetDatabase();
  vendorId = (await makeVendor()).id;
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Does this in a transaction, and keeps hold of what it wrote to until told to let go. */
async function hold(first: (tx: Tx) => Promise<unknown>, then: (tx: Tx) => Promise<unknown> = async () => {}) {
  let letGo = () => {};
  const told = new Promise<void>((resolve) => (letGo = resolve));
  let done: Promise<unknown> = Promise.resolve();
  await new Promise<unknown>((held, failed) => {
    done = prisma.$transaction(async (tx) => {
      held(await first(tx));
      await told;
      await then(tx);
    });
    done.catch(failed);
  });
  return async () => {
    letGo();
    await done;
  };
}

async function add(fullName: string, details: { primaryEmail?: string; leaveDate?: Date } = {}) {
  const username = fullName.toLowerCase().replace(" ", ".");
  const person = await prisma.person.create({
    data: { fullName, primaryEmail: `${username}@wosg.example`, employeeStatus: "ACTIVE", ...details },
  });
  const account = await prisma.accessRecord.create({
    data: { vendorId, personId: person.id, matchKey: `u:${username}`, rawUsername: username, role: "Staff" },
  });
  return { person: person.id, account: account.id };
}
const leavers = async () =>
  (await prisma.accessRecord.findMany({ where: { flags: { has: "leaver_with_access" } }, orderBy: { rawUsername: "asc" } }))
    .map((account) => account.rawUsername);
/** Something about an account that nobody minds. */
const touch = (id: string) => (tx: Tx) => tx.accessRecord.update({ where: { id }, data: { flagsSyncedAt: new Date() } });

describe("flags", () => {
  it("do not keep a page waiting for an account that an import is writing to", async () => {
    const ann = await add("Ann Lee", { leaveDate: YESTERDAY });
    const letGo = await hold(touch(ann.account));
    const page = async () => renderToStaticMarkup(await RegisterPage({ searchParams: Promise.resolve({}) }));

    expect(await Promise.race([page(), sleep(2_000)])).toContain("ann.lee");
    await letGo();
    expect(await page()).toContain("ann.lee");
    expect(await leavers()).toEqual(["ann.lee"]);
  });

  it.each([
    ["for a moment", 50],
    ["for so long that it had to try again", 500],
  ])("are not left as they were read when somebody was put right while it waited %s", async (_name, ms) => {
    const bob = await add("Bob Ray", { leaveDate: YESTERDAY });
    const letGo = await hold(touch(bob.account));
    const waiting = refreshFlagsForRecords([bob.account]);
    await sleep(ms);
    await prisma.person.update({ where: { id: bob.person }, data: { leaveDate: null } });
    await letGo();
    await waiting;
    expect(await leavers()).toEqual([]);
  });

  it("give way to whoever wants what they are holding, and get there in the end", async () => {
    const people = [await add("Ann Lee", { leaveDate: YESTERDAY }), await add("Bob Ray", { leaveDate: YESTERDAY })];
    const accounts = people.map((p) => p.account);
    // Whichever of the two is written to first, one of these is waiting for it.
    for (const [first, second] of [accounts, [...accounts].reverse()]) {
      await prisma.accessRecord.updateMany({ data: { flags: [] } });
      const letGo = await hold(touch(second), touch(first));
      const flagging = refreshFlagsForRecords(accounts);
      await sleep(100);
      await letGo();
      expect(await flagging).toBe(2);
      expect(await leavers()).toEqual(["ann.lee", "bob.ray"]);
    }
  });
});

describe("an import and somebody else", () => {
  const stage = async (...rows: string[]) => {
    const text = ["username,email,name,role,status,last_login", ...rows].join("\n");
    const staged = await stageImport({
      vendorId, instanceId: null, sourceFilename: "month.csv", text, mapping: STANDARD_MAPPING, choices: {}, userId: TEST_USER.id,
    });
    if (!staged.ok) throw new Error(staged.errors.join());
    await prisma.stagedRow.updateMany({ where: { matchedRecordId: null }, data: { createPerson: true } });
    return staged.batchId;
  };
  const commit = (batchId: string) => commitImport({ batchId, user: TEST_USER });
  const failure = (work: Promise<unknown>) => work.then(() => null, (error: { code?: string; message: string }) => error);

  it("starts again when the database stops it to end a deadlock", async () => {
    const [ann, bob] = [await add("Ann Lee"), await add("Bob Ray")];
    // Written to one after the other, because they change in different ways.
    const batchId = await stage(
      "ann.lee,ann.lee@wosg.example,Ann Lee,Admin,Active,",
      "bob.ray,bob.ray@wosg.example,Bob Ray,Viewer,Active,",
    );
    const letGo = await hold(touch(bob.account), touch(ann.account));
    const importing = commit(batchId);
    await sleep(300);
    await letGo();
    expect(await importing).toMatchObject({ updated: 2 });
  });

  /** Cat is on the staff list under a new address, which a vendor's file has for a Catherine nobody knows. */
  async function sameAddressTwice() {
    await add("Cat Orr");
    const dee = await add("Dee Fox");
    await prisma.person.update({ where: { id: dee.person }, data: { personType: "PARTNER" } });
    const batchId = await stage(
      "dee.fox,dee.fox@wosg.example,Dee Fox,Admin,Active,",
      "catherine,catherine@wosg.example,Catherine Orr,Staff,Active,",
    );
    const loaded = await loadStaffList({
      text: "Name,Work Email,Leaver\nCat Orr,catherine@wosg.example,No",
      sourceFilename: "staff.csv", listDate: TODAY, choices: {}, onlyCurrentStaff: false, userId: TEST_USER.id,
      mapping: { Name: "name", "Work Email": "email", Leaver: "status" },
    });
    if (!loaded.ok) throw new Error(loaded.errors.join());
    const { checkId } = loaded;
    const { id } = await prisma.staffListPerson.findFirstOrThrow({ where: { checkId } });
    await answerSamePerson({ checkId, id, same: true });
    const { key, people } = await planStaffList(await prisma.staffListCheck.findUniqueOrThrow({ where: { id: checkId } }));
    expect(people.map((p) => p.changes.alternateEmails)).toEqual([["catherine@wosg.example"]]);
    return {
      // Each of the two gets to one of these when it has read everything it goes by.
      // Only locked: if it were changed, the import would have to start again.
      holdImport: () => hold((tx) => tx.$queryRaw`SELECT 1 FROM "AccessRecord" WHERE id = ${dee.account} FOR UPDATE`),
      holdList: () => hold((tx) => tx.staffListCheck.update({ where: { id: checkId }, data: { appliedAt: null } })),
      commitIt: () => failure(commit(batchId)),
      applyIt: () => failure(applyStaffList({ checkId, key, warningsAccepted: true, user: TEST_USER })),
      holders: () =>
        prisma.person.findMany({
          where: { OR: [{ primaryEmail: "catherine@wosg.example" }, { alternateEmails: { has: "catherine@wosg.example" } }] },
          select: { fullName: true },
        }),
    };
  }

  it("waits for a staff list, and does not give an address away twice", async () => {
    const { holdList, commitIt, applyIt, holders } = await sameAddressTwice();
    const letGo = await holdList();
    const applying = applyIt();
    await sleep(300);
    const importing = commitIt();
    await sleep(300);
    await letGo();
    expect(await applying).toBeNull();
    expect(await importing).toMatchObject({
      message: expect.stringContaining("The register has changed since this preview was made (catherine)"),
    });
    expect(await holders()).toEqual([{ fullName: "Cat Orr" }]);
  });

  it("is waited for by a staff list, which does not give an address away twice either", async () => {
    const { holdImport, commitIt, applyIt, holders } = await sameAddressTwice();
    const letGo = await holdImport();
    const importing = commitIt();
    await sleep(300);
    const applying = applyIt();
    await sleep(300);
    await letGo();
    expect(await importing).toBeNull();
    expect(await applying).toMatchObject({ code: "changed" });
    expect(await holders()).toEqual([{ fullName: "Catherine Orr" }]);
  });
});
