import type { StaffDecision } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { refreshAllFlags } from "@/lib/flags";
import {
  answerSamePerson,
  applyStaffList,
  decideAboutPeople,
  discardStaffList,
  forgetOldNames,
  loadStaffList,
  planStaffList,
  StaffListRefused,
} from "@/lib/staff/check";
import { suggestStaffMapping } from "@/lib/staff/columns";
import { reasonsGiven } from "@/lib/staff/standing";
import { profileColumns } from "@/lib/import/columns";
import { parseTable } from "@/lib/import/parse";
import { fromDay, toDay } from "@/lib/staff/read";
import type { Tx } from "@/lib/db";
import { makeVendor, prisma, resetDatabase, TEST_USER } from "./helpers";

/** A staff list from file to flags, against a real database. */

const TODAY = toDay(new Date());
const daysAgo = (days: number) => toDay(new Date(Date.now() - days * 86_400_000));

let vendorId: string;
beforeEach(async () => {
  await resetDatabase();
  vendorId = (await makeVendor()).id;
});

async function addPerson(
  fullName: string,
  primaryEmail: string | null,
  extra: Record<string, unknown> = {},
  accounts = 1,
) {
  const person = await prisma.person.create({ data: { fullName, primaryEmail, ...extra } });
  for (let i = 0; i < accounts; i++) {
    await prisma.accessRecord.create({
      data: {
        vendorId,
        personId: person.id,
        matchKey: `u:${person.id}-${i}`,
        rawUsername: `${fullName}-${i}`,
        source: "CSV_EXPORT",
      },
    });
  }
  return person;
}

async function load(text: string, opts: { listDate?: string; onlyCurrentStaff?: boolean } = {}) {
  const table = parseTable(text);
  const mapping = suggestStaffMapping(profileColumns(table, new Date()));
  return loadStaffList({
    text,
    sourceFilename: "staff.csv",
    listDate: opts.listDate ?? TODAY,
    mapping,
    choices: {},
    onlyCurrentStaff: opts.onlyCurrentStaff ?? false,
    userId: TEST_USER.id,
  });
}

async function check(text: string, opts: Parameters<typeof load>[1] = {}) {
  const result = await load(text, opts);
  if (!result.ok) throw new Error(result.errors.join(" | "));
  return result.checkId;
}

async function plan(checkId: string) {
  const row = await prisma.staffListCheck.findUniqueOrThrow({ where: { id: checkId } });
  const result = await planStaffList(row);
  return {
    ...result,
    of: (name: string) => {
      const found = result.people.find((p) => p.person.fullName === name);
      if (!found) throw new Error(`${name} is not in the check`);
      return found;
    },
  };
}

async function apply(checkId: string, warningsAccepted = true) {
  const { key } = await plan(checkId);
  await applyStaffList({ checkId, key, warningsAccepted, user: TEST_USER });
}

const person = (id: string) => prisma.person.findUniqueOrThrow({ where: { id } });
const flagsOf = async (personId: string) =>
  (await prisma.accessRecord.findFirstOrThrow({ where: { personId } })).flags;

const HEAD = "Employee Number,Name,Work Email,Employment Status,Leave Date\n";

