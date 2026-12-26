import { Prisma, type AppRole } from "@prisma/client";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { closeReviewCycle, openReviewCycle, recordReviewOutcome } from "@/app/actions/reviews";
import { GET as reviewExport } from "@/app/api/export/review/route";
import ReviewsPage from "@/app/reviews/page";
import ReviewCyclePage from "@/app/reviews/[cycleId]/page";
import { saveSettings } from "@/lib/settings";
import { TEST_USER, asShown, makeVendor, press, prisma, resetDatabase } from "./helpers";

/**
 * A review covers every live account, so its page has to work for thousands of
 * them. Shown all at once, five thousand stopped the live server.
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

/** A review of so many accounts at each vendor. The one called Mine belongs to whoever is signed in. */
async function reviewOf(vendors: Record<string, number>) {
  for (const [name, length] of Object.entries(vendors)) {
    const { id: vendorId } = await makeVendor({ name, ...(name === "Mine" ? { ownerUserId: TEST_USER.id } : {}) });
    await prisma.accessRecord.createMany({
      data: Array.from({ length }, (_, i) => {
        const rawUsername = `${name.toLowerCase()}${String(i).padStart(3, "0")}`;
        return { vendorId, rawUsername, matchKey: `u:${rawUsername}`, role: "Admin" };
      }),
    });
  }
  const url = await press(openReviewCycle, { name: "Q4 2026", type: "QUARTERLY", dueAt: "2027-12-31" });
  return url!.split("/").pop()!;
}

const params = (query: string) => Promise.resolve(Object.fromEntries(new URLSearchParams(query)));
const open = async (cycleId: string, query = "") =>
  renderToStaticMarkup(await ReviewCyclePage({ params: Promise.resolve({ cycleId }), searchParams: params(query) }));
const accounts = (html: string) => [...html.matchAll(/class="link font-mono"[^>]*>([^<]*)</g)].map(([, name]) => name);
/** The accounts under each of the two headings. */
function lists(html: string) {
  const [before, done = ""] = html.split('id="done"');
  return { todo: accounts(before.split('id="todo"')[1] ?? ""), done: accounts(done) };
}
const link = (html: string, words: string) =>
  new RegExp(`href="/reviews/[^"?]*\\?([^"#]*)[^"]*"[^>]*>${words}<`).exec(html)?.[1].replace(/&amp;/g, "&");
const vendorNamed = async (name: string) => (await prisma.vendor.findUniqueOrThrow({ where: { name } })).id;
const itemOf = (cycleId: string, rawUsername: string) =>
  prisma.reviewItem.findFirstOrThrow({ where: { cycleId, accessRecord: { rawUsername } } });

/** Answer for one account on a page of the review, and say where that leads. */
async function answer(cycleId: string, query: string, rawUsername: string, outcome = "KEEP") {
  const { id } = await itemOf(cycleId, rawUsername);
  const url = await press(recordReviewOutcome, { ...asShown(await open(cycleId, query), `value="${id}"`), outcome });
  return url!.split("?")[1] ?? "";
}

