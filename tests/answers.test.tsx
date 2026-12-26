import type { AccessRecord } from "@prisma/client";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { finishLeaverCase, saveLeaverAction, startLeaverCase } from "@/app/actions/leavers";
import { mergePeople, updatePerson } from "@/app/actions/people";
import { linkRecordToPerson, markRecordRemoved, updateRecord } from "@/app/actions/records";
import { closeReviewCycle, openReviewCycle, recordReviewOutcome } from "@/app/actions/reviews";
import LeaverCasePage from "@/app/leavers/[caseId]/page";
import StartLeaverPage from "@/app/people/[id]/leaver/page";
import { PersonForm } from "@/app/people/[id]/person-form";
import { RecordForm } from "@/app/register/[id]/record-form";
import ReviewCyclePage from "@/app/reviews/[cycleId]/page";
import { TEST_USER, asShown, makeVendor, press, prisma, resetDatabase } from "./helpers";

/**
 * What somebody answers about an account in a review, or on a leaver's checklist.
 * Each one can remove the account, or bring it back, so it is done here as it would
 * be on the page: with whatever that page showed at the time.
 */

vi.mock("@/lib/auth/session", () => ({ getSession: async () => ({ ...TEST_USER, role: "ADMIN" }) }));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw Object.assign(new Error("redirect"), { url });
  },
  notFound: () => {
    throw new Error("not found");
  },
}));

beforeEach(resetDatabase);

let made = 0;
async function makeAccount(details: Partial<AccessRecord> = {}) {
  made += 1;
  const vendorId = details.vendorId ?? (await makeVendor({ name: `Vendor ${made}` })).id;
  return prisma.accessRecord.create({
    data: { matchKey: `u:user${made}`, rawUsername: `user${made}`, role: "Admin", ...details, vendorId },
  });
}
const makePerson = (fullName = "Dale Woods") => prisma.person.create({ data: { fullName } });
const account = (id: string) => prisma.accessRecord.findUniqueOrThrow({ where: { id } });
const history = (entityId: string) => prisma.auditEvent.findMany({ where: { entityId }, orderBy: { changedAt: "asc" } });

const idIn = (url: string | null) => url!.split("/").pop()!;
/** The form that starts a leaver case, as the page has it now. */
const startForm = async (id: string) =>
  asShown(renderToStaticMarkup(await StartLeaverPage({ params: Promise.resolve({ id }) })));
const openCase = async (personId: string) => idIn(await press(startLeaverCase, await startForm(personId)));
const openCycle = async (name = "Q4", type = "QUARTERLY") =>
  idIn(await press(openReviewCycle, { name, type, dueAt: "2027-12-31" }));

const none = Promise.resolve({});
const casePage = async (caseId: string, searchParams: Promise<Record<string, string>> = none) =>
  renderToStaticMarkup(await LeaverCasePage({ params: Promise.resolve({ caseId }), searchParams }));
const cyclePage = async (cycleId: string, searchParams: Promise<Record<string, string>> = none) =>
  renderToStaticMarkup(await ReviewCyclePage({ params: Promise.resolve({ cycleId }), searchParams }));

/** The form for one account, as the page has it now. */
async function onChecklist(caseId: string, accessRecordId: string) {
  const { id } = await prisma.leaverAction.findFirstOrThrow({ where: { caseId, accessRecordId } });
  return asShown(await casePage(caseId), `value="${id}"`);
}
async function inReview(cycleId: string, accessRecordId: string) {
  const { id } = await prisma.reviewItem.findFirstOrThrow({ where: { cycleId, accessRecordId } });
  return asShown(await cyclePage(cycleId), `value="${id}"`);
}
const answerLeaver = async (caseId: string, id: string, action: string, evidenceNote = "") =>
  press(saveLeaverAction, { ...(await onChecklist(caseId, id)), action, evidenceNote });
const answerReview = async (cycleId: string, id: string, outcome: string) =>
  press(recordReviewOutcome, { ...(await inReview(cycleId, id)), outcome });
