import type { AccessRecord, AppRole } from "@prisma/client";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import DashboardPage from "@/app/page";
import { createRecord } from "@/app/actions/records";
import { GET as auditExport } from "@/app/api/export/audit/route";
import { GET as peopleExport } from "@/app/api/export/people/route";
import AuditPage from "@/app/audit/page";
import PeoplePage from "@/app/people/page";
import RegisterPage from "@/app/register/page";
import { refreshAllFlags } from "@/lib/flags";
import { saveSettings } from "@/lib/settings";
import { TEST_USER, makeVendor, press, prisma, resetDatabase } from "./helpers";

/**
 * A list is only worth anything if everything is on it: every page of it, the
 * number that leads to it, and the file it is saved to.
 */

let role: AppRole = "ADMIN";
vi.mock("@/lib/auth/session", () => ({ getSession: async () => ({ ...TEST_USER, role }) }));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw Object.assign(new Error("redirect"), { url });
  },
}));

beforeEach(async () => {
  role = "ADMIN";
  await resetDatabase();
});

const make = (vendorId: string, name: string, details: Partial<AccessRecord> = {}) =>
  prisma.accessRecord.create({
    data: { vendorId, matchKey: `u:${name}`, rawUsername: name, role: "Admin", ...details },
  });

type Page = (props: { searchParams: Promise<Record<string, string | string[]>> }) => Promise<React.ReactElement>;
/** As Next.js does, where a filter that is in the address twice is a list. */
async function open(page: Page, query = "") {
  const search = new URLSearchParams(query);
  const params = [...new Set(search.keys())].map((key) => [key, search.getAll(key).length > 1 ? search.getAll(key) : search.get(key)!]);
  return renderToStaticMarkup(await page({ searchParams: Promise.resolve(Object.fromEntries(params)) }));
}

describe("paging", () => {
  const COUNT = 730;
  const linkTo = (html: string, path: string, words: string) =>
    new RegExp(`href="${path}\\?([^"]*)">${words}<`).exec(html)?.[1].replace(/&amp;/g, "&");

  /** Everything a list shows between its first page and its last, going by its own Next. */
  async function everything(page: Page, path: string, query: string, id: RegExp) {
    const seen: string[] = [];
    for (let next: string | undefined = query; next !== undefined; ) {
      const html = await open(page, next);
      for (const [, found] of html.matchAll(id)) seen.push(found);
      next = linkTo(html, path, "Next");
    }
    return seen;
  }

  it("shows every account once, whatever the register is sorted by", async () => {
    const { id: vendorId } = await makeVendor();
    await prisma.accessRecord.createMany({
      data: Array.from({ length: COUNT }, (_, i) => ({
        vendorId, matchKey: `e:user${i}@wosg.example`, rawEmail: `user${i}@wosg.example`, role: i % 3 ? "Admin" : "Read only",
      })),
    });
    for (const query of ["", "sort=role", "sort=accountStatus&dir=desc", "sort=lastLogin&dir=desc"]) {
      const seen = await everything(RegisterPage, "/register", query, /name="id"[^>]* value="([^"]*)"/g);
      expect([query, seen.length, new Set(seen).size]).toEqual([query, COUNT, COUNT]);
    }
  });

  it("shows every event once, though an import writes them all at the same moment", async () => {
    const changedAt = new Date();
    await prisma.auditEvent.createMany({
      data: Array.from({ length: COUNT }, (_, i) => ({
        entityType: "AccessRecord", entityId: `a${i}`, newValue: "created", changedByLabel: "x", changeSource: "IMPORT" as const, changedAt,
      })),
    });
    const seen = await everything(AuditPage, "/audit", "", /AccessRecord<div[^>]*>([^<]*)</g);
    expect([seen.length, new Set(seen).size]).toEqual([COUNT, COUNT]);
  });
});

