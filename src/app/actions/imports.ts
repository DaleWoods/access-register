"use server";

import type { Prisma } from "@prisma/client";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { prisma, type Tx } from "@/lib/db";
import { requireVendorEdit } from "@/lib/auth/guards";
import { readChoices } from "@/lib/import/choices";
import { profileColumns, suggestMapping, type ColumnProfile } from "@/lib/import/columns";
import { commitImport, createsPerson, discardBatch, ImportRefused } from "@/lib/import/commit";
import { parseTable } from "@/lib/import/parse";
import { canCreateFor, dropNewPeople, EXACT_NAME, inSection, isSection, previewPath } from "@/lib/import/preview";
import { readTableFile } from "@/lib/import/read-file";
import { stageImport, type StagedCanonical } from "@/lib/import/stage";
import { removalsFor, usedSinceRemoval } from "@/lib/import/still-listed";
import { personLabel } from "@/lib/matching";

/**
 * Server actions for the import wizard: read the file's columns, stage a batch
 * with a mapping, adjust the staged decisions, then commit or discard.
 */

export type UploadState = {
  error?: string;
  notices?: string[];
  profiles?: ColumnProfile[];
  suggestions?: Record<string, string>;
  text?: string;
  filename?: string;
  vendorId?: string;
  instanceId?: string;
  rowCount?: number;
};

/** Step 1: read the columns so the user can map them. */
export async function inspectUpload(
  _prev: UploadState,
  formData: FormData,
): Promise<UploadState> {
  const vendorId = String(formData.get("vendorId") ?? "");
  if (!vendorId) return { error: "Choose a vendor" };
  await requireVendorEdit(vendorId);

  const notices: string[] = [];
  const file = formData.get("file");
  const uploaded = file instanceof File && file.size > 0 ? file : null;
  let text = String(formData.get("pasted") ?? "");
  let filename = "pasted-data";
  if (uploaded && text.trim()) {
    return { error: "There is a file and pasted data here, and only one can be read. Clear the other." };
  }
  if (!text.trim()) {
    if (!uploaded) return { error: "Upload a CSV or Excel file, or paste some tabular data" };
    const reading = await readTableFile(new Uint8Array(await uploaded.arrayBuffer()));
    if (!reading.ok) return { error: reading.error };
    if (reading.note) notices.push(reading.note);
    text = reading.text;
    filename = uploaded.name;
  }

  const table = parseTable(text);
  if (table.errors.length) return { error: table.errors[0] };
  if (!table.rows.length) return { error: "That file has headers but no data rows" };

  const profiles = profileColumns(table, new Date());
  return {
    notices: [...notices, ...table.notices],
    profiles,
    suggestions: suggestMapping(profiles),
    text,
    filename,
    vendorId,
    instanceId: String(formData.get("instanceId") ?? ""),
    rowCount: table.rows.length + table.misfits.length,
  };
}

export type StageState = { errors?: string[] };

/** Step 2: stage the import against the register, producing the diff preview. */
export async function stageUpload(_prev: StageState, formData: FormData): Promise<StageState> {
  const vendorId = String(formData.get("vendorId") ?? "");
  const user = await requireVendorEdit(vendorId);

  // Sent as one value, because a browser rewrites a heading with a quotation mark
  // in it when it is the name of a field.
  const mapping = z.record(z.string()).catch({}).parse(readJson(formData.get("mapping")));

  const result = await stageImport({
    vendorId,
    instanceId: String(formData.get("instanceId") ?? "") || null,
    sourceFilename: String(formData.get("filename") ?? "") || "upload.csv",
    text: String(formData.get("text") ?? ""),
    mapping,
    choices: readChoices(readJson(formData.get("choices"))),
    userId: user.id,
  });
  if (!result.ok) return { errors: result.errors };

  // Saved only once the file has been read with it, so a mapping that does not
  // work is never what next month's import starts from.
  const name = String(formData.get("saveMappingAs") ?? "").trim();
  if (name) {
    const options = result.choices as Prisma.InputJsonValue;
    const saved = await prisma.columnMapping.upsert({
      where: { vendorId_name: { vendorId, name } },
      create: { vendorId, name, mapping, options, isDefault: true },
      update: { mapping, options, isDefault: true },
    });
    // Only one default per vendor.
    await prisma.columnMapping.updateMany({
      where: { vendorId, id: { not: saved.id } },
      data: { isDefault: false },
    });
    await prisma.importBatch.update({
      where: { id: result.batchId },
      data: { mappingId: saved.id },
    });
  }

  redirect(`/import/${result.batchId}`);
}