/** By hand, on the account's own page. */
const setStatus = async (id: string, accountStatus: string) => {
  const shown = asShown(renderToStaticMarkup(<RecordForm record={await account(id)} instances={[]} editable />));
  return press(updateRecord, { ...shown, accountStatus });
};

describe("changing an answer that removed an account", () => {
  it("puts it back as it was, in a review or a leaver case", async () => {
    const person = await makePerson();
    const { id } = await makeAccount({ accountStatus: "DISABLED", personId: person.id });
    const cycleId = await openCycle();
    await answerReview(cycleId, id, "REMOVE");
    expect((await account(id)).accountStatus).toBe("REMOVED");
    await prisma.accessRecord.update({ where: { id }, data: { stillListedAt: new Date() } });
    await answerReview(cycleId, id, "KEEP");
    expect(await account(id)).toMatchObject({ accountStatus: "DISABLED", stillListedAt: null });

    const caseId = await openCase(person.id);
    await answerLeaver(caseId, id, "REMOVED");
    expect((await account(id)).accountStatus).toBe("REMOVED");
    await answerLeaver(caseId, id, "RETAINED");
    expect(await account(id)).toMatchObject({ accountStatus: "DISABLED", flags: expect.arrayContaining(["leaver_with_access"]) });
    // Every step of it is on the record.
    const steps = (await history(id)).filter((e) => e.field === "accountStatus");
    expect(steps.map((e) => `${e.oldValue} ${e.newValue}`)).toEqual([
      "DISABLED REMOVED", "REMOVED DISABLED", "DISABLED REMOVED", "REMOVED DISABLED",
    ]);
  });

  it("leaves it alone if somebody has changed its status since", async () => {
    const { id } = await makeAccount();
    const cycleId = await openCycle();
    await answerReview(cycleId, id, "REMOVE");
    await setStatus(id, "ACTIVE");
    await press(markRecordRemoved, { id });
    await answerReview(cycleId, id, "KEEP");
    expect((await account(id)).accountStatus).toBe("REMOVED");
  });

  type Setting = { id: string; personId: string; cycleId: string; caseId: string };
  it.each<[string, (at: Setting) => Promise<unknown>]>([
    ["a closed leaver case has evidence that it is gone", async ({ id, cycleId, caseId }) => {
      await answerReview(cycleId, id, "REMOVE");
      await answerLeaver(caseId, id, "REMOVED", "INC-1: the vendor has confirmed it");
      await press(finishLeaverCase, { caseId });
      await answerReview(cycleId, id, "KEEP");
    }],
    ["the review still says Remove", async ({ id, cycleId, caseId }) => {
      await answerLeaver(caseId, id, "REMOVED", "INC-1");
      await answerReview(cycleId, id, "REMOVE");
      await answerLeaver(caseId, id, "RETAINED", "Shared mailbox");
    }],
    ["an earlier leaver case removed it", async ({ id, personId, caseId }) => {
      await answerLeaver(caseId, id, "REMOVED", "INC-1");
      await press(finishLeaverCase, { caseId });
      await makeAccount({ personId });
      const second = await openCase(personId);
      await answerLeaver(second, id, "REMOVED");
      await answerLeaver(second, id, "NOT_APPLICABLE", "Done in the first case");
    }],
    ["another review still says Remove", async ({ id, cycleId }) => {
      const annual = await openCycle("2026", "ANNUAL");
      await answerReview(cycleId, id, "REMOVE");
      await answerReview(annual, id, "REMOVE");
      await answerReview(annual, id, "KEEP");
    }],
  ])("leaves it removed while %s", async (_why, answers) => {
    const { id: personId } = await makePerson();
    const { id } = await makeAccount({ personId });
    await answers({ id, personId, cycleId: await openCycle(), caseId: await openCase(personId) });
    expect((await account(id)).accountStatus).toBe("REMOVED");
  });

  it("puts it back once nobody says that it is gone any more, whichever answer removed it", async () => {
    const { id: personId } = await makePerson();
    const { id } = await makeAccount({ personId });
    const [cycleId, caseId] = [await openCycle(), await openCase(personId)];
    await answerReview(cycleId, id, "REMOVE");
    await answerLeaver(caseId, id, "REMOVED");
    await answerReview(cycleId, id, "KEEP");
    await answerLeaver(caseId, id, "RETAINED", "Shared mailbox");
    expect((await account(id)).accountStatus).toBe("ACTIVE");
  });

  it("does not count an answer from before the account was put back by hand", async () => {
    const { id: personId } = await makePerson();
    const { id } = await makeAccount({ personId });
    const caseId = await openCase(personId);
    await answerLeaver(caseId, id, "REMOVED", "INC-1");
    await press(finishLeaverCase, { caseId });
    await setStatus(id, "ACTIVE");
    const cycleId = await openCycle();
    await answerReview(cycleId, id, "REMOVE");
    await answerReview(cycleId, id, "KEEP");
    expect((await account(id)).accountStatus).toBe("ACTIVE");
  });
});

