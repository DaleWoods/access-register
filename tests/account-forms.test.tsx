import type { AccessRecord, AppRole } from "@prisma/client";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mergePeople, updatePerson } from "@/app/actions/people";
import {
  confirmRecord,
  createRecord,
  linkRecordToPerson,
  markRecordRemoved,
  updateRecord,
} from "@/app/actions/records";
import { updateVendor } from "@/app/actions/vendors";
import { GET as leaverExport } from "@/app/api/export/leaver/route";
import { PersonForm } from "@/app/people/[id]/person-form";
import { RecordForm } from "@/app/register/[id]/record-form";
import VendorPage from "@/app/vendors/[id]/page";
import { VendorForm } from "@/app/vendors/vendor-form";
import { refreshAllFlags } from "@/lib/flags";
import { commitImport } from "@/lib/import/commit";
import { parseTable } from "@/lib/import/parse";
import { stageImport } from "@/lib/import/stage";
import { openLeaverCase } from "@/lib/leaver";
import { STANDARD_MAPPING, TEST_USER, asShown, makeVendor, press, prisma, resetDatabase } from "./helpers";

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
    const leaver = await openLeaverCase({ personId: left.id, user: TEST_USER });
    expect(await press(mergePeople, { survivorId: survivor.id, mergedId: left.id })).toBe(`/people/${survivor.id}`);

    expect(await account(id)).toMatchObject({ personId: survivor.id, flags: expect.arrayContaining(["leaver_with_access"]) });
    expect(await prisma.person.findUniqueOrThrow({ where: { id: survivor.id } })).toMatchObject({
      employeeStatus: "LEFT", leaveDate: new Date("2026-11-30"), hrReference: "W1234",
    });
    expect((await prisma.leaverCase.findUniqueOrThrow({ where: { id: leaver.id } })).personId).toBe(survivor.id);
    expect(await history(survivor.id)).toContainEqual(expect.objectContaining({ field: "employeeStatus", oldValue: "UNKNOWN", newValue: "LEFT" }));
  });

  it("asks which is right when one has left and the other has not", async () => {
    const [left, here] = [await make("Dale Woods", { employeeStatus: "LEFT" }), await make("Dale A Woods", { employeeStatus: "ACTIVE" })];
    const { id } = await makeAccount((await makeVendor()).id, { personId: left.id });
    expect(await press(mergePeople, { survivorId: here.id, mergedId: left.id })).toBe(
      `/people/${here.id}?merge=disagree&with=${left.id}`,
    );
    expect((await account(id)).personId).toBe(left.id);
    expect((await prisma.person.findUniqueOrThrow({ where: { id: left.id } })).mergedIntoId).toBeNull();
  });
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
  const { id } = await openLeaverCase({ personId: person.id, user: TEST_USER });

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