describe("an export", () => {
  /** Follow the screen's own Export CSV link, and give back the first column. */
  async function exported(page: Page, query: string, route: (request: never) => Promise<Response>) {
    const html = await open(page, query);
    const href = /href="(\/api\/export\/[^"]*)"/.exec(html)![1].replace(/&amp;/g, "&");
    const text = await (await route(new Request(`http://localhost${href}`) as never)).text();
    return text.trim().split("\r\n").slice(1).map((line) => line.split(",")[0]);
  }

  it("holds the people on the screen, and no others", async () => {
    await prisma.person.createMany({
      data: [
        { fullName: "Dale Woods", employeeStatus: "LEFT", department: "Retail" },
        { fullName: "Priya Shah", employeeStatus: "LEFT", department: "Finance" },
        { fullName: "Tom Reeves", employeeStatus: "ACTIVE", department: "Retail" },
      ],
    });
    expect(await exported(PeoplePage, "", peopleExport)).toEqual(["Dale Woods", "Priya Shah", "Tom Reeves"]);
    expect(await exported(PeoplePage, "status=LEFT", peopleExport)).toEqual(["Dale Woods", "Priya Shah"]);
    expect(await exported(PeoplePage, "q=retail&status=LEFT", peopleExport)).toEqual(["Dale Woods"]);
  });

  it("holds the events the search found, and no others", async () => {
    const { id: vendorId } = await makeVendor();
    for (const rawUsername of ["dwoods", "pshah", "treeves"]) await press(createRecord, { vendorId, rawUsername });
    const { id } = await prisma.accessRecord.findFirstOrThrow({ where: { rawUsername: "dwoods" } });
    expect(await exported(AuditPage, "", auditExport)).toHaveLength(3);
    expect(await exported(AuditPage, `q=${id}&entityType=AccessRecord`, auditExport)).toHaveLength(1);
  });

  it("goes by the same one as the screen when a filter is in the address twice", async () => {
    await prisma.person.createMany({
      data: [{ fullName: "Dale Woods", employeeStatus: "LEFT" }, { fullName: "Tom Reeves", employeeStatus: "ACTIVE" }],
    });
    const twice = "status=LEFT&status=ACTIVE";
    expect(await open(PeoplePage, twice)).not.toContain("Tom Reeves");
    expect(await exported(PeoplePage, twice, peopleExport)).toEqual(["Dale Woods"]);

    await press(createRecord, { vendorId: (await makeVendor()).id, rawUsername: "dwoods" });
    expect(await exported(AuditPage, "entityType=AccessRecord&entityType=Vendor", auditExport)).toHaveLength(1);
  });
});

describe("the dashboard", () => {
  /** Each tile that leads to the register, with its number, and how many accounts it leads to. */
  async function tiles() {
    const html = await open(DashboardPage);
    const found: Record<string, { tile: number; list: number }> = {};
    for (const [, query, tile, label] of html.matchAll(
      /<a[^>]*href="\/register\?([^"]*)"[^>]*><div class="text-3xl[^"]*">(\d+)<\/div><div[^>]*>([^<]*)</g,
    )) {
      const list = await open(RegisterPage, query.replace(/&amp;/g, "&"));
      found[label] = { tile: Number(tile), list: Number(/(\d+) accounts? matching/.exec(list)![1]) };
    }
    return { html, found };
  }

  async function estate() {
    const mine = await makeVendor({ name: "Mine", ownerUserId: TEST_USER.id });
    const theirs = await makeVendor({ name: "Theirs" });
    const person = await prisma.person.create({ data: { fullName: "Dale Woods", employeeStatus: "LEFT" } });
    await make(mine.id, "a", { personId: person.id });
    for (const name of ["b", "c", "d"]) await make(theirs.id, name, name === "d" ? { personId: person.id } : {});
    await refreshAllFlags();
  }

  it("shows a vendor owner the number that is on the list behind it", async () => {
    await estate();
    role = "VENDOR_OWNER";
    const { html, found } = await tiles();
    for (const [label, { tile, list }] of Object.entries(found)) expect([label, tile]).toEqual([label, list]);
    expect(found["Leavers with access"]).toEqual({ tile: 1, list: 1 });
    expect(found["Unmatched to a person"]).toEqual({ tile: 0, list: 0 });
    // The totals for every vendor are still there, but lead nowhere they cannot go.
    expect(html).toContain('>4</div><div class="mt-1 text-xs font-medium uppercase tracking-wide text-slate-500">Accounts on record');
    expect(found).not.toHaveProperty("Accounts on record");
    expect(html).toContain("including the ones you cannot open");
    expect(html).toMatch(/<span class="font-medium">Theirs<\/span>/);
  });

  it("shows an owner who may only see their own vendors a list behind every number", async () => {
    await estate();
    await saveSettings({ vendorOwnerAggregateAccess: false });
    role = "VENDOR_OWNER";
    const { html, found } = await tiles();
    expect(found["Accounts on record"]).toEqual({ tile: 1, list: 1 });
    expect(html).not.toContain("Theirs");
  });

  it("shows an admin everything", async () => {
    await estate();
    const { found } = await tiles();
    expect(found["Accounts on record"]).toEqual({ tile: 4, list: 4 });
    expect(found["Unmatched to a person"]).toEqual({ tile: 2, list: 2 });
  });
});
