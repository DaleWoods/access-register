import ExcelJS from "exceljs";
import Papa from "papaparse";
import { headingRow, MAX_ROWS, tooBigToRead } from "@/lib/import/parse";
import { tooBigToOpen } from "@/lib/import/workbook-size";

/**
 * Turn an uploaded file into the CSV text the rest of the import works on.
 *
 * Exports arrive in whatever the other system felt like writing. Reading them
 * all as UTF-8 garbled accented names without a word, and an Excel workbook
 * came out as noise. Anything that cannot be read properly is refused here with
 * a sentence saying what to do, before it gets anywhere near the register.
 */

export type FileReading =
  | { ok: true; text: string; note: string | null }
  | { ok: false; error: string };

function startsWith(bytes: Uint8Array, signature: number[]): boolean {
  return signature.every((byte, i) => bytes[i] === byte);
}

export async function readTableFile(bytes: Uint8Array, maxRows = MAX_ROWS): Promise<FileReading> {
  if (startsWith(bytes, [0x50, 0x4b, 0x03, 0x04])) return readWorkbook(bytes, maxRows);

  if (startsWith(bytes, [0xd0, 0xcf, 0x11, 0xe0])) {
    return {
      ok: false,
      error:
        "This is an older Excel file (.xls), or one protected with a password. Open it in Excel, " +
        "save it as .xlsx or CSV without a password, and upload that.",
    };
  }
  if (startsWith(bytes, [0x25, 0x50, 0x44, 0x46])) {
    return { ok: false, error: "This is a PDF. Export the list as CSV or Excel instead." };
  }

  const { text, note } = decodeText(bytes);
  if (/^\s*<(?:!doctype|html|table|\?xml|head|meta|style)/i.test(text)) {
    return {
      ok: false,
      error:
        "This is a web page saved with a spreadsheet's name, which some systems do. Open it in " +
        "Excel, save it as .xlsx or CSV, and upload that.",
    };
  }
  if (text.includes("\u0000")) {
    return { ok: false, error: "This does not look like a CSV or Excel file." };
  }
  return { ok: true, text, note };
}

function decodeText(bytes: Uint8Array): { text: string; note: string | null } {
  if (startsWith(bytes, [0xff, 0xfe])) return { text: decode(bytes, "utf-16le"), note: null };
  if (startsWith(bytes, [0xfe, 0xff])) return { text: decode(bytes, "utf-16be"), note: null };

  // UTF-16 without its marker: every other byte of ordinary text is zero.
  const sample = bytes.subarray(0, 2000);
  let evenZeros = 0;
  let oddZeros = 0;
  sample.forEach((byte, i) => {
    if (byte === 0) i % 2 ? (oddZeros += 1) : (evenZeros += 1);
  });
  if (oddZeros > sample.length * 0.3) return { text: decode(bytes, "utf-16le"), note: null };
  if (evenZeros > sample.length * 0.3) return { text: decode(bytes, "utf-16be"), note: null };

  try {
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(bytes), note: null };
  } catch {
    // Not valid UTF-8, so it is an older single-byte encoding. Windows-1252 is
    // what Excel on a UK or US machine writes for plain "CSV".
    return {
      text: decode(bytes, "windows-1252"),
      note:
        "This file uses an older text format. Check that names with accents look right in the " +
        "sample values.",
    };
  }
}

function decode(bytes: Uint8Array, encoding: string): string {
  return new TextDecoder(encoding).decode(bytes);
}

