import { beforeEach, describe, expect, it } from "vitest";
import type { Prisma } from "@prisma/client";
import type { ColumnChoices } from "@/lib/import/columns";
import { commitImport, ImportRefused } from "@/lib/import/commit";
import type { Outcome } from "@/lib/import/outcome";
import { canCreateFor, inSection, stillUnmatched } from "@/lib/import/preview";
import { stageImport, type StagedCanonical } from "@/lib/import/stage";
import { STANDARD_MAPPING, TEST_USER, makeVendor, prisma, resetDatabase } from "./helpers";

/**
 * Ways an import could record something untrue, each of which has happened.
 * What they have in common: the register must never end up saying something
 * nobody decided and no file said.
 */

const HEAD = "username,email,name,role,status,last_login";
const file = (...rows: string[]) => `${[HEAD, ...rows].join("\n")}\n`;
const DALE = "dwoods,dale.woods@wosg.example,Dale Woods,Admin,Active,2026-08-01";
const PRIYA = "pshah,priya.shah@wosg.example,Priya Shah,Support,Active,2026-07-20";

type Options = {
  choices?: ColumnChoices;
  mapping?: Record<string, string>;
  instanceId?: string;
  filename?: string;
};

async function stage(vendorId: string, text: string, options: Options = {}) {
  const staged = await stageImport({
    vendorId,
    instanceId: options.instanceId ?? null,
    sourceFilename: options.filename ?? "export.csv",
    text,
    mapping: options.mapping ?? STANDARD_MAPPING,
    choices: options.choices,
    userId: TEST_USER.id,
  });
  if (!staged.ok) throw new Error(staged.errors.join("; "));
  return staged;
}

const commit = (batchId: string) => commitImport({ batchId, user: TEST_USER });
const load = async (vendorId: string, text: string, options: Options = {}) =>
  commit((await stage(vendorId, text, options)).batchId);

const account = (vendorId: string, matchKey: string) =>
  prisma.accessRecord.findFirstOrThrow({ where: { vendorId, matchKey } });
const staged = (batchId: string, matchKey: string) =>
  prisma.stagedRow.findFirstOrThrow({
    where: { batchId, canonical: { path: ["matchKey"], equals: matchKey } },
  });
const decide = (batchId: string, matchKey: string, data: Prisma.StagedRowUpdateInput) =>
  staged(batchId, matchKey).then((row) => prisma.stagedRow.update({ where: { id: row.id }, data }));
const accountEvents = () => prisma.auditEvent.count({ where: { entityType: "AccessRecord" } });
const refusal = async (batchId: string) => {
  try {
    await commit(batchId);
  } catch (error) {
    if (error instanceof ImportRefused) return error.code;
    throw error;
  }
  return "committed";
};

const person = (fullName: string, primaryEmail: string | null = null) =>
  prisma.person.create({ data: { fullName, primaryEmail } });

beforeEach(resetDatabase);