describe("a long review", () => {
  it("shows fifty at a time, and every account once", async () => {
    const cycleId = await reviewOf({ Adyen: 70, Jira: 65 });
    const seen: string[][] = [];
    for (let next: string | undefined = ""; next !== undefined; ) {
      const html = await open(cycleId, next);
      seen.push(lists(html).todo);
      next = link(html, "Next");
    }
    expect(seen.map((page) => page.length)).toEqual([50, 50, 35]);
    expect(new Set(seen.flat()).size).toBe(135);
    expect(seen.flat()).toEqual([...seen.flat()].sort());
  });

  it("moves an answered account out of the way, and shows the latest answer first", async () => {
    const cycleId = await reviewOf({ Jira: 3 });
    await answer(cycleId, "", "jira001");
    await answer(cycleId, "", "jira000", "DOWNGRADE");
    expect(lists(await open(cycleId))).toEqual({ todo: ["jira002"], done: ["jira000", "jira001"] });
    expect(await open(cycleId)).toContain("Still to review (1)");
    await answer(cycleId, "", "jira002");
    expect(await open(cycleId)).toContain("Every account has been reviewed.");
  });

  it("stays where somebody was working", async () => {
    const cycleId = await reviewOf({ Adyen: 60, Jira: 60 });
    const query = `vendor=${await vendorNamed("Jira")}&todo=2`;
    const after = await answer(cycleId, query, "jira050");
    expect(Object.fromEntries(new URLSearchParams(after))).toEqual(Object.fromEntries(new URLSearchParams(query)));
    expect(lists(await open(cycleId, after)).todo).toEqual(Array.from({ length: 9 }, (_, i) => `jira0${51 + i}`));
  });

  it("goes back a page once the last account on one has been answered", async () => {
    const cycleId = await reviewOf({ Jira: 51 });
    const after = await answer(cycleId, "todo=2", "jira050");
    expect(lists(await open(cycleId, after)).todo).toHaveLength(50);
    expect(lists(await open(cycleId, "todo=99&done=99"))).toMatchObject({ todo: { length: 50 }, done: ["jira050"] });
  });

  it("shows a changed answer where it has moved to", async () => {
    const cycleId = await reviewOf({ Jira: 60 });
    const early = new Date("2026-01-01");
    await prisma.reviewItem.updateMany({ where: { cycleId }, data: { outcome: "KEEP", reviewedAt: early, reviewerUserId: TEST_USER.id } });
    const last = lists(await open(cycleId, "done=2")).done[9];
    const after = await answer(cycleId, "done=2", last, "DOWNGRADE");
    expect(lists(await open(cycleId, after)).done[0]).toBe(last);
  });

  it("can be narrowed to one vendor from its progress", async () => {
    const cycleId = await reviewOf({ Adyen: 2, Jira: 2 });
    const query = link(await open(cycleId), "Jira")!;
    const html = await open(cycleId, query);
    expect(lists(html).todo).toEqual(["jira000", "jira001"]);
    expect(html).toContain("Showing only Jira");
    // The figures at the top are still about the whole review.
    expect(html).toMatch(/>4<\/div><div[^>]*>Accounts in cycle/);
    expect(html).toContain(`href="/reviews/${cycleId}">Show every vendor<`);
  });

});

describe("an answer that is not saved", () => {
  const formFor = async (cycleId: string, query: string, rawUsername: string) =>
    asShown(await open(cycleId, query), `value="${(await itemOf(cycleId, rawUsername)).id}"`);
  const record = async (form: Record<string, string>) => (await press(recordReviewOutcome, form))!.split("?")[1] ?? "";

  it("is asked for again at the top, wherever the account has gone", async () => {
    const cycleId = await reviewOf({ Jira: 60 });
    const old = await formFor(cycleId, "todo=2", "jira055");
    await answer(cycleId, "todo=2", "jira055", "REMOVE");
    const refused = await record({ ...old, outcome: "KEEP" });
    expect((await itemOf(cycleId, "jira055")).outcome).toBe("REMOVE");

    const html = await open(cycleId, refused);
    expect(html).toContain("Nothing was saved for jira055 at Jira");
    // Once, before both lists. It was the only one in the second, which is not shown empty.
    expect(accounts(html.split('id="todo"')[0])).toEqual(["jira055"]);
    expect(lists(html)).toEqual({ todo: [0, 1, 2, 3, 4, 6, 7, 8, 9].map((i) => `jira05${i}`), done: [] });
    expect(html).toContain("Still to review (59)");
    expect(html).not.toContain("Reviewed (0)");

    const after = await record({ ...asShown(html, `value="${old.itemId}"`), outcome: "KEEP" });
    expect((await itemOf(cycleId, "jira055")).outcome).toBe("KEEP");
    expect(await open(cycleId, after)).not.toContain("Nothing was saved");
  });

  it("was about something that has changed since it was shown", async () => {
    const cycleId = await reviewOf({ Jira: 1 });
    const { id: personId } = await prisma.person.create({ data: { fullName: "Ann Lee" } });
    const changes = [
      { role: "Owner" },
      { permissionLevel: "Full control" },
      { accountStatus: "DISABLED" as const },
      { justification: "Runs the tills" },
      { lastLogin: new Date("2026-12-01"), lastLoginState: "CAPTURED" as const },
      { personId },
      { flags: ["not_on_staff_list"] },
    ];
    for (const data of changes) {
      const old = await formFor(cycleId, "", "jira000");
      await prisma.accessRecord.updateMany({ data });
      const html = await open(cycleId, await record(old));
      expect([data, html.includes("Nothing was saved for jira000")]).toEqual([data, true]);
      expect(html).not.toContain("Nothing in this cycle is assigned");
      expect((await itemOf(cycleId, "jira000")).outcome).toBeNull();
    }
    expect(await record(await formFor(cycleId, "", "jira000"))).toBe("");
    expect(await itemOf(cycleId, "jira000")).toMatchObject({
      outcome: "KEEP",
      asReviewed: {
        person: "Ann Lee",
        role: "Owner",
        permissionLevel: "Full control",
        accountStatus: "DISABLED",
        justification: "Runs the tills",
      },
      challenges: expect.arrayContaining([expect.stringContaining("latest staff list")]),
    });
  });

  it("is not one that is sent twice, or that says nothing new", async () => {
    const cycleId = await reviewOf({ Jira: 1 });
    for (const outcome of ["KEEP", "REMOVE"]) {
      const form = { ...(await formFor(cycleId, "", "jira000")), outcome, notes: "checked" };
      expect([await record(form), await record(form)]).toEqual(["", ""]);
      expect(await itemOf(cycleId, "jira000")).toMatchObject({ outcome, notes: "checked" });
    }
  });

  it("came after the review was closed", async () => {
    const cycleId = await reviewOf({ Jira: 2 });
    const old = await formFor(cycleId, "", "jira001");
    await press(closeReviewCycle, { cycleId, force: "1" });
    const html = await open(cycleId, await record({ ...old, outcome: "REMOVE" }));
    expect(html).toContain("Nothing was saved for jira001 at Jira");
    expect(html).toContain("closed before your answer was saved");
    // There is nothing to press, so it does not ask for it again.
    expect(html).not.toContain("answer again");
    expect(html).not.toContain("<form");
    expect(lists(html).todo).toEqual(["jira000", "jira001"]);
    expect(await prisma.accessRecord.count({ where: { accountStatus: "REMOVED" } })).toBe(0);
  });
});