describe("a page that was opened before somebody else answered", () => {
  it("does not make a leaver's account live again because a note was typed on it", async () => {
    const { id: personId } = await makePerson();
    const { id } = await makeAccount({ personId });
    const caseId = await openCase(personId);
    const open = await onChecklist(caseId, id);
    expect(open.action).toBe("PENDING");
    await answerLeaver(caseId, id, "REMOVED", "INC-1: the vendor has confirmed it");

    const refused = await press(saveLeaverAction, { ...open, evidenceNote: "Asked the vendor on Monday" });
    expect(refused).toBe(`/leavers/${caseId}?problem=changed&at=${open.actionId}`);
    expect((await account(id)).accountStatus).toBe("REMOVED");
    expect(await prisma.leaverAction.findFirstOrThrow({ where: { caseId } })).toMatchObject({
      action: "REMOVED", evidenceNote: "INC-1: the vendor has confirmed it",
    });
    const html = await casePage(caseId, Promise.resolve({ problem: "changed", at: open.actionId }));
    expect(html).toMatch(/Nothing was saved for user\d+ at Vendor \d+/);
  });

  it("does not make an account live again because Record was pressed in a review", async () => {
    const { id } = await makeAccount();
    const cycleId = await openCycle();
    const open = await inReview(cycleId, id);
    // Nobody has answered yet. Keep is only what the box starts on.
    expect(open.outcome).toBe("KEEP");
    await answerReview(cycleId, id, "REMOVE");

    expect(await press(recordReviewOutcome, open)).toBe(`/reviews/${cycleId}?problem=changed&at=${open.itemId}`);
    expect((await account(id)).accountStatus).toBe("REMOVED");
    expect((await prisma.reviewItem.findFirstOrThrow({ where: { cycleId } })).outcome).toBe("REMOVE");
    const html = await cyclePage(cycleId, Promise.resolve({ problem: "changed", at: open.itemId }));
    expect(html).toMatch(/Nothing was saved for user\d+ at Vendor \d+/);
  });

  it("does not remove an account that has been put back, because a note was typed beside Removed", async () => {
    const { id: personId } = await makePerson();
    const { id } = await makeAccount({ personId });
    const caseId = await openCase(personId);
    await answerLeaver(caseId, id, "REMOVED");
    const open = await onChecklist(caseId, id);
    await setStatus(id, "ACTIVE");
    await press(saveLeaverAction, { ...open, evidenceNote: "INC-1" });
    expect((await account(id)).accountStatus).toBe("ACTIVE");
  });

  it("does not change what is closed", async () => {
    const { id: personId } = await makePerson();
    const { id } = await makeAccount({ personId });
    const [caseId, cycleId] = [await openCase(personId), await openCycle()];
    await answerLeaver(caseId, id, "RETAINED", "Shared mailbox");
    await answerReview(cycleId, id, "KEEP");
    const [line, item] = [await onChecklist(caseId, id), await inReview(cycleId, id)];
    await press(finishLeaverCase, { caseId });
    await press(closeReviewCycle, { cycleId });

    expect(await press(saveLeaverAction, { ...line, action: "PENDING" })).toContain("problem=changed");
    expect(await press(recordReviewOutcome, { ...item, outcome: "REMOVE" })).toContain("problem=closed");
    expect(await prisma.leaverAction.findFirstOrThrow({ where: { caseId } })).toMatchObject({ action: "RETAINED" });
    expect(await prisma.reviewItem.findFirstOrThrow({ where: { cycleId } })).toMatchObject({ outcome: "KEEP" });
    expect((await account(id)).accountStatus).toBe("ACTIVE");
  });

  it("is saved all the same when Save is pressed twice", async () => {
    const { id: personId } = await makePerson();
    const { id } = await makeAccount({ personId });
    const [caseId, cycleId] = [await openCase(personId), await openCycle()];
    const line = await onChecklist(caseId, id);
    for (const _press of [1, 2]) {
      expect(await press(saveLeaverAction, { ...line, action: "REMOVED" })).toBe(`/leavers/${caseId}`);
    }
    await answerLeaver(caseId, id, "PENDING");
    const item = await inReview(cycleId, id);
    for (const _press of [1, 2]) {
      expect(await press(recordReviewOutcome, { ...item, outcome: "REMOVE" })).toBe(`/reviews/${cycleId}`);
    }
  });
});