describe("who an account belongs to", () => {
  it("leaves an account unlinked when somebody clears the email match", async () => {
    const vendor = await makeVendor();
    const dale = await person("Dale Woods", "dale.woods@wosg.example");
    const { batchId } = await stage(vendor.id, file(DALE));
    expect((await staged(batchId, "u:dwoods")).decidedPersonId).toBe(dale.id);

    await decide(batchId, "u:dwoods", { decidedPersonId: null });
    await commit(batchId);
    expect((await account(vendor.id, "u:dwoods")).personId).toBeNull();
  });

  it("never moves a link somebody made by hand, but says whose address it is", async () => {
    const vendor = await makeVendor();
    await load(vendor.id, file(DALE));
    const [dale, delegate] = await Promise.all([
      person("Dale Woods", "dale.woods@wosg.example"),
      person("Shared Mailbox"),
    ]);
    const record = await account(vendor.id, "u:dwoods");
    await prisma.accessRecord.update({ where: { id: record.id }, data: { personId: delegate.id } });

    const { batchId } = await stage(vendor.id, file(DALE));
    expect(await staged(batchId, "u:dwoods")).toMatchObject({
      currentPersonId: delegate.id,
      matchedPersonId: dale.id,
      decidedPersonId: null,
    });
    const before = await accountEvents();
    await commit(batchId);
    expect((await account(vendor.id, "u:dwoods")).personId).toBe(delegate.id);
    expect(await accountEvents()).toBe(before);

    // Moved only when a person says so, and then it is on the record.
    const again = await stage(vendor.id, file(DALE));
    await decide(again.batchId, "u:dwoods", { decidedPersonId: dale.id });
    await commit(again.batchId);
    expect((await account(vendor.id, "u:dwoods")).personId).toBe(dale.id);
    expect(
      await prisma.auditEvent.findFirst({ where: { entityId: record.id, field: "personId" } }),
    ).toMatchObject({ oldValue: delegate.id, newValue: dale.id });
  });

  it("makes one person per address, and never pools the ones without", async () => {
    const vendor = await makeVendor();
    const { batchId } = await stage(
      vendor.id,
      file(DALE, "dwoods-admin,dale.woods@wosg.example,Dale Woods,Admin,Active,", "till1,,,Till,Active,", "js1,,John Smith,User,Active,", "js2,,John Smith,User,Active,"),
    );
    await prisma.stagedRow.updateMany({ where: { batchId }, data: { createPerson: true } });
    const result = await commit(batchId);

    expect(result.personsCreated).toBe(3);
    const link = async (key: string) => (await account(vendor.id, key)).personId;
    expect(await link("u:dwoods")).toBe(await link("u:dwoods-admin"));
    expect(await link("u:js1")).not.toBe(await link("u:js2"));
    // Nothing to name a person after, so nobody is invented.
    expect(await link("u:till1")).toBeNull();
    expect(await prisma.person.count({ where: { fullName: "Unknown" } })).toBe(0);
  });

  it("never takes N/A for an address that people have in common", async () => {
    const [vendor, other] = [await makeVendor(), await makeVendor()];
    const { batchId } = await stage(vendor.id, file("js,N/A,John Smith,Admin,Active,", "ps,n/a,Priya Shah,User,Active,"));
    await prisma.stagedRow.updateMany({ where: { batchId }, data: { createPerson: true } });
    expect((await commit(batchId)).personsCreated).toBe(2);
    expect((await prisma.person.findMany()).map((p) => p.primaryEmail)).toEqual([null, null]);

    // From then on, everybody with N/A at any vendor was linked to that person.
    await load(other.id, file("kp,N/A,Kiran Patel,Admin,Active,"));
    expect((await account(other.id, "u:kp")).personId).toBeNull();
  });

  it("leaves one address under two people's names for somebody to look at", async () => {
    const vendor = await makeVendor();
    const { batchId } = await stage(
      vendor.id,
      file("aa,shop12@wosg.example,Ann Archer,Till,Active,", "bb,shop12@wosg.example,Bob Baker,Till,Active,", DALE),
    );
    expect((await staged(batchId, "u:aa")).errors.join()).toContain("One address can only be one person");
    const bulk = await prisma.stagedRow.findMany({ where: inSection(batchId, "new", await canCreateFor(prisma, batchId)) });
    expect(bulk.map((r) => (r.canonical as unknown as StagedCanonical).matchKey)).toEqual(["u:dwoods"]);
  });

  it("does not link an account back to somebody after being told it is not theirs", async () => {
    const vendor = await makeVendor();
    const dale = await person("Dale Woods", "dale.woods@wosg.example");
    const service = file("svc,dale.woods@wosg.example,Payroll Service,Admin,Active,2026-08-01");
    const first = await stage(vendor.id, service);
    await decide(first.batchId, "u:svc", { decidedPersonId: null });
    await commit(first.batchId);

    const second = await stage(vendor.id, service);
    // Still shown as his address, so it can be accepted after all, but not chosen.
    expect(await staged(second.batchId, "u:svc")).toMatchObject({
      matchedPersonId: dale.id,
      decidedPersonId: null,
      canonical: { turnedDown: true },
    });
    expect(await prisma.stagedRow.count({ where: stillUnmatched(second.batchId) })).toBe(0);
    expect(await commit(second.batchId)).toMatchObject({ updated: 0, linked: 0, unchanged: 1 });
    expect((await account(vendor.id, "u:svc")).personId).toBeNull();
  });

  it("offers nobody when two people share the name, and leaves them out of bulk create", async () => {
    const vendor = await makeVendor();
    await Promise.all([person("John Smith"), person("John Smith")]);
    const { batchId } = await stage(vendor.id, file("js,,John Smith,User,Active,", "nn,,Nadia Nowak,User,Active,", "till,,,Till,Active,"));
    const row = await staged(batchId, "u:js");
    expect(row.suggestedPersonId).toBeNull();
    expect(row.errors.join()).toContain("More than one person");

    const bulk = await prisma.stagedRow.findMany({ where: inSection(batchId, "new", await canCreateFor(prisma, batchId)) });
    expect(bulk.map((r) => (r.canonical as unknown as StagedCanonical).matchKey)).toEqual(["u:nn"]);
  });
});

