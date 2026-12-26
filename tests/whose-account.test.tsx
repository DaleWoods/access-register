import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { bulkStagedDecision, updateStagedRow } from "@/app/actions/imports";
import { mergePeople } from "@/app/actions/people";
import { linkRecordToPerson, markRecordRemoved } from "@/app/actions/records";
import ImportPreviewPage from "@/app/import/[batchId]/page";
import { commitImport } from "@/lib/import/commit";
import { plannedOutcome } from "@/lib/import/outcome";
import { stageImport, type StagedCanonical } from "@/lib/import/stage";
import { STANDARD_MAPPING, TEST_USER, makeVendor, press, prisma, resetDatabase } from "./helpers";

/**
 * Whose account it is, over several files and several months. One address is one
 * person, so nobody is ever made twice over, and somebody who has said that an
 * account is not theirs is not asked to say it again.
 */

vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw Object.assign(new Error("redirect"), { url });
  },
  notFound: () => {
    throw new Error("not found");
  },
}));
vi.mock("@/lib/auth/session", () => ({ getSession: async () => ({ ...TEST_USER, role: "ADMIN" }) }));

const HEAD = "username,email,name,role,status,last_login";
const file = (...rows: string[]) => `${[HEAD, ...rows].join("\n")}\n`;
const DALE = "dale.woods@wosg.example";
const EVERYDAY = `dwoods,${DALE},Dale Woods,User,Active,2026-08-01`;
const ADMIN = `dwoods-admin,${DALE},Dale Woods (Admin),Admin,Active,2026-08-01`;
const PAYROLL = `svc,${DALE},Payroll Service,Admin,Active,2026-08-01`;

async function stage(vendorId: string, text: string, extra: object = {}) {
  const staged = await stageImport({
    vendorId, instanceId: null, sourceFilename: "e.csv", text, mapping: STANDARD_MAPPING, userId: TEST_USER.id, ...extra,
  });
  if (!staged.ok) throw new Error(staged.errors.join("; "));
  return staged;
}
const commit = (batchId: string) => commitImport({ batchId, user: TEST_USER });
const load = async (vendorId: string, ...rows: string[]) => commit((await stage(vendorId, file(...rows))).batchId);
const row = (batchId: string, matchKey: string) =>
  prisma.stagedRow.findFirstOrThrow({ where: { batchId, canonical: { path: ["matchKey"], equals: matchKey } } });
const account = (vendorId: string, matchKey: string) =>
  prisma.accessRecord.findFirstOrThrow({ where: { vendorId, matchKey }, include: { person: true } });
const holder = async (vendorId: string, matchKey: string) => (await account(vendorId, matchKey)).person?.fullName ?? null;
const person = (fullName: string, primaryEmail: string | null = null) => prisma.person.create({ data: { fullName, primaryEmail } });
const everybody = async () => (await prisma.person.findMany({ orderBy: { fullName: "asc" } })).map((p) => p.fullName);
const bulk = (batchId: string, action: string, section = "new") => press(bulkStagedDecision, { batchId, section, action });
const decide = async (batchId: string, matchKey: string, action: string, extra: Record<string, string> = {}) =>
  press(updateStagedRow, { rowId: (await row(batchId, matchKey)).id, action, ...extra });

beforeEach(resetDatabase);

