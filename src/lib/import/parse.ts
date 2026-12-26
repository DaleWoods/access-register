import Papa from "papaparse";
import { readDate } from "@/lib/import/dates";
import { isEmailAddress } from "@/lib/matching";

/** CSV / pasted-tabular parsing. Server-side only, validated before staging. */

export type ParsedTable = {
  headers: string[];
  /**
   * One object per row, by heading. A row that stops before a column has no
   * entry for it at all, which is not the same as an empty cell.
   */
  rows: Record<string, string>[];
  /** Where each of `rows` sits in the file, numbered as a spreadsheet would. */
  rowNumbers: number[];
  /** Rows that do not fit the headings, so nothing in them can be trusted. */
  misfits: Misfit[];
  /** Which cell of a line each heading stands over, and how many there are. */
  positions: Map<string, number>;
  width: number;
  /** Reasons the file cannot be used at all. */
  errors: string[];
  /** Things worth saying about how it was read. */
  notices: string[];
};

export type Misfit = { rowNumber: number; cells: string[]; problem: string };

type Line = { rowNumber: number; cells: string[] };

/**
 * How long a vendor's file may be. Measured, not guessed: at twice this, committing
 * one that changes every account takes all of the live server's 512 MB, and it is
 * stopped.
 */
export const MAX_ROWS = 5_000;
/** Room for the headings, a title above them and a few blank lines. */
const SPARE_LINES = 20;
const MAX_COLUMNS = 500;

/** Why a table is too big to read, or null if it is not. Every line counts, even a blank one. */
export function tooBigToRead(lines: number, columns: number, maxRows: number): string | null {
  if (lines > maxRows + SPARE_LINES) {
    return (
      `This file has more than ${maxRows.toLocaleString("en-GB")} rows, which is more than can be read at once. ` +
      "Do not split it, because whatever is in one part would look missing from the other. The user guide says what to do instead."
    );
  }
  if (columns > MAX_COLUMNS) {
    return (
      `This file is ${columns} columns wide, and no more than ${MAX_COLUMNS} can be read. Look for ` +
      `something stray to the right of the list.`
    );
  }
  return null;
}

/** Characters that mean nothing in a list of accounts, and that a database or Excel refuses to hold. */
const UNPRINTABLE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g;

/** Parse a CSV or a paste from a spreadsheet into headings and row objects. */
export function parseTable(text: string, maxRows = MAX_ROWS): ParsedTable {
  const table: ParsedTable = {
    headers: [],
    rows: [],
    rowNumbers: [],
    misfits: [],
    positions: new Map(),
    width: 0,
    errors: [],
    notices: [],
  };
  const source = text.replace(/^\ufeff/, "").replace(UNPRINTABLE, "");
  // One more than can be read, so that nothing is ever cut off unseen.
  const parsed = split(source, chooseDelimiter(source), maxRows + SPARE_LINES + 1);
  const lines = toLines(parsed.data);
  if (!lines.length) {
    table.errors.push("The file or pasted data is empty");
    return table;
  }

  const headerIndex = findHeaderLine(lines);
  const [heading, ...below] = withEmptyCells(lines.slice(headerIndex));
  const width = heading.cells.length;

  const size = tooBigToRead(parsed.data.length, width, maxRows);
  if (size) {
    table.errors.push(size);
    return table;
  }

  const address = heading.cells.find(isEmailAddress);
  if (address) {
    // Carrying on would lose whoever is on it, and name a column after them.
    table.errors.push(
      `Row ${heading.rowNumber} has “${address}” in it, so it is not the headings. Add a row above the list ` +
        "that says what each column is, and try again.",
    );
    return table;
  }

  const swallowed = parsed.errors.find(
    (error) => error.type === "Quotes" && !readAnyway(error, parsed.data, width),
  );
  if (swallowed) {
    // Everything up to the next quotation mark has run together into one cell.
    // Carrying on would lose those accounts and report them as missing.
    table.errors.push(
      `A quotation mark on or near row ${(swallowed.row ?? 0) + 1} is never closed, so the rows after it ` +
        `cannot be told apart. Fix it in the file, or export it again.`,
    );
    return table;
  }

  const body = below.filter((line) => !line.cells.every((cell, i) => cell === heading.cells[i]));
  if (headerIndex > 0) table.notices.push(`Skipped ${lineCount(headerIndex)} above the column headings.`);
  if (body.length < below.length) {
    table.notices.push(`Skipped ${lineCount(below.length - body.length)} repeating the column headings.`);
  }

  const columns = nameColumns(heading.cells, body, table.notices);
  table.headers = columns.map((c) => c.header);
  table.positions = new Map(columns.map((c) => [c.header, c.index]));
  table.width = width;
  if (table.headers.length === 0) {
    table.errors.push("No column headers found in the first row");
    return table;
  }

  const findProblem = misfitFinder(body, width);
  for (const { rowNumber, cells } of body) {
    const problem = findProblem(cells);
    if (problem) {
      table.misfits.push({ rowNumber, cells, problem });
      continue;
    }
    table.rows.push(
      Object.fromEntries(
        columns.filter((c) => c.index < cells.length).map((c) => [c.header, cells[c.index]]),
      ),
    );
    table.rowNumbers.push(rowNumber);
  }
  return table;
}