describe("checking people against a staff list", () => {
  it("reports every live account of somebody who has left or is not on the list", async () => {
    const [ann, bob, cat, dee] = [
      await addPerson("Ann Lee", "ann@wosg.example"),
      await addPerson("Bob Ray", "bob@wosg.example"),
      await addPerson("Cat Orr", "cat@wosg.example"),
      await addPerson("Dee Fox", "dee@wosg.example", { personType: "CONTRACTOR" }),
    ];
    const id = await check(
      `${HEAD}1,Ann Lee,ann@wosg.example,Active,\n2,Bob Ray,bob@wosg.example,Leaver,${daysAgo(10)}\n` +
        `9,Zed Kay,zed@wosg.example,Active,`,
    );
    // Nothing has happened yet.
    expect((await person(bob.id)).employeeStatus).toBe("UNKNOWN");

    await apply(id);
    expect(await person(ann.id)).toMatchObject({ employeeStatus: "ACTIVE", hrReference: "1" });
    expect(toDay((await person(ann.id)).lastSeenOnStaffList!)).toBe(TODAY);
    expect((await person(bob.id)).employeeStatus).toBe("LEFT");
    expect(toDay((await person(bob.id)).leaveDate!)).toBe(daysAgo(10));
    expect((await person(cat.id)).employeeStatus).toBe("UNKNOWN");
    expect(toDay((await person(cat.id)).missingFromStaffListSince!)).toBe(TODAY);

    expect(await flagsOf(ann.id)).not.toContain("leaver_with_access");
    expect(await flagsOf(bob.id)).toContain("leaver_with_access");
    expect(await flagsOf(cat.id)).toContain("not_on_staff_list");
    // A contractor was never going to be on it.
    expect(await flagsOf(dee.id)).not.toContain("not_on_staff_list");
  });

  it("changes nothing when the same list is applied again", async () => {
    await addPerson("Ann Lee", "ann@wosg.example");
    await addPerson("Bob Ray", "bob@wosg.example");
    const text = `${HEAD}1,Ann Lee,ann@wosg.example,Active,\n2,Bob Ray,bob@wosg.example,Leaver,`;
    await apply(await check(text));
    const about = () => prisma.auditEvent.count({ where: { entityType: "Person" } });
    const before = await about();

    const again = await check(text);
    expect((await plan(again)).people.map((p) => p.changes)).toEqual([{}, {}]);
    await apply(again);
    expect(await about()).toBe(before);
  });

  it("puts on record what changed, and says it came from the staff list", async () => {
    const ann = await addPerson("Ann Lee", "ann@wosg.example");
    const cat = await addPerson("Cat Orr", "cat@wosg.example");
    const id = await check(`${HEAD}1,Ann Lee,ann@wosg.example,Leaver,2026-03-31`);
    const { of } = await plan(id);
    await decideAboutPeople({ checkId: id, ids: [of("Cat Orr").id], decision: "HERE", note: "On secondment" });
    await apply(id);

    const events = await prisma.auditEvent.findMany({ where: { changeSource: "STAFF_LIST" } });
    expect(new Set(events.map((e) => e.correlationId)).size).toBe(1);
    const changes = (entityId: string) =>
      events.filter((e) => e.entityId === entityId).map((e) => [e.field, e.oldValue, e.newValue?.slice(0, 10)]);
    expect(changes(ann.id)).toEqual(
      expect.arrayContaining([
        ["employeeStatus", "UNKNOWN", "LEFT"],
        ["leaveDate", null, "2026-03-31"],
        ["hrReference", null, "1"],
      ]),
    );
    expect(changes(cat.id)).toContainEqual(["missingFromStaffListSince", null, TODAY]);
    expect(events.some((e) => e.entityId === cat.id && e.newValue?.endsWith(": On secondment"))).toBe(true);
    expect(events.find((e) => e.entityId === id)?.newValue).toContain("1 marked as Left, 1 flagged as not on the staff list");
  });

  it("clears the flag when somebody is back on a list, and when they turn out not to be staff", async () => {
    const ann = await addPerson("Ann Lee", "ann@wosg.example");
    const cat = await addPerson("Cat Orr", "cat@wosg.example");
    await apply(await check(`${HEAD}9,Zed Kay,zed@wosg.example,Active,`, { listDate: daysAgo(30) }));
    expect(await flagsOf(ann.id)).toContain("not_on_staff_list");

    const next = await check(`${HEAD}1,Ann Lee,ann@wosg.example,Active,`);
    const { of } = await plan(next);
    expect(toDay(of("Cat Orr").missingSince!)).toBe(daysAgo(30));
    await decideAboutPeople({ checkId: next, ids: [of("Cat Orr").id], decision: "CONTRACTOR", note: "" });
    await apply(next);

    expect(await flagsOf(ann.id)).not.toContain("not_on_staff_list");
    expect(await flagsOf(cat.id)).not.toContain("not_on_staff_list");
    expect(await person(cat.id)).toMatchObject({ personType: "CONTRACTOR", missingFromStaffListSince: null });
    // And the list after that does not ask again.
    const later = await plan(await check(`${HEAD}1,Ann Lee,ann@wosg.example,Active,`));
    expect(later.people.map((p) => p.person.fullName)).toEqual(["Ann Lee"]);
  });

  it("leaves out people with no live account, and says how many", async () => {
    await addPerson("Old Hand", "old@wosg.example", {}, 0);
    const id = await check(`${HEAD}9,Zed Kay,zed@wosg.example,Active,`);
    expect((await plan(id)).people).toEqual([]);
    const { summary } = await prisma.staffListCheck.findUniqueOrThrow({ where: { id } });
    expect(summary).toMatchObject({ withoutAccounts: 1, strangers: 1 });
  });

  it("does not expect somebody who starts after the list was drawn up", async () => {
    await addPerson("New Start", "new@wosg.example", { startDate: new Date(`${TODAY}T00:00:00Z`) });
    const id = await check(`${HEAD}9,Zed Kay,zed@wosg.example,Active,`, { listDate: daysAgo(3) });
    expect((await plan(id)).people).toEqual([]);
  });

  it("does not look for somebody whose leave date has passed", async () => {
    await addPerson("Gone Already", "gone@wosg.example", {
      employeeStatus: "ACTIVE",
      leaveDate: new Date(`${daysAgo(10)}T00:00:00Z`),
    });
    expect((await plan(await check(`${HEAD}9,Zed Kay,zed@wosg.example,Active,`))).people).toEqual([]);
  });

  it("never gives one address or one number to two people", async () => {
    const people = [await addPerson("Sam Hill", "sam@one.example"), await addPerson("Sam Hill", "sam@two.example")];
    await apply(
      await check(
        "Employee ID,Work Email,UPN,Name,Status\n5,sam@one.example,sam@wosg.example,Sam Hill,Active\n" +
          "5,sam@two.example,sam@wosg.example,Sam Hill,Active",
      ),
    );
    for (const { id } of people) {
      expect(await person(id)).toMatchObject({ employeeStatus: "ACTIVE", alternateEmails: [], hrReference: null });
    }
  });

  it("points out unlinked accounts that belong to a leaver", async () => {
    const account = (rawEmail: string) =>
      prisma.accessRecord.create({
        data: { vendorId, matchKey: `e:${rawEmail}`, rawEmail, source: "CSV_EXPORT" },
      });
    const gone = await account("bob@wosg.example");
    await account("ann@wosg.example");
    const id = await check(
      `${HEAD}1,Ann Lee,ann@wosg.example,Active,\n2,Bob Ray,bob@wosg.example,Leaver,`,
    );
    const { summary } = await prisma.staffListCheck.findUniqueOrThrow({ where: { id } });
    expect(summary).toMatchObject({ unlinked: 2, unlinkedLeft: [gone.id] });
  });
});

