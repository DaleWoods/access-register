import { readdirSync, readFileSync } from "node:fs";
import type { AppRole } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as admin from "@/app/actions/admin";
import * as imports from "@/app/actions/imports";
import * as leavers from "@/app/actions/leavers";
import * as people from "@/app/actions/people";
import * as records from "@/app/actions/records";
import * as reviews from "@/app/actions/reviews";
import * as staff from "@/app/actions/staff";
import * as vendors from "@/app/actions/vendors";
import { GET as registerExport } from "@/app/api/export/register/route";
import {
  ACCOUNT_FIELDS,
  ANSWER_FIELDS,
  fingerprint,
  LEAVER_FIELDS,
  PERSON_FIELDS,
  shownAnswer,
  VENDOR_FIELDS,
} from "@/lib/edits";
import { stageImport } from "@/lib/import/stage";
import { openLeaverCase } from "@/lib/leaver";
import { REVIEW_FIELDS, shownInReview } from "@/lib/review-challenges";
import { getSettings, SETTINGS_FIELDS } from "@/lib/settings";
import { loadStaffList, planStaffList } from "@/lib/staff/check";
import { toDay } from "@/lib/staff/read";
import { CSV_V1, STANDARD_MAPPING, TEST_USER, makeVendor, press, prisma, resetDatabase } from "./helpers";

/**
 * Who can change what. A page does not show a button to somebody who may not use
 * it, but anybody can send what the button sends, so here each one is sent for real.
 */

let role: AppRole = "ADMIN";
vi.mock("@/lib/auth/session", () => ({
  getSession: async () => ({ ...TEST_USER, role }),
  hashPassword: async () => "hashed",
}));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw Object.assign(new Error("redirect"), { url });
  },
}));

type Estate = Awaited<ReturnType<typeof estate>>;
type Try = {
  action: (form: FormData) => Promise<unknown>;
  fields: (at: Estate) => Record<string, string>;
  /** Who may use it: any writer, only admins, or only whoever looks after the vendor. */
  who: "writer" | "admin" | "vendor";
};