describe("an account the vendor starts writing differently", () => {
  const NAMELESS = PRIYA.replace("pshah", "");

  it("is the same account once the file has its username, and is known by it from then on", async () => {
    const vendor = await makeVendor();
    await load(vendor.id, file(NAMELESS));
    const { id } = await account(vendor.id, "e:priya.shah@wosg.example");

    const { batchId, summary } = await stage(vendor.id, file(PRIYA));
    expect(summary).toMatchObject({ new: 0, changed: 1, disappeared: 0 });
    await commit(batchId);
    expect(await account(vendor.id, "u:pshah")).toMatchObject({ id, rawUsername: "pshah" });
    expect((await stage(vendor.id, file(PRIYA))).summary).toMatchObject({ unchanged: 1, new: 0 });
  });

  it("is the same account after somebody fills its username in by hand", async () => {
    const vendor = await makeVendor();
    await load(vendor.id, file(NAMELESS));
    await prisma.accessRecord.updateMany({ data: { rawUsername: "pshah", matchKey: "u:pshah" } });
    const { summary, batchId } = await stage(vendor.id, file(NAMELESS));
    expect(summary).toMatchObject({ unchanged: 1, new: 0, disappeared: 0 });
    await commit(batchId);
    expect((await account(vendor.id, "u:pshah")).rawUsername).toBe("pshah");
  });

  it("is not picked out when two accounts have its address", async () => {
    const vendor = await makeVendor();
    await load(vendor.id, file(PRIYA, PRIYA.replace("pshah", "pshah-admin")));
    const { summary } = await stage(vendor.id, file(NAMELESS));
    expect(summary).toMatchObject({ invalid: 1, new: 0, unchanged: 0, disappeared: 0 });
    // Nor when its own row says one thing and another row has the username.
    const both = await stage(vendor.id, file(PRIYA, NAMELESS));
    expect(both.summary).toMatchObject({ invalid: 1, unchanged: 1, new: 0 });
  });

  it("is not mixed up with one that has just moved to another address", async () => {
    const vendor = await makeVendor();
    await load(vendor.id, file(PRIYA, PRIYA.replace("pshah", "pshah-admin")));
    const text = file(PRIYA.replace("priya.shah", "priya.jones"), NAMELESS.replace("Support", "Finance"));
    const { batchId, summary } = await stage(vendor.id, text);
    // Only the admin account is still at the old address, so that row is it.
    expect(summary).toMatchObject({ changed: 2, new: 0, invalid: 0, disappeared: 0 });
    await commit(batchId);
    expect(await account(vendor.id, "u:pshah-admin")).toMatchObject({ role: "Finance", rawUsername: "pshah-admin" });
    expect((await stage(vendor.id, text)).summary).toMatchObject({ unchanged: 2 });
  });

  it("is not another account just because the two have one address", async () => {
    const vendor = await makeVendor();
    await load(vendor.id, file(NAMELESS));
    // Either of these could be the one already here, so neither is said to be.
    const { summary, batchId } = await stage(vendor.id, file(PRIYA, PRIYA.replace("pshah", "pshah-admin")));
    expect(summary).toMatchObject({ new: 2, changed: 0, disappeared: 1 });
    expect((await staged(batchId, "u:pshah")).errors.join()).toContain("recorded here without a username");
  });
});

