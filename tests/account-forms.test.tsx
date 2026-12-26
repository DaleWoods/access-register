import type { AccessRecord, AppRole } from "@prisma/client";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { saveAppSettings, setUserActive } from "@/app/actions/admin";
import { startLeaverCase } from "@/app/actions/leavers";
import { mergePeople, updatePerson } from "@/app/actions/people";
import {
  confirmRecord,
  createRecord,
  linkRecordToPerson,
  markRecordRemoved,
  updateRecord,
} from "@/app/actions/records";
import { archiveInstance, archiveVendor, updateVendor } from "@/app/actions/vendors";
import AdminPage from "@/app/admin/page";
import { GET as leaverExport } from "@/app/api/export/leaver/route";
import StartLeaverPage from "@/app/people/[id]/leaver/page";
import { PersonForm } from "@/app/people/[id]/person-form";
import { RecordForm } from "@/app/register/[id]/record-form";
import VendorPage from "@/app/vendors/[id]/page";
import { VendorForm } from "@/app/vendors/vendor-form";
import { refreshAllFlags } from "@/lib/flags";
import { commitImport } from "@/lib/import/commit";
import { parseTable } from "@/lib/import/parse";
import { stageImport } from "@/lib/import/stage";
import { openLeaverCase } from "@/lib/leaver";
import { getSettings } from "@/lib/settings";
import { STANDARD_MAPPING, TEST_USER, asShown, makeVendor, press, prisma, resetDatabase } from "./helpers";

const inDays = (days: number) => new Date(`${new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10)}T00:00:00Z`);

/**
 * Looking after accounts and people by hand. Only the sign-in cookie is stood
 * in for, so who is allowed to do what is checked as it would be for real.
 */

let role: AppRole = "ADMIN";
vi.mock("@/lib/auth/session", () => ({ getSession: async () => ({ ...TEST_USER, role }) }));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw Object.assign(new Error("redirect"), { url });
  },
  notFound: () => {
    throw new Error("not found");
  },
}));

beforeEach(async () => {
  role = "ADMIN";
  await resetDatabase();
});

const LOGIN = new Date("2026-12-01T14:33:07Z");

async function makeAccount(vendorId: string, details: Partial<AccessRecord> = {}) {
  return prisma.accessRecord.create({
    data: {
      vendorId,
      matchKey: "u:dwoods",
      rawUsername: "dwoods",
      role: "Admin",
      lastLogin: LOGIN,
      lastLoginState: "CAPTURED",
      ...details,
    },
  });
}
const account = (id: string) => prisma.accessRecord.findUniqueOrThrow({ where: { id } });
const history = (entityId: string) =>
  prisma.auditEvent.findMany({ where: { entityId }, orderBy: { changedAt: "asc" } });

const accountForm = (record: AccessRecord) =>
  asShown(renderToStaticMarkup(<RecordForm record={record} instances={[]} editable />));

