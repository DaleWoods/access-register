import { PassThrough } from "node:stream";
import type { FieldState } from "@prisma/client";
import ExcelJS from "exceljs";
import { takeTurns } from "@/lib/take-turns";

/**
 * Export helpers. Any view an auditor can see, they can download — as CSV or
 * as a real Excel workbook.
 */

type Cell = string | number | null;

export type ExportColumn<T> = {
  header: string;
  value: (row: T) => Cell;
};

type ExportedList<T> = {
  columns: ExportColumn<T>[];
  /** A part at a time. A long list does not fit in the server's memory all at once. */
  rows: Iterable<T[]> | AsyncIterable<T[]>;
};

/** A date that may be genuinely absent, as text somebody can read in Excel. */
export function statefulText(value: Date | null, state: FieldState, none = ""): string {
  if (state === "NOT_EXPOSED") return "N/A - not exposed";
  if (value) return value.toISOString().slice(0, 10);
  return state === "CAPTURED" ? none : "";
}

function escapeCsv(value: Cell): string {
  if (value === null || value === undefined) return "";
  const text = String(value);
  // Guard against spreadsheet formula injection in exported data.
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

const csvLines = (lines: Cell[][]) => Buffer.from(lines.map((cells) => `${cells.map(escapeCsv).join(",")}\r\n`).join(""));

async function* csv<T>({ columns, rows }: ExportedList<T>, above: Cell[][]): AsyncGenerator<Buffer> {
  // BOM so Excel opens UTF-8 correctly on a Windows estate.
  yield Buffer.from("\uFEFF");
  yield csvLines([...above, columns.map((c) => c.header)]);
  for await (const part of rows) yield csvLines(part.map((row) => columns.map((c) => c.value(row))));
}

/** A workbook with either of these two characters in it does not open. The library sees to the others. */
const excelCells = (cells: Cell[]) =>
  cells.map((cell) => (typeof cell === "string" ? cell.replace(/[\uFFFE\uFFFF]/g, "") : cell));

/** Waits until what was written has been taken, or there is nobody left to take it. */
const taken = (file: PassThrough) =>
  new Promise<void>((resolve) => {
    if (!file.writableNeedDrain || file.destroyed) return resolve();
    const goOn = () => {
      file.off("drain", goOn).off("close", goOn);
      resolve();
    };
    file.on("drain", goOn).on("close", goOn);
  });

async function* workbook<T>(
  { columns, rows }: ExportedList<T>,
  sheetName: string,
  above: Cell[][],
): AsyncGenerator<Buffer> {
  const file = new PassThrough();
  const book = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: file, useStyles: true });
  book.creator = "Third-Party Access Register";

  const write = async () => {
    // Holding the headings in place holds everything over them too, which leaves little
    // room to scroll the list below a report's.
    const views = above.length ? [] : [{ state: "frozen" as const, ySplit: 1 }];
    const sheet = book.addWorksheet(sheetName.slice(0, 31), { views });
    sheet.columns = columns.map((c) => ({ width: Math.min(40, Math.max(12, c.header.length + 4)) }));
    for (const line of above) sheet.addRow(excelCells(line));
    const headings = sheet.addRow(columns.map((c) => c.header));
    headings.font = { bold: true };
    const row = headings.number;
    sheet.autoFilter = { from: { row, column: 1 }, to: { row, column: columns.length } };
    // Several people can be downloading at once, so nobody gets to go on for long.
    const others = takeTurns(10);
    for await (const part of rows) {
      for (const row of part) {
        sheet.addRow(excelCells(columns.map((c) => c.value(row) ?? ""))).commit();
        await others();
      }
      // The library would take in the whole list, whether or not anybody is still reading.
      await taken(file);
      if (file.destroyed) return;
    }
    sheet.commit();
    await book.commit();
  };
  write().catch((error) => file.destroy(error));
  yield* file;
}

/** Each piece is made when it is asked for, and no more of them once the download is cancelled. */
function streamOf(pieces: AsyncGenerator<Buffer>) {
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await pieces.next();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    async cancel() {
      await pieces.return(undefined);
    },
  });
}

/**
 * A list as a file to download, sent as it is put together. If the rest of it
 * cannot be read the download fails, so that it never passes for the whole list.
 */
export function exportResponse<T>({
  name,
  format,
  sheet,
  above = [],
  ...list
}: ExportedList<T> & {
  name: string;
  /** Excel if it is "xlsx", and otherwise CSV. */
  format: string | null | undefined;
  sheet: string;
  /** Lines that belong over the headings, so that a report can stand alone as evidence. */
  above?: Cell[][];
}): Response {
  const excel = format === "xlsx";
  const stamp = new Date().toISOString().slice(0, 10);
  const safe = name.replace(/[^a-z0-9-]+/gi, "-").replace(/^-|-$/g, "").toLowerCase();
  return new Response(streamOf(excel ? workbook(list, sheet, above) : csv(list, above)), {
    headers: {
      "Content-Type": excel
        ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        : "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${safe}-${stamp}.${excel ? "xlsx" : "csv"}"`,
      "Cache-Control": "no-store",
    },
  });
}
