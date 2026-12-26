import ExcelJS from "exceljs";
import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import { profileColumns, settleColumns } from "@/lib/import/columns";
import { readDate } from "@/lib/import/dates";
import { readRow } from "@/lib/import/normalise";
import { parseTable } from "@/lib/import/parse";
import { readTableFile } from "@/lib/import/read-file";

/**
 * The files people upload, as they come. Excel can show one thing and store
 * another, and a small workbook can be big enough to stop the server.
 */

const NOW = new Date("2026-12-25T12:00:00Z");
const day = (text: string) => new Date(`${text}T00:00:00Z`);

async function workbook(rows: unknown[][], change?: (sheet: ExcelJS.Worksheet) => void) {
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet("Users");
  sheet.addRows(rows);
  change?.(sheet);
  return new Uint8Array((await book.xlsx.writeBuffer()) as ArrayBuffer);
}

/** With its XML edited, for what exceljs cannot write without using up its own memory. */
async function altered(bytes: Uint8Array, part: string, change: (xml: string) => string) {
  const zip = await JSZip.loadAsync(bytes);
  zip.file(part, change(await zip.file(part)!.async("string")));
  return zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
}
const SHEET = "xl/worksheets/sheet1.xml";

async function read(bytes: Uint8Array) {
  const file = await readTableFile(bytes);
  if (!file.ok) throw new Error(file.error);
  return { ...parseTable(file.text), note: file.note };
}

describe("text files", () => {
  it("keeps accented names from an older text format", async () => {
    const { rows, note } = await read(Uint8Array.from(Buffer.from("user,name\njm,Jos\xe9 Mu\xf1oz\n", "latin1")));
    expect(rows[0].name).toBe("José Muñoz");
    expect(note).toContain("older text format");
  });

  it("says no to a PDF instead of reading rubbish out of it", async () => {
    expect(await readTableFile(new TextEncoder().encode("%PDF-1.7\n..."))).toMatchObject({ ok: false });
  });
});