describe("the account form", () => {
  it.each<[string, Partial<AccessRecord>]>([
    ["every date given", { accountExpiry: LOGIN, accountExpiryState: "CAPTURED" }],
    ["one that has never been used", { lastLogin: null }],
    ["nothing captured", { lastLogin: null, lastLoginState: "BLANK" }],
    ["dates the vendor does not give", { lastLogin: null, lastLoginState: "NOT_EXPOSED" }],
  ])("changes nothing when it is saved as it is, with %s", async (_name, details) => {
    const { id: vendorId } = await makeVendor();
    const { id: personId } = await prisma.person.create({ data: { fullName: "Dale Woods" } });
    const before = await makeAccount(vendorId, { ...details, personId });
    expect(await press(updateRecord, accountForm(before))).toBe(`/register/${before.id}?saved=1`);
    // Down to the time of the login, which the form does not show.
    const stamps = { updatedAt: null, lastConfirmed: null, flags: null, flagsSyncedAt: null };
    expect({ ...(await account(before.id)), ...stamps }).toEqual({ ...before, ...stamps });
    expect(await history(before.id)).toEqual([]);
  });

  it("does not call an account dormant because somebody emptied its last login", async () => {
    const before = await makeAccount((await makeVendor()).id);
    await press(updateRecord, { ...accountForm(before), lastLogin: "" });
    const emptied = await account(before.id);
    expect(emptied).toMatchObject({ lastLogin: null, lastLoginState: "BLANK" });
    expect(emptied.flags).not.toContain("dormant");

    await press(updateRecord, { ...accountForm(emptied), lastLoginState: "NEVER" });
    const never = await account(before.id);
    expect(never).toMatchObject({ lastLogin: null, lastLoginState: "CAPTURED" });
    expect(never.flags).toContain("dormant");
  });

  it("does not keep a date beside a vendor that gives none", async () => {
    const before = await makeAccount((await makeVendor()).id);
    await press(updateRecord, { ...accountForm(before), lastLogin: "2026-12-02", lastLoginState: "NOT_EXPOSED" });
    expect(await account(before.id)).toMatchObject({ lastLogin: null, lastLoginState: "NOT_EXPOSED" });
  });

  it("does not move an account into another vendor's instance", async () => {
    const [mine, theirs] = [await makeVendor(), await makeVendor()];
    const { id: instanceId } = await prisma.vendorInstance.create({ data: { vendorId: theirs.id, name: "UK" } });
    const before = await makeAccount(mine.id);
    await expect(press(updateRecord, { ...accountForm(before), instanceId })).rejects.toThrow("different vendor");
    await expect(press(createRecord, { vendorId: mine.id, rawUsername: "new", instanceId })).rejects.toThrow("different vendor");
    expect(await prisma.accessRecord.findMany({ select: { rawUsername: true, instanceId: true } })).toEqual([
      { rawUsername: "dwoods", instanceId: null },
    ]);
  });

  it("is refused to auditors, and to the owners of other vendors", async () => {
    const [mine, theirs] = [await makeVendor({ ownerUserId: TEST_USER.id }), await makeVendor()];
    const [own, other] = [await makeAccount(mine.id), await makeAccount(theirs.id)];
    const save = (record: AccessRecord) => press(updateRecord, { ...accountForm(record), role: "Changed" });
    role = "AUDITOR";
    await expect(save(own)).rejects.toThrow("read-only");
    role = "VENDOR_OWNER";
    await expect(save(other)).rejects.toThrow("edit access");
    await save(own);
    expect((await account(own.id)).role).toBe("Changed");
    expect((await account(other.id)).role).toBe("Admin");
  });
});