describe("two accounts with one address", () => {
  it("stay with one person when the bulk buttons are used, whichever is pressed first", async () => {
    await person("Dale Woods");
    for (const buttons of [["acceptExactNames", "createAll"], ["createAll", "acceptExactNames"]]) {
      const vendor = await makeVendor();
      const { batchId } = await stage(vendor.id, file(EVERYDAY, ADMIN));
      for (const button of buttons) await bulk(batchId, button);
      await commit(batchId);
      expect(await holder(vendor.id, "u:dwoods")).toBe("Dale Woods");
      // His name is not quite on it, so it waits for somebody to say so.
      expect(await holder(vendor.id, "u:dwoods-admin")).toBeNull();
    }
    expect(await everybody()).toEqual(["Dale Woods"]);
  });

  it("have the same person suggested, and the reason why, whichever vendor the other one is at", async () => {
    const [vendor, other] = [await makeVendor(), await makeVendor()];
    const { id } = await person("Dale Woods");
    const first = await stage(vendor.id, file(EVERYDAY));
    await bulk(first.batchId, "acceptExactNames");
    await commit(first.batchId);

    for (const [at, rows, because] of [
      [vendor.id, [EVERYDAY, ADMIN], "“dwoods” has the same address and is theirs"],
      [vendor.id, [ADMIN], "another account with the same address is theirs"],
      [other.id, [ADMIN], "another account with the same address is theirs"],
      [other.id, [ADMIN, EVERYDAY.replace(",User", ",Buyer")], "another account with the same address is theirs"],
    ] as const) {
      const { batchId } = await stage(at, file(...rows));
      const staged = await row(batchId, "u:dwoods-admin");
      expect(staged).toMatchObject({ suggestedPersonId: id, suggestedPersonScore: null, decidedPersonId: null });
      expect((staged.canonical as unknown as StagedCanonical).suggestedBecause).toBe(because);
      await bulk(batchId, "createAll");
      expect((await row(batchId, "u:dwoods-admin")).createPerson).toBe(false);
      const html = renderToStaticMarkup(
        await ImportPreviewPage({ params: Promise.resolve({ batchId }), searchParams: Promise.resolve({}) }),
      );
      expect(html).toContain(because);
    }
  });

  it("have nobody suggested when the names on them are two people's", async () => {
    const vendor = await makeVendor();
    const { id } = await person("Dale Woods");
    const { batchId } = await stage(vendor.id, file(EVERYDAY, PAYROLL));
    expect(await row(batchId, "u:dwoods")).toMatchObject({ suggestedPersonId: id });
    const payroll = await row(batchId, "u:svc");
    expect(payroll.suggestedPersonId).toBeNull();
    expect(payroll.errors.join()).toContain(`${DALE} is given for Dale Woods, Payroll Service.`);
    await bulk(batchId, "createAll");
    expect((await row(batchId, "u:svc")).createPerson).toBe(false);
  });

  it("are not given to two people by one button, though each has exactly somebody's name", async () => {
    const vendor = await makeVendor();
    const priya = await person("Priya Shah");
    await person("Dale Woods");
    const { batchId } = await stage(vendor.id, file(EVERYDAY, ADMIN.replace("Dale Woods (Admin)", "Priya Shah")));
    await bulk(batchId, "acceptExactNames");
    expect((await row(batchId, "u:dwoods")).decidedPersonId).toBeNull();
    // It is still offered, to somebody who has looked at that one.
    await decide(batchId, "u:dwoods-admin", "acceptSuggestion");
    expect((await row(batchId, "u:dwoods-admin")).decidedPersonId).toBe(priya.id);
  });

  it("have nobody suggested when they point to two people", async () => {
    const [vendor, other] = [await makeVendor(), await makeVendor()];
    await load(vendor.id, EVERYDAY, ADMIN);
    const [dale, priya] = [await person("Dale Woods"), await person("Dale Woods Senior")];
    for (const [matchKey, { id }] of [["u:dwoods", dale], ["u:dwoods-admin", priya]] as const) {
      await press(linkRecordToPerson, { id: (await account(vendor.id, matchKey)).id, personId: id });
    }
    const { batchId } = await stage(other.id, file(`dw,${DALE},Dale Woods,User,Active,`));
    const staged = await row(batchId, "u:dw");
    expect(staged.suggestedPersonId).toBeNull();
    expect(staged.errors.join()).toMatch(/point to Dale Woods( Senior)? and Dale Woods( Senior)?, so nobody is suggested/);
    await bulk(batchId, "createAll");
    expect((await row(batchId, "u:dw")).createPerson).toBe(false);
  });

  it("do not get a new person once somebody has been chosen for one of them", async () => {
    const vendor = await makeVendor();
    await person("Sam Till", "sam.till@wosg.example");
    const { batchId } = await stage(vendor.id, file(EVERYDAY, ADMIN, "jo,jo@wosg.example,Jo Bell,User,Active,"));
    await bulk(batchId, "createAll");
    await decide(batchId, "u:dwoods", "setPerson", { person: "Sam Till" });
    expect((await row(batchId, "u:dwoods-admin")).createPerson).toBe(false);
    expect((await row(batchId, "u:jo")).createPerson).toBe(true);
    // Pressing the button again does not bring them back either.
    await bulk(batchId, "createAll");
    expect((await row(batchId, "u:dwoods-admin")).createPerson).toBe(false);
    await commit(batchId);
    expect(await everybody()).toEqual(["Jo Bell", "Sam Till"]);
  });

  it.each<[string, (batchId: string) => Promise<unknown>]>([
    ["accepting every exact name", async (batchId) => {
      await decide(batchId, "u:dwoods-admin", "createPerson");
      await bulk(batchId, "acceptExactNames");
    }],
    ["including an account again that was skipped", async (batchId) => {
      await decide(batchId, "u:dwoods", "acceptSuggestion");
      await decide(batchId, "u:dwoods", "skip", { on: "1" });
      await decide(batchId, "u:dwoods-admin", "createPerson");
      await decide(batchId, "u:dwoods", "skip");
    }],
  ])("do not keep one that was asked for before somebody was chosen by %s", async (_how, choose) => {
    const vendor = await makeVendor();
    await person("Dale Woods");
    const { batchId } = await stage(vendor.id, file(EVERYDAY, ADMIN));
    await choose(batchId);
    await commit(batchId);
    expect(await everybody()).toEqual(["Dale Woods"]);
  });

  it("get a new person with the name the file gives, whichever of them has it", async () => {
    const vendor = await makeVendor();
    const { batchId } = await stage(vendor.id, file(`dw-admin,${DALE.replace(".", "")},,Admin,Active,`, EVERYDAY.replace(DALE, DALE.replace(".", ""))));
    await bulk(batchId, "createAll");
    await commit(batchId);
    // Made up from the address, it would be Dalewoods.
    expect(await everybody()).toEqual(["Dale Woods"]);
  });
});