describe("accounts marked Removed that the vendor still lists", () => {
  async function removed() {
    const vendor = await makeVendor();
    await load(vendor.id, file(DALE, PRIYA));
    const gone = await stage(vendor.id, file(DALE));
    await prisma.disappearedCandidate.updateMany({ where: { batchId: gone.batchId }, data: { confirmRemove: true } });
    await commit(gone.batchId);
    expect((await account(vendor.id, "u:pshah")).accountStatus).toBe("REMOVED");
    return vendor;
  }
  const changed = PRIYA.replace("Support", "Finance");

  it("will not commit until somebody has said what to do", async () => {
    const vendor = await removed();
    const { batchId, summary } = await stage(vendor.id, file(DALE, PRIYA));
    expect(summary.stillListed).toBe(1);
    expect(await refusal(batchId)).toBe("undecided");
    expect((await prisma.importBatch.findUniqueOrThrow({ where: { id: batchId } })).status).toBe("STAGED");
  });

  it("keeps one as Removed if told to, and goes on flagging it until the vendor drops it", async () => {
    const vendor = await removed();
    const { batchId } = await stage(vendor.id, file(DALE, changed));
    await decide(batchId, "u:pshah", { applyStatus: false });
    const result = await commit(batchId);
    expect(result).toMatchObject({ keptRemoved: 1, reinstated: 0 });

    const kept = await account(vendor.id, "u:pshah");
    expect(kept).toMatchObject({ accountStatus: "REMOVED", role: "Finance" });
    expect(kept.flags).toContain("removed_still_listed");

    await load(vendor.id, file(DALE));
    const settled = await account(vendor.id, "u:pshah");
    expect(settled.stillListedAt).toBeNull();
    expect(settled.flags).not.toContain("removed_still_listed");
  });

  it("asks about one that the file now gives a username", async () => {
    const vendor = await makeVendor();
    await load(vendor.id, file(PRIYA.replace("pshah", "")));
    await prisma.accessRecord.updateMany({ data: { accountStatus: "REMOVED" } });
    // It used to be added again as a second account, and Active.
    const { batchId, summary } = await stage(vendor.id, file(PRIYA));
    expect(summary).toMatchObject({ stillListed: 1, new: 0 });
    expect(await refusal(batchId)).toBe("undecided");
  });

  it.each([
    ["its row has a stray comma in it", [PRIYA.replace("Priya Shah", "Shah, Priya")]],
    ["its username is on two people's rows", [PRIYA, PRIYA.replace("priya.shah", "piotr.shaw")]],
    ["its row stops before the status", ["pshah,priya.shah@wosg.example,Priya Shah"]],
  ])("flags one when %s", async (_name, rows) => {
    const vendor = await removed();
    const { batchId, summary } = await stage(vendor.id, file(DALE, ...rows));
    expect(summary).toMatchObject({ stillListed: 0, removedUnread: 1, invalid: rows.length });
    expect(await commit(batchId)).toMatchObject({ keptRemoved: 1, noLongerListed: 0 });

    const kept = await account(vendor.id, "u:pshah");
    expect(kept.accountStatus).toBe("REMOVED");
    expect(kept.flags).toContain("removed_still_listed");
    // And goes on flagging it for as long as that is so.
    await load(vendor.id, file(DALE, ...rows));
    expect((await account(vendor.id, "u:pshah")).flags).toContain("removed_still_listed");
  });

  it("goes by an account's own row when another that cannot be read might be about it too", async () => {
    const vendor = await removed();
    const { batchId, summary } = await stage(vendor.id, file(DALE, PRIYA, PRIYA.replace("pshah", "")));
    expect(summary).toMatchObject({ stillListed: 1, invalid: 1, removedUnread: 0 });
    await decide(batchId, "u:pshah", { applyStatus: true });
    expect(await commit(batchId)).toMatchObject({ reinstated: 1, keptRemoved: 0 });
    expect(await account(vendor.id, "u:pshah")).toMatchObject({ accountStatus: "ACTIVE", stillListedAt: null });
  });

  it("stops flagging one once the vendor lists it as gone", async () => {
    const vendor = await removed();
    await prisma.accessRecord.updateMany({ where: { matchKey: "u:pshah" }, data: { stillListedAt: new Date() } });
    const { batchId, summary } = await stage(vendor.id, file(DALE, PRIYA.replace("Active", "Deleted")), {
      choices: { status: { field: "accountStatus", statuses: { deleted: "REMOVED" } } },
    });
    expect(summary).toMatchObject({ noLongerListed: 1, changed: 0 });
    expect((await commit(batchId)).noLongerListed).toBe(1);
    expect((await account(vendor.id, "u:pshah")).flags).not.toContain("removed_still_listed");
  });

  it("puts one back if told to, with who and why on the record", async () => {
    const vendor = await removed();
    const { batchId } = await stage(vendor.id, file(DALE, PRIYA.replace("Active", "Disabled")));
    await decide(batchId, "u:pshah", { applyStatus: true });
    expect((await commit(batchId)).reinstated).toBe(1);

    const back = await account(vendor.id, "u:pshah");
    expect(back.accountStatus).toBe("DISABLED");
    const events = await prisma.auditEvent.findMany({ where: { entityId: back.id }, orderBy: { changedAt: "desc" } });
    expect(events.some((e) => e.field === "accountStatus" && e.oldValue === "REMOVED" && e.newValue === "DISABLED")).toBe(true);
    expect(events.some((e) => e.newValue?.startsWith("put back as disabled"))).toBe(true);
  });

  it("does not remove an account because of a word in the status column", async () => {
    const vendor = await makeVendor();
    await load(vendor.id, file(DALE, PRIYA));
    const deleted = file(DALE, PRIYA.replace("Active", "Deleted"));

    // First the word itself has to be explained.
    const refused = await stageImport({ vendorId: vendor.id, instanceId: null, sourceFilename: "x.csv", text: deleted, mapping: STANDARD_MAPPING, userId: TEST_USER.id });
    expect(refused).toMatchObject({ ok: false });

    const choices: ColumnChoices = { status: { field: "accountStatus", statuses: { deleted: "REMOVED" } } };
    const first = await stage(vendor.id, deleted, { choices });
    expect(first.summary.removedInFile).toBe(1);
    await commit(first.batchId);
    expect((await account(vendor.id, "u:pshah")).accountStatus).toBe("ACTIVE");

    const second = await stage(vendor.id, deleted, { choices });
    await decide(second.batchId, "u:pshah", { applyStatus: true });
    expect((await commit(second.batchId)).removed).toBe(1);
    expect((await account(vendor.id, "u:pshah")).accountStatus).toBe("REMOVED");

    // The file goes on saying so, which is now simply agreement.
    const third = await stage(vendor.id, deleted, { choices });
    expect(third.summary).toMatchObject({ changed: 0, stillListed: 0, removedInFile: 0 });
  });
});