async function readWorkbook(bytes: Uint8Array, maxRows: number): Promise<FileReading> {
  const unopened: FileReading = {
    ok: false,
    error:
      "This Excel file could not be opened here. It may be damaged, too big, or have borders or merged " +
      "cells running far past the list. Save the sheet you need as CSV and upload that.",
  };
  if (tooBigToOpen(bytes)) return unopened;

  const workbook = new ExcelJS.Workbook();
  // exceljs lists every cell of a named range, and a filter on whole columns is
  // one with millions of them. Nothing here is read by name, so none are kept.
  Object.defineProperty(workbook.definedNames, "model", { value: [], writable: true });
  try {
    // exceljs types this as Node's Buffer, but only needs the bytes.
    await workbook.xlsx.load(bytes as unknown as Parameters<typeof workbook.xlsx.load>[0], {
      // It does the same for a dropdown list set on a whole column.
      ignoreNodes: ["dataValidations"],
    });
  } catch {
    return unopened;
  }

  const sheets = workbook.worksheets.filter((s) => s.state === "visible" && s.actualRowCount > 1);
  const sheet = sheets[0];
  if (!sheet) return { ok: false, error: "That workbook has no sheet with a header row and data." };

  const filled: string[][] = [];
  const realDates: { row: number; column: number; date: Date }[] = [];
  const typedDates: { row: number; column: number }[] = [];
  /** The column of each formula that gave something other than the date it is formatted as. */
  const notDates: number[] = [];

  sheet.eachRow((row, rowNumber) => {
    // Keep blank rows, so row numbers in messages match the workbook.
    if (rowNumber - filled.length < 1_000) while (filled.length < rowNumber - 1) filled.push([]);

    const cells: string[] = [];
    row.eachCell((cell, column) => {
      // Every cell of a merged title reads as the title. Merged down a column
      // it does belong to each row: one username against several roles.
      if (cell.isMerged && Number(cell.master.col) !== column) return;
      // `value` leaves out a formula's result when it is FALSE or 0, which made
      // a disabled account look like one with no status.
      const { type, result, value: stored } = cell.isMerged ? cell.master : cell;
      const value = type === ExcelJS.ValueType.Formula ? result : stored;
      const text = cellText(value, cell.numFmt);
      if (!text) return;
      cells[column - 1] = text;
      // A role can say #VALUE! as well, which has nothing to do with dates.
      if (value instanceof Date && text === NOT_A_DATE) notDates.push(column);
      else if (value instanceof Date) realDates.push({ row: filled.length, column, date: value });
      else if (TYPED_DATE.test(text)) typedDates.push({ row: filled.length, column });
    });
    filled.push(cells);
  });

  const width = Math.max(...filled.map((cells) => cells.length));
  const size = tooBigToRead(filled.length, width, maxRows);
  if (size) return { ok: false, error: size };
  const rows = filled.map((cells) => Array.from({ length: width }, (_, i) => cells[i] ?? ""));

  const notes: string[] = [];
  if (sheets.length > 1) {
    notes.push(
      `This workbook has ${sheets.length} sheets with data. Only the first, “${sheet.name}”, was read.`,
    );
  }

  if (notDates.length) {
    const [one, columns] = [notDates.length === 1, columnLetters(sheet, notDates)];
    notes.push(
      `${notDates.length} ${one ? "formula" : "formulas"} in ${columns} gave something other than a date, ` +
        `such as #N/A or Never, and which it was cannot be read here. ${one ? "It counts" : "They count"} as ` +
        `not captured. To keep what ${one ? "it says" : "they say"}, copy the cells in Excel, paste them back ` +
        `as values, and upload the file again.`,
    );
  }

  // Opening a US export in UK Excel turns 08/05/2026 into 8 May and leaves
  // 08/25/2026 as text. The dates it converted look perfect and are wrong, so
  // they are marked unreadable here rather than trusted. One column giving it
  // away is enough to doubt the rest: a column with no day after the 12th
  // converts completely and shows no sign of it.
  const top = headingRow(rows);
  const typedIn = new Set(typedDates.filter((d) => d.row > top).map((d) => d.column));
  const inTable = realDates.filter((d) => d.row > top);
  if (inTable.some((d) => typedIn.has(d.column))) {
    const doubtful = inTable.filter(({ date }) => {
      const day = date.getUTCDate();
      return day <= 12 && day !== date.getUTCMonth() + 1;
    });
    for (const { row, column } of doubtful) rows[row][column - 1] += " (converted by Excel)";
    if (doubtful.length) {
      notes.push(
        `Excel has converted some of this file's dates and left others as text, which usually means the ` +
          `day and month have been swapped. Any that could be the wrong way round, in ` +
          `${columnLetters(sheet, doubtful.map((d) => d.column))}, will not be recorded. Upload the ` +
          `vendor's original file instead of one saved from Excel.`,
      );
    }
  }

  return { ok: true, text: Papa.unparse(rows), note: notes.join(" ") || null };
}

/** "column B", or "columns B, D". */
function columnLetters(sheet: ExcelJS.Worksheet, columns: number[]): string {
  const each = [...new Set(columns)].sort((a, b) => a - b).map((column) => sheet.getColumn(column).letter);
  return `column${each.length === 1 ? "" : "s"} ${each.join(", ")}`;
}

const TYPED_DATE = /^\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}\b/;

/**
 * What stands in for a formula in a date column that gave "#N/A" or "Never". exceljs
 * makes a date of whatever is there, and what it said is lost. The cell was not empty,
 * though, and an empty one can mean that somebody has never signed in.
 */
const NOT_A_DATE = "#VALUE!";

/**
 * One Excel cell as text. Real date cells become ISO dates, which settles any
 * question of day/month order: the workbook knows which day it meant.
 */
function cellText(value: ExcelJS.CellValue, numFmt = ""): string {
  if (value === null || value === undefined) return "";
  // A username of 00123 is stored as 123 with a "00000" format.
  if (typeof value === "number" && /^0+$/.test(numFmt)) return String(value).padStart(numFmt.length, "0");
  // Excel keeps 15 digits and turns the rest into zeros. Written the way Excel
  // shows it, a long ID is refused instead of passing for the real one.
  if (typeof value === "number" && Math.abs(value) >= 1e15) return value.toExponential();
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return NOT_A_DATE;
    const iso = value.toISOString();
    return iso.endsWith("T00:00:00.000Z") ? iso.slice(0, 10) : iso.slice(0, 19).replace("T", " ");
  }
  if (typeof value === "object") {
    if ("richText" in value) return value.richText.map((part) => part.text).join("");
    // "#N/A" is passed on, so that a lookup that failed is not taken for an
    // empty cell.
    if ("error" in value) return value.error;
    if ("text" in value) return cellText(value.text as ExcelJS.CellValue);
    return "";
  }
  return String(value);
}
