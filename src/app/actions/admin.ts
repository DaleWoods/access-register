"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import type { AppRole } from "@prisma/client";
import { prisma } from "@/lib/db";
import { requireAdmin } from "@/lib/auth/guards";
import { hashPassword } from "@/lib/auth/session";
import { actorFrom, newCorrelationId, recordCreate, recordDiff, recordEvent } from "@/lib/audit";
import { isOutOfDate } from "@/lib/edits";
import { getSettings, saveSettings, SETTINGS_FIELDS } from "@/lib/settings";
import { refreshAllFlags } from "@/lib/flags";
import { runDailyDigest } from "@/lib/notifications/digest";
import { emailConfigured } from "@/lib/notifications/email";
import { captureSnapshot } from "@/lib/snapshots";
import { forgetOldNames } from "@/lib/staff/check";

/** Admin-only user and settings management. Changes are audited like any other. */

const MIN_PASSWORD_LENGTH = 12;

export async function createAppUser(formData: FormData): Promise<void> {
  const admin = await requireAdmin();
  const context = { actor: actorFrom(admin), source: "MANUAL" as const, correlationId: newCorrelationId() };

  const email = String(formData.get("email") ?? "").trim().toLowerCase();
  const fullName = String(formData.get("fullName") ?? "").trim();
  const role = String(formData.get("role") ?? "AUDITOR") as AppRole;
  const password = String(formData.get("password") ?? "");

  if (!email || !fullName) throw new Error("Name and email are required");
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`Passwords must be at least ${MIN_PASSWORD_LENGTH} characters`);
  }

  const user = await prisma.appUser.create({
    data: { email, fullName, role, passwordHash: await hashPassword(password) },
  });

  await recordCreate({
    entityType: "AppUser",
    entityId: user.id,
    context,
    summary: `app user created: ${fullName} <${email}> as ${role}`,
  });
  revalidatePath("/admin");
  redirect("/admin");
}

export async function setUserRole(formData: FormData): Promise<void> {
  const admin = await requireAdmin();
  const context = { actor: actorFrom(admin), source: "MANUAL" as const, correlationId: newCorrelationId() };

  const userId = String(formData.get("userId") ?? "");
  const role = String(formData.get("role") ?? "") as AppRole;

  const before = await prisma.appUser.findUniqueOrThrow({ where: { id: userId } });

  // Never let the last admin demote themselves out of the system.
  if (before.role === "ADMIN" && role !== "ADMIN") {
    const admins = await prisma.appUser.count({ where: { role: "ADMIN", isActive: true } });
    if (admins <= 1) throw new Error("There must be at least one active admin");
  }

  const after = await prisma.appUser.update({ where: { id: userId }, data: { role } });
  await recordDiff({
    entityType: "AppUser",
    entityId: userId,
    context,
    before: before as unknown as Record<string, unknown>,
    after: after as unknown as Record<string, unknown>,
    fields: ["role"],
  });
  revalidatePath("/admin");
  redirect("/admin");
}

export async function setUserActive(formData: FormData): Promise<void> {
  const admin = await requireAdmin();
  const context = { actor: actorFrom(admin), source: "MANUAL" as const, correlationId: newCorrelationId() };

  const userId = String(formData.get("userId") ?? "");
  // What the button said, not the opposite of what is saved: a double click undid itself.
  const isActive = formData.get("on") === "1";
  const before = await prisma.appUser.findUniqueOrThrow({ where: { id: userId } });

  if (!isActive && before.isActive && before.role === "ADMIN") {
    const admins = await prisma.appUser.count({ where: { role: "ADMIN", isActive: true } });
    if (admins <= 1) throw new Error("There must be at least one active admin");
  }

  const after = await prisma.appUser.update({
    where: { id: userId },
    data: { isActive },
  });
  await recordDiff({
    entityType: "AppUser",
    entityId: userId,
    context,
    before: before as unknown as Record<string, unknown>,
    after: after as unknown as Record<string, unknown>,
    fields: ["isActive"],
  });
  revalidatePath("/admin");
  redirect("/admin");
}