describe("Excel cells", () => {
  it("reads dates, ticked boxes and padded numbers as they are shown", async () => {
    const { rows, note } = await read(
      await workbook([["user", "seen", "on"], [123, day("2026-05-08"), true]], (sheet) => {
        sheet.getCell("A2").numFmt = "00000";
      }),
    );
    expect(rows[0]).toEqual({ user: "00123", seen: "2026-05-08", on: "true" });
    expect(note).toBeNull();
  });

  it("does not lose a formula that comes to FALSE, 0 or an error", async () => {
    // Each of these came through as an empty cell, and an empty status as Active.
    const { rows } = await read(
      await workbook([
        ["user", "enabled", "ends"],
        ["a", { formula: "1=2", result: false }, day("2027-06-01")],
        ["b", { formula: "1-1", result: 0 }, { formula: "VLOOKUP(A3,X:Y,2,0)", result: { error: "#N/A" } }],
        ["c", { error: "#REF!" }, ""],
      ]),
    );
    expect(rows.map((row) => row.enabled)).toEqual(["false", "0", "#REF!"]);
    expect(rows.map((row) => row.ends)).toEqual(["2027-06-01", "#N/A", ""]);
  });

  it("does not call a formula empty because it gave no date", async () => {
    // An empty last login can mean "never signed in", and a lookup that failed does not.
    const lookup = (result: unknown) => ({ formula: "VLOOKUP(A2,Log!A:B,2,0)", result });
    const { rows, note } = await read(
      await workbook(
        [["user", "seen"], ["a", lookup(day("2026-12-01"))], ["b", lookup({ error: "#N/A" })], ["c", lookup("Never")], ["d", null]],
        (sheet) => {
          for (const row of [2, 3, 4, 5]) sheet.getCell(row, 2).numFmt = "dd/mm/yyyy";
        },
      ),
    );
    expect(rows.map((row) => row.seen)).toEqual(["2026-12-01", "#VALUE!", "#VALUE!", ""]);
    expect(rows.map((row) => readDate(row.seen, null).kind)).toEqual(["date", "unknown", "unknown", "blank"]);
    expect(note).toContain("2 formulas in column B gave something other than a date");
  });

  it.each([
    ["a formula", { formula: 'MID(A3,FIND(":",A3)+1,20)', result: { error: "#VALUE!" } }],
    ["pasted as a value", { error: "#VALUE!" }],
  ])("does not say a role of #VALUE! is a date that was lost, when it is %s", async (_how, role) => {
    const { rows, note } = await read(
      await workbook([["user", "role", "seen"], ["a", "Admin", day("2026-12-01")], ["b", role, day("2026-12-02")]]),
    );
    expect(rows.map(({ role: kept, seen }) => [kept, seen])).toEqual([["Admin", "2026-12-01"], ["#VALUE!", "2026-12-02"]]);
    expect(note).toBeNull();
  });

  it("refuses an ID that Excel has shortened, because the real one is lost", async () => {
    const { rows } = await read(await workbook([["user", "role"], [123456789012345678, "Admin"]]));
    const { columns } = settleColumns({ user: "rawUsername" }, profileColumns({ headers: ["user"], rows }, NOW));
    expect(readRow(rows[0], columns, 2, NOW).problem).toContain("Excel has shortened");
    // Opening a CSV in Excel and saving it does the same to the text.
    expect(readRow({ user: "1.00012E+17" }, columns, 2, NOW).problem).toContain("Excel has shortened");
  });

  it("drops characters that neither the database nor a later export can hold", async () => {
    const { rows } = await read(await workbook([["user", "role"], ["a", "Ad_x0000_min"]]));
    expect(rows[0].role).toBe("Admin");
    expect(parseTable("user,role\na,Ad\uffffmin\n").rows[0].role).toBe("Admin");
  });

  it("reads a list inside a cell as one value, whatever separates it", async () => {
    const { headers, rows } = await read(
      await workbook([["Users"], [], ["user", "groups"], ["a", "x; y; z; w"], ["b", "p; q; r; s"]]),
    );
    expect(headers).toEqual(["user", "groups"]);
    expect(rows.map((row) => row.groups)).toEqual(["x; y; z; w", "p; q; r; s"]);
  });
});

describe("dates Excel may have turned round", () => {
  // A US file opened on a UK machine: 05/08/2026 becomes 5 August, and
  // 08/25/2026 stays as text because there is no month 25.
  const HEADINGS = ["user", "created", "seen"];

  it("doubts every date in the workbook once one column gives it away", async () => {
    const { rows, note } = await read(
      await workbook([
        HEADINGS,
        ["a", day("2024-05-08"), day("2026-12-10")],
        ["b", "08/25/2024", day("2025-01-12")],
        ["c", "09/30/2024", day("2026-07-07")],
        ["d", day("2024-06-30"), day("2026-11-28")],
      ]),
    );
    const { columns } = settleColumns(
      { user: "rawUsername", created: "accountCreated", seen: "lastLogin" },
      profileColumns({ headers: HEADINGS, rows }, NOW),
    );
    const seen = rows.map((row) => readRow(row, columns, 2, NOW).dates.lastLogin?.kind);
    // The same either way round, or with a day no month could be, so still certain.
    expect(seen).toEqual(["unread", "unread", "date", "date"]);
    expect(note).toContain("columns B, C");
  });

  it("is not put off by a date typed in the title", async () => {
    const { rows, note } = await read(
      await workbook([["Report", "", "25/12/2026"], [], HEADINGS, ["a", day("2024-05-08"), day("2026-12-10")]]),
    );
    expect(rows[0]).toEqual({ user: "a", created: "2024-05-08", seen: "2026-12-10" });
    expect(note).toBeNull();
  });
});