describe("what a file leaves unsaid", () => {
  it("keeps a real last login when the next file's cannot be read", async () => {
    const vendor = await makeVendor();
    const recent = new Date(Date.now() - 5 * 86_400_000).toISOString().slice(0, 10);
    await load(vendor.id, file(`dwoods,dale.woods@wosg.example,Dale Woods,Admin,Active,${recent}`));
    for (const value of ["", "N/A", "last Tuesday", "Never"]) {
      await load(vendor.id, file(`dwoods,dale.woods@wosg.example,Dale Woods,Admin,Active,${value}`));
      const record = await account(vendor.id, "u:dwoods");
      expect(record.lastLogin?.toISOString().slice(0, 10)).toBe(recent);
      expect(record.flags).not.toContain("dormant");
    }
  });

  it("calls a new account with no last login uncaptured, never dormant", async () => {
    const vendor = await makeVendor();
    await load(vendor.id, file("dwoods,,Dale Woods,Admin,Active,"));
    const record = await account(vendor.id, "u:dwoods");
    expect(record.lastLoginState).toBe("BLANK");
    expect(record.flags).toContain("last_login_missing");
    expect(record.flags).not.toContain("dormant");
  });

  it("calls it dormant once somebody says that is what an empty cell means", async () => {
    const vendor = await makeVendor();
    await load(vendor.id, file("dwoods,,Dale Woods,Admin,Active,"), {
      choices: { last_login: { field: "lastLogin", emptyMeans: "never" } },
    });
    expect((await account(vendor.id, "u:dwoods")).flags).toContain("dormant");
  });

  it("does not wipe a justification or an address with a blank cell", async () => {
    const vendor = await makeVendor();
    const mapping = { username: "rawUsername", email: "rawEmail", why: "justification" };
    await load(vendor.id, "username,email,why\ndwoods,dale.woods@wosg.example,Runs payments\n", { mapping });
    await load(vendor.id, "username,email,why\ndwoods,,\n", { mapping });
    expect(await account(vendor.id, "u:dwoods")).toMatchObject({
      rawEmail: "dale.woods@wosg.example",
      justification: "Runs payments",
    });
  });
});

describe("what a file says less clearly than the register", () => {
  const recent = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);

  it("keeps a later last login than the file has, and warns when that is most of the file", async () => {
    const vendor = await makeVendor();
    const rows = (day: string) => file(...["a", "b", "c"].map((name) => `${name},,Person ${name},User,Active,${day}`));
    await load(vendor.id, rows(recent(5)));

    const { batchId, summary } = await stage(vendor.id, rows(recent(700)));
    expect(summary.changed).toBe(0);
    expect(summary.warnings.join()).toContain("3 of 3 accounts have an earlier last login");
    await commit(batchId);
    const record = await account(vendor.id, "u:a");
    expect(record.lastLogin?.toISOString().slice(0, 10)).toBe(recent(5));
    expect(record.flags).not.toContain("dormant");
  });

  it("keeps the later of two products' logins when next month's file has only the older", async () => {
    const vendor = await makeVendor();
    const mapping = { user: "rawUsername", jira: "lastLogin", confluence: "lastLogin" };
    const jira = recent(700);
    await load(vendor.id, `user,jira,confluence\na,${jira},${recent(5)}\n`, { mapping });
    for (const confluence of ["", "N/A", "last Tuesday"]) {
      await load(vendor.id, `user,jira,confluence\na,${jira},${confluence}\n`, { mapping });
      expect((await account(vendor.id, "u:a")).lastLogin?.toISOString().slice(0, 10)).toBe(recent(5));
    }
  });

  it("shows accounts with nothing to change when something on their row could not be used", async () => {
    const vendor = await makeVendor();
    await load(vendor.id, file(DALE, PRIYA));
    const { batchId, summary } = await stage(vendor.id, file(DALE.replace("2026-08-01", "3 days ago"), PRIYA));
    expect(summary).toMatchObject({ unchanged: 2, changed: 0 });
    // It said "This export matches the register exactly", with the reason out of sight.
    const [noted, ...others] = await prisma.stagedRow.findMany({ where: inSection(batchId, "noted") });
    expect(others).toEqual([]);
    expect(noted.errors.join()).toContain("3 days ago");
  });

  it("does not take an empty expiry to mean that the account never expires", async () => {
    const vendor = await prisma.vendor.update({
      where: { id: (await makeVendor()).id },
      data: { exposesAccountExpiry: true },
    });
    const mapping = { user: "rawUsername", ends: "accountExpiry" };
    const ends = recent(-10);
    await load(vendor.id, `user,ends\na,${ends}\nb,\n`, { mapping });
    expect(await account(vendor.id, "u:b")).toMatchObject({ accountExpiry: null, accountExpiryState: "BLANK" });
    await load(vendor.id, "user,ends\na,\nb,\n", { mapping });
    const record = await account(vendor.id, "u:a");
    expect(record.accountExpiry?.toISOString().slice(0, 10)).toBe(ends);
    expect(record.flags).toContain("expiring_soon");

    const choices: ColumnChoices = { ends: { field: "accountExpiry", emptyMeans: "never" } };
    await load(vendor.id, "user,ends\na,\nb,\n", { mapping, choices });
    expect(await account(vendor.id, "u:a")).toMatchObject({ accountExpiry: null, accountExpiryState: "CAPTURED" });
  });

  it("does not overwrite an address or a reason with N/A", async () => {
    const vendor = await makeVendor();
    const mapping = { user: "rawUsername", email: "rawEmail", why: "justification" };
    await load(vendor.id, "user,email,why\na,ann@x.example,Runs payments\n", { mapping });
    await load(vendor.id, "user,email,why\na,N/A,N/A\n", { mapping });
    expect(await account(vendor.id, "u:a")).toMatchObject({ rawEmail: "ann@x.example", justification: "Runs payments" });
  });
});