describe("a vendor owner", () => {
  it("sees their own accounts, and how the others are getting on if they may", async () => {
    const cycleId = await reviewOf({ Mine: 2, Theirs: 2 });
    role = "VENDOR_OWNER";
    const html = await open(cycleId, `vendor=${await vendorNamed("Theirs")}`);
    expect(lists(html)).toEqual({ todo: [], done: [] });
    const all = await open(cycleId);
    expect(lists(all).todo).toEqual(["mine000", "mine001"]);
    expect(all).toContain("Your accounts still to review (2)");
    // Their figures are there to be seen, but lead nowhere.
    expect(all).toContain("Theirs");
    expect(link(all, "Theirs")).toBeUndefined();

    await saveSettings({ vendorOwnerAggregateAccess: false });
    const own = await open(cycleId);
    expect(own).not.toContain("Theirs");
    expect(own).toMatch(/>2<\/div><div[^>]*>Your accounts</);
  });

  it("is told what is overdue of theirs, if theirs is all they may see", async () => {
    const cycleId = await reviewOf({ Mine: 2, Theirs: 2 });
    await prisma.reviewCycle.updateMany({ data: { dueAt: new Date("2026-12-01") } });
    expect(await open(cycleId)).toContain("with 4 accounts still unreviewed.");
    await saveSettings({ vendorOwnerAggregateAccess: false });
    expect(await open(cycleId)).toContain("with 4 accounts still unreviewed.");
    role = "VENDOR_OWNER";
    expect(await open(cycleId)).toContain("with 2 of your accounts still unreviewed.");
    await answer(cycleId, "", "mine000");
    expect(await progress()).toEqual(["1/2"]);
    await answer(cycleId, "", "mine001");
    // It is late, but not because of them.
    expect(await open(cycleId)).not.toContain("Overdue");
    role = "ADMIN";
    expect(await open(cycleId)).toContain("with 2 accounts still unreviewed.");
  });
});

