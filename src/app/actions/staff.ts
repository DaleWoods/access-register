"use server";

import type { StaffDecision } from "@prisma/client";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { requireAdmin } from "@/lib/auth/guards";
import { profileInTurns, type ColumnProfile } from "@/lib/import/columns";
import { readJson, readUpload } from "@/lib/import/upload";
import {
  answerSamePerson,
  applyStaffList,
  decideAboutPeople,
  discardStaffList,
  loadStaffList,
  problemWithDate,
  StaffListRefused,
} from "@/lib/staff/check";
import { readStaffChoices, saveStaffColumns } from "@/lib/staff/choices";
import { suggestStaffMapping } from "@/lib/staff/columns";
import { checkPath, CHECKS } from "@/lib/staff/preview";
import { MAX_STAFF_ROWS } from "@/lib/staff/read";

/**
 * Checking the register against a staff list: read its columns, compare it,
 * answer what it raises, then apply it or throw it away.
 *
 * For admins only. It decides who counts as having left, at every vendor.
 */

export type StaffUploadState = {
  error?: string;
  notices?: string[];
  profiles?: ColumnProfile[];
  suggestions?: Record<string, string>;
  text?: string;
  filename?: string;
  listDate?: string;
  rowCount?: number;
};

/** Step 1: read the columns, so that somebody can say what they are. */
export async function inspectStaffList(_prev: StaffUploadState, formData: FormData): Promise<StaffUploadState> {
  await requireAdmin();
  const listDate = String(formData.get("listDate") ?? "");
  const wrongDay = await problemWithDate(listDate);
  if (wrongDay) return { error: wrongDay };
  const upload = await readUpload(formData, MAX_STAFF_ROWS);
  if (!upload.ok) return { error: upload.error };

  const { table } = upload;
  const profiles = await profileInTurns(table, new Date());
  return {
    notices: upload.notices,
    profiles,
    suggestions: suggestStaffMapping(profiles),
    text: upload.text,
    filename: upload.filename,
    listDate,
    rowCount: table.rows.length + table.misfits.length,
  };
}

/** Step 2: compare the list with the register. */
export async function compareStaffList(
  _prev: { errors?: string[] },
  formData: FormData,
): Promise<{ errors?: string[] }> {
  const user = await requireAdmin();
  const mapping = z.record(z.string()).catch({}).parse(readJson(formData.get("mapping")));
  const result = await loadStaffList({
    text: String(formData.get("text") ?? ""),
    sourceFilename: String(formData.get("filename") ?? "") || "staff-list",
    listDate: String(formData.get("listDate") ?? ""),
    mapping,
    choices: readStaffChoices(readJson(formData.get("choices"))),
    onlyCurrentStaff: formData.get("onlyCurrentStaff") === "on",
    userId: user.id,
  });
  if (!result.ok) return { errors: result.errors };

  // Saved only once a list has been read with them, so next month starts from what worked.
  await saveStaffColumns({ mapping, choices: result.choices });
  redirect(checkPath(result.checkId));
}

const DECISIONS = z.enum(["HERE", "LEFT", "CONTRACTOR", "PARTNER", "SERVICE_ACCOUNT"]);

/** Answer for the people ticked, or say whether one of them is somebody on the list. */
export async function answerStaffList(formData: FormData): Promise<void> {
  await requireAdmin();
  const checkId = String(formData.get("checkId") ?? "");

  const [id, answer] = String(formData.get("same") ?? "").split(" ");
  const problem = id
    ? await answerSamePerson({ checkId, id, same: answer === "yes" ? true : answer === "no" ? false : null })
    : await decideAboutPeople({
        checkId,
        ids: formData.getAll("chosen").map(String),
        decision: DECISIONS.nullable().catch(null).parse(formData.get("decision")) satisfies StaffDecision | null,
        note: String(formData.get("note") ?? ""),
      });
  revalidatePath(checkPath(checkId));
  redirect(checkPath(checkId, formData, problem));
}

export async function applyStaffListCheck(formData: FormData): Promise<void> {
  const user = await requireAdmin();
  const checkId = String(formData.get("checkId") ?? "");
  try {
    await applyStaffList({
      checkId,
      key: String(formData.get("key") ?? ""),
      warningsAccepted: formData.get("accept") === "on",
      user,
    });
  } catch (error) {
    if (!(error instanceof StaffListRefused)) throw error;
    // Applied already, by a second press or by somebody else. This is what was wanted.
    redirect(error.code === "applied" ? checkPath(checkId) : checkPath(checkId, formData, error.code));
  }

  revalidatePath("/", "layout");
  redirect(checkPath(checkId));
}

export async function discardStaffListCheck(formData: FormData): Promise<void> {
  await requireAdmin();
  const checkId = String(formData.get("checkId") ?? "");
  const problem = await discardStaffList(checkId);
  revalidatePath(CHECKS);
  redirect(problem ? checkPath(checkId, formData, problem) : CHECKS);
}