describe("several rows for one account", () => {
  it("keeps every role", async () => {
    const vendor = await makeVendor();
    const { summary, batchId } = await stage(
      vendor.id,
      file("dwoods,dale.woods@wosg.example,Dale Woods,Viewer,Active,2026-07-01", DALE),
    );
    expect(summary).toMatchObject({ new: 1, rowCount: 2, howRead: { combined: { accounts: 1, rows: 2 } } });
    await commit(batchId);
    const record = await account(vendor.id, "u:dwoods");
    expect(record.role).toBe("Admin; Viewer");
    expect(record.lastLogin?.toISOString().slice(0, 10)).toBe("2026-08-01");
  });

  it("reads neither of two people who share a username, and does not call it disappeared", async () => {
    const vendor = await makeVendor();
    await load(vendor.id, file("admin,a@wosg.example,Ann,Admin,Active,2026-08-01"));
    const { summary } = await stage(
      vendor.id,
      file("admin,a@wosg.example,Ann,Admin,Active,2026-08-01", "admin,b@wosg.example,Bob,Admin,Active,2026-08-01"),
    );
    expect(summary).toMatchObject({ invalid: 2, new: 0, changed: 0, disappeared: 0 });
  });
});

describe("loading the same thing again", () => {
  const rows = [
    DALE,
    "dwoods,dale.woods@wosg.example,Dale Woods,Viewer,Active,2026-07-01",
    PRIYA,
    "old,,Old Account,User,Deactivated,Never",
    "new,,New Account,User,Active,",
    "odd,,Odd Account,User,Active,last Tuesday",
    "gone,,Gone Account,User,Deleted,2025-01-01",
  ];
  const choices: ColumnChoices = {
    status: { field: "accountStatus", statuses: { deleted: "REMOVED" } },
  };

  it("changes nothing and writes no account history, in any row order", async () => {
    const vendor = await makeVendor();
    await load(vendor.id, file(...rows), { choices });
    const before = await prisma.accessRecord.findMany({ where: { vendorId: vendor.id }, orderBy: { matchKey: "asc" } });
    const events = await accountEvents();

    for (const order of [rows, [...rows].reverse(), [...rows.slice(3), ...rows.slice(0, 3)]]) {
      const { batchId, summary } = await stage(vendor.id, file(...order), { choices });
      expect(summary).toMatchObject({ new: 0, changed: 0, disappeared: 0, stillListed: 0, removedInFile: 0 });
      expect(await commit(batchId)).toMatchObject({ created: 0, updated: 0, removed: 0 });
    }
    expect(await accountEvents()).toBe(events);

    const after = await prisma.accessRecord.findMany({ where: { vendorId: vendor.id }, orderBy: { matchKey: "asc" } });
    const settled = (list: typeof after) =>
      list.map(({ lastSeenInSource: _seen, updatedAt: _updated, flagsSyncedAt: _synced, ...rest }) => rest);
    expect(settled(after)).toEqual(settled(before));
  });

  it("writes no account history while a removed account goes on being listed", async () => {
    const vendor = await makeVendor();
    await load(vendor.id, file(DALE));
    await prisma.accessRecord.updateMany({ data: { accountStatus: "REMOVED" } });
    for (let round = 0; round < 2; round += 1) {
      const { batchId } = await stage(vendor.id, file(DALE));
      await decide(batchId, "u:dwoods", { applyStatus: false });
      const events = await accountEvents();
      await commit(batchId);
      expect(await accountEvents()).toBe(events);
    }
  });
});