describe("loading a list", () => {
  it("refuses a day that has not come, and one older than the last", async () => {
    await addPerson("Ann Lee", "ann@wosg.example");
    const text = `${HEAD}1,Ann Lee,ann@wosg.example,Active,`;
    const tomorrow = daysAgo(-1);
    expect(await load(text, { listDate: tomorrow })).toMatchObject({ ok: false });
    expect(await load(text, { listDate: "soon" })).toMatchObject({ ok: false });
    await apply(await check(text, { listDate: daysAgo(2) }));
    expect(await load(text, { listDate: daysAgo(3) })).toMatchObject({ ok: false });
    expect(await load(text, { listDate: daysAgo(2) })).toMatchObject({ ok: true });
  });

  it("refuses until every question is answered", async () => {
    expect(await load(`Work Email,Status\nann@wosg.example,Inactive`)).toMatchObject({
      ok: false,
      errors: ["Choose what “Inactive” in “Status” means."],
    });
    expect(await load(`Work Email\nann@wosg.example`)).toMatchObject({ ok: false });
    expect(await load(`Work Email\nann@wosg.example`, { onlyCurrentStaff: true })).toMatchObject({ ok: true });
    expect(await prisma.staffListCheck.count()).toBe(1);
  });

  it("keeps decisions when the list is loaded again, unless the list now says otherwise", async () => {
    const [ann, cat] = [
      await addPerson("Ann Lee", "typo@wosg.example"),
      await addPerson("Cat Orr", "cat@wosg.example"),
    ];
    const text = `${HEAD}1,Ann Lee,ann@wosg.example,Active,`;
    const first = await check(text);
    const { of } = await plan(first);
    await decideAboutPeople({
      checkId: first,
      ids: [of("Ann Lee").id, of("Cat Orr").id],
      decision: "PARTNER",
      note: "Agency",
    });
    await prisma.person.update({ where: { id: ann.id }, data: { primaryEmail: "ann@wosg.example" } });

    const second = await plan(await check(text));
    expect(second.of("Cat Orr")).toMatchObject({ decision: "PARTNER", note: "Agency" });
    expect(second.of("Ann Lee")).toMatchObject({ decision: null, note: "", effect: "confirmed" });
    expect(await prisma.staffListCheck.count()).toBe(1);
    expect(cat.id).toBe(second.of("Cat Orr").person.id);
  });
});

