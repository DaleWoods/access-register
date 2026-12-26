import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  bulkStagedDecision,
  commitStagedBatch,
  inspectUpload,
  stageUpload,
  toggleMissing,
  updateStagedRow,
} from "@/app/actions/imports";
import { commitImport } from "@/lib/import/commit";
import { stageImport } from "@/lib/import/stage";
import { STANDARD_MAPPING, TEST_USER, makeVendor, press, prisma, resetDatabase } from "./helpers";

/**
 * The buttons on the import screens, run for real. Only signing in and moving
 * between pages are stood in for.
 */

vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw Object.assign(new Error("redirect"), { url });
  },
}));
vi.mock("@/lib/auth/guards", () => ({ requireVendorEdit: async () => TEST_USER }));

const HEAD = "username,email,name,role,status,last_login";
const file = (...rows: string[]) => `${[HEAD, ...rows].join("\n")}\n`;

async function stage(vendorId: string, ...rows: string[]) {
  const staged = await stageImport({
    vendorId,
    instanceId: null,
    sourceFilename: "export.csv",
    text: file(...rows),
    mapping: STANDARD_MAPPING,
    userId: TEST_USER.id,
  });
  if (!staged.ok) throw new Error(staged.errors.join("; "));
  return staged.batchId;
}
const rowFor = (batchId: string, matchKey: string) =>
  prisma.stagedRow.findFirstOrThrow({
    where: { batchId, canonical: { path: ["matchKey"], equals: matchKey } },
  });
const person = (fullName: string, primaryEmail: string | null = null) =>
  prisma.person.create({ data: { fullName, primaryEmail } });

beforeEach(resetDatabase);

