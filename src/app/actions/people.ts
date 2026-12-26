"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import type { EmployeeStatus, Person, PersonType } from "@prisma/client";
import { prisma } from "@/lib/db";
import { requireWriter } from "@/lib/auth/guards";
import {
  actorFrom,
  newCorrelationId,
  recordCreate,
  recordDiff,
  recordEvent,
  type AuditContext,
} from "@/lib/audit";
import { isOutOfDate, PERSON_FIELDS } from "@/lib/edits";
import { employmentOf, hasLeft, refreshFlagsForPeople } from "@/lib/flags";
import { addMissingAccounts } from "@/lib/leaver";
import { normaliseEmail } from "@/lib/matching";
import { numberKey } from "@/lib/staff/match";
import { belongsOnList } from "@/lib/staff/settle";

/** What their history records. Only a staff list can find somebody missing, so that is not on the form. */
const RECORDED = [...PERSON_FIELDS, "missingFromStaffListSince"];

function contextFor(user: { id: string; fullName: string; email: string }): AuditContext {
  return { actor: actorFrom(user), source: "MANUAL", correlationId: newCorrelationId() };
}

function readDate(formData: FormData, key: string): Date | null {
  const value = String(formData.get(key) ?? "").trim();
  if (!value) return null;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isNaN(date.getTime()) ? null : date;
}

function readPersonFields(formData: FormData) {
  const alternates = String(formData.get("alternateEmails") ?? "")
    .split(/[\n,;]+/)
    .map((e) => normaliseEmail(e))
    .filter(Boolean);

  return {
    fullName: String(formData.get("fullName") ?? "").trim(),
    primaryEmail: normaliseEmail(String(formData.get("primaryEmail") ?? "")) || null,
    alternateEmails: [...new Set(alternates)],
    personType: (String(formData.get("personType") ?? "EMPLOYEE") || "EMPLOYEE") as PersonType,
    employeeStatus: (String(formData.get("employeeStatus") ?? "UNKNOWN") || "UNKNOWN") as EmployeeStatus,
    department: String(formData.get("department") ?? "").trim() || null,
    lineManager: String(formData.get("lineManager") ?? "").trim() || null,
    hrReference: String(formData.get("hrReference") ?? "").trim() || null,
    startDate: readDate(formData, "startDate"),
    leaveDate: readDate(formData, "leaveDate"),
    notes: String(formData.get("notes") ?? "").trim(),
  };
}

export async function createPerson(formData: FormData): Promise<void> {
  const user = await requireWriter();
  const context = contextFor(user);
  const fields = readPersonFields(formData);
  if (!fields.fullName) throw new Error("Enter a full name");

  const person = await prisma.person.create({ data: fields });
  await recordCreate({
    entityType: "Person",
    entityId: person.id,
    context,
    summary: `created manually: ${person.fullName}`,
  });

  revalidatePath("/people");
  redirect(`/people/${person.id}`);
}

export async function updatePerson(formData: FormData): Promise<void> {
  const user = await requireWriter();
  const context = contextFor(user);
  const id = String(formData.get("id") ?? "");

  const fields = readPersonFields(formData);
  if (!fields.fullName) throw new Error("Enter a full name");
  // Somebody who has come back would go on counting as Left by the day they went, or
  // from tomorrow if that was today. One that was typed just now is kept, whatever it is.
  const { leaveDate } = fields;
  const dateLeftAlone = String(formData.get("leaveDate") ?? "") === String(formData.get("wentOn") ?? "");
  if (dateLeftAlone && fields.employeeStatus !== "LEFT" && leaveDate && leaveDate <= new Date()) {
    fields.leaveDate = null;
  }

  const saved = await prisma.$transaction(async (tx) => {
    // Written to first, unchanged, so that nothing else can change them meanwhile.
    const before = await tx.person.update({ where: { id }, data: { id } });
    // Once merged into somebody else, nothing on this record is looked at again.
    if (before.mergedIntoId || isOutOfDate(formData.get("seen"), before, fields, PERSON_FIELDS)) return false;

    // Saying that somebody has left, or is not staff, answers the question their
    // absence from the staff list was asking. Somebody who is not staff is not
    // expected on the next one either.
    const notStaff = fields.personType !== before.personType && fields.personType !== "EMPLOYEE";
    const after = await tx.person.update({
      where: { id },
      data: {
        ...fields,
        ...(notStaff || fields.employeeStatus === "LEFT" ? { missingFromStaffListSince: null } : {}),
        ...(notStaff ? { lastSeenOnStaffList: null } : {}),
      },
    });
    await recordDiff({
      db: tx,
      entityType: "Person",
      entityId: id,
      context,
      before: before as unknown as Record<string, unknown>,
      after: after as unknown as Record<string, unknown>,
      fields: RECORDED,
    });
    return true;
  });
  if (!saved) redirect(`/people/${id}?problem=changed`);

  // Status, leave date and type all feed the flags on every account they hold.
  await refreshFlagsForPeople([id]);

  revalidatePath(`/people/${id}`);
  revalidatePath("/people");
  // Redirect rather than fall through to a re-render. Falling through leaves
  // the form showing the values it was rendered with, so a saved change looks
  // like it was rejected — and saving again writes the stale value back.
  redirect(`/people/${id}?saved=1`);
}

/**
 * What each record knows about whether this person still works here, put
 * together. Null if the two disagree in a way that only somebody who knows them
 * can settle: guessing could make a leaver look like current staff, or the other
 * way round. A leave date that has passed counts, as it does everywhere else.
 */