describe("a preview the register has moved on from", () => {
  it("is refused if an account it changes was edited, and writes nothing", async () => {
    const vendor = await makeVendor();
    await load(vendor.id, file(DALE, PRIYA));
    const { batchId } = await stage(vendor.id, file(DALE.replace("Admin", "Viewer"), PRIYA.replace("Support", "Finance")));
    await prisma.accessRecord.updateMany({ where: { matchKey: "u:dwoods" }, data: { role: "Owner" } });

    expect(await refusal(batchId)).toBe("stale");
    expect((await account(vendor.id, "u:pshah")).role).toBe("Support");
    expect((await account(vendor.id, "u:dwoods")).role).toBe("Owner");
  });

  it("is refused if the account it would add now exists, or its person has been merged", async () => {
    const vendor = await makeVendor();
    const dale = await person("Dale Woods", "dale.woods@wosg.example");
    const added = await stage(vendor.id, file(PRIYA));
    await prisma.accessRecord.create({ data: { vendorId: vendor.id, rawUsername: "pshah", matchKey: "u:pshah", source: "MANUAL_READ" } });
    expect(await refusal(added.batchId)).toBe("stale");

    const linked = await stage(vendor.id, file(DALE));
    const into = await person("Dale A. Woods");
    await prisma.person.update({ where: { id: dale.id }, data: { mergedIntoId: into.id, primaryEmail: null } });
    expect(await refusal(linked.batchId)).toBe("stale");
  });

  it("is refused once a later preview for the same vendor has been committed", async () => {
    const vendor = await makeVendor();
    const older = await stage(vendor.id, file(DALE));
    const newer = await stage(vendor.id, file(DALE, PRIYA));
    await commit(newer.batchId);
    expect(await refusal(older.batchId)).toBe("stale");
  });

  it("is refused if an earlier preview was committed after it was made", async () => {
    const vendor = await makeVendor();
    const older = await stage(vendor.id, file(DALE));
    const newer = await stage(vendor.id, file(PRIYA));
    await commit(older.batchId);
    expect(await refusal(newer.batchId)).toBe("stale");
  });

  it("is refused if an address it matched on now belongs to somebody else", async () => {
    const vendor = await makeVendor();
    const dale = await prisma.person.create({
      data: { fullName: "Dale Woods", alternateEmails: ["it.support@wosg.example"] },
    });
    const priya = await person("Priya Shah");
    const helpdesk = file("helpdesk,it.support@wosg.example,IT Support,Admin,Active,");
    const { batchId } = await stage(vendor.id, helpdesk);
    await prisma.person.update({ where: { id: dale.id }, data: { alternateEmails: [] } });
    await prisma.person.update({ where: { id: priya.id }, data: { alternateEmails: ["it.support@wosg.example"] } });
    expect(await refusal(batchId)).toBe("stale");

    await load(vendor.id, helpdesk);
    expect((await account(vendor.id, "u:helpdesk")).personId).toBe(priya.id);
  });

  it("is refused if the vendor's settings now say something different about its dates", async () => {
    const vendor = await makeVendor({ exposesLastLogin: false });
    const { batchId } = await stage(vendor.id, file("a,,Ann,User,Active,"));
    await prisma.vendor.update({ where: { id: vendor.id }, data: { exposesLastLogin: true } });
    expect(await refusal(batchId)).toBe("stale");
  });

  it("is refused if an account ticked for removal has been moved or already removed", async () => {
    const vendor = await makeVendor();
    await load(vendor.id, file(DALE, PRIYA));
    const instance = await prisma.vendorInstance.create({ data: { vendorId: vendor.id, name: "UK" } });
    const where = { matchKey: "u:pshah" };
    for (const change of [
      { instanceId: instance.id, instanceKey: instance.id },
      { instanceId: null, instanceKey: "", accountStatus: "REMOVED" as const },
    ]) {
      await prisma.accessRecord.updateMany({ where, data: { instanceId: null, instanceKey: "", accountStatus: "ACTIVE" } });
      const { batchId } = await stage(vendor.id, file(DALE));
      await prisma.disappearedCandidate.updateMany({ where: { batchId }, data: { confirmRemove: true } });
      await prisma.accessRecord.updateMany({ where, data: change });
      expect(await refusal(batchId)).toBe("stale");
    }
  });

  it("does not hold one portal's import against another's", async () => {
    const vendor = await makeVendor();
    const instance = await prisma.vendorInstance.create({ data: { vendorId: vendor.id, name: "UK" } });
    const uk = await stage(vendor.id, file(DALE), { instanceId: instance.id });
    await load(vendor.id, file(PRIYA));
    expect(await refusal(uk.batchId)).toBe("committed");
  });

  it("commits once when two people press the button together", async () => {
    const vendor = await makeVendor();
    const { batchId } = await stage(vendor.id, file(DALE, PRIYA));
    const outcomes = await Promise.all([refusal(batchId), refusal(batchId)]);
    expect(outcomes.sort()).toEqual(["committed", "not-staged"]);
    expect(await prisma.accessRecord.count()).toBe(2);
  });

  it("is refused if an earlier version of the import made it", async () => {
    const vendor = await makeVendor();
    const { batchId } = await stage(vendor.id, file(DALE));
    await prisma.importBatch.update({ where: { id: batchId }, data: { summary: { new: 1 } } });
    expect(await refusal(batchId)).toBe("old-preview");
  });

  it("leaves the register exactly as it was if anything fails part way", async () => {
    const vendor = await makeVendor();
    await load(vendor.id, file(DALE));
    const { batchId } = await stage(vendor.id, file(DALE.replace("Admin", "Viewer"), PRIYA), { filename: "boom.csv" });
    await prisma.stagedRow.updateMany({ where: { batchId, diff: "NEW" }, data: { createPerson: true } });
    // The audit events are the last thing written, so everything else is undone.
    await prisma.$executeRaw`ALTER TABLE "AuditEvent" ADD CONSTRAINT boom CHECK ("newValue" NOT LIKE '%boom.csv%') NOT VALID`;
    try {
      await expect(commit(batchId)).rejects.toThrow();
    } finally {
      await prisma.$executeRaw`ALTER TABLE "AuditEvent" DROP CONSTRAINT boom`;
    }
    expect((await account(vendor.id, "u:dwoods")).role).toBe("Admin");
    expect(await prisma.accessRecord.count()).toBe(1);
    expect(await prisma.person.count()).toBe(0);
    expect((await prisma.importBatch.findUniqueOrThrow({ where: { id: batchId } })).status).toBe("STAGED");
    expect(await refusal(batchId)).toBe("committed");
  });
});