describe("opening a leaver case", () => {
  it("opens one, even if the button is pressed twice", async () => {
    const { id } = await makePerson();
    await makeAccount({ personId: id });
    const shown = await startForm(id);
    const [first, second] = await Promise.all([press(startLeaverCase, shown), press(startLeaverCase, shown)]);
    expect(second).toBe(first);
    expect(await prisma.leaverAction.count()).toBe(1);
  });

  it("marks them as Left even if they still have one from before", async () => {
    const { id } = await makePerson();
    const { id: accountId } = await makeAccount({ personId: id });
    const shown = await startForm(id);
    const before = await openCase(id);
    const warning = "is not marked as having left";
    expect(await casePage(before)).not.toContain(warning);
    await prisma.person.update({ where: { id }, data: { employeeStatus: "UNKNOWN", leaveDate: null } });
    // Their page only offers to carry on with the case, so it is the case that has to say so.
    expect(await casePage(before)).toContain(warning);

    expect(idIn(await press(startLeaverCase, shown))).toBe(before);
    expect((await prisma.person.findUniqueOrThrow({ where: { id } })).employeeStatus).toBe("LEFT");
    expect((await account(accountId)).flags).toContain("leaver_with_access");
  });

  const [WENT, TYPED] = ["2026-10-31", "2026-11-14"].map((day) => new Date(day));
  it.each([
    ["a staff list has them as Left with no date", { employeeStatus: "LEFT" }, "2026-11-14", TYPED],
    ["they are marked as Left, on another day", { employeeStatus: "LEFT", leaveDate: WENT }, "2026-11-14", TYPED],
    ["they are marked as Left, and the box was emptied", { employeeStatus: "LEFT", leaveDate: WENT }, "", WENT],
    ["they are marked as Left with no date, and nobody gives one", { employeeStatus: "LEFT" }, "", null],
    ["they are not marked as Left yet", { employeeStatus: "ACTIVE" }, "2026-11-14", TYPED],
  ] as const)("keeps the leave date that was typed when %s", async (_name, details, leaveDate, expected) => {
    const { id } = await prisma.person.create({ data: { fullName: "Dale Woods", ...details } });
    await press(startLeaverCase, { ...(await startForm(id)), leaveDate });
    expect(await prisma.person.findUniqueOrThrow({ where: { id } })).toMatchObject({ employeeStatus: "LEFT", leaveDate: expected });
    const dates = (await history(id)).filter((event) => event.field === "leaveDate");
    expect(dates.map((event) => event.newValue)).toEqual(expected === TYPED ? [TYPED.toISOString()] : []);
  });

  it("takes today as the day they went if nobody says, and as a day, so that saving their page changes nothing", async () => {
    const { id } = await makePerson();
    await openCase(id);
    const person = await prisma.person.findUniqueOrThrow({ where: { id } });
    expect(person.leaveDate).toEqual(new Date(new Date().toISOString().slice(0, 10)));
    const before = await prisma.auditEvent.count();
    await press(updatePerson, asShown(renderToStaticMarkup(<PersonForm person={person} editable />)));
    expect(await prisma.auditEvent.count()).toBe(before);
  });

  it("does not open one for a record that has been merged into another since", async () => {
    const [survivor, duplicate] = [await makePerson(), await makePerson("D Woods")];
    await makeAccount({ personId: duplicate.id });
    const shown = await startForm(duplicate.id);
    await press(mergePeople, { survivorId: survivor.id, mergedId: duplicate.id });
    const before = await prisma.auditEvent.count();

    // The page of the duplicate leads on to the one it was merged into, and says that nothing was saved.
    expect(await press(startLeaverCase, { ...shown, leaveDate: "2026-11-14" })).toBe(
      `/people/${duplicate.id}?problem=changed`,
    );
    expect(await prisma.leaverCase.count()).toBe(0);
    expect(await prisma.auditEvent.count()).toBe(before);
    expect(await prisma.person.findUniqueOrThrow({ where: { id: duplicate.id } })).toMatchObject({ employeeStatus: "UNKNOWN", leaveDate: null });
    await expect(StartLeaverPage({ params: Promise.resolve({ id: duplicate.id }) })).rejects.toMatchObject({
      url: `/people/${survivor.id}/leaver`,
    });
  });
});