describe("an answer that says the list is wrong", () => {
  const row = `1,Ann Lee,ann@wosg.example,Leaver,2026-03-31`;
  const text = `${HEAD}${row}\n9,Zed Kay,zed@wosg.example,Active,`;
  const answer = async (checkId: string, decision: StaffDecision | null, note = "") => {
    const { id } = (await plan(checkId)).of("Ann Lee");
    expect(await decideAboutPeople({ checkId, ids: [id], decision, note })).toBeNull();
  };

  it("stands for as long as the list goes on saying the same", async () => {
    const ann = await addPerson("Ann Lee", "ann@wosg.example");
    const first = await check(text, { listDate: daysAgo(60) });
    await answer(first, "HERE", "Moved to Zurich");
    await apply(first);

    const second = await check(text, { listDate: daysAgo(30) });
    expect((await plan(second)).of("Ann Lee")).toMatchObject({
      decision: "HERE",
      note: "Moved to Zurich",
      effect: "flagged",
    });
    await apply(second);
    expect((await person(ann.id)).employeeStatus).toBe("ACTIVE");
    expect(await flagsOf(ann.id)).toContain("not_on_staff_list");

    // Once it says something else, that is news.
    const third = await check(text.replace("2026-03-31", daysAgo(5)));
    expect((await plan(third)).of("Ann Lee")).toMatchObject({ decision: null, note: "", effect: "marked-left" });
    await discardStaffList(third);

    // And it can be taken back, which loading the list again does not undo.
    const fourth = await check(text);
    await answer(fourth, null);
    expect((await plan(await check(text))).of("Ann Lee")).toMatchObject({ decision: null, effect: "marked-left" });
  });

  it("leaves nothing more to do about somebody who turned out to be a contractor", async () => {
    const ann = await addPerson("Ann Lee", "ann@wosg.example");
    const first = await check(text, { listDate: daysAgo(30) });
    await answer(first, "CONTRACTOR");
    await apply(first);
    expect(await person(ann.id)).toMatchObject({ personType: "CONTRACTOR", employeeStatus: "UNKNOWN" });
    expect((await plan(await check(text))).of("Ann Lee")).toMatchObject({ effect: "agreed", changes: {} });
  });

  it("is asked for again where the list was not clear who it meant", async () => {
    await addPerson("Ann Lee", "ann@wosg.example", { hrReference: "7" });
    const unsure = `${HEAD}1,Ann Lee,ann@wosg.example,Active,`;
    const first = await check(unsure, { listDate: daysAgo(30) });
    await answer(first, "HERE");
    await apply(first);
    expect((await plan(await check(unsure))).of("Ann Lee")).toMatchObject({ decision: null, effect: "unanswered" });
  });

  it("does not outlast what it was an answer to", async () => {
    await addPerson("Ann Lee", "ann@wosg.example", { hrReference: "7" });
    // First somebody else's number, and then a leave date that contradicts the status.
    await answer(await check(`${HEAD}1,Ann Lee,ann@wosg.example,Active,`), "HERE");
    const again = await check(`${HEAD}7,Ann Lee,ann@wosg.example,Active,2026-03-31`);
    expect((await plan(again)).of("Ann Lee")).toMatchObject({ finding: "UNCLEAR", decision: null });
  });

  it.each([
    ["HERE", "Moved to Zurich"],
    ["CONTRACTOR", ""],
  ] as const)("does not overrule a leave date recorded since then (%s)", async (decision, note) => {
    const ann = await addPerson("Ann Lee", "ann@wosg.example");
    const first = await check(text, { listDate: daysAgo(60) });
    await answer(first, decision, note);
    await apply(first);
    // Now she really does go, and somebody records it on her page.
    const leaveDate = fromDay(daysAgo(10));
    await prisma.person.update({ where: { id: ann.id }, data: { leaveDate } });

    const second = await check(text);
    expect((await plan(second)).of("Ann Lee")).toMatchObject({ decision: null, note: "", effect: "unanswered", changes: {} });
    await apply(second);
    await refreshAllFlags();
    expect((await person(ann.id)).leaveDate).toEqual(leaveDate);
    expect(await flagsOf(ann.id)).toContain("leaver_with_access");
    // Nor does it look as if it was said about this list.
    const kept = await prisma.staffListPerson.findFirstOrThrow({ where: { checkId: second, personId: ann.id } });
    expect(kept).toMatchObject({ decision: null, note: "", outcome: "unanswered" });
  });

  it("has to be given again if their record is changed before the list is applied", async () => {
    const ann = await addPerson("Ann Lee", "ann@wosg.example");
    const checkId = await check(text);
    await answer(checkId, "HERE", "Moved to Zurich");
    await prisma.person.update({ where: { id: ann.id }, data: { leaveDate: fromDay(daysAgo(10)) } });
    const found = (await plan(checkId)).of("Ann Lee");
    expect(found).toMatchObject({ lapsed: true, decision: null, effect: "unanswered" });

    // With a reason, as before.
    expect(await decideAboutPeople({ checkId, ids: [found.id], decision: "HERE", note: "" })).toBe("reason");
    await answer(checkId, "HERE", "That date was a mistake");
    expect((await plan(checkId)).of("Ann Lee")).toMatchObject({
      lapsed: false, note: "That date was a mistake", effect: "flagged", changes: { leaveDate: null },
    });
  });

  it("is not lost when the wrong file is loaded first, or when their record is merged into another", async () => {
    const ann = await addPerson("Ann Lee", "ann@wosg.example");
    const first = await check(text, { listDate: daysAgo(30) });
    await answer(first, "HERE", "Moved to Zurich");
    await apply(first);

    await check(`${HEAD}9,Zed Kay,zed@wosg.example,Active,`);
    const same = { decision: "HERE", note: "Moved to Zurich", effect: "flagged" };
    expect((await plan(await check(text))).of("Ann Lee")).toMatchObject(same);

    // Twice over, so that it has to be followed.
    const held = { alternateEmails: ["ann@wosg.example"], employeeStatus: "ACTIVE" };
    const [middle, last] = [await addPerson("Anne Lee", null), await addPerson("Anna Lee", "anna@wosg.example", held)];
    await prisma.person.update({ where: { id: ann.id }, data: { primaryEmail: null, mergedIntoId: middle.id } });
    await prisma.person.update({ where: { id: middle.id }, data: { mergedIntoId: last.id } });
    await prisma.staffListCheck.deleteMany({ where: { appliedAt: null } });
    expect((await plan(await check(text))).of("Anna Lee")).toMatchObject(same);
  });

  it.each([
    ["LEFT", ""],
    ["CONTRACTOR", ""],
    ["HERE", "On leave"],
  ] as const)("is asked for again once the list has somebody who could be them (%s)", async (decision, note) => {
    await addPerson("Ann Lee", "ann@wosg.example", { hrReference: "7" });
    const others = `${HEAD}9,Zed Kay,zed@wosg.example,Active,`;
    await answer(await check(others), decision, note);
    const found = (await plan(await check(`${others}\n1,Ann Lee,a.lee@wosg.example,Active,`))).of("Ann Lee");
    expect(found).toMatchObject({ candidate: { number: "1" }, decision: null, note: "", effect: "flagged" });

    // Or somebody else than before.
    const unsure = `${HEAD}1,Ann Lee,ann@wosg.example,Active,`;
    await answer(await check(unsure), decision, note);
    expect((await plan(await check(unsure))).of("Ann Lee")).toMatchObject({ decision });
    const another = (await plan(await check(unsure.replace("1,Ann Lee", "2,Zoe New")))).of("Ann Lee");
    expect(another).toMatchObject({ candidate: { number: "2" }, decision: null, effect: "unanswered" });
  });

  it("needs a reason whenever they will still be flagged", async () => {
    await addPerson("Ann Lee", "ann@wosg.example", { hrReference: "7" });
    const checkId = await check(`${HEAD}1,Ann Lee,ann@wosg.example,Active,`);
    const { id } = (await plan(checkId)).of("Ann Lee");
    expect(await answerSamePerson({ checkId, id, same: false })).toBeNull();
    expect(await decideAboutPeople({ checkId, ids: [id], decision: "HERE", note: " " })).toBe("reason");
    await answer(checkId, "HERE", "On secondment");
    expect((await plan(checkId)).of("Ann Lee")).toMatchObject({ effect: "flagged", note: "On secondment" });
  });

  it("does not explain a later absence", async () => {
    const ann = await addPerson("Ann Lee", "ann@wosg.example");
    const without = `${HEAD}9,Zed Kay,zed@wosg.example,Active,`;
    const first = await check(without, { listDate: daysAgo(90) });
    await answer(first, "HERE", "Not in HR yet");
    await apply(first);
    await apply(await check(without, { listDate: daysAgo(75) }));
    expect(await reasonsGiven([ann.id])).toEqual(new Map([[ann.id, "Not in HR yet"]]));

    await apply(await check(`${HEAD}1,Ann Lee,ann@wosg.example,Active,`, { listDate: daysAgo(60) }));
    await apply(await check(without, { listDate: daysAgo(30) }));
    expect(await reasonsGiven([ann.id])).toEqual(new Map());
  });
});