/**
 * Somebody else's change, made while the import is being written. Each of these
 * holds that change open until the import has run into it, so the two always
 * overlap in the same way.
 */
describe("a change made while an import is being committed", () => {
  async function during(change: (tx: Prisma.TransactionClient) => Promise<unknown>, batchId: string) {
    let result: Promise<Outcome | string>;
    await prisma.$transaction(async (tx) => {
      await change(tx);
      result = commit(batchId).catch((error) => {
        if (error instanceof ImportRefused) return error.code;
        throw error;
      });
      await waiting();
    });
    return result!;
  }

  /** Until the import is stuck behind the change. */
  async function waiting() {
    for (let i = 0; i < 200; i += 1) {
      const [{ stuck }] = await prisma.$queryRaw<{ stuck: bigint }[]>`
        SELECT count(*) AS stuck FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      if (stuck > 0n) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error("The import never ran into the change");
  }

  it("is not overwritten", async () => {
    const vendor = await makeVendor();
    await load(vendor.id, file(DALE, PRIYA));
    const { batchId } = await stage(vendor.id, file(DALE, PRIYA.replace("Active", "Disabled")));
    const { id } = await account(vendor.id, "u:pshah");
    const outcome = await during((tx) => tx.accessRecord.update({ where: { id }, data: { accountStatus: "REMOVED" } }), batchId);
    // The import said ACTIVE → DISABLED, over the top of a removal.
    expect(outcome).toBe("stale");
    expect((await account(vendor.id, "u:pshah")).accountStatus).toBe("REMOVED");
  });

  it("does not stop the import when it is nothing to do with it", async () => {
    const vendor = await makeVendor();
    await load(vendor.id, file(DALE, PRIYA));
    const { batchId } = await stage(vendor.id, file(DALE, PRIYA.replace("Support", "Finance")));
    const { id } = await account(vendor.id, "u:pshah");
    const outcome = await during((tx) => tx.accessRecord.update({ where: { id }, data: { lastConfirmed: new Date() } }), batchId);
    expect(outcome).toMatchObject({ updated: 1 });
    const record = await account(vendor.id, "u:pshah");
    expect(record.role).toBe("Finance");
    expect(record.lastConfirmed).not.toBeNull();
    // Tried again, and still only one line of history.
    expect(await prisma.auditEvent.count({ where: { entityId: id, field: "role" } })).toBe(1);
  });

  it("cannot leave accounts on somebody who is being merged away", async () => {
    const vendor = await makeVendor();
    const [dale, survivor] = await Promise.all([person("Dale Woods", "dale.woods@wosg.example"), person("Dale A. Woods")]);
    const { batchId } = await stage(vendor.id, file(DALE));
    const outcome = await during(
      (tx) => tx.person.update({ where: { id: dale.id }, data: { mergedIntoId: survivor.id, primaryEmail: null } }),
      batchId,
    );
    expect(outcome).toBe("stale");
    expect(await prisma.accessRecord.count()).toBe(0);
  });

  it("cannot be a second import for the same vendor", async () => {
    const vendor = await makeVendor();
    const first = await stage(vendor.id, file(DALE));
    const second = await stage(vendor.id, file(DALE, PRIYA));
    const outcomes = await Promise.all([refusal(first.batchId), refusal(second.batchId)]);
    expect(outcomes.sort()).toEqual(["committed", "stale"]);
  });
});
