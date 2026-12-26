import type { AppRole, EmployeeStatus, Person, PersonType } from "@prisma/client";
import type { ReactElement } from "react";
import { prerenderToNodeStream } from "react-dom/static";
import { beforeEach, describe, expect, it, vi } from "vitest";
import DashboardPage from "@/app/page";
import {
  answerStaffList,
  applyStaffListCheck,
  compareStaffList,
  discardStaffListCheck,
  inspectStaffList,
} from "@/app/actions/staff";
import { linkRecordToPerson } from "@/app/actions/records";
import { closeReviewCycle, openReviewCycle, recordReviewOutcome } from "@/app/actions/reviews";
import { finishLeaverCase, startLeaverCase } from "@/app/actions/leavers";
import { GET as peopleExport } from "@/app/api/export/people/route";
import { GET as personExport } from "@/app/api/export/person/route";
import { GET as registerExport } from "@/app/api/export/register/route";
import AuditPage from "@/app/audit/page";
import ImportPage from "@/app/import/page";
import LeaversPage from "@/app/leavers/page";
import PeoplePage from "@/app/people/page";
import PersonPage from "@/app/people/[id]/page";
import StartLeaverPage from "@/app/people/[id]/leaver/page";
import StaffListsPage from "@/app/people/staff-list/page";
import StaffListCheckPage from "@/app/people/staff-list/[id]/page";
import RegisterPage from "@/app/register/page";
import RecordPage from "@/app/register/[id]/page";
import ReviewCyclePage from "@/app/reviews/[cycleId]/page";
import { employmentOf, peopleWithStatus } from "@/lib/flags";
import { listAge, peopleStanding, standingOf, STANDINGS, type Standing } from "@/lib/staff/standing";
import { fromDay, spellDay, toDay } from "@/lib/staff/read";
import { TEST_USER, asShown, makeVendor, press, prisma, resetDatabase } from "./helpers";

/** What each screen says about a staff list, and what its buttons do. */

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

let vendorId: string;
beforeEach(async () => {
  role = "ADMIN";
  await resetDatabase();
  vendorId = (await makeVendor()).id;
});

const TODAY = toDay(new Date());
const daysAgo = (days: number) => toDay(new Date(Date.now() - days * 86_400_000));
const inDays = (days: number) => daysAgo(-days);

type Page = (props: never) => Promise<ReactElement>;
/** A page as a browser gets it, once everything it waits for has arrived. */
async function open(page: Page, query = "", params: Record<string, string> = {}): Promise<string> {
  const searchParams = Promise.resolve(Object.fromEntries(new URLSearchParams(query)));
  const { prelude } = await prerenderToNodeStream(await page({ params: Promise.resolve(params), searchParams } as never));
  let html = "";
  for await (const chunk of prelude) html += chunk;
  return html.replaceAll("<!-- -->", "");
}
const words = (html: string) =>
  html.replace(/<[^>]*>/g, " ").replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ");

async function add(fullName: string, extra: Partial<Person> = {}, accounts = 1) {
  const primaryEmail = `${fullName.split(" ")[0].toLowerCase()}@wosg.example`;
  const { id } = await prisma.person.create({ data: { fullName, primaryEmail, employeeStatus: "ACTIVE", ...extra } });
  for (let i = 0; i < accounts; i++) {
    await prisma.accessRecord.create({
      data: { vendorId, personId: id, matchKey: `u:${id}-${i}`, rawUsername: `${fullName}-${i}` },
    });
  }
  return id;
}

/** Load a list the way its form does, and give back the check it leads to. */
async function compare(text: string, listDate = TODAY) {
  const mapping = JSON.stringify({ "Work Email": "email", Name: "name", Leaver: "status" });
  const url = await press((form) => compareStaffList({}, form), { text: `Name,Work Email,Leaver\n${text}`, mapping, listDate });
  return url!.split("/").at(-1)!;
}
const keyOn = (html: string) => /name="key" value="([^"]*)"/.exec(html)![1];
async function apply(checkId: string) {
  const key = keyOn(await open(StaffListCheckPage, "", { id: checkId }));
  return press(applyStaffListCheck, { checkId, key, accept: "on" });
}