describe("loading it again", () => {
  const text = `${HEAD}5,Cat Orr,cat.orr@wosg.example,Active,\n6,Dee Fox,dee.fox@wosg.example,Active,`;

  it("still knows who somebody was recognised as, if the list still has them", async () => {
    await addPerson("Cat Orr", "cat@old.example");
    await addPerson("Dee Fox", "dee@old.example");
    const first = await check(text);
    const before = await plan(first);
    await answerSamePerson({ checkId: first, id: before.of("Cat Orr").id, same: true });
    await answerSamePerson({ checkId: first, id: before.of("Dee Fox").id, same: false });

    // Dee's entry is a different one this time, so that answer was about somebody else.
    const again = await plan(await check(text.replace("6,Dee Fox,dee.fox", "7,Dee Fox,d.fox")));
    expect(again.of("Cat Orr")).toMatchObject({ samePerson: true, effect: "confirmed" });
    expect(again.of("Dee Fox")).toMatchObject({ samePerson: null, candidate: { number: "7" } });
  });

  it("says which rows it could not read", async () => {
    await addPerson("Cat Orr", "cat.orr@wosg.example");
    const { warnings } = await plan(await check(`${text}\n7,Fay, Ltd,fay@wosg.example,Active,,\n8,Gil, Jr,gil@wosg.example,Active,,`));
    expect(warnings).toEqual([
      "2 rows could not be read: 4 and 5. Anybody on them looks as if they are not on the list.",
    ]);
  });
});

describe("what is kept of the list", () => {
  /** Everything the database holds that came from the check, as text. */
  const everything = async () =>
    JSON.stringify([
      await prisma.staffListCheck.findMany(),
      await prisma.staffListPerson.findMany(),
      await prisma.person.findMany(),
      await prisma.auditEvent.findMany(),
      await prisma.appSetting.findMany(),
    ]);
  const text =
    `${HEAD}1,Ann Lee,ann@wosg.example,Active,\n77,Zed Kay,zed@wosg.example,Active,\n` +
    `88,Cat Orr,cat.orr@wosg.example,Active,`;

  it("never stores anybody who has nothing to do with the register", async () => {
    await addPerson("Ann Lee", "ann@wosg.example");
    await check(text);
    expect(await everything()).not.toMatch(/zed|Kay|"77"/i);
  });

  it("forgets a suggested name when the list is applied or thrown away", async () => {
    await addPerson("Cat Orr", "someone@old.example");
    const thrownAway = await check(text);
    expect(await everything()).toContain("cat.orr@wosg.example");
    await discardStaffList(thrownAway);
    expect(await everything()).not.toContain("cat.orr@wosg.example");

    await apply(await check(text));
    expect(await everything()).not.toContain("cat.orr@wosg.example");
  });

  it("forgets it after a day in any case, but not somebody who has been recognised", async () => {
    await addPerson("Cat Orr", "someone@old.example");
    await addPerson("Zed Kay", "other@old.example");
    const id = await check(text);
    const { of } = await plan(id);
    await answerSamePerson({ checkId: id, id: of("Cat Orr").id, same: true });
    expect(await forgetOldNames()).toBe(0);

    await prisma.staffListCheck.update({
      where: { id },
      data: { loadedAt: new Date(Date.now() - 25 * 3_600_000) },
    });
    expect(await forgetOldNames()).toBe(1);
    const after = await plan(id);
    expect(after.of("Zed Kay").candidate).toBeNull();
    expect(await answerSamePerson({ checkId: id, id: of("Zed Kay").id, same: true })).toBe("forgotten");
    expect(after.of("Cat Orr").effect).toBe("confirmed");
  });
});