describe("one decision", () => {
  it("links the one person a label means, and nobody when a name could be two", async () => {
    const vendor = await makeVendor();
    const [first] = await Promise.all([person("John Smith", "john.smith@wosg.example"), person("John Smith")]);
    const batchId = await stage(vendor.id, "js,,Js,User,Active,");
    const { id: rowId } = await rowFor(batchId, "u:js");

    const unclear = await press(updateStagedRow, { rowId, action: "setPerson", person: "John Smith" });
    expect(unclear).toBe(`/import/${batchId}?problem=person&at=${rowId}`);
    expect((await rowFor(batchId, "u:js")).decidedPersonId).toBeNull();

    await press(updateStagedRow, { rowId, action: "setPerson", person: "john smith (JOHN.SMITH@wosg.example)" });
    expect((await rowFor(batchId, "u:js")).decidedPersonId).toBe(first.id);
  });

  it("will not create somebody whose address is taken, or who has no name", async () => {
    const vendor = await makeVendor();
    await person("Dale Woods", "dale.woods@wosg.example");
    const batchId = await stage(vendor.id, "dwoods,dale.woods@wosg.example,Dale Woods,Admin,Active,", "till,,,Till,Active,");
    for (const key of ["u:dwoods", "u:till"]) {
      const { id: rowId } = await rowFor(batchId, key);
      await press(updateStagedRow, { rowId, action: "clearPerson" });
      await press(updateStagedRow, { rowId, action: "createPerson" });
      expect((await rowFor(batchId, key)).createPerson).toBe(false);
    }
  });

  it("comes back to the same page of the list, and ignores anything odd in the address", async () => {
    const vendor = await makeVendor();
    const batchId = await stage(vendor.id, "a,,Ann,User,Active,");
    const { id: rowId } = await rowFor(batchId, "u:a");
    const url = await press(updateStagedRow, {
      rowId,
      action: "toggleSkip",
      view: "new=3&changed=2&problem=Send+money&gone=-1&evil=https://x.example",
    });
    expect(url).toBe(`/import/${batchId}?new=3&changed=2`);
  });

  it("is not saved if the import is committed while it is being made", async () => {
    const vendor = await makeVendor();
    const batchId = await stage(vendor.id, "a,,Ann,User,Active,");
    const { id: rowId } = await rowFor(batchId, "u:a");

    // Stands in for the commit, which holds the batch in the same way.
    let pressed: Promise<string | null>;
    await prisma.$transaction(async (tx) => {
      await tx.importBatch.update({ where: { id: batchId }, data: { status: "COMMITTED" } });
      pressed = press(updateStagedRow, { rowId, action: "toggleSkip" });
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    expect(await pressed!).toBe(`/import/${batchId}?problem=not-staged`);
    expect((await rowFor(batchId, "u:a")).skip).toBe(false);
  });

  it("cannot be made once the import has been committed", async () => {
    const vendor = await makeVendor();
    const batchId = await stage(vendor.id, "a,,Ann,User,Active,");
    const row = await rowFor(batchId, "u:a");
    await commitImport({ batchId, user: TEST_USER });

    await press(updateStagedRow, { rowId: row.id, action: "toggleSkip" });
    await press(bulkStagedDecision, { batchId, action: "createAll", section: "new" });
    expect(await rowFor(batchId, "u:a")).toEqual(row);
  });
});

describe("one decision about many", () => {
  it("only touches accounts nobody is linked to and nobody could be meant by", async () => {
    const vendor = await makeVendor();
    const dale = await person("Dale Woods");
    await stage(vendor.id, "held,,Priya Shah,User,Active,").then((batchId) => commitImport({ batchId, user: TEST_USER }));
    await prisma.accessRecord.updateMany({ data: { personId: dale.id } });

    const batchId = await stage(
      vendor.id,
      "held,,Priya Shah,Admin,Active,",
      "exact,,Dale Woods,User,Active,",
      "close,,Dale Wood,User,Active,",
      "nobody,,Nadia Nowak,User,Active,",
    );
    for (const section of ["new", "changed"]) {
      await press(bulkStagedDecision, { batchId, action: "createAll", section });
      await press(bulkStagedDecision, { batchId, action: "acceptExactNames", section });
    }
    const decided = async (key: string) => {
      const { createPerson, decidedPersonId } = await rowFor(batchId, key);
      return { createPerson, decidedPersonId };
    };
    expect(await decided("u:held")).toEqual({ createPerson: false, decidedPersonId: null });
    expect(await decided("u:exact")).toEqual({ createPerson: false, decidedPersonId: dale.id });
    // A near miss is a suggestion. It waits for somebody to look at it.
    expect(await decided("u:close")).toEqual({ createPerson: false, decidedPersonId: null });
    expect(await decided("u:nobody")).toEqual({ createPerson: true, decidedPersonId: null });
  });

  it("does not take Store 102 for an exact match with Store 101", async () => {
    const vendor = await makeVendor();
    await Promise.all([person("Store 101 Manager"), person("John Smith")]);
    const batchId = await stage(
      vendor.id,
      "s102,,Store 102 Manager,Till,Active,",
      "js2,,John Smith 2,User,Active,",
      "js,,John Smith,User,Active,",
    );
    await press(bulkStagedDecision, { batchId, action: "acceptExactNames", section: "new" });
    const chosen = async (key: string) => Boolean((await rowFor(batchId, key)).decidedPersonId);
    expect([await chosen("u:s102"), await chosen("u:js2"), await chosen("u:js")]).toEqual([false, false, true]);
  });

  it("keeps removed accounts removed, except any that have been signed in to since", async () => {
    const vendor = await makeVendor();
    const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
    const rows = (seen: string) => [`idle,,Idle,User,Active,${day(-90)}`, `used,,Used,User,Active,${seen}`];
    await commitImport({ batchId: await stage(vendor.id, ...rows(day(-90))), user: TEST_USER });

    // Both marked Removed thirty days ago, with the audit trail saying so.
    for (const { id } of await prisma.accessRecord.findMany()) {
      await prisma.accessRecord.update({ where: { id }, data: { accountStatus: "REMOVED" } });
      await prisma.auditEvent.create({
        data: {
          entityType: "AccessRecord", entityId: id, field: "accountStatus", oldValue: "ACTIVE", newValue: "REMOVED",
          changedByLabel: "Test", changeSource: "MANUAL", changedAt: new Date(Date.now() - 30 * 86_400_000),
        },
      });
    }
    const batchId = await stage(vendor.id, ...rows(day(-2)));
    await press(bulkStagedDecision, { batchId, action: "keepRemoved" });
    expect((await rowFor(batchId, "u:idle")).applyStatus).toBe(false);
    expect((await rowFor(batchId, "u:used")).applyStatus).toBeNull();

    // Commit still refuses, and says so in a way a crafted link cannot reword.
    expect(await press(commitStagedBatch, { batchId })).toBe(`/import/${batchId}?problem=undecided`);
  });

  it("ticks and unticks one missing account", async () => {
    const vendor = await makeVendor();
    await commitImport({ batchId: await stage(vendor.id, "a,,Ann,User,Active,", "b,,Bob,User,Active,"), user: TEST_USER });
    const batchId = await stage(vendor.id, "a,,Ann,User,Active,");
    const { id: candidateId } = await prisma.disappearedCandidate.findFirstOrThrow({ where: { batchId } });
    for (const expected of [true, false]) {
      await press(toggleMissing, { candidateId });
      expect((await prisma.disappearedCandidate.findFirstOrThrow({ where: { batchId } })).confirmRemove).toBe(expected);
    }
  });
});

describe("loading a file", () => {
  const upload = async (vendorId: string, contents: string | Uint8Array, name = "export.csv") => {
    const form = new FormData();
    form.set("vendorId", vendorId);
    form.set("file", new File([contents as BlobPart], name));
    return inspectUpload({}, form);
  };

  it("says what is wrong with a file rather than failing", async () => {
    const vendor = await makeVendor();
    expect((await upload(vendor.id, "%PDF-1.7 ...")).error).toContain("PDF");
    expect((await upload(vendor.id, "username,email\n")).error).toContain("no data rows");
    expect((await upload(vendor.id, "")).error).toContain("Upload a CSV or Excel file");
  });

  it("refuses more than can be sent back from the next screen, and says what to do", async () => {
    const vendor = await makeVendor();
    const megabytes = (n: number) => `username,notes\n${`a,${"x".repeat(1024 * 1024 - 3)}\n`.repeat(n)}`;
    expect((await upload(vendor.id, megabytes(11))).error).toMatch(/holds 12 MB, and no more than 10 MB.*Leave out the columns/);
    expect((await upload(vendor.id, megabytes(9))).error).toBeUndefined();
  });

  it("asks which to use when there is a file and something pasted as well", async () => {
    const vendor = await makeVendor();
    const form = new FormData();
    form.set("vendorId", vendor.id);
    form.set("file", new File(["username\na\n"], "export.csv"));
    form.set("pasted", "Jira users export, December 2026");
    expect(await inspectUpload({}, form)).toEqual({ error: expect.stringContaining("only one can be read") });
    // An empty box is not a second list.
    form.set("pasted", " \n");
    expect(await inspectUpload({}, form)).toMatchObject({ filename: "export.csv", rowCount: 1 });
  });

  it("will not load one vendor's file into another vendor's portal", async () => {
    const [mine, theirs] = [await makeVendor(), await makeVendor()];
    const { id: instanceId } = await prisma.vendorInstance.create({ data: { vendorId: theirs.id, name: "UK" } });
    const form = new FormData();
    form.set("vendorId", mine.id);
    form.set("instanceId", instanceId);
    form.set("text", "username\na\n");
    form.set("mapping", JSON.stringify({ username: "rawUsername" }));
    expect((await stageUpload({}, form)).errors?.join()).toContain("not one of");
    expect(await prisma.importBatch.count()).toBe(0);
  });

  it("reads a heading with a line break or a quotation mark, as a browser sends it", async () => {
    const vendor = await makeVendor();
    const form = new FormData();
    form.set("vendorId", vendor.id);
    // On its way through a form, every line break becomes two characters.
    form.set("text", 'username,"Last\r\nlogin","Role ""type"""\r\na,2026-08-05,Admin\r\n');
    form.set("mapping", JSON.stringify({ username: "rawUsername", "Last login": "lastLogin", 'Role "type"': "role" }));
    await press((f) => stageUpload({}, f), Object.fromEntries(form.entries()) as Record<string, string>);
    const { id } = await prisma.importBatch.findFirstOrThrow();
    expect((await rowFor(id, "u:a")).canonical).toMatchObject({
      values: { role: "Admin", lastLogin: "2026-08-05T00:00:00.000Z" },
    });
  });

  it("saves the mapping and its answers only once the file has been read with them", async () => {
    const vendor = await makeVendor();
    const text = "Login,Seen,State\ndwoods,05/08/2026,Lapsed\n";
    const form = new FormData();
    form.set("vendorId", vendor.id);
    form.set("text", text);
    form.set("mapping", JSON.stringify({ Login: "rawUsername", Seen: "lastLogin", State: "accountStatus" }));
    form.set("saveMappingAs", "Monthly");

    const refused = await stageUpload({}, form);
    expect(refused.errors).toHaveLength(2);
    expect(await prisma.columnMapping.count()).toBe(0);

    const choices = {
      Seen: { field: "lastLogin", dateOrder: "MDY" },
      State: { field: "accountStatus", statuses: { lapsed: "DISABLED" } },
    };
    form.set("choices", JSON.stringify(choices));
    const url = await press((f) => stageUpload({}, f), Object.fromEntries(form.entries()) as Record<string, string>);
    const batch = await prisma.importBatch.findFirstOrThrow();
    expect(url).toBe(`/import/${batch.id}`);

    const saved = await prisma.columnMapping.findFirstOrThrow();
    expect(batch.mappingId).toBe(saved.id);
    expect(saved.options).toMatchObject(choices);
    const row = await rowFor(batch.id, "u:dwoods");
    expect(row.canonical).toMatchObject({
      values: { lastLogin: "2026-05-08T00:00:00.000Z", accountStatus: "DISABLED" },
    });
  });

  it("asks again when the answers it is sent make no sense", async () => {
    const vendor = await makeVendor();
    const form = new FormData();
    form.set("vendorId", vendor.id);
    form.set("text", "Login,Seen\ndwoods,05/08/2026\n");
    form.set("mapping", JSON.stringify({ Login: "rawUsername", Seen: "lastLogin" }));
    for (const junk of ["not json", '{"Seen":{"field":"lastLogin","dateOrder":"YMD"}}', "[]"]) {
      form.set("choices", junk);
      expect((await stageUpload({}, form)).errors).toHaveLength(1);
    }
  });
});