describe("a file without addresses", () => {
  const NO_ADDRESS = [EVERYDAY, ADMIN].map((line) => line.replace(DALE, "").replace("2026-08", "2026-09"));

  it("goes by the ones on record, so two accounts still get one person", async () => {
    const vendor = await makeVendor();
    await load(vendor.id, EVERYDAY, ADMIN.replace(" (Admin)", ""));
    const { batchId } = await stage(vendor.id, file(NO_ADDRESS[0], NO_ADDRESS[1].replace(" (Admin)", "")));
    await bulk(batchId, "createAll", "changed");
    await commit(batchId);
    expect(await everybody()).toEqual(["Dale Woods"]);
    expect(await holder(vendor.id, "u:dwoods-admin")).toBe("Dale Woods");
  });

  it("finds whoever has the address on record, unless that has changed since the preview", async () => {
    const vendor = await makeVendor();
    await load(vendor.id, EVERYDAY.replace("Dale Woods", "D Woods"));
    await person("Dale Woods", DALE);
    const text = file(NO_ADDRESS[0].replace("Dale Woods", "D Woods"));
    const { batchId } = await stage(vendor.id, text);
    await bulk(batchId, "createAll", "changed");
    await prisma.accessRecord.updateMany({ data: { rawEmail: "someone.else@wosg.example" } });
    await expect(commit(batchId)).rejects.toMatchObject({ code: "stale" });
    await prisma.accessRecord.updateMany({ data: { rawEmail: DALE } });
    await commit(batchId);
    expect(await everybody()).toEqual(["Dale Woods"]);
    expect(await holder(vendor.id, "u:dwoods")).toBe("Dale Woods");
  });
});