describe("is this them?", () => {
  it("is asked before the people the list has nobody like", async () => {
    for (const name of ["Ann Lee", "Bob Ray", "Cat Orr"]) {
      await addPerson(name, `${name.split(" ")[0].toLowerCase()}@wosg.example`);
    }
    const checkId = await check(`${HEAD}2,Bob Ray,bobby@wosg.example,Active,\n4,Dan Poe,dan@wosg.example,Active,`);
    const order = async () => (await plan(checkId)).people.map((p) => p.person.fullName);
    expect(await order()).toEqual(["Bob Ray", "Ann Lee", "Cat Orr"]);
    // Nobody moves while somebody is working down the page.
    const { id } = (await plan(checkId)).of("Bob Ray");
    await answerSamePerson({ checkId, id, same: false });
    expect(await order()).toEqual(["Bob Ray", "Ann Lee", "Cat Orr"]);
  });

  it("records what the list says once somebody has said yes", async () => {
    const cat = await addPerson("Cat Orr", "cat@old.example");
    const id = await check(`${HEAD}5,Cat Orr,cat.orr@wosg.example,Leaver,2026-05-31`);
    const row = (await plan(id)).of("Cat Orr");
    expect(row).toMatchObject({ section: "missing", effect: "flagged", candidate: { name: "Cat Orr" } });

    expect(await answerSamePerson({ checkId: id, id: row.id, same: true })).toBeNull();
    expect((await plan(id)).of("Cat Orr")).toMatchObject({ section: "missing", effect: "marked-left" });
    await apply(id);
    expect(await person(cat.id)).toMatchObject({
      employeeStatus: "LEFT",
      hrReference: "5",
      alternateEmails: ["cat.orr@wosg.example"],
    });
    expect(await prisma.staffListPerson.findFirst()).toMatchObject({ finding: "LEFT", outcome: "marked-left" });
  });

  it("will not say that one entry is two people", async () => {
    await addPerson("Cat Orr", "cat@one.example");
    await addPerson("Cat Orr", "cat@two.example");
    const id = await check(`${HEAD}5,Cat Orr,cat.orr@wosg.example,Active,`);
    const [one, two] = (await plan(id)).people;
    expect(await answerSamePerson({ checkId: id, id: one.id, same: true })).toBeNull();
    expect(await answerSamePerson({ checkId: id, id: two.id, same: true })).toBe("taken");
    expect(await answerSamePerson({ checkId: id, id: one.id, same: null })).toBeNull();
    expect(await answerSamePerson({ checkId: id, id: two.id, same: true })).toBeNull();
  });
});