describe("workbooks that would use up the server's memory", () => {
  const USERS = [["user", "role", "region"], ...Array.from({ length: 40 }, (_, i) => [`u${i}`, "User", "UK"])];
  const quickly = async <T,>(run: () => Promise<T>) => {
    const started = performance.now();
    const result = await run();
    expect(performance.now() - started).toBeLessThan(3_000);
    return result;
  };

  it("opens one with a dropdown, a filter or a name on whole columns", async () => {
    const plain = await workbook(USERS, (sheet) => {
      // Not in exceljs's types, but it is how a list is set on a whole column.
      const { dataValidations } = sheet as unknown as {
        dataValidations: { add(range: string, rule: ExcelJS.DataValidation): void };
      };
      for (const column of ["A", "B", "C"]) {
        dataValidations.add(`${column}1:${column}1048576`, { type: "list", formulae: ['"UK,US"'] });
      }
    });
    const named = await altered(plain, "xl/workbook.xml", (xml) =>
      xml.replace(
        "</sheets>",
        `</sheets><definedNames>
          <definedName name="Everyone">Users!$A$1:$C$1048576</definedName>
          <definedName name="_xlnm._FilterDatabase" localSheetId="0" hidden="1">Users!$A$1:$C$1048576</definedName>
        </definedNames>`,
      ),
    );
    const { rows } = await quickly(() => read(named));
    expect(rows).toHaveLength(40);
    expect(rows[39]).toEqual({ user: "u39", role: "User", region: "UK" });
  });

  it("reads a title merged across the whole of the first row", async () => {
    const bytes = await workbook([["All users"], ...USERS], (sheet) => sheet.mergeCells("A1:XFD1"));
    const { headers, rows } = await quickly(() => read(bytes));
    expect(headers).toEqual(["user", "role", "region"]);
    expect(rows).toHaveLength(40);
  });

  it.each([
    ["a merge over the whole sheet", (xml: string) =>
      xml.replace("</sheetData>", '</sheetData><mergeCells count="1"><mergeCell ref="A1:XFD1048576"/></mergeCells>')],
    ["borders running far past the list", (xml: string) => {
      const cells = Array.from({ length: 20 }, () => '<c s="1"/>').join("");
      return xml.replace("</sheetData>", `${`<row>${cells}</row>`.repeat(60_000)}</sheetData>`);
    }],
  ])("refuses %s, and says what to do", async (_name, change) => {
    const bytes = await altered(await workbook(USERS), SHEET, change);
    // Small enough to pass for an ordinary file.
    expect(bytes.length).toBeLessThan(300_000);
    const reading = await quickly(() => readTableFile(bytes));
    expect(reading).toMatchObject({ ok: false, error: expect.stringContaining("Save the sheet you need as CSV") });
  });

  it("holds a workbook to the same limit as a text file", async () => {
    const bytes = await workbook([["user"], ...Array.from({ length: 5_100 }, (_, i) => [`user${i}`])]);
    expect(await readTableFile(bytes)).toMatchObject({ ok: false, error: expect.stringContaining("more than 5,000 rows") });
    expect(await readTableFile(bytes, 20_000)).toMatchObject({ ok: true });
  });

  it("refuses more rows or columns than it could hold", () => {
    expect(parseTable(`user\n${"a\n".repeat(5_000)}`)).toMatchObject({ errors: [], rows: { length: 5_000 } });
    // Blank lines count too: past the limit nothing is read, so none of it can be said to be blank.
    for (const lines of ["a\n".repeat(5_100), `${"\n".repeat(5_100)}a\n`]) {
      expect(parseTable(`user\n${lines}`).errors[0]).toContain("more than 5,000 rows");
    }
    // A list that may be longer says so, and has a limit of its own.
    expect(parseTable(`user\n${"a\n".repeat(6_000)}`, 6_000)).toMatchObject({ errors: [], rows: { length: 6_000 } });
    expect(parseTable(`user\n${"a\n".repeat(6_100)}`, 6_000).errors[0]).toContain("more than 6,000 rows");
    const wide = Array.from({ length: 16_000 }, () => "x").join(",");
    expect(parseTable(`${wide}\n${wide.replaceAll("x", "1")}\n`).errors[0]).toContain("16000 columns wide");
  });
});