const lineCount = (n: number) => `${n} line${n === 1 ? "" : "s"}`;

// ---------------------------------------------------------------------------
// Splitting the text up
// ---------------------------------------------------------------------------

function split(text: string, delimiter: string, preview: number): Papa.ParseResult<string[]> {
  // Written as `"a", "b"`, the space hides the quotation mark, which then ends
  // up as part of the value.
  const tidy = text.replace(new RegExp(`(^|[\\r\\n]|\\${delimiter}) +(?=")`, "g"), "$1");
  return Papa.parse<string[]>(tidy, { delimiter, preview });
}

/**
 * Lines with something on them. Blank ones are counted before they are dropped,
 * so that "row 12" here is row 12 when somebody opens the file to look.
 */
function toLines(rows: string[][]): Line[] {
  return rows
    .map((cells, index) => ({ rowNumber: index + 1, cells: cells.map((c) => (c ?? "").trim()) }))
    .filter((line) => line.cells.some((cell) => cell !== ""));
}

/**
 * Excel saves a CSV 16 rows at a time. If none of the 16 has anything in the last columns, it
 * leaves those off all of them, commas included, so here they are put back as empty cells.
 * It never makes one row shorter than the others around it. A row like that has been broken
 * or cut off, and what is missing from it may not have been empty.
 */
function withEmptyCells(lines: Line[]): Line[] {
  const blocks = new Map<number, Line[]>();
  for (const line of lines) {
    const block = Math.floor((line.rowNumber - 1) / 16);
    blocks.set(block, [...(blocks.get(block) ?? []), line]);
  }
  const width = lines[0].cells.length;
  const even = [...blocks.values()].every((block) => block.every(({ cells }) => cells.length === block[0].cells.length));
  const short = [...blocks.values()].filter(([first]) => first.cells.length < width);
  // One row by itself at the very end could be either.
  if (!even || !short.some((block) => block.length > 1)) return lines;
  return lines.map((line) => ({
    ...line,
    cells: [...line.cells, ...Array<string>(Math.max(0, width - line.cells.length)).fill("")],
  }));
}

const DELIMITERS = [",", "\t", ";", "|"];

/**
 * The separator under which the most lines fit their headings. Looking only for
 * a steady number of them let a column of "orders, products, customers" outvote
 * the tabs around it.
 */
function chooseDelimiter(text: string): string {
  const start = text.slice(0, 200_000);
  let best = { delimiter: DELIMITERS[0], score: -Infinity };
  for (const delimiter of DELIMITERS) {
    const lines = toLines(split(start, delimiter, 200).data);
    if (!lines.length) continue;
    const headerIndex = findHeaderLine(lines);
    const width = lines[headerIndex].cells.length;
    if (width < 2) continue;
    const fitting = lines
      .slice(headerIndex)
      .filter(({ cells }) => cells.length > 1 && !cells.slice(width).some(Boolean)).length;
    // Under the wrong separator the real headings are one long cell, so they
    // are among the lines skipped to get to something that looks like some.
    const score = fitting - headerIndex;
    if (score > best.score) best = { delimiter, score };
  }
  return best.delimiter;
}

/**
 * Was a stray quotation mark harmless? `"Dale "Woody" Woods"` is written wrongly
 * but still reads as one cell. If the row is as wide as the headings and nothing
 * in it runs over a line, no other row has been swallowed.
 */
function readAnyway(error: Papa.ParseError, rows: string[][], width: number): boolean {
  const row = rows[error.row ?? -1];
  return (
    error.code === "InvalidQuotes" &&
    row?.length >= width &&
    !row.slice(width).some(Boolean) &&
    !row.some(hasLineBreak)
  );
}