describe("closing a review", () => {
  const close = async (cycleId: string, more: Record<string, string> = {}) =>
    press(closeReviewCycle, { ...asShown(await open(cycleId), "Close cycle"), ...more });
  const events = (entityId: string) => prisma.auditEvent.findMany({ where: { entityId, newValue: { contains: "closed" } } });

  it("wants somebody to say so if accounts have not been reviewed", async () => {
    const cycleId = await reviewOf({ Jira: 3 });
    await answer(cycleId, "", "jira001");
    const html = await open(cycleId);
    expect(/<input[^>]*name="force"[^>]*>/.exec(html)![0]).toMatch(/ required=""/);
    expect(html).toContain("2 accounts not reviewed");
    await expect(close(cycleId)).rejects.toThrow("2 account(s) have not been reviewed yet");

    await close(cycleId, { force: "1" });
    const closed = await open(cycleId);
    expect(closed).toContain("Not reviewed (2)");
    expect(closed).not.toContain("<form");
    expect((await events(cycleId)).map((e) => e.newValue)).toEqual(["cycle closed with 2 account(s) unreviewed"]);
  });

  it("happens once", async () => {
    const cycleId = await reviewOf({ Jira: 1 });
    await answer(cycleId, "", "jira000");
    const form = asShown(await open(cycleId), "Close cycle");
    await Promise.all([press(closeReviewCycle, form), press(closeReviewCycle, form)]);
    const { closedAt } = await prisma.reviewCycle.findUniqueOrThrow({ where: { id: cycleId } });
    await press(closeReviewCycle, form);
    expect(await prisma.reviewCycle.findUniqueOrThrow({ where: { id: cycleId } })).toMatchObject({ status: "CLOSED", closedAt });
    expect(await events(cycleId)).toHaveLength(1);
  });

  it("counts an answer that is being saved at that moment", async () => {
    const cycleId = await reviewOf({ Jira: 2 });
    const { id } = await itemOf(cycleId, "jira000");
    const form = asShown(await open(cycleId), `value="${id}"`);
    const pause = () => new Promise((resolve) => setTimeout(resolve, 200));
    let both: Promise<unknown>[] = [];
    await prisma.$transaction(async (tx) => {
      // The answer has seen that the review is open by the time it gets to this.
      await tx.$queryRaw`SELECT 1 FROM "ReviewItem" WHERE id = ${id} FOR UPDATE`;
      both = [press(recordReviewOutcome, form)];
      await pause();
      both.push(press(closeReviewCycle, { cycleId, force: "1" }));
      await pause();
    });
    await Promise.all(both);
    expect((await itemOf(cycleId, "jira000")).outcome).toBe("KEEP");
    expect((await events(cycleId)).map((e) => e.newValue)).toEqual(["cycle closed with 1 account(s) unreviewed"]);
  });
});