export async function resetUserPassword(formData: FormData): Promise<void> {
  const admin = await requireAdmin();
  const context = { actor: actorFrom(admin), source: "MANUAL" as const, correlationId: newCorrelationId() };

  const userId = String(formData.get("userId") ?? "");
  const password = String(formData.get("password") ?? "");
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`Passwords must be at least ${MIN_PASSWORD_LENGTH} characters`);
  }

  await prisma.appUser.update({
    where: { id: userId },
    // A reset also clears any lockout: a locked account with a freshly reset
    // password would otherwise still refuse the new password until the
    // lockout timer ran out on its own.
    data: { passwordHash: await hashPassword(password), failedLoginAttempts: 0, lockedUntil: null },
  });

  // The event records that a reset happened; the value itself is never logged.
  await recordEvent({
    entityType: "AppUser",
    entityId: userId,
    context,
    field: "passwordHash",
    newValue: "password reset by an administrator",
  });
  revalidatePath("/admin");
  redirect("/admin");
}

/** Clears a lockout without touching the password, for a legitimate user who mistyped it too many times. */
export async function unlockAccount(formData: FormData): Promise<void> {
  const admin = await requireAdmin();
  const context = { actor: actorFrom(admin), source: "MANUAL" as const, correlationId: newCorrelationId() };
  const userId = String(formData.get("userId") ?? "");

  await prisma.appUser.update({
    where: { id: userId },
    data: { failedLoginAttempts: 0, lockedUntil: null },
  });

  await recordEvent({
    entityType: "AppUser",
    entityId: userId,
    context,
    field: "lockedUntil",
    newValue: "lockout cleared by an administrator",
  });
  revalidatePath("/admin");
  redirect("/admin");
}

export async function saveAppSettings(formData: FormData): Promise<void> {
  await requireAdmin();

  const settings = {
    dormantMonths: Math.max(1, Number.parseInt(String(formData.get("dormantMonths") ?? "12"), 10) || 12),
    expiryWindowDays: Math.max(
      1,
      Number.parseInt(String(formData.get("expiryWindowDays") ?? "30"), 10) || 30,
    ),
    fuzzyMatchThreshold: Math.min(
      1,
      Math.max(0.5, Number.parseFloat(String(formData.get("fuzzyMatchThreshold") ?? "0.86")) || 0.86),
    ),
    vendorOwnerAggregateAccess: String(formData.get("vendorOwnerAggregateAccess")) === "1",
    reviewDueSoonDays: Math.max(
      1,
      Number.parseInt(String(formData.get("reviewDueSoonDays") ?? "7"), 10) || 7,
    ),
  };
  if (isOutOfDate(formData.get("seen"), await getSettings(), settings, SETTINGS_FIELDS)) {
    redirect("/admin?problem=changed");
  }
  await saveSettings(settings);

  // Thresholds changed, so every derived flag needs recomputing.
  await refreshAllFlags();

  revalidatePath("/admin");
  revalidatePath("/");
  revalidatePath("/register");
  redirect("/admin?saved=1");
}

/**
 * Runs exactly what the daily GitHub Actions trigger runs — clear out old staff
 * list names, record a snapshot, then send the digest — so an admin can check
 * it works without waiting for the schedule or wiring up the cron caller first.
 *
 * Deliberately not gated on email being configured: the snapshot half is what
 * builds trend history, it can never be backfilled, and it is useful on its
 * own. The digest half simply reports that it could not send.
 */
export async function runDailyJobNow(): Promise<void> {
  await requireAdmin();

  await forgetOldNames();
  await captureSnapshot();

  if (!emailConfigured()) {
    revalidatePath("/admin");
    revalidatePath("/");
    redirect("/admin?snapshotOnly=1");
  }

  const summary = await runDailyDigest();
  revalidatePath("/admin");
  revalidatePath("/");
  redirect(
    `/admin?digestSent=1&emails=${summary.emailsSent}&errors=${summary.emailErrors}` +
      `&records=${summary.recordAlertsSent}&cycles=${summary.cycleAlertsSent}`,
  );
}