describe("closing a leaver case", () => {
  it("waits for an account that an import or somebody has linked to them since it was opened", async () => {
    const { id: personId } = await makePerson();
    const first = await makeAccount({ personId });
    const caseId = await openCase(personId);
    await answerLeaver(caseId, first.id, "REMOVED");
    const [late, gone] = [await makeAccount(), await makeAccount({ accountStatus: "REMOVED" })];
    for (const { id } of [late, gone]) await press(linkRecordToPerson, { id, personId });

    expect(await press(finishLeaverCase, { caseId })).toBe(`/leavers/${caseId}?problem=open`);
    const html = await casePage(caseId, Promise.resolve({ problem: "open" }));
    expect(html).toContain("The case was not closed.");
    expect(html).toContain(late.rawUsername);

    await answerLeaver(caseId, late.id, "REMOVED");
    expect(await press(finishLeaverCase, { caseId })).toBe(`/leavers/${caseId}`);
    const { status, closedAt, actions } = await prisma.leaverCase.findUniqueOrThrow({
      where: { id: caseId }, include: { actions: true },
    });
    expect(status).toBe("CLOSED");
    // The one that was gone already is there for the record.
    expect(actions.find((line) => line.accessRecordId === gone.id)?.action).toBe("NOT_APPLICABLE");

    // Closed is closed: pressing it again on an old page does not change when.
    await press(finishLeaverCase, { caseId });
    expect((await prisma.leaverCase.findUniqueOrThrow({ where: { id: caseId } })).closedAt).toEqual(closedAt);
    expect((await history(caseId)).map((e) => e.newValue)).toEqual([
      "leaver case opened for Dale Woods covering 1 account(s)",
      "2 account(s) added to the checklist, linked to them since it was opened",
      "leaver case closed — all accounts actioned",
    ]);
  });

  it.each(["duplicate", "survivor"] as const)("covers both sets of accounts after a merge, when it was the %s's", async (whose) => {
    const [survivor, duplicate] = [await makePerson(), await makePerson("D Woods")];
    const accounts = [await makeAccount({ personId: survivor.id }), await makeAccount({ personId: duplicate.id })];
    const caseId = await openCase({ survivor, duplicate }[whose].id);
    await press(mergePeople, { survivorId: survivor.id, mergedId: duplicate.id });

    const lines = await prisma.leaverAction.findMany({ where: { case: { id: caseId, personId: survivor.id } } });
    expect(lines.map((line) => line.accessRecordId).sort()).toEqual(accounts.map(({ id }) => id).sort());
    const moved = (await history(caseId)).filter((event) => event.field === "personId");
    expect(moved.map((event) => [event.oldValue, event.newValue])).toEqual(
      whose === "duplicate" ? [[duplicate.id, survivor.id]] : [],
    );
  });
});