describe("where somebody stands", () => {
  it("is the same whether one person is looked at or a list is made", async () => {
    const latest = fromDay("2026-12-01");
    const now = new Date("2026-12-25T09:00:00Z");
    const days = [null, "2026-11-30", "2026-12-01", "2026-12-24", "2026-12-25"].map((day) => (day ? fromDay(day) : null));
    const people = (["ACTIVE", "LEFT", "UNKNOWN"] as EmployeeStatus[]).flatMap((employeeStatus) =>
      (["EMPLOYEE", "CONTRACTOR"] as PersonType[]).flatMap((personType) =>
        days.flatMap((leaveDate) =>
          days.slice(0, 3).flatMap((lastSeenOnStaffList) =>
            [null, latest].map((missingFromStaffListSince) => ({
              employeeStatus, personType, leaveDate, lastSeenOnStaffList, missingFromStaffListSince,
            })),
          ),
        ),
      ),
    );
    await prisma.person.createMany({ data: people.map((p, i) => ({ ...p, fullName: `P${i}` })) });
    const everybody = await prisma.person.findMany();
    const names = (found: { fullName: string }[]) => found.map((p) => p.fullName).sort();

    // One in three has a live account, one a removed one, and one has none at all.
    await prisma.accessRecord.createMany({
      data: everybody.flatMap(({ id }, i) =>
        i % 3 === 2 ? [] : [{ vendorId, personId: id, matchKey: id, accountStatus: i % 3 ? "REMOVED" as const : "ACTIVE" as const }],
      ),
    });
    const liveAccounts = new Map(everybody.map(({ id }, i) => [id, i % 3 ? 0 : 1]));

    for (const standing of Object.keys(STANDINGS) as Standing[]) {
      const listed = await prisma.person.findMany({ where: peopleStanding(standing, latest, now) });
      expect(listed.length).toBeGreaterThan(0);
      const alike = everybody.filter((p) => standingOf(p, liveAccounts.get(p.id)!, latest, now) === standing);
      expect(names(listed)).toEqual(names(alike));
    }
    for (const status of ["ACTIVE", "LEFT", "UNKNOWN"] as const) {
      const listed = await prisma.person.findMany({ where: peopleWithStatus(status, now) });
      expect(names(listed)).toEqual(names(everybody.filter((p) => employmentOf(p, now) === status)));
    }
  });

  it("says when a list is due", () => {
    const now = new Date("2026-12-25T09:00:00Z");
    expect(listAge(fromDay("2026-12-25"), now)).toMatchObject({ words: "Today", due: false });
    expect(listAge(fromDay("2026-12-24"), now)).toMatchObject({ words: "Yesterday", due: false });
    expect(listAge(fromDay("2026-11-20"), now)).toMatchObject({ words: "35 days ago", due: false });
    expect(listAge(fromDay("2026-11-19"), now)).toMatchObject({ words: "36 days ago", due: true });
  });
});