const hasLineBreak = (cell: string) => /[\r\n]/.test(cell);

// ---------------------------------------------------------------------------
// Rows that do not fit
// ---------------------------------------------------------------------------

/** Says why a line cannot be one of this table's rows, or null if it can. */
function misfitFinder(body: Line[], width: number): (cells: string[]) => string | null {
  // Some exporters end every row with a spare comma. When most rows have one it
  // means nothing. When a few do, a comma in the middle has pushed them along.
  const widest = Math.max(width, mostCommon(body.map((line) => line.cells.length)));

  // Reports end with a total, a copyright line or "Generated by". A short one
  // can have more of those than accounts, but when a long file is mostly rows
  // like that, it is simply how the file is written.
  const filled = body.map((line) => line.cells.filter(Boolean).length);
  const fuller = filled.filter((n) => n > 1);
  const oneIsOdd =
    mostCommon(fuller) > 2 && filled.length - fuller.length <= Math.max(10, fuller.length);

  return (cells) => {
    if (cells.length > widest || cells.slice(width).some(Boolean)) {
      return (
        `Row has ${cells.length} values but there are ${width} columns. One of them probably contains ` +
        `a comma without quotes around it, which puts the rest in the wrong columns.`
      );
    }
    if (cells.length < width && cells.some(hasLineBreak)) {
      return (
        "Row runs over more than one line and then stops early. If a quotation mark is missing here, " +
        "the rows after it have been swallowed too."
      );
    }
    if (oneIsOdd && cells.filter(Boolean).length === 1) {
      return (
        "Only one cell in this row has anything in it, so it looks like a note, a total or part of a " +
        "broken row rather than an account."
      );
    }
    return null;
  };
}

/** The most common of some numbers, or the smallest of them if there is a tie. */
function mostCommon(numbers: number[]): number {
  const counts = new Map<number, number>();
  for (const n of numbers) counts.set(n, (counts.get(n) ?? 0) + 1);
  const [first] = [...counts].sort(([a, times], [b, others]) => others - times || a - b);
  return first?.[0] ?? 0;
}

// ---------------------------------------------------------------------------
// Headings
// ---------------------------------------------------------------------------

/**
 * Which of these rows holds the headings, counting from 0. For a workbook, where
 * anything above them is a title.
 */
export function headingRow(rows: string[][]): number {
  const lines = toLines(rows);
  return lines.length ? lines[findHeaderLine(lines)].rowNumber - 1 : 0;
}

/**
 * Many exports open with a title, a date range or a "sep=," line. Headings fill
 * most of the table's width, and none of them is a date, a number or an address.
 */
function findHeaderLine(lines: Line[]): number {
  const start = lines.slice(0, 50).map((line) => line.cells.filter((cell) => cell !== ""));
  const widest = Math.max(...start.map((cells) => cells.length));
  const wide = start.map((cells) => cells.length * 2 > widest);
  const headings = start.findIndex((cells, i) => wide[i] && !cells.some(looksLikeData));
  return Math.max(headings === -1 ? wide.indexOf(true) : headings, 0);
}

function looksLikeData(cell: string): boolean {
  return (
    /^[\d\s.,:/-]+$/.test(cell) ||
    /\S@\S/.test(cell) ||
    readDate(cell, "DMY").kind === "date" ||
    readDate(cell, "MDY").kind === "date"
  );
}

/** Every column that holds anything gets a name of its own, so none is lost or overwritten. */
function nameColumns(
  headings: string[],
  body: Line[],
  notices: string[],
): { header: string; index: number }[] {
  const used = new Set<string>();
  return headings.flatMap((cell, index) => {
    if (!cell) {
      if (!body.some((line) => line.cells[index])) return [];
      const header = `Column ${index + 1} (no heading)`;
      used.add(header);
      return [{ header, index }];
    }
    // A heading typed over two lines is still one heading, and a browser does
    // not send a line break back the way it was given it.
    const heading = cell.replace(/\s+/g, " ");
    let header = heading;
    for (let n = 2; used.has(header); n += 1) header = `${heading} (${n})`;
    if (header !== heading) {
      notices.push(`Two columns are headed “${heading}”. The later one is shown as “${header}”.`);
    }
    used.add(header);
    return [{ header, index }];
  });
}