const PASSWORD = "correct horse battery";
const STAFF_LIST = {
  text: "Work Email,Leaver\nlou@wosg.example,Yes",
  mapping: { "Work Email": "email", Leaver: "status" },
  listDate: toDay(new Date()),
};
const ACTIONS: Record<string, Try> = {
  createAppUser: { action: admin.createAppUser, who: "admin", fields: () => ({ email: "new@wosg.example", fullName: "New", role: "ADMIN", password: PASSWORD }) },
  setUserRole: { action: admin.setUserRole, who: "admin", fields: ({ user }) => ({ userId: user, role: "ADMIN" }) },
  setUserActive: { action: admin.setUserActive, who: "admin", fields: ({ user }) => ({ userId: user }) },
  resetUserPassword: { action: admin.resetUserPassword, who: "admin", fields: ({ user }) => ({ userId: user, password: PASSWORD }) },
  unlockAccount: { action: admin.unlockAccount, who: "admin", fields: ({ user }) => ({ userId: user }) },
  saveAppSettings: { action: admin.saveAppSettings, who: "admin", fields: ({ seen }) => ({ seen: seen.settings, dormantMonths: "3" }) },
  runDailyJobNow: { action: () => admin.runDailyJobNow(), who: "admin", fields: () => ({}) },

  inspectUpload: { action: (form) => imports.inspectUpload({}, form), who: "vendor", fields: ({ vendorId }) => ({ vendorId, pasted: CSV_V1 }) },
  stageUpload: { action: (form) => imports.stageUpload({}, form), who: "vendor", fields: ({ vendorId }) => ({ vendorId, text: CSV_V1, mapping: JSON.stringify(STANDARD_MAPPING) }) },
  updateStagedRow: { action: imports.updateStagedRow, who: "vendor", fields: ({ row }) => ({ rowId: row, action: "skip", on: "1" }) },
  bulkStagedDecision: { action: imports.bulkStagedDecision, who: "vendor", fields: ({ batchId }) => ({ batchId, action: "confirmAllRemovals" }) },
  removeMissing: { action: imports.removeMissing, who: "vendor", fields: ({ missing }) => ({ candidateId: missing, on: "1" }) },
  commitStagedBatch: { action: imports.commitStagedBatch, who: "vendor", fields: ({ batchId }) => ({ batchId }) },
  discardStagedBatch: { action: imports.discardStagedBatch, who: "vendor", fields: ({ batchId }) => ({ batchId }) },

  startLeaverCase: { action: leavers.startLeaverCase, who: "writer", fields: ({ staff, seen }) => ({ personId: staff, seen: seen.leaver }) },
  saveLeaverAction: { action: leavers.saveLeaverAction, who: "writer", fields: ({ leaverAction, seen }) => ({ actionId: leaverAction, seen: seen.line, action: "REMOVED" }) },
  finishLeaverCase: { action: leavers.finishLeaverCase, who: "writer", fields: ({ finished }) => ({ caseId: finished }) },

  createPerson: { action: people.createPerson, who: "writer", fields: () => ({ fullName: "Somebody New" }) },
  updatePerson: { action: people.updatePerson, who: "writer", fields: ({ staff, seen }) => ({ id: staff, seen: seen.person, fullName: "Priya Shah", department: "Retail" }) },
  mergePeople: { action: people.mergePeople, who: "writer", fields: ({ leaver, copy }) => ({ survivorId: leaver, mergedId: copy }) },

  createRecord: { action: records.createRecord, who: "vendor", fields: ({ vendorId }) => ({ vendorId, rawUsername: "new" }) },
  updateRecord: { action: records.updateRecord, who: "vendor", fields: ({ id, seen }) => ({ id, seen: seen.account, rawUsername: "zz", role: "Admin" }) },
  confirmRecord: { action: records.confirmRecord, who: "vendor", fields: ({ id, seen }) => ({ id, seen: seen.account }) },
  linkRecordToPerson: { action: records.linkRecordToPerson, who: "vendor", fields: ({ id, staff }) => ({ id, personId: staff }) },
  markRecordRemoved: { action: records.markRecordRemoved, who: "vendor", fields: ({ id }) => ({ id }) },
  bulkConfirmRecords: { action: records.bulkConfirmRecords, who: "vendor", fields: ({ id }) => ({ id }) },
  bulkRemoveRecords: { action: records.bulkRemoveRecords, who: "vendor", fields: ({ id }) => ({ id }) },
  refreshFlags: { action: () => records.refreshFlags(), who: "writer", fields: () => ({}) },

  openReviewCycle: { action: reviews.openReviewCycle, who: "admin", fields: () => ({ name: "Q1", dueAt: "2027-03-31" }) },
  recordReviewOutcome: { action: reviews.recordReviewOutcome, who: "vendor", fields: ({ item, seen }) => ({ itemId: item, seen: seen.item, outcome: "REMOVE" }) },
  closeReviewCycle: { action: reviews.closeReviewCycle, who: "admin", fields: ({ cycle }) => ({ cycleId: cycle, force: "1" }) },

  inspectStaffList: { action: (form) => staff.inspectStaffList({}, form), who: "admin", fields: () => ({ pasted: STAFF_LIST.text }) },
  compareStaffList: { action: (form) => staff.compareStaffList({}, form), who: "admin", fields: () => ({ ...STAFF_LIST, mapping: JSON.stringify(STAFF_LIST.mapping) }) },
  answerStaffList: { action: staff.answerStaffList, who: "admin", fields: ({ check }) => ({ ...check, decision: "CONTRACTOR" }) },
  applyStaffListCheck: { action: staff.applyStaffListCheck, who: "admin", fields: ({ check }) => check },
  discardStaffListCheck: { action: staff.discardStaffListCheck, who: "admin", fields: ({ check }) => check },

  createVendor: { action: vendors.createVendor, who: "admin", fields: () => ({ name: "New vendor" }) },
  updateVendor: { action: vendors.updateVendor, who: "vendor", fields: ({ vendorId, seen }) => ({ id: vendorId, seen: seen.vendor, name: "Theirs", notes: "changed" }) },
  createInstance: { action: vendors.createInstance, who: "vendor", fields: ({ vendorId }) => ({ vendorId, name: "EU" }) },
  archiveInstance: { action: vendors.archiveInstance, who: "vendor", fields: ({ instance }) => ({ instanceId: instance, on: "1" }) },
  archiveVendor: { action: vendors.archiveVendor, who: "admin", fields: ({ vendorId }) => ({ id: vendorId, on: "1" }) },
  deleteColumnMapping: { action: vendors.deleteColumnMapping, who: "vendor", fields: ({ mapping }) => ({ mappingId: mapping }) },
};

/** Signing in and out, and saved views, which are everybody's own. */
const FOR_ANYBODY = ["signIn", "signOut", "saveView", "deleteView"];
/** These only read a file and say what is in it. */
const CHANGES_NOTHING = ["inspectUpload", "inspectStaffList"];