describe("a staff list that has been compared", () => {
  /** Ann works here, Bob has left, and Cat is not on it. */
  async function compared() {
    const [ann, bob, cat] = [await add("Ann Lee"), await add("Bob Ray"), await add("Cat Orr")];
    const checkId = await compare("Ann Lee,ann@wosg.example,No\nBob Ray,bob@wosg.example,Yes");
    const row = async (personId: string) => (await prisma.staffListPerson.findFirstOrThrow({ where: { checkId, personId } })).id;
    return { ann, bob, cat, checkId, row, show: (query = "") => open(StaffListCheckPage, query, { id: checkId }) };
  }

  it("says who is who, and what applying it will do", async () => {
    const { show } = await compared();
    const text = words(await show());
    expect(text).toContain("Left, according to the list (1)");
    expect(text).toContain("Not on the list (1)");
    expect(text).toContain("Works here, as expected (1)");
    expect(text).toContain("1 marked as Left, 1 flagged as not on the staff list, 1 confirmed as working here");
  });

  it("can be longer than a vendor's file may be", async () => {
    await add("Ann Lee");
    const rows = Array.from({ length: 6_000 }, (_, i) => `Somebody ${i},person${i}@wosg.example,No`);
    const text = [...rows, "Ann Lee,ann@wosg.example,Yes"].join("\n");
    const pasted = new FormData();
    pasted.set("pasted", `Name,Work Email,Leaver\n${text}`);
    pasted.set("listDate", TODAY);
    expect(await inspectStaffList({}, pasted)).toMatchObject({ rowCount: 6_001 });
    expect(words(await open(StaffListCheckPage, "", { id: await compare(text) }))).toContain("Left, according to the list (1)");
  });

  it("can only be answered and applied by an admin", async () => {
    const { show } = await compared();
    expect(await show()).toContain("<button");
    role = "AUDITOR";
    const auditor = await show();
    expect(words(auditor)).toContain("Not on the list (1)");
    expect(auditor).not.toMatch(/<(button|form|input)/);
    role = "VENDOR_OWNER";
    expect(words(await show())).toContain("Not permitted");
    expect(words(await open(StaffListsPage))).toContain("Not permitted");
  });

  it("has no field called id, which would stop the browser saying which button was pressed", async () => {
    const { show } = await compared();
    expect(await show()).not.toContain('name="id"');
  });

  it("records an answer, and says what it needs when it cannot", async () => {
    const { show, checkId, cat, ann, row } = await compared();
    const answer = async (fields: Record<string, string>) => press(answerStaffList, { checkId, view: "missing=1", ...fields });

    let url = await answer({ chosen: await row(cat), decision: "HERE", note: " " });
    expect(url).toContain("problem=reason");
    expect(words(await show("problem=reason"))).toContain("Say why they still work here");
    expect(await answer({ decision: "LEFT" })).toContain("problem=nobody");
    expect(await answer({ chosen: await row(ann), decision: "LEFT" })).toContain("problem=nobody");

    url = await answer({ chosen: await row(cat), decision: "HERE", note: "On loan to Dubai" });
    expect(url).not.toContain("problem");
    expect(words(await show())).toContain("“On loan to Dubai”");
    await answer({ chosen: await row(cat), decision: "" });
    expect(words(await show())).not.toContain("Dubai");
  });

  it("only ever shows a message of its own", async () => {
    const { show } = await compared();
    for (const problem of ["constructor", "<b>hello</b>", "Your account is locked"]) {
      expect(await show(`problem=${encodeURIComponent(problem)}`)).toEqual(await show());
    }
  });

  it("says what it would change about leave dates and employee numbers, above the button as well as beside each person", async () => {
    const [jan, march] = [fromDay(inDays(31)), fromDay(inDays(90))];
    await add("New Date");
    await add("Same Date", { leaveDate: jan });
    await add("Moved Date", { leaveDate: march, hrReference: "17" });
    await add("Gone Before", { employeeStatus: "LEFT" });
    await add("Over Date", { leaveDate: fromDay(daysAgo(30)) });
    const { id: over } = await prisma.person.findFirstOrThrow({ where: { fullName: "Over Date" } });
    const mapping = { "Work Email": "email", Name: "name", Leaver: "status", Ends: "leaveDate" };
    const rows = [
      `New Date,new@wosg.example,No,${toDay(jan)}`,
      `Same Date,same@wosg.example,No,${toDay(jan)}`,
      `Moved Date,moved@wosg.example,No,${toDay(jan)}`,
      `Gone Before,gone@wosg.example,Yes,${daysAgo(60)}`,
      "Over Date,over@wosg.example,No,",
    ];
    const url = await press((form) => compareStaffList({}, form), {
      text: ["Name,Work Email,Leaver,Ends", ...rows].join("\n"), mapping: JSON.stringify(mapping), listDate: TODAY,
    });
    const checkId = url!.split("/").at(-1)!;
    const { id: chosen } = await prisma.staffListPerson.findFirstOrThrow({ where: { checkId, personId: over } });
    await press(answerStaffList, { checkId, chosen, decision: "HERE", note: "" });

    const text = words(await open(StaffListCheckPage, "", { id: checkId }));
    expect(text).toContain("Leave dates: 2 added, 1 changed, 1 taken away.");
    expect(text).toContain(`Also records leave date ${spellDay(jan)}`);
    expect(text).toContain(`leave date ${spellDay(jan)} instead of ${spellDay(march)}`);
    expect(text).toContain(`leave date ${spellDay(fromDay(daysAgo(60)))}`);
    expect(text).toContain(`no leave date instead of ${spellDay(fromDay(daysAgo(30)))}`);
  });

  it("counts down as people are answered for", async () => {
    const cat = await add("Cat Orr", { employeeStatus: "LEFT" });
    await add("Dan Poe", { employeeStatus: "LEFT" });
    const checkId = await compare("Cat Orr,cat@wosg.example,No\nDan Poe,dan@wosg.example,No");
    const show = async () => words(await open(StaffListCheckPage, "", { id: checkId }));
    expect(await show()).toContain("2 Need an answer");
    const { id: chosen } = await prisma.staffListPerson.findFirstOrThrow({ where: { checkId, personId: cat } });
    await press(answerStaffList, { checkId, chosen, decision: "HERE", note: "" });
    expect(await show()).toContain("1 Need an answer");
  });

  it("keeps a refusal in view, because the page goes back to the row it is about", async () => {
    const { show } = await compared();
    expect(await show("problem=taken")).toMatch(/<div role="alert" class="sticky [^>]*>.*already somebody else in the register/);
    expect(await show()).not.toContain('role="alert"');
  });

  it("goes on showing an account whose address has left until somebody is marked as Left for it", async () => {
    await add("Ann Lee");
    const elsewhere = await add("Zoe Gone", { primaryEmail: "zoe.gone@other.example" }, 0);
    const { id } = await prisma.accessRecord.create({
      data: { vendorId, matchKey: "u:zoe", rawUsername: "zoe", rawEmail: "zoe@wosg.example" },
    });
    const checkId = await compare("Ann Lee,ann@wosg.example,No\nZoe Gone,zoe@wosg.example,Yes");
    const show = async () => words(await open(StaffListCheckPage, "", { id: checkId }));
    expect(await show()).toMatch(/whose address the list says has left \(1\).* zoe .* Nobody yet/);

    await press(linkRecordToPerson, { id, mode: "link", personId: elsewhere });
    expect(await show()).toMatch(/whose address the list says has left \(1\).*[Ll]oad the list again.* Zoe Gone , who is not marked as Left/);
    await apply(checkId);
    expect(await show()).toContain("whose address the list says has left (1)");

    await prisma.person.update({ where: { id: elsewhere }, data: { employeeStatus: "LEFT" } });
    expect(await show()).not.toContain("whose address the list says has left");
  });

  it("is a record of what it did once applied, and nothing more can be done to it", async () => {
    const { show, checkId, bob } = await compared();
    expect(await apply(checkId)).toBe(`/people/staff-list/${checkId}`);
    const html = await show();
    expect(words(html)).toContain("Marked as Left (1)");
    expect(words(html)).toContain("by Test Runner");
    expect(html).not.toContain("<button");
    expect(await prisma.person.findUniqueOrThrow({ where: { id: bob } })).toMatchObject({ employeeStatus: "LEFT" });
    expect(words(await open(StaffListsPage))).toContain("Lists applied (1)");

    // Pressed twice, it has still been applied, so that is not a mistake to be told about.
    expect(await press(applyStaffListCheck, { checkId, key: "x" })).toBe(`/people/staff-list/${checkId}`);
    for (const late of [
      await press(answerStaffList, { checkId, chosen: "x", decision: "LEFT" }),
      await press(discardStaffListCheck, { checkId }),
    ]) {
      expect(late).toBe(`/people/staff-list/${checkId}?problem=applied`);
    }
    expect(words(await show("problem=applied"))).toContain("Nothing was changed, because this list had already been applied");
  });

  it("says so when it has gone", async () => {
    const { checkId } = await compared();
    expect(await press(discardStaffListCheck, { checkId })).toBe("/people/staff-list");
    for (const action of [applyStaffListCheck, answerStaffList, discardStaffListCheck]) {
      expect(await press(action, { checkId, chosen: "x", decision: "LEFT", key: "x" })).toBe("/people/staff-list?problem=gone");
    }
    expect(words(await open(StaffListsPage, "problem=gone"))).toContain("nothing was changed");
  });

  it("is turned down before anything else is asked, if it is older than the last", async () => {
    const { checkId } = await compared();
    await apply(checkId);
    const older = new FormData();
    older.set("pasted", "Name,Work Email,Leaver\nAnn Lee,ann@wosg.example,No");
    older.set("listDate", daysAgo(3));
    expect((await inspectStaffList({}, older)).error).toContain("an older one would undo what that found");
  });

  it("is not applied if something has moved since the page was opened", async () => {
    const { show, checkId, cat } = await compared();
    const key = keyOn(await show());
    await prisma.person.update({ where: { id: cat }, data: { employeeStatus: "LEFT" } });
    expect(await press(applyStaffListCheck, { checkId, key, accept: "on" })).toContain("problem=changed");
    expect(await prisma.staffListCheck.count({ where: { appliedAt: { not: null } } })).toBe(0);
  });
});

describe("the rest of the register, after a staff list", () => {
  it("shows somebody who is missing everywhere they appear, with the reason given", async () => {
    await add("Ann Lee");
    const cat = await add("Cat Orr", {}, 2);
    const checkId = await compare("Ann Lee,ann@wosg.example,No");
    const { id: chosen } = await prisma.staffListPerson.findFirstOrThrow({ where: { personId: cat } });
    await press(answerStaffList, { checkId, chosen, decision: "HERE", note: "On loan to Dubai" });
    await apply(checkId);

    const person = words(await open(PersonPage, "", { id: cat }));
    expect(person).toContain("Not on the staff list");
    expect(person).toContain("The reason given was “On loan to Dubai”");
    expect(words(await open(DashboardPage))).toContain("1 person has access, across 2 accounts, but the latest staff list does not");

    // The list of people and the file it is saved to.
    const list = await open(PeoplePage, "staffList=missing");
    expect(words(list)).toContain("1 person");
    expect(list).toContain("Cat Orr");
    expect(list).not.toContain("Ann Lee");
    const href = /href="(\/api\/export\/people[^"]*)"/.exec(list)![1].replace(/&amp;/g, "&");
    const file = await (await peopleExport(new Request(`http://localhost${href}`) as never)).text();
    expect(file.trim().split("\r\n")).toHaveLength(2);
    expect(file).toContain("Cat Orr");
  });

  it("counts somebody whose leave date has passed as having left, on every screen", async () => {
    const id = await add("Bob Ray", { leaveDate: fromDay(daysAgo(3)) });
    expect(words(await open(PersonPage, "", { id }))).toContain("has passed but they still hold 1 live account");
    expect(await open(PeoplePage, "status=LEFT")).toContain("Bob Ray");
    expect(await open(PeoplePage, "status=ACTIVE")).not.toContain("Bob Ray");
    expect(await open(LeaversPage)).toContain("Bob Ray");
  });

  it("flags the accounts of somebody whose leave date has passed since the last daily job, wherever they are shown", async () => {
    const id = await add("Bob Ray", { leaveDate: fromDay(daysAgo(1)), missingFromStaffListSince: fromDay(daysAgo(9)) }, 2);
    const overnight = async () => {
      await prisma.accessRecord.updateMany({ data: { flags: ["never_reviewed", "not_on_staff_list"] } });
    };
    const flags = async () => (await prisma.accessRecord.findMany()).map((r) => r.flags.filter((f) => f.startsWith("leaver") || f.startsWith("not_on")));

    await overnight();
    expect(words(await open(DashboardPage))).toContain("1 person has left and still hold access, across 2 accounts");
    await overnight();
    expect(words(await open(RegisterPage, "flag=leaver_with_access"))).toContain("2 accounts matching");
    await overnight();
    const download = async (route: typeof registerExport, query: string) =>
      (await (await route(new Request(`http://localhost/api/export?${query}`) as never)).text()).trim().split("\r\n").slice(1);
    expect(await download(registerExport, "flag=leaver_with_access")).toHaveLength(2);
    await overnight();
    expect(await download(personExport, `personId=${id}`)).toEqual(Array(2).fill(expect.stringContaining("leaver_with_access")));
    await overnight();
    expect(await open(PersonPage, "", { id })).toContain("Leaver with access</span>");
    const { id: recordId } = await prisma.accessRecord.findFirstOrThrow();
    await overnight();
    expect(await open(RecordPage, "", { id: recordId })).toContain("Leaver with access</span>");
    await overnight();
    const cycleId = (await press(openReviewCycle, { name: "Q1", type: "QUARTERLY", dueAt: "2027-12-31" }))!.split("/").at(-1)!;
    expect((await prisma.reviewItem.findMany()).every((i) => i.challenges.some((c) => c.includes("has left")))).toBe(true);
    await overnight();
    expect(await open(ReviewCyclePage, "", { cycleId })).toContain("Leaver with access</span>");
    expect(await flags()).toEqual([["leaver_with_access"], ["leaver_with_access"]]);
  });

  it("asks a reviewer about somebody who is not on the staff list", async () => {
    await add("Ann Lee");
    await add("Cat Orr");
    await apply(await compare("Ann Lee,ann@wosg.example,No"));
    await press(openReviewCycle, { name: "Q1", type: "QUARTERLY", dueAt: "2027-12-31" });
    const items = await prisma.reviewItem.findMany({ include: { accessRecord: { include: { person: true } } } });
    const asked = items.filter((i) => i.challenges.some((c) => c.includes("staff list")));
    expect(asked.map((i) => i.accessRecord.person?.fullName)).toEqual(["Cat Orr"]);
  });

  it("asks a reviewer about how things stand now, and keeps what they were asked with their answer", async () => {
    for (const name of ["Ann Lee", "Bob Ray", "Cat Orr"]) await add(name);
    await apply(await compare("Ann Lee,ann@wosg.example,No"));
    const cycleId = (await press(openReviewCycle, { name: "Q1", type: "QUARTERLY", dueAt: "2027-12-31" }))!.split("/").at(-1)!;
    const page = () => open(ReviewCyclePage, "", { cycleId });
    const [notListed, left] = [/<li>The latest staff list does not have the linked person/g, /<li>The linked person has left/g];
    expect((await page()).match(notListed)).toHaveLength(2);

    const cat = await prisma.reviewItem.findFirstOrThrow({ where: { accessRecord: { person: { fullName: "Cat Orr" } } } });
    await press(recordReviewOutcome, { ...asShown(await page(), `value="${cat.id}"`), outcome: "KEEP", notes: "On loan" });

    // The next list has everybody, and says that Ann has gone.
    await apply(await compare("Ann Lee,ann@wosg.example,Yes\nBob Ray,bob@wosg.example,No\nCat Orr,cat@wosg.example,No"));
    expect((await page()).match(notListed)).toHaveLength(1);
    expect((await page()).match(left)).toHaveLength(1);
    expect((await prisma.reviewItem.findUniqueOrThrow({ where: { id: cat.id } })).challenges.join()).toContain("latest staff list does not have the linked person");

    // Once it is closed, nothing about it changes any more.
    await press(closeReviewCycle, { cycleId, force: "1" });
    const closed = await page();
    await prisma.accessRecord.updateMany({ data: { flags: [], justification: "Runs the tills" } });
    expect(await page()).toContain("No justification recorded");
    expect((await page()).match(/<li>/g)).toEqual(closed.match(/<li>/g));
  });

  it("does not say that nobody has opened a leaver case once one has been finished, and leads to it", async () => {
    const id = await add("Ann Lee");
    const caseId = (await press(startLeaverCase, asShown(await open(StartLeaverPage, "", { id }))))!.split("/").at(-1)!;
    const { id: actionId } = await prisma.leaverAction.findFirstOrThrow({ where: { caseId } });
    await prisma.leaverAction.update({ where: { id: actionId }, data: { action: "RETAINED" } });
    await press(finishLeaverCase, { caseId });
    const html = await open(LeaversPage);
    expect(words(html)).toContain("People who have left but still hold access (1)");
    expect(words(html)).not.toContain("Nobody has opened a case");
    expect(words(html)).toMatch(/Ann Lee .* 1 Start leaver process Last case closed \d{4}-\d{2}-\d{2}/);
    expect(html.match(new RegExp(`href="/leavers/${caseId}"`, "g"))).toHaveLength(2);
  });

  it("does not offer an auditor the leaver process, or fail if they find its page", async () => {
    const id = await add("Ann Lee", { employeeStatus: "LEFT" });
    expect(words(await open(LeaversPage))).toContain("Start leaver process");
    role = "AUDITOR";
    expect(words(await open(LeaversPage))).toContain("Ann Lee");
    expect(words(await open(LeaversPage))).not.toContain("Start leaver process");
    expect(words(await open(StartLeaverPage, "", { id }))).toContain("Not permitted");
  });

  it("tells a contractor's page what will settle it, because their type is right already", async () => {
    const id = await add("Cody Orr", { personType: "CONTRACTOR", missingFromStaffListSince: fromDay(TODAY) });
    await add("Ann Lee");
    await apply(await compare("Ann Lee,ann@wosg.example,No"));
    const page = words(await open(PersonPage, "", { id }));
    expect(page).toContain("Not on the staff list");
    expect(page).not.toContain("change their person type");
    expect(page).toContain("answer “Contractor”");
  });

  it("asks for a list when there has not been one lately, and counts who has not been checked", async () => {
    await add("Ann Lee");
    expect(words(await open(DashboardPage))).toContain("has never been checked against a staff list");
    await apply(await compare("Ann Lee,ann@wosg.example,No", daysAgo(40)));
    expect(words(await open(DashboardPage))).toContain("last checked against the staff list for");
    await apply(await compare("Ann Lee,ann@wosg.example,No"));
    await add("New Starter");
    const html = await open(DashboardPage);
    expect(words(html)).not.toContain("only flagged if somebody marked them");
    expect(words(html)).toContain("Today Last staff list 1 People not checked yet");
    expect(html).toContain('href="/people?staffList=unchecked"');
    expect(words(await open(PeoplePage, "staffList=unchecked"))).toContain("1 person");
    // It is about everybody in the company, so a vendor owner is not shown it.
    role = "VENDOR_OWNER";
    expect(words(await open(DashboardPage))).not.toContain("staff list");
  });
});

