import { randomBytes } from "node:crypto";
import type { AppRole } from "@prisma/client";
import ExcelJS from "exceljs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GET as auditExport } from "@/app/api/export/audit/route";
import { GET as peopleExport } from "@/app/api/export/people/route";
import { GET as personExport } from "@/app/api/export/person/route";
import { GET as registerExport } from "@/app/api/export/register/route";
import { partsOf } from "@/lib/db";
import { exportResponse } from "@/lib/export";
import { TEST_USER, makeVendor, prisma, resetDatabase } from "./helpers";

/**
 * A long list is read and written a few hundred rows at a time, because ten
 * thousand accounts in one workbook stopped the live server. Every row still has
 * to be there, once, in the order it was on the screen.
 */

const role: AppRole = "ADMIN";
vi.mock("@/lib/auth/session", () => ({ getSession: async () => ({ ...TEST_USER, role }) }));

beforeEach(resetDatabase);

const COUNT = 1_730;
type Route = (request: never) => Promise<Response>;
const get = (route: Route, query: string) => route(new Request(`http://localhost/export?${query}`) as never);

async function csv(route: Route, query: string): Promise<string[][]> {
  const text = await (await get(route, query)).text();
  return text.replace(/^\uFEFF/, "").trim().split("\r\n").map((line) => line.split(","));
}
async function xlsx(response: Response) {
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(await response.arrayBuffer());
  const [sheet] = book.worksheets;
  const rows = sheet.getSheetValues().slice(1).map((row) => (row as unknown[]).slice(1).map((cell) => String(cell ?? "")));
  return { sheet, rows };
}

async function manyAccounts() {
  const { id: vendorId } = await makeVendor({ name: "Jira" });
  await prisma.accessRecord.createMany({
    data: Array.from({ length: COUNT }, (_, i) => ({
      vendorId, matchKey: `u:${i}`, rawUsername: `user${String(i).padStart(4, "0")}`, role: i % 3 ? "Admin" : "Read only",
    })),
  });
  return vendorId;
}

describe("a long export", () => {
  it("has every account once, in the order on the screen, as CSV and as Excel", async () => {
    await manyAccounts();
    for (const query of ["sort=rawUsername&dir=desc", "sort=role", "sort=lastLogin"]) {
      const [head, ...rows] = await csv(registerExport, query);
      const names = rows.map((row) => row[head.indexOf("Username")]);
      expect([query, names.length, new Set(names).size]).toEqual([query, COUNT, COUNT]);
      if (query.startsWith("sort=rawUsername")) expect(names).toEqual([...names].sort().reverse());

      const book = await xlsx(await get(registerExport, `${query}&format=xlsx`));
      expect(book.rows[0]).toEqual(head);
      expect(book.rows.slice(1).map((row) => row[head.indexOf("Username")])).toEqual(names);
    }
  });

  it("has every event once, though an import writes them all at the same moment", async () => {
    const changedAt = new Date();
    await prisma.auditEvent.createMany({
      data: Array.from({ length: COUNT }, (_, i) => ({
        entityType: "AccessRecord", entityId: `a${i}`, newValue: "created", changedByLabel: "x", changeSource: "IMPORT" as const, changedAt,
      })),
    });
    const ids = (await csv(auditExport, "")).slice(1).map((row) => row[2]);
    expect([ids.length, new Set(ids).size]).toEqual([COUNT, COUNT]);
  });

  it("has every person once, with what they hold", async () => {
    const vendorId = await manyAccounts();
    await prisma.person.createMany({
      data: Array.from({ length: COUNT }, (_, i) => ({ id: `p${i}`, fullName: `Person ${String(i).padStart(4, "0")}` })),
    });
    await prisma.accessRecord.update({ where: { vendorId_instanceKey_matchKey: { vendorId, instanceKey: "", matchKey: "u:7" } }, data: { personId: "p1700" } });
    const [head, ...rows] = await csv(peopleExport, "");
    expect(rows.map((row) => row[0])).toEqual(Array.from({ length: COUNT }, (_, i) => `Person ${String(i).padStart(4, "0")}`));
    expect(rows[1700][head.indexOf("Live accounts")]).toBe("1");
  });

  it("neither misses a row nor repeats one if the list changes while it is being read", async () => {
    await manyAccounts();
    const orderBy = [{ rawUsername: "asc" as const }, { id: "asc" as const }];
    const listed = await prisma.accessRecord.findMany({ orderBy, select: { id: true, rawUsername: true } });
    const seen: string[] = [];
    let first = true;
    for await (const part of partsOf(listed, (where) => prisma.accessRecord.findMany({ where }))) {
      seen.push(...part.map((row) => row.id));
      // The very first account would now sort last, and the last one is gone.
      if (first) {
        await prisma.accessRecord.update({ where: { id: listed[0].id }, data: { rawUsername: "zzz" } });
        await prisma.accessRecord.delete({ where: { id: listed[COUNT - 1].id } });
      }
      first = false;
    }
    expect(seen).toEqual(listed.slice(0, -1).map((row) => row.id));
  });
});

