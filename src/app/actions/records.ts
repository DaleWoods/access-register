"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import type { AccessRecord, AccountStatus, FieldState, Prisma } from "@prisma/client";
import { prisma, type Tx } from "@/lib/db";
import { requireRecordEdit, requireVendorEdit, requireWriter, toActor, type CurrentUser } from "@/lib/auth/guards";
import { canEditVendor } from "@/lib/auth/policy";
import {
  actorFrom,
  newCorrelationId,
  recordCreate,
  recordDiff,
  type AuditContext,
} from "@/lib/audit";
import { ACCOUNT_FIELDS, fingerprint, isOutOfDate } from "@/lib/edits";
import { refreshFlagsForRecords } from "@/lib/flags";
import { buildMatchKey, normaliseEmail } from "@/lib/matching";

/**
 * Manual maintenance of register rows — the path for vendors with no export,
 * and for correcting anything an import got wrong. Every write is audited.
 */

function contextFor(
  user: { id: string; fullName: string; email: string },
  source: AuditContext["source"] = "MANUAL",
): AuditContext {
  return { actor: actorFrom(user), source, correlationId: newCorrelationId() };
}

function readDate(formData: FormData, key: string): Date | null {
  const value = String(formData.get(key) ?? "").trim();
  if (!value) return null;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * A date and its state, which have to agree. "Never" and "N/A" are only recorded
 * when somebody has said so: a date that has been emptied is just not captured.
 */
function readDateAndState(
  formData: FormData,
  key: "accountCreated" | "accountExpiry" | "passwordExpiry" | "lastLogin",
  before?: AccessRecord,
): { date: Date | null; state: FieldState } {
  const said = String(formData.get(`${key}State`) ?? "");
  // From before the vendor stopped giving it. The form has no room to show it, so
  // it is only given up when somebody changes a date to "N/A" themselves.
  const underneath = before?.[`${key}State`] === "NOT_EXPOSED" ? before[key] : null;
  if (said === "NOT_EXPOSED") return { date: underneath, state: "NOT_EXPOSED" };
  if (said === "NEVER" && key !== "accountCreated") return { date: null, state: "CAPTURED" };
  const date = readDate(formData, key);
  if (!date) return { date: null, state: "BLANK" };
  // The form only shows the day, so an unchanged one keeps the time it had.
  const held = before?.[key];
  const sameDay = held?.toISOString().slice(0, 10) === date.toISOString().slice(0, 10);
  return { date: held && sameDay ? held : date, state: "CAPTURED" };
}

function readFields(formData: FormData, before?: AccessRecord) {
  const accountCreated = readDateAndState(formData, "accountCreated", before);
  const accountExpiry = readDateAndState(formData, "accountExpiry", before);
  const passwordExpiry = readDateAndState(formData, "passwordExpiry", before);
  const lastLogin = readDateAndState(formData, "lastLogin", before);

  return {
    rawUsername: String(formData.get("rawUsername") ?? "").trim(),
    rawEmail: normaliseEmail(String(formData.get("rawEmail") ?? "")),
    role: String(formData.get("role") ?? "").trim(),
    permissionLevel: String(formData.get("permissionLevel") ?? "").trim(),
    accountStatus: (String(formData.get("accountStatus") ?? "ACTIVE") || "ACTIVE") as AccountStatus,
    justification: String(formData.get("justification") ?? "").trim(),
    accountCreated: accountCreated.date,
    accountExpiry: accountExpiry.date,
    passwordExpiry: passwordExpiry.date,
    lastLogin: lastLogin.date,
    accountCreatedState: accountCreated.state,
    accountExpiryState: accountExpiry.state,
    passwordExpiryState: passwordExpiry.state,
    lastLoginState: lastLogin.state,
    instanceId: String(formData.get("instanceId") ?? "") || null,
  };
}

/** The form only offers the vendor's own instances, but the form is not what decides. */
async function requireOwnInstance(
  vendorId: string,
  instanceId: string | null,
  db: Pick<Tx, "vendorInstance"> = prisma,
): Promise<void> {
  if (!instanceId) return;
  const found = await db.vendorInstance.count({ where: { id: instanceId, vendorId } });
  if (!found) throw new Error("That instance belongs to a different vendor");
}

export async function createRecord(formData: FormData): Promise<void> {
  const vendorId = String(formData.get("vendorId") ?? "");
  const user = await requireVendorEdit(vendorId);
  const context = contextFor(user);

  const fields = readFields(formData);
  const matchKey = buildMatchKey(fields.rawUsername, fields.rawEmail);
  if (!matchKey) throw new Error("Enter a username or an email address");
  await requireOwnInstance(vendorId, fields.instanceId);

  const vendor = await prisma.vendor.findUniqueOrThrow({ where: { id: vendorId } });

  const created = await prisma.accessRecord.create({
    data: {
      ...fields,
      personId: String(formData.get("personId") ?? "") || null,
      vendorId,
      instanceKey: fields.instanceId ?? "",
      matchKey,
      source: vendor.captureMethod,
      firstSeen: new Date(),
      lastConfirmed: new Date(),
    } as Prisma.AccessRecordUncheckedCreateInput,
  });

  await recordCreate({
    entityType: "AccessRecord",
    entityId: created.id,
    context,
    summary: `manually added to ${vendor.name}`,
  });
  await refreshFlagsForRecords([created.id]);

  revalidatePath("/register");
  redirect(`/register/${created.id}`);
}

export async function updateRecord(formData: FormData): Promise<void> {
  const id = String(formData.get("id") ?? "");
  const { user } = await requireRecordEdit(id);
  const context = contextFor(user);

  const saved = await prisma.$transaction(async (tx) => {
    // Written to first, unchanged. An import that is changing this account has
    // done the same, so this waits for it, and then sees what it did.
    const before = await tx.accessRecord.update({ where: { id }, data: { id } });
    const fields = readFields(formData, before);
    const matchKey = buildMatchKey(fields.rawUsername, fields.rawEmail);
    if (!matchKey) throw new Error("Enter a username or an email address");
    await requireOwnInstance(before.vendorId, fields.instanceId, tx);
    if (isOutOfDate(formData.get("seen"), before, fields, ACCOUNT_FIELDS)) return false;

    const updated = await tx.accessRecord.update({
      where: { id },
      data: {
        ...fields,
        matchKey,
        instanceKey: fields.instanceId ?? "",
        lastConfirmed: new Date(),
        // Only means anything while the account is marked Removed. Left behind, it
        // would raise the flag again the next time somebody removed it.
        ...(fields.accountStatus === "REMOVED" ? {} : { stillListedAt: null }),
      } as Prisma.AccessRecordUncheckedUpdateInput,
    });
    await recordDiff({
      db: tx,
      entityType: "AccessRecord",
      entityId: id,
      context,
      before: before as unknown as Record<string, unknown>,
      after: updated as unknown as Record<string, unknown>,
      fields: ACCOUNT_FIELDS,
    });
    return true;
  });
  if (!saved) redirect(`/register/${id}?problem=changed`);
  await refreshFlagsForRecords([id]);

  revalidatePath(`/register/${id}`);
  revalidatePath("/register");
  redirect(`/register/${id}?saved=1`);
}

/** "Yes, I have looked at this and it is correct." Drives review-overdue flags. */
export async function confirmRecord(formData: FormData): Promise<void> {
  const id = String(formData.get("id") ?? "");
  const { user } = await requireRecordEdit(id);
  const context = contextFor(user);

  const before = await prisma.accessRecord.findUniqueOrThrow({ where: { id } });
  // What they looked at is not what is there now, so they have not confirmed it.
  if (formData.get("seen") !== fingerprint(before, ACCOUNT_FIELDS)) redirect(`/register/${id}?problem=changed`);
  const updated = await prisma.accessRecord.update({
    where: { id },
    data: { lastConfirmed: new Date() },
  });

  await recordDiff({
    entityType: "AccessRecord",
    entityId: id,
    context,
    before: before as unknown as Record<string, unknown>,
    after: updated as unknown as Record<string, unknown>,
    fields: ["lastConfirmed"],
  });
  await refreshFlagsForRecords([id]);
  revalidatePath(`/register/${id}`);
  redirect(`/register/${id}?saved=1`);
}

/**
 * Link an account to a person, create a person for it, or say that it belongs to
 * nobody here. All of it is written to history, and an import reads that history:
 * it will not link an account back to somebody it was unlinked from.
 */
export async function linkRecordToPerson(formData: FormData): Promise<void> {
  const id = String(formData.get("id") ?? "");
  const { user } = await requireRecordEdit(id);
  const context = contextFor(user);

  const before = await prisma.accessRecord.findUniqueOrThrow({ where: { id } });
  const mode = String(formData.get("mode") ?? "");
  let personId = mode === "unlink" ? null : String(formData.get("personId") ?? "");
  if (personId === "" && mode !== "create") throw new Error("Choose a person");

  if (mode === "create") {
    const fullName = String(formData.get("fullName") ?? "").trim();
    if (!fullName) throw new Error("Enter the person's name");
    const email = normaliseEmail(String(formData.get("primaryEmail") ?? "")) || null;

    const person = await prisma.person.create({
      data: { fullName, primaryEmail: email, personType: "EMPLOYEE", employeeStatus: "UNKNOWN" },
    });
    await recordCreate({
      entityType: "Person",
      entityId: person.id,
      context,
      summary: `created while matching ${before.rawUsername || before.rawEmail}`,
    });
    personId = person.id;
  }

  const updated = await prisma.accessRecord.update({ where: { id }, data: { personId } });
  await recordDiff({
    entityType: "AccessRecord",
    entityId: id,
    context,
    before: before as unknown as Record<string, unknown>,
    after: updated as unknown as Record<string, unknown>,
    fields: ["personId"],
  });
  await refreshFlagsForRecords([id]);

  revalidatePath(`/register/${id}`);
  revalidatePath("/people");
  redirect(`/register/${id}?saved=1`);
}

/**
 * Soft delete only. AccessRecords are never destroyed — status becomes REMOVED
 * and the history stays intact.
 */
export async function markRecordRemoved(formData: FormData): Promise<void> {
  const id = String(formData.get("id") ?? "");
  const { user } = await requireRecordEdit(id);
  const context = contextFor(user);

  const before = await prisma.accessRecord.findUniqueOrThrow({ where: { id } });
  const updated = await prisma.accessRecord.update({
    where: { id },
    data: { accountStatus: "REMOVED", lastConfirmed: new Date() },
  });

  await recordDiff({
    entityType: "AccessRecord",
    entityId: id,
    context,
    before: before as unknown as Record<string, unknown>,
    after: updated as unknown as Record<string, unknown>,
    fields: ["accountStatus"],
  });
  await refreshFlagsForRecords([id]);
  revalidatePath(`/register/${id}`);
  redirect(`/register/${id}?saved=1`);
}

/**
 * Shared by the bulk actions below: resolve which of the selected ids the
 * caller may actually act on, scoped the same way the register list itself
 * is scoped. Rows outside the caller's vendors are silently dropped rather
 * than failing the whole batch — a vendor owner's selection can only ever
 * have come from rows they could already see.
 */
async function allowedRecordIds(user: CurrentUser, ids: string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const records = await prisma.accessRecord.findMany({
    where: { id: { in: ids } },
    select: { id: true, vendorId: true },
  });
  const actor = toActor(user);
  return records.filter((r) => canEditVendor(actor, r.vendorId)).map((r) => r.id);
}

/** Rebuild the register querystring the selection was made from, plus a result flag. */
function returnTo(qs: string, extra: Record<string, string>): string {
  const search = new URLSearchParams(qs);
  search.delete("bulk");
  search.delete("count");
  for (const [key, value] of Object.entries(extra)) search.set(key, value);
  return `/register?${search.toString()}`;
}

/**
 * Confirm several rows at once — the register-list equivalent of confirmRecord.
 * Every row still gets its own audit event; a bulk action is not a reason to
 * collapse the trail into one opaque entry.
 */
export async function bulkConfirmRecords(formData: FormData): Promise<void> {
  const user = await requireWriter();
  const qs = String(formData.get("qs") ?? "");
  const ids = formData.getAll("id").map(String).filter(Boolean);
  const allowed = await allowedRecordIds(user, ids);

  if (allowed.length === 0) redirect(returnTo(qs, { bulk: "none" }));

  const context = contextFor(user);
  const now = new Date();

  await prisma.$transaction(async (tx) => {
    for (const id of allowed) {
      const before = await tx.accessRecord.findUniqueOrThrow({ where: { id } });
      const updated = await tx.accessRecord.update({ where: { id }, data: { lastConfirmed: now } });
      await recordDiff({
        db: tx,
        entityType: "AccessRecord",
        entityId: id,
        context,
        before: before as unknown as Record<string, unknown>,
        after: updated as unknown as Record<string, unknown>,
        fields: ["lastConfirmed"],
      });
    }
  });

  await refreshFlagsForRecords(allowed);
  revalidatePath("/register");
  redirect(returnTo(qs, { bulk: "confirmed", count: String(allowed.length) }));
}

/**
 * Remove several rows at once. Soft delete only, same as markRecordRemoved —
 * accountStatus becomes REMOVED, nothing is destroyed.
 */
export async function bulkRemoveRecords(formData: FormData): Promise<void> {
  const user = await requireWriter();
  const qs = String(formData.get("qs") ?? "");
  const ids = formData.getAll("id").map(String).filter(Boolean);
  const allowed = await allowedRecordIds(user, ids);

  if (allowed.length === 0) redirect(returnTo(qs, { bulk: "none" }));

  const context = contextFor(user);
  const now = new Date();

  await prisma.$transaction(async (tx) => {
    for (const id of allowed) {
      const before = await tx.accessRecord.findUniqueOrThrow({ where: { id } });
      const updated = await tx.accessRecord.update({
        where: { id },
        data: { accountStatus: "REMOVED", lastConfirmed: now },
      });
      await recordDiff({
        db: tx,
        entityType: "AccessRecord",
        entityId: id,
        context,
        before: before as unknown as Record<string, unknown>,
        after: updated as unknown as Record<string, unknown>,
        fields: ["accountStatus"],
      });
    }
  });

  await refreshFlagsForRecords(allowed);
  revalidatePath("/register");
  redirect(returnTo(qs, { bulk: "removed", count: String(allowed.length) }));
}

export async function refreshFlags(): Promise<void> {
  await requireWriter();
  const { refreshAllFlags } = await import("@/lib/flags");
  await refreshAllFlags();
  revalidatePath("/register");
  revalidatePath("/");
  // Redirect so the recalculated counts are rendered fresh; without it the
  // dashboard re-renders from the pre-recalculation tree and looks unchanged.
  redirect("/?flags=recalculated");
}
