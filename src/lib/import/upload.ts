import { parseTable, type ParsedTable } from "@/lib/import/parse";
import { readTableFile } from "@/lib/import/read-file";
import { tooBigToSend } from "@/lib/import/upload-size";

export type Upload =
  | { ok: true; text: string; filename: string; table: ParsedTable; notices: string[] }
  | { ok: false; error: string };

/** The table somebody uploaded or pasted. Never both, because only they know which one they meant. */
export async function readUpload(formData: FormData, maxRows?: number): Promise<Upload> {
  const file = formData.get("file");
  const uploaded = file instanceof File && file.size > 0 ? file : null;
  const notices: string[] = [];
  let text = String(formData.get("pasted") ?? "");
  let filename = "pasted-data";
  if (uploaded && text.trim()) {
    return {
      ok: false,
      error: "There is a file and pasted data here, and only one can be read. Clear the other.",
    };
  }
  if (!text.trim()) {
    if (!uploaded) return { ok: false, error: "Upload a CSV or Excel file, or paste some tabular data" };
    const reading = await readTableFile(new Uint8Array(await uploaded.arrayBuffer()), maxRows);
    if (!reading.ok) return reading;
    if (reading.note) notices.push(reading.note);
    text = reading.text;
    filename = uploaded.name;
  }

  // The next screen sends it back, and a workbook can hold far more than its own size.
  const size = tooBigToSend(Buffer.byteLength(text));
  if (size) return { ok: false, error: size };

  const table = parseTable(text, maxRows);
  if (table.errors.length) return { ok: false, error: table.errors[0] };
  if (!table.rows.length) return { ok: false, error: "That file has headers but no data rows" };
  return { ok: true, text, filename, table, notices: [...notices, ...table.notices] };
}

/** A value sent as JSON, or nothing at all if it is not. */
export function readJson(value: FormDataEntryValue | null): unknown {
  try {
    return JSON.parse(String(value ?? "{}"));
  } catch {
    return {};
  }
}