describe("an account somebody has said is not theirs", () => {
  it("is remembered once the vendor starts giving it a username", async () => {
    const vendor = await makeVendor();
    await person("Dale Woods", DALE);
    const { batchId } = await stage(vendor.id, file(PAYROLL.replace("svc", "")));
    await decide(batchId, `e:${DALE}`, "clearPerson");
    await commit(batchId);
    await load(vendor.id, PAYROLL);
    expect(await holder(vendor.id, "u:svc")).toBeNull();
  });

  it("is remembered once somebody has given it a username, and the vendor a new address", async () => {
    const vendor = await makeVendor();
    await person("Dale Woods", DALE);
    const { batchId } = await stage(vendor.id, file(PAYROLL));
    await decide(batchId, "u:svc", "clearPerson");
    await commit(batchId);
    // Renamed by hand, so nothing the file calls it was ever declined.
    await prisma.accessRecord.updateMany({ data: { rawUsername: "payroll", matchKey: "u:payroll" } });
    await load(vendor.id, PAYROLL.replace("svc", "payroll"));
    expect(await holder(vendor.id, "u:payroll")).toBeNull();
  });

  it.each(["cleared in the preview", "unlinked on its own page"])("is remembered after a merge, when it was %s", async (how) => {
    const vendor = await makeVendor();
    const [dale, survivor] = [await person("Dale Woods", DALE), await person("Dale A Woods", "dale.a.woods@wosg.example")];
    const { batchId } = await stage(vendor.id, file(PAYROLL));
    if (how.startsWith("cleared")) await decide(batchId, "u:svc", "clearPerson");
    await commit(batchId);
    const { id } = await account(vendor.id, "u:svc");
    if (how.startsWith("unlinked")) await press(linkRecordToPerson, { id, mode: "unlink" });

    await press(mergePeople, { survivorId: survivor.id, mergedId: dale.id });
    await load(vendor.id, PAYROLL);
    expect(await holder(vendor.id, "u:svc")).toBeNull();
  });

  it("is remembered when it was given to somebody else, and then to nobody", async () => {
    const vendor = await makeVendor();
    await person("Dale Woods", DALE);
    await person("Priya Shah");
    const { batchId } = await stage(vendor.id, file(PAYROLL));
    await decide(batchId, "u:svc", "setPerson", { person: "Priya Shah" });
    await commit(batchId);
    expect(await holder(vendor.id, "u:svc")).toBe("Priya Shah");
    await press(linkRecordToPerson, { id: (await account(vendor.id, "u:svc")).id, mode: "unlink" });
    await load(vendor.id, PAYROLL);
    expect(await holder(vendor.id, "u:svc")).toBeNull();
  });

  it("says nothing about a different account with their address", async () => {
    const vendor = await makeVendor();
    const dale = await person("Dale Woods", DALE);
    const service = PAYROLL.replace("svc", "");
    const first = await stage(vendor.id, file(service));
    await decide(first.batchId, `e:${DALE}`, "clearPerson");
    await commit(first.batchId);

    // With a row of its own in the file, that account cannot be this new one.
    const { batchId } = await stage(vendor.id, file(service, EVERYDAY));
    expect(await row(batchId, "u:dwoods")).toMatchObject({ decidedPersonId: dale.id, canonical: { turnedDown: false } });
    await commit(batchId);
    expect(await holder(vendor.id, "u:dwoods")).toBe("Dale Woods");
    expect(await holder(vendor.id, `e:${DALE}`)).toBeNull();

    // Without one it could be either of two new ones, so somebody has to say.
    const other = await makeVendor();
    const again = await stage(other.id, file(service));
    await decide(again.batchId, `e:${DALE}`, "clearPerson");
    await commit(again.batchId);
    const both = await stage(other.id, file(EVERYDAY, ADMIN));
    for (const matchKey of ["u:dwoods", "u:dwoods-admin"]) {
      expect(await row(both.batchId, matchKey)).toMatchObject({ decidedPersonId: null, canonical: { turnedDown: true } });
    }
  });

  it("is not suggested to be theirs again either", async () => {
    const vendor = await makeVendor();
    const dale = await person("Dale Woods");
    await load(vendor.id, EVERYDAY, ADMIN);
    for (const matchKey of ["u:dwoods", "u:dwoods-admin"]) {
      await press(linkRecordToPerson, { id: (await account(vendor.id, matchKey)).id, personId: dale.id });
    }
    await press(linkRecordToPerson, { id: (await account(vendor.id, "u:dwoods-admin")).id, mode: "unlink" });
    const { batchId } = await stage(vendor.id, file(EVERYDAY, ADMIN));
    expect(await row(batchId, "u:dwoods-admin")).toMatchObject({ suggestedPersonId: dale.id, canonical: { turnedDown: true } });
    const html = renderToStaticMarkup(
      await ImportPreviewPage({ params: Promise.resolve({ batchId }), searchParams: Promise.resolve({}) }),
    );
    expect(html).toContain("matches the register exactly");
  });
});