it("shows everybody once, however many pages of people there are", async () => {
  await prisma.person.createMany({ data: Array.from({ length: 230 }, () => ({ fullName: "Same Name" })) });
  const seen: string[] = [];
  for (const page of [1, 2, 3]) {
    const html = await open(PeoplePage, `page=${page}`);
    expect(words(html)).toContain("230 people");
    for (const [, id] of html.matchAll(/href="\/people\/([0-9a-f-]{36})"/g)) seen.push(id);
  }
  expect([seen.length, new Set(seen).size]).toEqual([230, 230]);
});

it("shows every leaver and every case once, however many pages of each there are", async () => {
  const left = Array.from({ length: 120 }, (_, i) => ({ id: `left-${i}`, fullName: "Same Name", employeeStatus: "LEFT" as const }));
  await prisma.person.createMany({ data: left });
  await prisma.accessRecord.createMany({
    data: left.map(({ id }) => ({ vendorId, personId: id, matchKey: `u:${id}`, rawUsername: id })),
  });
  // Closed, so everybody is still waiting for another.
  const openedAt = new Date();
  await prisma.leaverCase.createMany({
    data: left.map(({ id }) => ({ id: `case-${id}`, personId: id, status: "CLOSED" as const, openedAt })),
  });
  const seen = { people: [] as string[], cases: [] as string[] };
  for (const page of [1, 2, 3]) {
    const html = await open(LeaversPage, `people=${page}&cases=2`);
    expect(words(html)).toContain("People who have left but still hold access (120)");
    seen.people.push(...[...html.matchAll(/href="\/people\/(left-\d+)"/g)].map(([, id]) => id));
    // Moving through one list leaves the other where it was.
    if (page < 3) expect(html).toContain(`href="/leavers?people=${page + 1}&amp;cases=2#people"`);
  }
  for (const page of [1, 2, 3]) {
    const [, html] = (await open(LeaversPage, `cases=${page}`)).split('id="cases"');
    seen.cases.push(...[...html.matchAll(/href="\/leavers\/(case-[^"]*)"/g)].map(([, id]) => id));
  }
  for (const ids of Object.values(seen)) expect([ids.length, new Set(ids).size]).toEqual([120, 120]);
});

it("shows the last page there is when the one asked for has gone", async () => {
  await prisma.person.createMany({
    data: Array.from({ length: 120 }, (_, i) => ({ id: `left-${i}`, fullName: `P${i}`, employeeStatus: "LEFT" as const })),
  });
  await prisma.accessRecord.createMany({
    data: Array.from({ length: 120 }, (_, i) => ({ vendorId, personId: `left-${i}`, matchKey: `u:${i}`, rawUsername: `user${i}` })),
  });
  await prisma.leaverCase.createMany({ data: Array.from({ length: 60 }, (_, i) => ({ personId: `left-${i}`, status: "CLOSED" as const })) });

  // Somebody on the last page is often dealt with, and then there is one page fewer.
  const leavers = words(await open(LeaversPage, "people=9&cases=9"));
  expect(leavers).toContain("101–120 of 120 Previous");
  expect(leavers).toContain("51–60 of 60 Previous");
  const people = await open(PeoplePage, "page=9");
  expect(words(people)).toContain("Page 2 of 2 Previous");
  expect([...people.matchAll(/href="\/people\/left-\d+"/g)]).toHaveLength(20);
  const register = await open(RegisterPage, "page=9");
  expect(words(register)).toContain("Page 3 of 3 Previous");
  expect(register).toContain("user");
  await prisma.auditEvent.createMany({
    data: Array.from({ length: 120 }, (_, i) => ({ entityType: "Person", entityId: `left-${i}` })),
  });
  expect(words(await open(AuditPage, "page=9"))).toContain("Page 2 of 2 Previous");

  const file = { sourceFilename: "file.csv", rowCount: 1 };
  await prisma.importBatch.createMany({
    data: Array.from({ length: 30 }, () => ({ ...file, vendorId, importedById: TEST_USER.id, status: "DISCARDED" as const })),
  });
  expect(words(await open(ImportPage, "page=9"))).toContain("Page 2 of 2 Previous");
  await prisma.staffListCheck.createMany({
    data: Array.from({ length: 30 }, (_, i) => ({
      ...file, sha256: "", summary: {}, listDate: fromDay(daysAgo(i)), loadedById: TEST_USER.id, appliedAt: new Date(),
    })),
  });
  expect(words(await open(StaffListsPage, "page=9"))).toContain("Page 2 of 2 Previous");
  for (const page of ["0", "-3", "x", "99999999999999999999"]) {
    expect(words(await open(PeoplePage, `page=${page}`))).toMatch(page.length > 9 ? /Page 2 of 2|Page 1 of 2/ : /Page 1 of 2/);
  }
});
