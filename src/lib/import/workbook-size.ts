import { inflateRawSync } from "node:zlib";

/**
 * Both limits are about half of what the smallest server this runs on can hold:
 * 200,000 filled cells, or twice that with nothing in them but a border.
 */
const MAX_XML_BYTES = 12 * 1024 * 1024;
const MAX_MERGED_CELLS = 100_000;

/** What every file inside a zip starts with. */
const PART = Buffer.from("PK\u0003\u0004", "latin1");
const DEFLATED = 8;

/**
 * Would opening this workbook use up the server's memory?
 *
 * exceljs makes an object for every cell a workbook mentions, down to the ones
 * with only a border and every one inside a merged range. A file of a few
 * kilobytes can mention millions, and running out of memory takes the whole site
 * down. So its parts are unpacked and measured first. The sizes a zip claims for
 * them are not used: they can be wrong, and some systems leave them out.
 */
export function tooBigToOpen(bytes: Uint8Array): boolean {
  const file = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let room = MAX_XML_BYTES;
  let merged = 0;

  for (let at = file.indexOf(PART); at !== -1; at = file.indexOf(PART, at + PART.length)) {
    if (at + 30 > file.length) break;
    const nameEnds = at + 30 + file.readUInt16LE(at + 26);
    if (!/\.(?:xml|vml|rels)$/i.test(file.toString("latin1", at + 30, nameEnds))) continue;
    let xml = file.subarray(nameEnds + file.readUInt16LE(at + 28));
    if (file.readUInt16LE(at + 8) === DEFLATED) {
      try {
        xml = inflateRawSync(xml, { maxOutputLength: room });
      } catch {
        return true;
      }
    } else if (xml.includes(PART)) {
      xml = xml.subarray(0, xml.indexOf(PART));
    }
    room -= xml.length;
    if (room <= 0) return true;

    for (const [, range] of xml.toString("latin1").matchAll(/<mergeCell\b[^<>]*\bref="([^"<>]+)"/g)) {
      merged += cellsIn(range);
      if (merged > MAX_MERGED_CELLS) return true;
    }
  }
  return false;
}

/** How many cells "A1:C10" covers. */
function cellsIn(range: string): number {
  const [from, to] = range.split(":").map((corner) => {
    const [, letters = "", row = "1"] = /^\$?([A-Z]*)\$?(\d*)$/i.exec(corner) ?? [];
    const column = [...letters.toUpperCase()].reduce((n, letter) => n * 26 + letter.charCodeAt(0) - 64, 0);
    return { column, row: Number(row) };
  });
  if (!to) return 1;
  return (Math.abs(to.column - from.column) + 1) * (Math.abs(to.row - from.row) + 1);
}