describe("rows that could not be read", () => {
  it("are not committed if an account on one has been removed since, or put back", async () => {
    const vendor = await makeVendor();
    await load(vendor.id, "ann,,Ann Archer,User,Active,", "bob,,Bob Baker,User,Active,");
    const { batchId, summary } = await stage(vendor.id, file("ann,,Ann Archer,User,Active,", "bob,,Baker, Bob,User,Active,"));
    const { id } = await account(vendor.id, "u:bob");
    await press(markRecordRemoved, { id });
    await expect(commit(batchId)).rejects.toMatchObject({ code: "stale" });
    await prisma.accessRecord.update({ where: { id }, data: { accountStatus: "ACTIVE" } });
    const planned = await plannedOutcome(batchId, summary);
    expect(await commit(batchId)).toEqual(planned);
  });

  it("still say whose they are when the account has been given a username by hand", async () => {
    const vendor = await makeVendor();
    await load(vendor.id, ",priya.shah@wosg.example,Priya Shah,Support,Active,2026-08-01");
    await prisma.accessRecord.updateMany({ data: { rawUsername: "pshah", matchKey: "u:pshah", accountStatus: "REMOVED" } });
    const { summary } = await stage(vendor.id, file(",priya.shah@wosg.example,Priya Shah", "x,,X,User,Active,"));
    expect(summary).toMatchObject({ invalid: 1, removedUnread: 1, disappeared: 0 });
  });
});

it("does not write “not captured” over a login that was entered after the preview", async () => {
  const vendor = await makeVendor();
  await load(vendor.id, "ann,,Ann Archer,User,Active,Never");
  const { batchId } = await stage(vendor.id, file("ann,,Ann Archer,User,Active,"));
  await prisma.accessRecord.updateMany({ data: { lastLogin: new Date("2026-12-01") } });
  await expect(commit(batchId)).rejects.toMatchObject({ code: "stale" });
  expect(await account(vendor.id, "u:ann")).toMatchObject({ lastLogin: new Date("2026-12-01"), lastLoginState: "CAPTURED" });
});

it("says which account it is asking about, even when the file only says that it has gone", async () => {
  const vendor = await makeVendor();
  await person("Dale Woods");
  const choices = { status: { field: "accountStatus", statuses: { deleted: "REMOVED" } } };
  const text = file("dw77,,Dale Woods,User,Deleted,");
  await commit((await stage(vendor.id, text, { choices })).batchId);
  const { batchId } = await stage(vendor.id, text, { choices });
  const html = renderToStaticMarkup(
    await ImportPreviewPage({ params: Promise.resolve({ batchId }), searchParams: Promise.resolve({}) }),
  );
  const [, rows] = html.slice(html.indexOf('id="people"')).split("<tbody>");
  const cells = rows.slice(0, rows.indexOf("</tr>")).replace(/<[^>]+>/g, " ");
  expect(cells).toContain("dw77");
});