describe("applying it", () => {
  const refusal = async (attempt: Promise<void>) => {
    const error = await attempt.then(
      () => null,
      (e: unknown) => e,
    );
    return error instanceof StaffListRefused ? error.code : error;
  };

  it("writes nothing if anything has moved since the page was opened", async () => {
    const [ann, bob] = [
      await addPerson("Ann Lee", "ann@wosg.example"),
      await addPerson("Bob Ray", "bob@wosg.example"),
    ];
    const id = await check(
      `${HEAD}1,Ann Lee,ann@wosg.example,Active,\n2,Bob Ray,bob@wosg.example,Leaver,`,
    );
    const { key } = await plan(id);
    await prisma.person.update({ where: { id: bob.id }, data: { employeeStatus: "LEFT" } });
    expect(await refusal(applyStaffList({ checkId: id, key, warningsAccepted: true, user: TEST_USER }))).toBe(
      "changed",
    );
    expect((await person(ann.id)).employeeStatus).toBe("UNKNOWN");
    expect(await prisma.auditEvent.count()).toBe(0);

    // The page now shows where things stand, and that can be applied.
    await apply(id);
    expect((await person(ann.id)).employeeStatus).toBe("ACTIVE");
  });

  it("leaves out somebody edited since the list was read", async () => {
    const cat = await addPerson("Cat Orr", "typo@wosg.example");
    const id = await check(`${HEAD}5,Zed Kay,zed@wosg.example,Active,`);
    await prisma.person.update({ where: { id: cat.id }, data: { primaryEmail: "cat@wosg.example" } });
    expect((await plan(id)).of("Cat Orr")).toMatchObject({ section: "edited", changes: {} });
    await apply(id);
    expect((await person(cat.id)).missingFromStaffListSince).toBeNull();
  });

  it("is only ever applied once, even if two people press the button together", async () => {
    await addPerson("Ann Lee", "ann@wosg.example");
    const id = await check(`${HEAD}1,Ann Lee,ann@wosg.example,Active,`);
    const { key } = await plan(id);
    const attempt = () => refusal(applyStaffList({ checkId: id, key, warningsAccepted: true, user: TEST_USER }));
    expect((await Promise.all([attempt(), attempt()])).sort()).toEqual(["applied", null]);
    expect(await discardStaffList(id)).toBe("applied");
    expect(await discardStaffList("no-such-list")).toBe("gone");
    expect(await prisma.auditEvent.count({ where: { entityType: "StaffListCheck" } })).toBe(1);
  });

  /** Applies it while something else is halfway through changing one of the people on it. */
  async function applyDuring(checkId: string, change: (tx: Tx) => Promise<unknown>, meanwhile?: () => Promise<unknown>) {
    const { key } = await plan(checkId);
    const pause = () => new Promise((resolve) => setTimeout(resolve, 200));
    let applying: Promise<unknown>;
    let other: Promise<unknown> | undefined;
    await prisma.$transaction(async (tx) => {
      await change(tx);
      applying = refusal(applyStaffList({ checkId, key, warningsAccepted: true, user: TEST_USER }));
      await pause();
      other = meanwhile?.();
      await pause();
    });
    return [await applying!, await other];
  }

  it("does not bring somebody back who is being marked as Left at that moment", async () => {
    const ann = await addPerson("Ann Lee", "ann@wosg.example");
    const id = await check(`${HEAD}1,Ann Lee,ann@wosg.example,Active,`);
    const [result] = await applyDuring(id, (tx) =>
      tx.person.update({ where: { id: ann.id }, data: { employeeStatus: "LEFT" } }),
    );
    expect(result).toBe("changed");
    expect(await person(ann.id)).toMatchObject({ employeeStatus: "LEFT", hrReference: null });
  });

  it("does not keep an answer that came too late to count", async () => {
    const cat = await addPerson("Cat Orr", "cat@wosg.example");
    const id = await check(`${HEAD}5,Zed Kay,zed@wosg.example,Active,`);
    const { id: line } = (await plan(id)).of("Cat Orr");
    const [result, answer] = await applyDuring(
      id,
      (tx) => tx.person.update({ where: { id: cat.id }, data: { department: "Retail" } }),
      () => decideAboutPeople({ checkId: id, ids: [line], decision: "LEFT", note: "" }),
    );
    expect([result, answer]).toEqual([null, "applied"]);
    expect(await prisma.staffListPerson.findUniqueOrThrow({ where: { id: line } })).toMatchObject({
      outcome: "flagged",
      decision: null,
    });
  });

  it("needs somebody to accept anything that suggests the wrong list", async () => {
    for (let i = 0; i < 6; i++) await addPerson(`Missing Number${i}`, `m${i}@wosg.example`);
    const id = await check(`${HEAD}1,Zed Kay,zed@wosg.example,Active,`);
    const { key, warnings } = await plan(id);
    expect(warnings).toHaveLength(1);
    expect(await refusal(applyStaffList({ checkId: id, key, warningsAccepted: false, user: TEST_USER }))).toBe(
      "warnings",
    );
    await applyStaffList({ checkId: id, key, warningsAccepted: true, user: TEST_USER });
    const { summary } = await prisma.staffListCheck.findUniqueOrThrow({ where: { id } });
    expect(summary).toMatchObject({ acceptedWarnings: warnings });
  });

  it("notices when people who have left are listed as working here", async () => {
    for (let i = 0; i < 4; i++) {
      await addPerson(`Gone Number${i}`, `g${i}@wosg.example`, { employeeStatus: "LEFT" });
    }
    const rows = [0, 1, 2, 3].map((i) => `${i},Gone Number${i},g${i}@wosg.example,Active,`);
    const { warnings, people } = await plan(await check(HEAD + rows.join("\n")));
    expect(warnings[0]).toContain("4 of the 4 people already marked as Left");
    expect(people.every((p) => p.section === "back" && p.effect === "unanswered")).toBe(true);
  });

  it("counts somebody whose leave date has passed as marked already", async () => {
    const leaveDate = new Date(`${daysAgo(20)}T00:00:00Z`);
    for (let i = 0; i < 3; i++) {
      await addPerson(`Gone Number${i}`, `g${i}@wosg.example`, { employeeStatus: "ACTIVE", leaveDate });
    }
    const rows = [0, 1, 2].map((i) => `${i + 1},Gone Number${i},g${i}@wosg.example,Active,`);
    const { warnings } = await plan(await check(HEAD + rows.join("\n")));
    expect(warnings[0]).toContain("3 of the 3 people already marked as Left");
  });

  it("writes all of it or none of it", async () => {
    const ann = await addPerson("Ann Lee", "ann@wosg.example");
    const id = await check(`${HEAD}1,Ann Lee,ann@wosg.example,Active,`);
    const { key } = await plan(id);
    // The audit trail is written last. If it cannot be, nothing else may stand.
    await prisma.$executeRawUnsafe(
      `CREATE OR REPLACE FUNCTION refuse_audit() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'no'; END $$ LANGUAGE plpgsql`,
    );
    await prisma.$executeRawUnsafe(
      `CREATE TRIGGER refuse_audit BEFORE INSERT ON "AuditEvent" FOR EACH ROW EXECUTE FUNCTION refuse_audit()`,
    );
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(
        applyStaffList({ checkId: id, key, warningsAccepted: true, user: TEST_USER }),
      ).rejects.toThrow();
    } finally {
      quiet.mockRestore();
      await prisma.$executeRawUnsafe(`DROP TRIGGER refuse_audit ON "AuditEvent"`);
      await prisma.$executeRawUnsafe(`DROP FUNCTION refuse_audit()`);
    }
    expect((await person(ann.id)).employeeStatus).toBe("UNKNOWN");
    expect((await prisma.staffListCheck.findUniqueOrThrow({ where: { id } })).appliedAt).toBeNull();
  });
});

describe("a leave date that has passed", () => {
  it("raises the leaver flag on the day after, with nobody touching the register", async () => {
    const [today, gone] = [
      await addPerson("Last Day", "last@wosg.example", {
        employeeStatus: "ACTIVE",
        leaveDate: new Date(`${TODAY}T00:00:00Z`),
      }),
      await addPerson("Gone Yesterday", "gone@wosg.example", {
        employeeStatus: "ACTIVE",
        leaveDate: new Date(`${daysAgo(1)}T00:00:00Z`),
      }),
    ];
    await refreshAllFlags();
    expect(await flagsOf(today.id)).not.toContain("leaver_with_access");
    expect(await flagsOf(gone.id)).toContain("leaver_with_access");
  });
});