function readJson(value: FormDataEntryValue | null): unknown {
  try {
    return JSON.parse(String(value ?? "{}"));
  } catch {
    return {};
  }
}

// ---------------------------------------------------------------------------
// Decisions on the preview
// ---------------------------------------------------------------------------

/**
 * Save a decision, if it can still be made. Once a batch is committed its staged
 * rows are the record of what was decided, so nothing may change them. The batch
 * is written to first, unchanged, so that a decision made while a commit is
 * running waits for it and is then turned away, instead of being saved too late.
 */
async function saveDecision(batchId: string, change: (tx: Tx) => Promise<unknown>) {
  const batch = await prisma.importBatch.findUniqueOrThrow({ where: { id: batchId } });
  await requireVendorEdit(batch.vendorId);
  const saved = await prisma.$transaction(async (tx) => {
    const open = await tx.importBatch.updateMany({
      where: { id: batchId, status: "STAGED" },
      data: { status: "STAGED" },
    });
    if (open.count) await change(tx);
    return open.count > 0;
  });
  revalidatePath(`/import/${batchId}`);
  return saved ? undefined : { code: "not-staged" };
}

/** One decision about one staged account. */
export async function updateStagedRow(formData: FormData): Promise<void> {
  const row = await prisma.stagedRow.findUniqueOrThrow({
    where: { id: String(formData.get("rowId") ?? "") },
  });
  const canonical = row.canonical as unknown as StagedCanonical;

  const action = String(formData.get("action") ?? "");
  let data: Prisma.StagedRowUpdateInput = {};

  if (action === "toggleSkip" && row.statusQuestion !== "STILL_LISTED") {
    data = { skip: !row.skip };
  } else if (action === "useMatch") {
    data = { decidedPersonId: row.matchedPersonId, createPerson: false };
  } else if (action === "clearPerson") {
    data = { decidedPersonId: null, createPerson: false };
  } else if (action === "putBack" && row.statusQuestion === "STILL_LISTED") {
    data = { applyStatus: true };
  } else if (action === "keepRemoved" && row.statusQuestion === "STILL_LISTED") {
    data = { applyStatus: false };
  } else if (action === "toggleRemoval" && row.statusQuestion === "REMOVED_IN_FILE") {
    data = { applyStatus: row.applyStatus ? null : true };
  } else if (row.currentPersonId) {
    // Already linked to somebody. The preview only ever offers a move to the
    // owner of the address; anything else is done on the account's own page.
  } else if (action === "acceptSuggestion") {
    data = { decidedPersonId: row.suggestedPersonId, createPerson: false };
  } else if (action === "createPerson") {
    // Two people cannot hold one address, so there is nobody new to create.
    if (!row.matchedPersonId && createsPerson({ ...row, createPerson: true }, canonical)) {
      data = { createPerson: true, decidedPersonId: null };
    }
  } else if (action === "setPerson") {
    const personId = await findPerson(String(formData.get("person") ?? ""));
    if (!personId) {
      redirect(previewPath(row.batchId, formData, { code: "person", row: row.id }));
    }
    data = { decidedPersonId: personId, createPerson: false };
  }

  const problem = await saveDecision(row.batchId, async (tx) => {
    const now = await tx.stagedRow.update({ where: { id: row.id }, data });
    // Somebody has just been chosen for it, or it counts again with somebody chosen.
    if ((data.decidedPersonId || data.skip === false) && now.decidedPersonId) {
      await dropNewPeople(tx, row.batchId, [canonical.email]);
    }
  });
  redirect(previewPath(row.batchId, formData, problem));
}

/** The one person a typed or picked label means, or null if it could be nobody or several. */
async function findPerson(text: string): Promise<string | null> {
  const wanted = text.trim().toLowerCase();
  if (!wanted) return null;
  const people = await prisma.person.findMany({
    where: { mergedIntoId: null },
    select: { id: true, fullName: true, primaryEmail: true },
  });
  for (const label of [
    personLabel,
    (p: (typeof people)[number]) => p.primaryEmail ?? "",
    (p: (typeof people)[number]) => p.fullName,
  ]) {
    const found = people.filter((p) => label(p).toLowerCase() === wanted);
    if (found.length === 1) return found[0].id;
    if (found.length > 1) return null;
  }
  return null;
}

