"use server";

import type { Prisma } from "@prisma/client";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { prisma, type Tx } from "@/lib/db";
import { requireVendorEdit } from "@/lib/auth/guards";
import { readChoices } from "@/lib/import/choices";
import { profileInTurns, suggestMapping, type ColumnProfile } from "@/lib/import/columns";
import { commitImport, createsPerson, discardBatch, ImportRefused } from "@/lib/import/commit";
import { canCreateFor, dropNewPeople, EXACT_NAME, inSection, isSection, previewPath } from "@/lib/import/preview";
import { stageImport, type StagedCanonical } from "@/lib/import/stage";
import { removalsFor, usedSinceRemoval } from "@/lib/import/still-listed";
import { readJson, readUpload } from "@/lib/import/upload";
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

  const upload = await readUpload(formData);
  if (!upload.ok) return { error: upload.error };
  const { table } = upload;
  const profiles = await profileInTurns(table, new Date());
  return {
    notices: upload.notices,
    profiles,
    suggestions: suggestMapping(profiles),
    text: upload.text,
    filename: upload.filename,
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

/**
 * What the button that was pressed said, for one that is pressed again to undo it. Going by
 * what was saved instead, the second half of a double click undid the first.
 */
const isOn = (formData: FormData) => formData.get("on") === "1";

/** One decision about one staged account. */
export async function updateStagedRow(formData: FormData): Promise<void> {
  const row = await prisma.stagedRow.findUniqueOrThrow({
    where: { id: String(formData.get("rowId") ?? "") },
  });
  const canonical = row.canonical as unknown as StagedCanonical;

  const action = String(formData.get("action") ?? "");
  const on = isOn(formData);
  let data: Prisma.StagedRowUpdateInput = {};

  if (action === "skip" && row.statusQuestion !== "STILL_LISTED") {
    data = { skip: on };
  } else if (action === "useMatch") {
    data = { decidedPersonId: row.matchedPersonId, createPerson: false };
  } else if (action === "clearPerson") {
    data = { decidedPersonId: null, createPerson: false };
  } else if (action === "putBack" && row.statusQuestion === "STILL_LISTED") {
    data = { applyStatus: true };
  } else if (action === "keepRemoved" && row.statusQuestion === "STILL_LISTED") {
    data = { applyStatus: false };
  } else if (action === "remove" && row.statusQuestion === "REMOVED_IN_FILE") {
    data = { applyStatus: on || null };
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
export async function removeMissing(formData: FormData): Promise<void> {
  const { id, batchId } = await prisma.disappearedCandidate.findUniqueOrThrow({
    where: { id: String(formData.get("candidateId") ?? "") },
  });
  const problem = await saveDecision(batchId, (tx) =>
    tx.disappearedCandidate.update({ where: { id }, data: { confirmRemove: isOn(formData) } }),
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