describe("rows that could be about somebody else", () => {
  type Held = [fullName: string, primaryEmail: string | null, extra?: Record<string, unknown>];
  const DANA: Held = ["Dana Cole", "dana.cole@wosg.example"];
  const JOHN: Held = ["John Smith", "john.smith@wosg.example"];
  const NUMBERED = "Employee Number,Name,Work Email,Employment Status,Leave Date";

  it.each<[string, Held[], string, string[], string]>([
    [
      "has an old address of theirs, under a name with nothing in common",
      [["Dana Cole", "dana.cole@wosg.example", { alternateEmails: ["oxford@wosg.example"] }]],
      "Display name,Work Email,Employment Status",
      ["Dana Cole,dana.cole@wosg.example,Leaver", "Kai Boyd,oxford@wosg.example,Active"],
      "Kai Boyd",
    ],
    [
      "has their address, which has their own name in it, under somebody else's",
      [JOHN],
      "Name,Work Email,Employment Status",
      ["Priya Shah,john.smith@wosg.example,Leaver", "Ann Lee,ann.lee@wosg.example,Active"],
      "Priya Shah",
    ],
    [
      "still signs in with it, now that it is somebody else's",
      [JOHN],
      "displayName,mail,userPrincipalName,accountEnabled",
      ["Priya Shah,priya.shah@wosg.example,john.smith@wosg.example,True", "Ann Lee,ann.lee@wosg.example,ann.lee@wosg.example,True"],
      "Priya Shah",
    ],
    [
      "has their address under a new number, on a list with no names",
      [["Dana Cole", "dana.cole@wosg.example", { hrReference: "10100" }]],
      "Employee Number,Work Email,Employment Status",
      ["10100,dana.cole@wosg.example,Terminated", "30900,dana.cole@wosg.example,Active"],
      "30900",
    ],
    [
      "has their address under a new number, with an initial in the name",
      [["Dana Cole", "dana.cole@wosg.example", { hrReference: "10100" }]],
      NUMBERED,
      ["10100,Dana Cole,dana.cole@wosg.example,Terminated,", "30900,Dana J Cole,dana.cole@wosg.example,Active,"],
      "30900",
    ],
    [
      "has their name, and is not clear itself",
      [["Dana Cole", "dana@one.example"]],
      NUMBERED,
      ["10100,Dana Cole,dana@one.example,Terminated,2026-11-25", "30900,Dana Cole,dana@two.example,Active,2026-11-25"],
      "30900",
    ],
    [
      "has their name, and an address that somebody else had",
      [["Dana Cole", "dana.cole@wosg.example", { hrReference: "10100" }], ["Priya Shah", "manager@wosg.example"]],
      NUMBERED,
      ["10100,Dana Cole,,Terminated,", "30900,Dana Cole,manager@wosg.example,Active,"],
      "",
    ],
    [
      "has their number under a name that only happens to have theirs inside it",
      [["John Smith", "john.smith@wosg.example", { hrReference: "7" }]],
      NUMBERED,
      ["7,Mary Johnson,mary.johnson@other.example,Leaver,2026-11-30"],
      "Mary Johnson",
    ],
    [
      "has the name on only one of their rows",
      [["D Cole", "dana.cole@one.example"]],
      NUMBERED,
      ["10050,,dana.cole@one.example,Terminated,", "10100,Dana Cole,dana.cole@one.example,Terminated,", "30900,Dana Cole,,Active,"],
      "30900",
    ],
  ])("asks, and does nothing until somebody says, when another row %s", async (_name, held, head, rows, who) => {
    const [subject] = await Promise.all(held.map((details) => addPerson(...details)));
    for (const order of [rows, [...rows].reverse()]) {
      const found = (await plan(await check([head, ...order].join("\n")))).of(subject.fullName);
      expect(found).toMatchObject({ effect: "unanswered", changes: {} });
      if (who) expect([found.candidate?.name, found.candidate?.number]).toContain(who);
    }
  });

  it("does not take somebody else's row for theirs when they are on the list as gone themselves", async () => {
    await addPerson("John Smith", "john.smith@wosg.example", { hrReference: "7" });
    const rows = `${NUMBERED}\n7,Mary Johnson,mary.johnson@other.example,Active,\n,John Smith,john.smith@wosg.example,Leaver,2026-11-30`;
    const john = (await plan(await check(rows))).of("John Smith");
    expect(john).toMatchObject({ finding: "LEFT", effect: "unanswered", changes: {}, candidate: { name: "Mary Johnson" } });
  });

  it("goes by the address of somebody the register only knows by it", async () => {
    await addPerson("Dw1", "dw1@wosg.example");
    const found = (await plan(await check("Name,Work Email,Status\nDale Woods,dw1@wosg.example,Active"))).of("Dw1");
    expect(found).toMatchObject({ effect: "confirmed", candidate: null });
  });
});

describe("files as other programs write them", () => {
  it("reads a list that Excel saved without the empty cells at the end of its rows", async () => {
    // Excel leaves off the last comma for every 16 rows in which nobody has anything in the last column.
    const people = Array.from({ length: 48 }, (_, i) => `person${i}@wosg.example`);
    for (const [i, email] of people.entries()) await addPerson(`Person ${i}`, email);
    const rows = people.map((email, i) => `${1001 + i},${email}${i < 15 ? "," : ""}${i === 4 ? "2026-11-30" : ""}`);
    const { people: found } = await plan(await check(["Employee Number,Work Email,Leave Date", ...rows].join("\n")));
    expect(found.filter((p) => p.effect === "confirmed")).toHaveLength(47);
    expect(found.filter((p) => p.effect === "marked-left")).toHaveLength(1);
  });

  it("recognises the work email that ADP calls Work Contact", () => {
    const text = "Associate ID,Payroll Name,Work Contact: Work Email,Emergency Contact: Work Email,Position Status\nA1,\"Cole, Dana\",dana@wosg.example,kin@other.example,Active";
    expect(suggestStaffMapping(profileColumns(parseTable(text), new Date()))).toEqual({
      "Associate ID": "number", "Payroll Name": "name", "Work Contact: Work Email": "email", "Position Status": "status",
    });
  });
});