function combineEmployment(survivor: Person, merged: Person) {
  const statuses = new Set([survivor, merged].map((p) => employmentOf(p)).filter((s) => s !== "UNKNOWN"));
  const numbers = new Set([survivor, merged].map((p) => numberKey(p.hrReference)).filter(Boolean));
  if (statuses.size > 1 || numbers.size > 1) return null;

  const latest = (dates: (Date | null)[]) => dates.flatMap((d) => d ?? []).sort((a, b) => +b - +a);
  const [seen = null] = latest([survivor.lastSeenOnStaffList, merged.lastSeenOnStaffList]);
  const employeeStatus = [...statuses][0] ?? ("UNKNOWN" as const);
  const expected =
    employeeStatus !== "LEFT" && belongsOnList({ personType: survivor.personType, lastSeenOnStaffList: seen });
  // Being missing under one address means nothing if the list had the other.
  const missing = expected
    ? latest([survivor.missingFromStaffListSince, merged.missingFromStaffListSince]).filter(
        (since) => !seen || since > seen,
      )
    : [];
  // The day they went, rather than one they were only expected to go on.
  const [first, second] = hasLeft(survivor) || !hasLeft(merged) ? [survivor, merged] : [merged, survivor];
  return {
    employeeStatus,
    leaveDate: first.leaveDate ?? second.leaveDate,
    hrReference: survivor.hrReference || merged.hrReference,
    lastSeenOnStaffList: seen,
    missingFromStaffListSince: missing.at(-1) ?? null,
  };
}

/**
 * Merge one person into another. Matching is never perfect, so this is the
 * escape hatch — and it is recorded rather than destructive: the losing record
 * is retained and points at the survivor.
 */
export async function mergePeople(formData: FormData): Promise<void> {
  const user = await requireWriter();
  const context = contextFor(user);

  const survivorId = String(formData.get("survivorId") ?? "");
  const mergedId = String(formData.get("mergedId") ?? "");
  if (!survivorId || !mergedId || survivorId === mergedId) {
    throw new Error("Choose two different people to merge");
  }

  const agreed = await prisma.$transaction(async (tx) => {
    // Written to first, unchanged. An import that is giving either of them
    // accounts has done the same, so this waits for it, and then moves those too.
    const both = { id: { in: [survivorId, mergedId] }, mergedIntoId: null };
    const { count } = await tx.person.updateMany({ where: both, data: { mergedIntoId: null } });
    if (count < 2) throw new Error("One of these people has already been merged into somebody else");
    const [survivor, merged] = await Promise.all([
      tx.person.findUniqueOrThrow({ where: { id: survivorId } }),
      tx.person.findUniqueOrThrow({ where: { id: mergedId } }),
    ]);

    const employment = combineEmployment(survivor, merged);
    if (!employment) return false;

    // Every account the losing person held moves across.
    const records = await tx.accessRecord.findMany({
      where: { personId: mergedId },
      select: { id: true },
    });
    for (const record of records) {
      await tx.accessRecord.update({ where: { id: record.id }, data: { personId: survivorId } });
      await tx.auditEvent.create({
        data: {
          entityType: "AccessRecord",
          entityId: record.id,
          field: "personId",
          oldValue: mergedId,
          newValue: survivorId,
          changedById: context.actor.id,
          changedByLabel: context.actor.label,
          changeSource: "MANUAL",
          correlationId: context.correlationId,
        },
      });
    }

    // Keep every address we knew about, so future imports still match.
    const emails = new Set([
      ...survivor.alternateEmails,
      ...merged.alternateEmails,
      ...(merged.primaryEmail ? [merged.primaryEmail] : []),
    ]);
    emails.delete(survivor.primaryEmail ?? "");

    const combined = { ...employment, alternateEmails: [...emails].filter(Boolean) };
    await tx.person.update({ where: { id: survivorId }, data: combined });
    await recordDiff({
      db: tx,
      entityType: "Person",
      entityId: survivorId,
      context,
      before: survivor as unknown as Record<string, unknown>,
      after: combined,
      fields: RECORDED.filter((field) => field in combined),
    });
    // A leaver case has to stay with the accounts it is about, and one that is still
    // open has to have all of the survivor's accounts on it.
    const cases = await tx.leaverCase.findMany({ where: { personId: mergedId }, select: { id: true } });
    await tx.leaverCase.updateMany({ where: { personId: mergedId }, data: { personId: survivorId } });
    for (const { id } of cases) {
      const moved = { field: "personId", oldValue: mergedId, newValue: survivorId };
      await recordEvent({ db: tx, entityType: "LeaverCase", entityId: id, context, ...moved });
    }
    const open = await tx.leaverCase.findFirst({
      where: { personId: survivorId, status: "OPEN" },
      orderBy: [{ openedAt: "asc" }, { id: "asc" }],
    });
    if (open) await addMissingAccounts(tx, open, context);

    // The losing record is tombstoned, never deleted: its history must resolve.
    await tx.person.update({
      where: { id: mergedId },
      data: { mergedIntoId: survivorId, primaryEmail: null },
    });

    await recordEvent({
      db: tx,
      entityType: "Person",
      entityId: mergedId,
      context,
      field: "mergedIntoId",
      newValue: `merged into ${survivor.fullName} (${survivorId})`,
    });
    await recordEvent({
      db: tx,
      entityType: "Person",
      entityId: survivorId,
      context,
      newValue: `absorbed ${merged.fullName}, moving ${records.length} account(s)`,
    });
    return true;
  });
  if (!agreed) redirect(`/people/${survivorId}?merge=disagree&with=${mergedId}`);

  await refreshFlagsForPeople([survivorId]);

  revalidatePath("/people");
  redirect(`/people/${survivorId}`);
}