describe("the record of a review", () => {
  const button = async (cycleId: string, query = "") =>
    /href="(\/api\/export\/review[^"]*)"/.exec(await open(cycleId, query))![1].replace(/&amp;/g, "&");
  const exported = async (cycleId: string, query = "") => download(await button(cycleId, query));
  async function download(href: string) {
    const response = await reviewExport(new Request(`http://localhost${href}`) as never);
    const [above, rows] = (await response.text()).split("\r\n\r\n");
    const [head, ...lines] = rows.trim().split("\r\n").map((line) => line.split(","));
    return { above, lines: lines.map((line) => Object.fromEntries(line.map((cell, i) => [head[i], cell]))) };
  }

  it("has every account in it, and whether anybody looked at it", async () => {
    const cycleId = await reviewOf({ Adyen: 1, Jira: 60 });
    await answer(cycleId, "", "adyen000", "DOWNGRADE");
    const { above, lines } = await exported(cycleId);
    expect(lines).toHaveLength(61);
    expect(lines[0]).toMatchObject({ Vendor: "Adyen", Username: "adyen000", Outcome: "DOWNGRADE", Reviewer: TEST_USER.fullName });
    expect(lines[0]["Reviewed at"]).toMatch(/^20\d\d-/);
    expect(lines[60]).toMatchObject({ Vendor: "Jira", Username: "jira059", Outcome: "NOT REVIEWED", "Reviewed at": "" });
    expect(above).toContain("Access review,Q4 2026");
    expect(above).toContain("Accounts,61");
    expect(above).toContain("Not reviewed,60");
  });

  it("says what each answer was about, whatever the account has become since", async () => {
    const cycleId = await reviewOf({ Mine: 2 });
    const [ann, bea] = await Promise.all(["Ann Lee", "Bea Fox"].map((fullName) => prisma.person.create({ data: { fullName } })));
    await prisma.accessRecord.updateMany({
      data: { personId: ann.id, permissionLevel: "Read", justification: "Tills", lastLogin: new Date("2026-12-01"), lastLoginState: "CAPTURED" },
    });
    await answer(cycleId, "", "mine000");
    await prisma.reviewItem.updateMany({ where: { outcome: "KEEP" }, data: { reviewedAt: new Date("2026-12-02T10:30:00Z") } });
    await prisma.accessRecord.updateMany({
      data: {
        personId: bea.id,
        role: "Owner",
        permissionLevel: "Full",
        accountStatus: "DISABLED",
        justification: "",
        lastLogin: null,
        lastLoginState: "NOT_EXPOSED",
      },
    });

    const then = {
      Person: "Ann Lee",
      Role: "Admin",
      "Permission level": "Read",
      "Account status": "ACTIVE",
      Justification: "Tills",
      "Last login": "2026-12-01",
      "Account status now": "DISABLED",
    };
    const now = {
      Person: "Bea Fox",
      Role: "Owner",
      "Permission level": "Full",
      "Account status": "DISABLED",
      Justification: "",
      "Last login": "N/A - not exposed",
      "Account status now": "DISABLED",
    };
    const { above, lines } = await exported(cycleId);
    const exportedAt = /Exported,(20\d\d-.*)/.exec(above)![1];
    expect(lines[0]).toMatchObject({ ...then, "Details as of": "2026-12-02 10:30", "Reviewed at": "2026-12-02 10:30" });
    // Nobody has answered for this one. Whose it was to do is not who reviewed it.
    expect(await itemOf(cycleId, "mine001")).toMatchObject({ outcome: null, reviewerUserId: TEST_USER.id });
    expect(lines[1]).toMatchObject({ ...now, "Details as of": exportedAt, Outcome: "NOT REVIEWED", Reviewer: "" });

    // An answer from before this was kept can only say how things are now, and does.
    await prisma.reviewItem.updateMany({ data: { asReviewed: Prisma.DbNull } });
    const old = await exported(cycleId);
    expect(old.lines[0]).toMatchObject({ ...now, "Details as of": /Exported,(.*)/.exec(old.above)![1], Outcome: "KEEP" });
  });

  it("holds what was on the screen, and only what that person may see", async () => {
    const cycleId = await reviewOf({ Mine: 2, Theirs: 2 });
    const theirs = `vendor=${await vendorNamed("Theirs")}`;
    expect((await exported(cycleId, theirs)).lines.map((l) => l.Username)).toEqual(["theirs000", "theirs001"]);
    role = "VENDOR_OWNER";
    expect((await exported(cycleId)).lines.map((l) => l.Username)).toEqual(["mine000", "mine001"]);
    expect((await exported(cycleId, theirs)).lines).toEqual([]);
  });

  it("asks about how things stand, as the screen does, and keeps what was asked once it is closed", async () => {
    const cycleId = await reviewOf({ Jira: 2 });
    const href = await button(cycleId);
    const asked = async () => (await download(href)).lines.map((l) => /The linked person has left/.test(l["Worth challenging"]));
    expect(await asked()).toEqual([false, false]);

    // Their leave dates have passed since, and nobody has opened a page yet.
    const leaveDate = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
    const { id: personId } = await prisma.person.create({ data: { fullName: "Ann Lee", leaveDate } });
    await prisma.accessRecord.updateMany({ data: { personId } });
    expect(await asked()).toEqual([true, true]);

    await answer(cycleId, "", "jira000");
    await press(closeReviewCycle, { cycleId, force: "1" });
    await prisma.person.update({ where: { id: personId }, data: { leaveDate: null } });
    await prisma.accessRecord.updateMany({ data: { flags: [] } });
    // Nobody was asked about the second one, so that says what it did at the start.
    expect(await asked()).toEqual([true, false]);
  });

  it("says so when it is only a part of the review", async () => {
    const cycleId = await reviewOf({ Mine: 2, Theirs: 2 });
    const mine = `vendor=${await vendorNamed("Mine")}`;
    await answer(cycleId, mine, "mine000");
    await answer(cycleId, mine, "mine001");
    // All of these have been reviewed, which must not read as if the review were done.
    expect((await exported(cycleId, mine)).above).toMatch(/Vendors,Only Mine\r\nAccounts,2\r\nReviewed,2\r\nNot reviewed,0/);
    expect((await exported(cycleId)).above).toMatch(/Vendors,All\r\nAccounts,4\r\nReviewed,2\r\nNot reviewed,2/);
    role = "VENDOR_OWNER";
    expect((await exported(cycleId)).above).toContain("Vendors,Only Mine\r\n");
    expect((await exported(cycleId, `vendor=${await vendorNamed("Theirs")}`)).above).toContain("Vendors,None\r\n");
  });

  it("is not there for a review that does not exist", async () => {
    const get = (query: string) => reviewExport(new Request(`http://localhost/api/export/review?${query}`) as never);
    expect((await get("cycleId=nope")).status).toBe(404);
    expect((await get("")).status).toBe(404);
  });
});

/** How far each review has got, from the list of them. */
const progress = async () =>
  [...renderToStaticMarkup(await ReviewsPage()).matchAll(/text-slate-600">(\d+)(?:<!-- -->)?\/(?:<!-- -->)?(\d+)</g)]
    .map(([, done, total]) => `${done}/${total}`);

describe("the list of reviews", () => {
  it("says how far each has got", async () => {
    const first = await reviewOf({ Jira: 3 });
    await answer(first, "", "jira001");
    await press(openReviewCycle, { name: "Annual", type: "ANNUAL", dueAt: "2027-12-31" });
    expect(await progress()).toEqual(["0/3", "1/3"]);
  });
});