/** One of everything there is to change, at a vendor the signed-in user does not look after. */
async function estate() {
  const { id: vendorId } = await makeVendor({ name: "Theirs" });
  await makeVendor({ name: "Mine", ownerUserId: TEST_USER.id });
  const person = async (fullName: string) => (await prisma.person.create({ data: { fullName } })).id;
  const [leaver, copy, staff] = [await person("Dale Woods"), await person("Dale A Woods"), await person("Priya Shah")];
  const { id } = await prisma.accessRecord.create({
    data: { vendorId, matchKey: "u:zz", rawUsername: "zz", personId: leaver },
  });

  const { id: cycle } = await prisma.reviewCycle.create({
    data: { name: "Q4", type: "QUARTERLY", dueAt: new Date("2026-12-31"), openedById: TEST_USER.id },
  });
  const item = await prisma.reviewItem.create({ data: { cycleId: cycle, accessRecordId: id } });
  const open = (await openLeaverCase({ personId: leaver, user: TEST_USER }))!;
  const finished = (await openLeaverCase({ personId: copy, user: TEST_USER }))!;
  const staged = await stageImport({
    vendorId, instanceId: null, sourceFilename: "f.csv", text: CSV_V1, mapping: STANDARD_MAPPING, userId: TEST_USER.id,
  });
  if (!staged.ok) throw new Error(staged.errors.join());
  await prisma.person.create({ data: { fullName: "Lou Reed", primaryEmail: "lou@wosg.example" } });
  const list = await loadStaffList({
    ...STAFF_LIST, sourceFilename: "staff.csv", choices: {}, onlyCurrentStaff: false, userId: TEST_USER.id,
  });
  if (!list.ok) throw new Error(list.errors.join());
  const check = await planStaffList(await prisma.staffListCheck.findUniqueOrThrow({ where: { id: list.checkId } }));
  const account = await prisma.accessRecord.update({
    where: { id }, data: { flags: ["not worked out yet"] }, include: { person: true },
  });
  const details = await prisma.person.findUniqueOrThrow({ where: { id: staff } });

  return {
    vendorId, leaver, copy, staff, cycle, id,
    // What each form was drawn from. Without it a save is refused whoever sends it.
    seen: {
      account: fingerprint(account, ACCOUNT_FIELDS),
      person: fingerprint(details, PERSON_FIELDS),
      leaver: fingerprint(details, LEAVER_FIELDS),
      settings: fingerprint(await getSettings(), SETTINGS_FIELDS),
      line: fingerprint(shownAnswer("PENDING", "", account), ANSWER_FIELDS),
      item: fingerprint(shownInReview({ ...item, accessRecord: account }, { status: "OPEN" }), REVIEW_FIELDS),
      vendor: fingerprint(await prisma.vendor.findUniqueOrThrow({ where: { id: vendorId } }), VENDOR_FIELDS),
    },
    item: item.id,
    leaverAction: (await prisma.leaverAction.findFirstOrThrow({ where: { caseId: open.id } })).id,
    finished: finished.id,
    batchId: staged.batchId,
    check: { checkId: list.checkId, chosen: check.people[0].id, key: check.key },
    row: (await prisma.stagedRow.findFirstOrThrow()).id,
    missing: (await prisma.disappearedCandidate.findFirstOrThrow()).id,
    instance: (await prisma.vendorInstance.create({ data: { vendorId, name: "UK" } })).id,
    mapping: (await prisma.columnMapping.create({ data: { vendorId, name: "m", mapping: {} } })).id,
    user: (
      await prisma.appUser.create({
        data: { email: "a@wosg.example", fullName: "A", role: "AUDITOR", passwordHash: "x", failedLoginAttempts: 5 },
      })
    ).id,
  };
}

/** A checksum of every table, so that nothing can change without being noticed. */
async function everything() {
  const tables = await prisma.$queryRaw<{ name: string }[]>`
    SELECT tablename AS name FROM pg_tables
    WHERE schemaname = current_schema() AND tablename <> '_prisma_migrations' ORDER BY 1`;
  const sums = await Promise.all(
    tables.map(async ({ name }) => {
      const [{ sum }] = await prisma.$queryRawUnsafe<{ sum: string }[]>(
        `SELECT md5(coalesce(string_agg(r::text, '|' ORDER BY r::text), '')) AS sum FROM "${name}" r`,
      );
      return [name, sum];
    }),
  );
  return Object.fromEntries(sums) as Record<string, string>;
}

beforeEach(async () => {
  role = "ADMIN";
  await resetDatabase();
});

describe.each(Object.entries(ACTIONS))("%s", (name, { action, fields, who }) => {
  it("changes nothing for somebody who may not use it", async () => {
    const at = await estate();
    const before = await everything();

    role = "AUDITOR";
    await expect(press(action, fields(at))).rejects.toMatchObject({ name: "ForbiddenError" });
    if (who !== "writer") {
      role = "VENDOR_OWNER";
      // Some of these say no, and some only leave out what is not theirs.
      await press(action, fields(at)).catch(() => null);
    }
    expect(await everything()).toEqual(before);

    // It is only worth knowing that nothing changed if something could have.
    role = "ADMIN";
    expect(await press(action, fields(at)) ?? "").not.toContain("problem=");
    if (!CHANGES_NOTHING.includes(name)) expect(await everything()).not.toEqual(before);
  });
});

it("tries every action there is", () => {
  const folder = "src/app/actions";
  const all = readdirSync(folder).flatMap((file) =>
    [...readFileSync(`${folder}/${file}`, "utf8").matchAll(/^export async function (\w+)/gm)].map(([, name]) => name),
  );
  expect(all.filter((name) => !(name in ACTIONS) && !FOR_ANYBODY.includes(name))).toEqual([]);
});

it("only gives a vendor owner their own accounts in an export, and an auditor all of them", async () => {
  const { id, vendorId } = await estate();
  const exported = async () => {
    const response = await registerExport(new Request(`http://localhost/x?id=${id}&vendorId=${vendorId}`) as never);
    return (await response.text()).trim().split("\r\n").length - 1;
  };
  role = "VENDOR_OWNER";
  expect(await exported()).toBe(0);
  role = "AUDITOR";
  expect(await exported()).toBe(1);
});