describe("a page that was opened before something changed", () => {
  const CHANGED = "?problem=changed";

  it("does not make a removed account live again because somebody typed a justification", async () => {
    const { id } = await makeAccount((await makeVendor()).id);
    const open = accountForm(await account(id));
    await press(markRecordRemoved, { id });
    const before = await account(id);
    expect(await press(updateRecord, { ...open, justification: "Runs the tills" })).toBe(`/register/${id}${CHANGED}`);
    expect(await account(id)).toMatchObject({ accountStatus: "REMOVED", justification: "", lastConfirmed: before.lastConfirmed });
    // Nor can what is no longer there be confirmed.
    const { seen } = open;
    expect(await press(confirmRecord, { id, seen })).toBe(`/register/${id}${CHANGED}`);
    expect((await account(id)).lastConfirmed).toEqual(before.lastConfirmed);
  });

  it("does not undo an import", async () => {
    const vendor = await makeVendor();
    const { id } = await makeAccount(vendor.id, { lastLogin: new Date("2025-01-05") });
    const open = accountForm(await account(id));
    const staged = await stageImport({
      vendorId: vendor.id, instanceId: null, sourceFilename: "month.csv", mapping: STANDARD_MAPPING, userId: TEST_USER.id,
      text: "username,email,name,role,status,last_login\ndwoods,,Dale Woods,Read only,Active,2026-12-20",
    });
    if (!staged.ok) throw new Error(staged.errors.join());
    await commitImport({ batchId: staged.batchId, user: TEST_USER });
    await press(updateRecord, { ...open, justification: "Runs the tills" });
    expect(await account(id)).toMatchObject({ role: "Read only", lastLogin: new Date("2026-12-20") });
  });

  it("waits for an import that is still being committed, and then does not undo it", async () => {
    const { id } = await makeAccount((await makeVendor()).id);
    const open = accountForm(await account(id));
    let saving: Promise<string | null>;
    await prisma.$transaction(async (tx) => {
      await tx.accessRecord.update({ where: { id }, data: { role: "Read only" } });
      saving = press(updateRecord, { ...open, justification: "Runs the tills" });
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    expect(await saving!).toBe(`/register/${id}${CHANGED}`);
    expect(await account(id)).toMatchObject({ role: "Read only", justification: "" });
  });

  it("is saved all the same when only its flags have changed, or when Save is pressed twice", async () => {
    const { id } = await makeAccount((await makeVendor()).id);
    const open = { ...accountForm(await account(id)), justification: "Runs the tills" };
    await refreshAllFlags();
    for (let press_ = 0; press_ < 2; press_ += 1) {
      expect(await press(updateRecord, open)).toBe(`/register/${id}?saved=1`);
    }
    expect(await history(id)).toMatchObject([{ field: "justification", newValue: "Runs the tills" }]);
  });

  it("does not bring a leaver back as current staff", async () => {
    const { id } = await prisma.person.create({ data: { fullName: "Dale Woods", employeeStatus: "ACTIVE" } });
    const record = await makeAccount((await makeVendor()).id, { personId: id });
    const person = () => prisma.person.findUniqueOrThrow({ where: { id } });
    const open = asShown(renderToStaticMarkup(<PersonForm person={await person()} editable />));
    await openLeaverCase({ personId: id, user: TEST_USER });

    expect(await press(updatePerson, { ...open, department: "Retail" })).toBe(`/people/${id}${CHANGED}`);
    expect(await person()).toMatchObject({ employeeStatus: "LEFT", department: null });
    expect((await account(record.id)).flags).toContain("leaver_with_access");

    const now = asShown(renderToStaticMarkup(<PersonForm person={await person()} editable />));
    expect(await press(updatePerson, { ...now, department: "Retail" })).toBe(`/people/${id}?saved=1`);
    expect(await person()).toMatchObject({ employeeStatus: "LEFT", department: "Retail" });
  });

  it("does not put an old leave date back over the one a staff list has given", async () => {
    const day = (date: string) => new Date(`${date}T00:00:00Z`);
    const { id } = await prisma.person.create({
      data: { fullName: "Dale Woods", employeeStatus: "ACTIVE", leaveDate: day("2027-03-31") },
    });
    const page = async () => asShown(renderToStaticMarkup(await StartLeaverPage({ params: Promise.resolve({ id }) })));
    const open = await page();
    await prisma.person.update({ where: { id }, data: { employeeStatus: "LEFT", leaveDate: day("2026-12-18") } });
    expect(await press(startLeaverCase, open)).toBe(`/people/${id}${CHANGED}`);
    expect(await prisma.person.findUniqueOrThrow({ where: { id } })).toMatchObject({ employeeStatus: "LEFT", leaveDate: day("2026-12-18") });
    expect(await prisma.leaverCase.count()).toBe(0);

    // From a page that is up to date, a day that is typed counts, and pressing twice opens one case.
    const typed = { ...(await page()), leaveDate: "2026-12-20" };
    const started = await press(startLeaverCase, typed);
    expect(started).toMatch(/^\/leavers\/[\w-]+$/);
    expect(await press(startLeaverCase, typed)).toBe(started);
    expect(await prisma.person.findUniqueOrThrow({ where: { id } })).toMatchObject({ leaveDate: day("2026-12-20") });
  });

  it("does not put old settings back", async () => {
    const page = async () => asShown(renderToStaticMarkup(await AdminPage({ searchParams: Promise.resolve({}) })), "dormantMonths");
    const open = await page();
    expect(await press(saveAppSettings, { ...open, dormantMonths: "3" })).toBe("/admin?saved=1");
    expect(await press(saveAppSettings, { ...open, reviewDueSoonDays: "14" })).toBe(`/admin${CHANGED}`);
    expect(await getSettings()).toMatchObject({ dormantMonths: 3, reviewDueSoonDays: 7 });
    const now = { ...(await page()), reviewDueSoonDays: "14" };
    for (let i = 0; i < 2; i++) expect(await press(saveAppSettings, now)).toBe("/admin?saved=1");
    expect(await getSettings()).toMatchObject({ dormantMonths: 3, reviewDueSoonDays: 14 });
  });

  it("does not save onto a record that has been merged into somebody else since", async () => {
    const make = (fullName: string) => prisma.person.create({ data: { fullName } });
    const [survivor, duplicate] = [await make("Dale Woods"), await make("D Woods")];
    const open = asShown(renderToStaticMarkup(<PersonForm person={duplicate} editable />));
    await press(mergePeople, { survivorId: survivor.id, mergedId: duplicate.id });
    // That they have left would be lost, and the address stuck where nobody else could have it.
    const change = { employeeStatus: "LEFT", primaryEmail: "dale.woods@wosg.example" };
    expect(await press(updatePerson, { ...open, ...change })).toBe(`/people/${duplicate.id}${CHANGED}`);
    expect(await prisma.person.findUniqueOrThrow({ where: { id: duplicate.id } })).toMatchObject({
      employeeStatus: "UNKNOWN", primaryEmail: null,
    });
  });

  it("does not switch back which dates a vendor supplies", async () => {
    const { id } = await makeVendor();
    const vendor = () => prisma.vendor.findUniqueOrThrow({ where: { id } });
    const open = asShown(renderToStaticMarkup(<VendorForm vendor={await vendor()} owners={[]} />));
    expect(await press(updateVendor, open)).toBe(`/vendors/${id}?saved=1`);
    await prisma.vendor.update({ where: { id }, data: { exposesLastLogin: false } });
    expect(await press(updateVendor, { ...open, notes: "Ask for Sam" })).toBe(`/vendors/${id}${CHANGED}`);
    expect(await vendor()).toMatchObject({ exposesLastLogin: false, notes: "" });
  });
});

it("archives or switches off once, even with a double click, and can be told to undo it", async () => {
  const { id } = await makeVendor();
  const { id: instanceId } = await prisma.vendorInstance.create({ data: { vendorId: id, name: "UK" } });
  const { id: userId } = await prisma.appUser.create({
    data: { email: "a@wosg.example", fullName: "A", role: "AUDITOR", passwordHash: "x" },
  });
  const form = (about: string) => `value="${about}"/><input type="hidden" name="on"`;
  for (const done of [true, false]) {
    const html =
      renderToStaticMarkup(await VendorPage({ params: Promise.resolve({ id }), searchParams: Promise.resolve({}) })) +
      renderToStaticMarkup(await AdminPage({ searchParams: Promise.resolve({}) }));
    for (const [action, about] of [[archiveVendor, id], [archiveInstance, instanceId], [setUserActive, userId]] as const) {
      // Both halves of it send what the page said when it was pressed.
      for (let i = 0; i < 2; i++) await press(action, asShown(html, form(about)));
    }
    expect([
      (await prisma.vendor.findUniqueOrThrow({ where: { id } })).isArchived,
      (await prisma.vendorInstance.findUniqueOrThrow({ where: { id: instanceId } })).isArchived,
      !(await prisma.appUser.findUniqueOrThrow({ where: { id: userId } })).isActive,
    ]).toEqual([done, done, done]);
  }
});

it("lets a vendor owner save their own vendor's settings, but not its name or who owns it", async () => {
  const { id } = await makeVendor({ name: "Adyen", ownerUserId: TEST_USER.id });
  role = "VENDOR_OWNER";
  const shown = asShown(
    renderToStaticMarkup(await VendorPage({ params: Promise.resolve({ id }), searchParams: Promise.resolve({}) })),
  );
  // Those two are greyed out for them, so the browser leaves them out.
  expect(shown).not.toHaveProperty("name");
  expect(await press(updateVendor, { ...shown, notes: "Ask for Sam", name: "Mine", ownerUserId: "" })).toBe(`/vendors/${id}?saved=1`);
  expect(await press(updateVendor, { ...shown, notes: "Ask for Sam" })).toBe(`/vendors/${id}?saved=1`);
  expect(await prisma.vendor.findUniqueOrThrow({ where: { id } })).toMatchObject({
    name: "Adyen", ownerUserId: TEST_USER.id, notes: "Ask for Sam",
  });
});

it("keeps a login under N/A until the vendor supplies them again, whatever else is saved meanwhile", async () => {
  const vendor = await makeVendor();
  const { id } = await makeAccount(vendor.id);
  const vendorForm = async () =>
    asShown(renderToStaticMarkup(<VendorForm vendor={await prisma.vendor.findUniqueOrThrow({ where: { id: vendor.id } })} owners={[]} />));
  const { exposesLastLogin, ...without } = await vendorForm();
  await press(updateVendor, without);

  const shown = accountForm(await account(id));
  expect(shown).toMatchObject({ lastLogin: "", lastLoginState: "NOT_EXPOSED" });
  await press(updateRecord, { ...shown, justification: "Runs the tills" });
  expect((await account(id)).flags).toContain("unverifiable");
  await press(updateVendor, { ...(await vendorForm()), exposesLastLogin });
  expect(await account(id)).toMatchObject({ lastLogin: LOGIN, lastLoginState: "CAPTURED", justification: "Runs the tills" });
});

it("counts a confirmation after the last review, as well as the review", async () => {
  const { id: vendorId } = await makeVendor({ reviewFrequencyMonths: 3 });
  const long = new Date("2026-03-01");
  const { id } = await makeAccount(vendorId, { lastConfirmed: long, lastReviewedAt: long });
  await refreshAllFlags();
  expect((await account(id)).flags).toContain("review_overdue");
  await press(confirmRecord, { id, seen: accountForm(await account(id)).seen });
  expect((await account(id)).flags).not.toContain("review_overdue");
});

describe("merging a duplicate", () => {
  const make = (fullName: string, details: object = {}) => prisma.person.create({ data: { fullName, ...details } });

  it("keeps a leaver on the list of leavers, with their leaver case", async () => {
    const left = await make("Dale Woods", { employeeStatus: "LEFT", leaveDate: new Date("2026-11-30"), hrReference: "W1234" });
    const survivor = await make("Dale A Woods");
    const { id } = await makeAccount((await makeVendor()).id, { personId: left.id });
    const leaver = (await openLeaverCase({ personId: left.id, user: TEST_USER }))!;
    expect(await press(mergePeople, { survivorId: survivor.id, mergedId: left.id })).toBe(`/people/${survivor.id}`);

    expect(await account(id)).toMatchObject({ personId: survivor.id, flags: expect.arrayContaining(["leaver_with_access"]) });
    expect(await prisma.person.findUniqueOrThrow({ where: { id: survivor.id } })).toMatchObject({
      employeeStatus: "LEFT", leaveDate: new Date("2026-11-30"), hrReference: "W1234",
    });
    expect((await prisma.leaverCase.findUniqueOrThrow({ where: { id: leaver.id } })).personId).toBe(survivor.id);
    expect(await history(survivor.id)).toContainEqual(expect.objectContaining({ field: "employeeStatus", oldValue: "UNKNOWN", newValue: "LEFT" }));
  });

  const [WENT, GOES] = [inDays(-30), inDays(30)];
  const [ACTIVE, LEFT] = [{ employeeStatus: "ACTIVE" }, { employeeStatus: "LEFT" }];
  it.each([
    ["marked as Left", ACTIVE, LEFT],
    ["whose leave date has passed", ACTIVE, { ...ACTIVE, leaveDate: WENT }],
    ["whose leave date has passed, into one with a date to come", { ...ACTIVE, leaveDate: GOES }, { leaveDate: WENT }],
  ])("asks which is right when one still works here and the other is somebody %s", async (_name, first, second) => {
    const [here, left] = [await make("Dale A Woods", first), await make("Dale Woods", second)];
    const { id } = await makeAccount((await makeVendor()).id, { personId: left.id });
    for (const [survivorId, mergedId] of [[here.id, left.id], [left.id, here.id]]) {
      expect(await press(mergePeople, { survivorId, mergedId })).toBe(`/people/${survivorId}?merge=disagree&with=${mergedId}`);
    }
    expect((await account(id)).personId).toBe(left.id);
    expect((await prisma.person.findUniqueOrThrow({ where: { id: left.id } })).mergedIntoId).toBeNull();
  });

  it.each([
    ["one by their status and one by their leave date", LEFT, { ...ACTIVE, leaveDate: WENT }, WENT],
    ["and the record that is kept only knew that they would", { leaveDate: GOES }, { ...LEFT, leaveDate: WENT }, WENT],
    ["and the record that is kept knew nothing", {}, { ...ACTIVE, leaveDate: WENT }, WENT],
    ["on the day the record that is kept says", { ...LEFT, leaveDate: WENT }, { ...LEFT, leaveDate: inDays(-60) }, WENT],
  ])("keeps somebody who has left as Left: %s", async (_name, first, second, leaveDate) => {
    const [survivor, merged] = [await make("Dale Woods", first), await make("D Woods", second)];
    const { id } = await makeAccount((await makeVendor()).id, { personId: merged.id });
    expect(await press(mergePeople, { survivorId: survivor.id, mergedId: merged.id })).toBe(`/people/${survivor.id}`);
    expect(await prisma.person.findUniqueOrThrow({ where: { id: survivor.id } })).toMatchObject({ employeeStatus: "LEFT", leaveDate });
    expect((await account(id)).flags).toContain("leaver_with_access");
  });

  it("asks which is right when they have different employee numbers", async () => {
    const survivor = await make("Dale Woods", { hrReference: "00123" });
    const [same, other] = [await make("Dale A Woods", { hrReference: "123" }), await make("Dale B Woods", { hrReference: "124" })];
    // Excel drops the zeros at the front.
    expect(await press(mergePeople, { survivorId: survivor.id, mergedId: same.id })).toBe(`/people/${survivor.id}`);
    expect(await press(mergePeople, { survivorId: survivor.id, mergedId: other.id })).toBe(
      `/people/${survivor.id}?merge=disagree&with=${other.id}`,
    );
  });

  const [OCTOBER, NOVEMBER, DECEMBER] = ["2026-10-01", "2026-11-01", "2026-12-01"].map((day) => new Date(day));
  it.each([
    ["missing under one address, but the same list had the other", { missing: DECEMBER }, { seen: DECEMBER }, null],
    ["missing since they were last seen under the other", { missing: DECEMBER }, { seen: NOVEMBER }, DECEMBER],
    ["missing under both", { missing: DECEMBER }, { missing: OCTOBER }, OCTOBER],
    ["missing, but one record says they have left", { employeeStatus: "LEFT" }, { missing: NOVEMBER, seen: OCTOBER }, null],
    ["missing, but the one that is kept says they are a contractor", { personType: "CONTRACTOR" }, { missing: NOVEMBER }, null],
  ])("knows whether they are on the staff list: %s", async (_name, first, second, expected) => {
    const details = ({ missing, seen, ...rest }: { missing?: Date; seen?: Date; [field: string]: unknown }) => ({
      ...rest, missingFromStaffListSince: missing, lastSeenOnStaffList: seen,
    });
    const [survivor, merged] = [await make("Dale Woods", details(first)), await make("Dale A Woods", details(second))];
    const { id } = await makeAccount((await makeVendor()).id, { personId: merged.id });
    await press(mergePeople, { survivorId: survivor.id, mergedId: merged.id });
    expect((await prisma.person.findUniqueOrThrow({ where: { id: survivor.id } })).missingFromStaffListSince).toEqual(expected);
    expect((await account(id)).flags.includes("not_on_staff_list")).toBe(expected !== null);
  });
});

describe("somebody who has left and come back", () => {
  const person = (id: string) => prisma.person.findUniqueOrThrow({ where: { id } });
  const form = async (id: string) => asShown(renderToStaticMarkup(<PersonForm person={await person(id)} editable />));
  const WENT = inDays(-30);

  it("is not kept as Left by the day they went", async () => {
    const { id } = await prisma.person.create({ data: { fullName: "Dale Woods", employeeStatus: "LEFT", leaveDate: WENT } });
    const record = await makeAccount((await makeVendor()).id, { personId: id });
    await refreshAllFlags();
    const back = { ...(await form(id)), employeeStatus: "ACTIVE" };
    // Twice, because somebody who presses Save twice has not done anything wrong.
    for (let i = 0; i < 2; i++) expect(await press(updatePerson, back)).toBe(`/people/${id}?saved=1`);

    expect(await person(id)).toMatchObject({ employeeStatus: "ACTIVE", leaveDate: null });
    expect((await account(record.id)).flags).not.toContain("leaver_with_access");
    expect((await history(id)).map((event) => [event.field, event.oldValue, event.newValue])).toEqual([
      ["employeeStatus", "LEFT", "ACTIVE"],
      ["leaveDate", WENT.toISOString(), null],
    ]);
  });

  it("keeps a leave date that is still to come, or that was typed just now", async () => {
    const day = (date: Date) => date.toISOString().slice(0, 10);
    for (const [held, typed] of [[inDays(30), undefined], [WENT, inDays(-2)], [WENT, inDays(60)], [WENT, inDays(0)]]) {
      const { id } = await prisma.person.create({ data: { fullName: "Dale Woods", employeeStatus: "LEFT", leaveDate: held } });
      await press(updatePerson, { ...(await form(id)), employeeStatus: "ACTIVE", ...(typed ? { leaveDate: day(typed) } : {}) });
      expect(await person(id)).toMatchObject({ employeeStatus: "ACTIVE", leaveDate: typed ?? held });
    }
  });

  it("is not Left again tomorrow because a case was opened by mistake today", async () => {
    const { id } = await prisma.person.create({ data: { fullName: "Dale Woods", employeeStatus: "ACTIVE" } });
    await openLeaverCase({ personId: id, user: TEST_USER });
    expect(await person(id)).toMatchObject({ employeeStatus: "LEFT", leaveDate: inDays(0) });
    const back = { ...(await form(id)), employeeStatus: "ACTIVE" };
    for (let i = 0; i < 2; i++) expect(await press(updatePerson, back)).toBe(`/people/${id}?saved=1`);
    expect(await person(id)).toMatchObject({ employeeStatus: "ACTIVE", leaveDate: null });

    // Somebody whose last day is today is still here, and is meant to be Left tomorrow.
    await prisma.person.update({ where: { id }, data: { leaveDate: inDays(0) } });
    await press(updatePerson, { ...(await form(id)), department: "Retail" });
    expect(await person(id)).toMatchObject({ employeeStatus: "ACTIVE", leaveDate: inDays(0), department: "Retail" });
  });

  it("is still Left if only something else about them was changed", async () => {
    const people = [{ employeeStatus: "LEFT" as const }, { employeeStatus: "ACTIVE" as const }];
    for (const status of people) {
      const { id } = await prisma.person.create({ data: { fullName: "Dale Woods", leaveDate: WENT, ...status } });
      await press(updatePerson, { ...(await form(id)), department: "Retail" });
      expect(await person(id)).toMatchObject({ ...status, leaveDate: WENT, department: "Retail" });
    }
  });
});

it("stops flagging somebody as not on the staff list once their record says why", async () => {
  const SEEN = new Date("2026-10-01");
  const { id: vendorId } = await makeVendor();
  for (const [change, missing, seen] of [
    [{ department: "Retail" }, true, SEEN],
    [{ employeeStatus: "LEFT" }, false, SEEN],
    [{ personType: "CONTRACTOR" }, false, null],
  ] as const) {
    const { id } = await prisma.person.create({
      data: { fullName: "Dale Woods", missingFromStaffListSince: new Date("2026-11-01"), lastSeenOnStaffList: SEEN },
    });
    const { id: accountId } = await makeAccount(vendorId, { personId: id, matchKey: `u:${id}` });
    await refreshAllFlags();
    expect((await account(accountId)).flags).toContain("not_on_staff_list");

    const form = asShown(renderToStaticMarkup(<PersonForm person={await prisma.person.findUniqueOrThrow({ where: { id } })} editable />));
    expect(await press(updatePerson, { ...form, ...change })).toBe(`/people/${id}?saved=1`);
    const now = await prisma.person.findUniqueOrThrow({ where: { id } });
    expect([now.missingFromStaffListSince !== null, now.lastSeenOnStaffList]).toEqual([missing, seen]);
    expect((await account(accountId)).flags.includes("not_on_staff_list")).toBe(missing);
    expect((await history(id)).some((event) => event.field === "missingFromStaffListSince")).toBe(!missing);
  }
});

describe("whose account it is", () => {
  const DALE = "username,email,name,role,status,last_login\ndwoods,dale.woods@wosg.example,Dale Woods,Admin,Active,2026-12-01";
  async function load(vendorId: string) {
    const staged = await stageImport({
      vendorId, instanceId: null, sourceFilename: "month.csv", text: DALE, mapping: STANDARD_MAPPING, choices: {}, userId: TEST_USER.id,
    });
    if (!staged.ok) throw new Error(staged.errors.join());
    return { staged, commit: () => commitImport({ batchId: staged.batchId, user: TEST_USER }) };
  }
  const dale = () => prisma.person.create({ data: { fullName: "Dale Woods", primaryEmail: "dale.woods@wosg.example" } });

  it("can be taken off somebody, and the next import does not put it back", async () => {
    const vendor = await makeVendor();
    const person = await dale();
    await (await load(vendor.id)).commit();
    const { id } = await prisma.accessRecord.findFirstOrThrow({ where: { personId: person.id } });

    await press(linkRecordToPerson, { id, mode: "unlink" });
    expect((await account(id)).flags).toContain("unmatched");
    expect(await (await load(vendor.id)).commit()).toMatchObject({ linked: 0, unchanged: 1 });
    expect((await account(id)).personId).toBeNull();
    expect((await history(id)).filter((e) => e.field === "personId")).toMatchObject([{ oldValue: person.id, newValue: null }]);
  });

  it("is not changed by pressing Link with nobody chosen", async () => {
    const person = await dale();
    const { id } = await makeAccount((await makeVendor()).id, { personId: person.id });
    await expect(press(linkRecordToPerson, { id, personId: "" })).rejects.toThrow("Choose a person");
    expect((await account(id)).personId).toBe(person.id);
  });

  it("follows somebody who is merged while an import is giving them accounts", async () => {
    const vendor = await makeVendor();
    const [merged, survivor] = [await dale(), await prisma.person.create({ data: { fullName: "Dale A. Woods" } })];
    const { commit } = await load(vendor.id);

    // Stands in for the import, which holds the person in the same way until it has finished.
    let merging: Promise<string | null>;
    let id = "";
    await prisma.$transaction(async (tx) => {
      await tx.person.updateMany({ where: { id: merged.id }, data: { mergedIntoId: null } });
      merging = press(mergePeople, { survivorId: survivor.id, mergedId: merged.id });
      await new Promise((resolve) => setTimeout(resolve, 200));
      ({ id } = await tx.accessRecord.create({
        data: { vendorId: vendor.id, matchKey: "u:late", rawUsername: "late", personId: merged.id },
      }));
      await tx.person.update({ where: { id: merged.id }, data: { alternateEmails: ["dw@wosg.example"] } });
    });
    expect(await merging!).toBe(`/people/${survivor.id}`);

    expect((await account(id)).personId).toBe(survivor.id);
    const kept = await prisma.person.findUniqueOrThrow({ where: { id: survivor.id } });
    expect(kept.alternateEmails.sort()).toEqual(["dale.woods@wosg.example", "dw@wosg.example"]);
    await expect(commit()).rejects.toThrow();
    // Pressing it again cannot take the survivor's accounts anywhere.
    await expect(press(mergePeople, { survivorId: merged.id, mergedId: survivor.id })).rejects.toThrow("already been merged");
  });
});

it("writes a leaver report that Excel cannot be made to run, or to misread", async () => {
  const vendor = await makeVendor({ name: "Adyen" });
  const person = await prisma.person.create({
    data: { fullName: '=HYPERLINK("http://x.example","Dale")', department: "Retail,\nUK", lineManager: "+44 Bo" },
  });
  await makeAccount(vendor.id, { personId: person.id, role: "@admin" });
  const { id } = (await openLeaverCase({ personId: person.id, user: TEST_USER }))!;

  const response = await leaverExport(
    new Request(`http://localhost/api/export/leaver?caseId=${id}`) as Parameters<typeof leaverExport>[0],
  );
  const text = await response.text();
  expect(text.split("\r\n").slice(0, 4)).toEqual([
    'Leaver report,"\'=HYPERLINK(""http://x.example"",""Dale"")"',
    "Email,",
    'Department,"Retail,\nUK"',
    "Line manager,'+44 Bo",
  ]);
  // The blank line under the title block is still where the list begins.
  const [, list] = text.split("\r\n\r\n");
  expect(parseTable(list).rows).toMatchObject([{ Vendor: "Adyen", Username: "dwoods", Role: "'@admin" }]);
});