describe("what is in the file", () => {
  const columns = [
    { header: "Name", value: (r: { name: string; n: number | null }) => r.name },
    { header: "Number", value: (r: { name: string; n: number | null }) => r.n },
  ];
  const rows = [[{ name: '=SUM(A1), "quoted"', n: 1 }, { name: "Zoë\nSmith", n: null }]];

  it("is safe to open, and says what it is above the headings", async () => {
    const response = exportResponse({ name: "Some Report — Zoë", format: undefined, sheet: "S", columns, rows, above: [["Report", "Zoë"], []] });
    expect(response.headers.get("Content-Disposition")).toMatch(/filename="some-report-zo-20\d\d-\d\d-\d\d\.csv"/);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const bytes = Buffer.from(await response.arrayBuffer());
    expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(bytes.subarray(3).toString()).toBe('Report,Zoë\r\n\r\nName,Number\r\n"\'=SUM(A1), ""quoted""",1\r\n"Zoë\nSmith",\r\n');
  });

  it("is a workbook somebody can filter, with numbers as numbers", async () => {
    const { sheet } = await xlsx(exportResponse({ name: "r", format: "xlsx", sheet: "A name that is far too long for Excel", columns, rows }));
    expect(sheet.name).toBe("A name that is far too long for");
    expect(sheet.getCell("A2").value).toBe('=SUM(A1), "quoted"');
    expect([sheet.getCell("B2").value, sheet.getCell("B3").value]).toEqual([1, null]);
    expect(sheet.getCell("A1").font?.bold).toBe(true);
    expect(sheet.views[0]).toMatchObject({ state: "frozen", ySplit: 1 });
    expect(JSON.stringify(sheet.autoFilter)).toContain("B1");
  });

  it("says what a report is in a workbook too, above headings that can still be filtered", async () => {
    const above = [["Report", "Zoë"], ["Accounts", 2], []];
    const { sheet } = await xlsx(exportResponse({ name: "r", format: "xlsx", sheet: "S", columns, rows, above }));
    expect(["A1", "B1", "A2", "B2", "A3"].map((cell) => sheet.getCell(cell).value)).toEqual(["Report", "Zoë", "Accounts", 2, null]);
    expect(["A4", "B4", "A6", "B5"].map((cell) => sheet.getCell(cell).value)).toEqual(["Name", "Number", "Zoë\nSmith", 1]);
    expect([sheet.getCell("A1").font?.bold, sheet.getCell("A4").font?.bold]).toEqual([undefined, true]);
    expect(JSON.stringify(sheet.autoFilter)).toContain("B4");
    // Holding all of that in place would leave little room to scroll the list.
    expect(sheet.views?.[0]?.state).not.toBe("frozen");
  });

  it("breaks off, instead of looking complete, if the rest cannot be read", async () => {
    async function* broken() {
      yield rows[0];
      throw new Error("the database went away");
    }
    for (const format of ["csv", "xlsx"]) {
      await expect(exportResponse({ name: "r", format, sheet: "S", columns, rows: broken() }).arrayBuffer()).rejects.toThrow();
    }
  });

  it("leaves out the characters that a workbook cannot have", async () => {
    const odd = String.fromCharCode(0xfffe, 0xffff, 1);
    const { sheet } = await xlsx(
      exportResponse({ name: "r", format: "xlsx", sheet: "S", columns, rows: [[{ name: `Z${odd}oë 😀`, n: 1 }]], above: [[`Re${odd}port`], []] }),
    );
    expect([sheet.getCell("A1").value, sheet.getCell("A4").value]).toEqual(["Report", "Zoë 😀"]);
  });

  it("is still there for a person with nothing", async () => {
    const { id } = await prisma.person.create({ data: { fullName: "Dale Woods" } });
    expect(await csv(personExport, `personId=${id}`)).toHaveLength(1);
    expect((await xlsx(await get(personExport, `personId=${id}&format=xlsx`))).rows).toHaveLength(1);
  });
});

describe("a download", () => {
  const columns = [{ header: "Name", value: (name: string) => name }];
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  /** Two hundred parts that do not get smaller in a zip file, and how many of them have been asked for. */
  function list() {
    const seen = { parts: 0, stopped: false };
    async function* rows() {
      try {
        for (; seen.parts < 200; ) {
          seen.parts += 1;
          yield Array.from({ length: 500 }, () => randomBytes(300).toString("base64"));
        }
      } finally {
        seen.stopped = true;
      }
    }
    return { seen, rows: rows() };
  }

  it.each(["csv", "xlsx"])("reads no further ahead than somebody has taken, and stops once they have gone (%s)", async (format) => {
    const { seen, rows } = list();
    const reader = exportResponse({ name: "r", format, sheet: "S", columns, rows }).body!.getReader();
    for (let i = 0; i < 5; i += 1) await reader.read();
    await pause(400);
    const { parts } = seen;
    expect(parts).toBeLessThan(40);
    await pause(200);
    expect(seen.parts).toBe(parts);

    await reader.cancel();
    await pause(100);
    expect(seen.stopped).toBe(true);
    expect(seen.parts).toBeLessThanOrEqual(parts + 1);
  });

  it("lets others have a turn while a workbook is being written", async () => {
    let turns = 0;
    let next = setImmediate(function turn() {
      turns += 1;
      next = setImmediate(turn);
    });
    async function* rows() {
      turns = 0;
      yield Array.from({ length: 20_000 }, (_, i) => `Person ${i}`);
      expect(turns).toBeGreaterThan(5);
    }
    await exportResponse({ name: "r", format: "xlsx", sheet: "S", columns, rows: rows() }).arrayBuffer();
    clearImmediate(next);
  });
});