/** One decision about every row of a section. */
export async function bulkStagedDecision(formData: FormData): Promise<void> {
  const batchId = String(formData.get("batchId") ?? "");
  const action = String(formData.get("action") ?? "");
  const section = String(formData.get("section") ?? "");

  const problem = await saveDecision(batchId, async (tx) => {
    if (action === "createAll" && isSection(section)) {
      await tx.stagedRow.updateMany({
        where: inSection(batchId, section, await canCreateFor(tx, batchId)),
        data: { createPerson: true },
      });
    } else if (action === "cancelCreates" && isSection(section)) {
      await tx.stagedRow.updateMany({
        where: inSection(batchId, section, { createPerson: true }),
        data: { createPerson: false },
      });
    } else if (action === "acceptExactNames" && isSection(section)) {
      const rows = await tx.stagedRow.findMany({
        where: inSection(batchId, section, EXACT_NAME),
        select: { id: true, suggestedPersonId: true, canonical: true },
      });
      for (const { id, suggestedPersonId } of rows) {
        await tx.stagedRow.update({ where: { id }, data: { decidedPersonId: suggestedPersonId } });
      }
      await dropNewPeople(tx, batchId, rows.map(({ canonical }) => (canonical as unknown as StagedCanonical).email));
    } else if (action === "confirmAllRemovals" || action === "clearAllRemovals") {
      const confirm = action === "confirmAllRemovals";
      await tx.disappearedCandidate.updateMany({ where: { batchId }, data: { confirmRemove: confirm } });
      await tx.stagedRow.updateMany({
        where: inSection(batchId, "gone"),
        data: { applyStatus: confirm ? true : null },
      });
    } else if (action === "putAllBack") {
      await tx.stagedRow.updateMany({ where: inSection(batchId, "still"), data: { applyStatus: true } });
    } else if (action === "keepRemoved") {
      // Leaves out any account signed in to since it was marked Removed. Those are
      // live beyond doubt, so each one needs somebody to look at it.
      const rows = await tx.stagedRow.findMany({
        where: inSection(batchId, "still", { applyStatus: null }),
        select: { id: true, canonical: true, matchedRecordId: true },
      });
      const removals = await removalsFor(rows.flatMap((r) => r.matchedRecordId ?? []));
      const ids = rows
        .filter(({ canonical, matchedRecordId }) => {
          const { lastLogin } = canonical as unknown as StagedCanonical;
          return !usedSinceRemoval(lastLogin, removals.get(matchedRecordId ?? ""));
        })
        .map((r) => r.id);
      await tx.stagedRow.updateMany({ where: { id: { in: ids } }, data: { applyStatus: false } });
    }
  });
  redirect(previewPath(batchId, formData, problem));
}

/** Tick or untick one account that is missing from the file. */
export async function toggleMissing(formData: FormData): Promise<void> {
  const { id, batchId, confirmRemove } = await prisma.disappearedCandidate.findUniqueOrThrow({
    where: { id: String(formData.get("candidateId") ?? "") },
  });
  const problem = await saveDecision(batchId, (tx) =>
    tx.disappearedCandidate.update({ where: { id }, data: { confirmRemove: !confirmRemove } }),
  );
  redirect(previewPath(batchId, formData, problem));
}

export async function commitStagedBatch(formData: FormData): Promise<void> {
  const batchId = String(formData.get("batchId") ?? "");
  const batch = await prisma.importBatch.findUniqueOrThrow({ where: { id: batchId } });
  const user = await requireVendorEdit(batch.vendorId);

  try {
    await commitImport({ batchId, user });
  } catch (error) {
    if (!(error instanceof ImportRefused)) throw error;
    redirect(previewPath(batchId, formData, { code: error.code }));
  }

  revalidatePath("/register");
  revalidatePath("/");
  redirect(`/import/${batchId}`);
}

export async function discardStagedBatch(formData: FormData): Promise<void> {
  const batchId = String(formData.get("batchId") ?? "");
  const batch = await prisma.importBatch.findUniqueOrThrow({ where: { id: batchId } });
  await requireVendorEdit(batch.vendorId);

  await discardBatch(batchId);
  redirect("/import");
}
