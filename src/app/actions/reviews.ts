"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import type { ReviewCycleType, ReviewOutcome } from "@prisma/client";
import { partsOf, prisma } from "@/lib/db";
import { requireAdmin, requireWriter, toActor } from "@/lib/auth/guards";
import { canEditVendor } from "@/lib/auth/policy";
import {
  actorFrom,
  newCorrelationId,
  recordCreate,
  recordEvent,
  type AuditContext,
} from "@/lib/audit";
import { isOutOfDate } from "@/lib/edits";
import { flagNewLeavers, refreshFlagsForRecords } from "@/lib/flags";
import { REVIEW_LISTS } from "@/lib/list-queries";
import { followAnswer } from "@/lib/removal";
import { REVIEW_FIELDS, challengesFor, shownInReview } from "@/lib/review-challenges";
import { pathAfter } from "@/lib/section-pages";

/**
 * Review cycles. An admin opens a cycle; every live account becomes a
 * ReviewItem assigned to the vendor's owner, who records keep / downgrade /
 * remove with notes. Closing the cycle produces the exportable audit record.
 */

function contextFor(user: { id: string; fullName: string; email: string }): AuditContext {
  return { actor: actorFrom(user), source: "REVIEW", correlationId: newCorrelationId() };
}

export async function openReviewCycle(formData: FormData): Promise<void> {
  const admin = await requireAdmin();
  const context = contextFor(admin);

  const name = String(formData.get("name") ?? "").trim();
  const type = (String(formData.get("type") ?? "QUARTERLY") || "QUARTERLY") as ReviewCycleType;
  const dueRaw = String(formData.get("dueAt") ?? "");
  if (!name) throw new Error("Give the cycle a name, for example \"Q1 2026\"");
  if (!dueRaw) throw new Error("Set a due date");

  // What each account is asked about is kept with the review, so it has to be right now.
  await flagNewLeavers();
  const cycle = await prisma.$transaction(async (tx) => {
    const created = await tx.reviewCycle.create({
      data: {
        name,
        type,
        dueAt: new Date(`${dueRaw}T23:59:59.000Z`),
        openedById: admin.id,
      },
    });

    // Everything still live is in scope. Removed accounts need no review.
    const live = await tx.accessRecord.findMany({
      where: { accountStatus: { not: "REMOVED" }, vendor: { isArchived: false } },
      select: { id: true },
    });
    const include = { vendor: { select: { ownerUserId: true } } };
    for await (const part of partsOf(live, (where) => tx.accessRecord.findMany({ where, include }))) {
      await tx.reviewItem.createMany({
        data: part.map((record) => ({
          cycleId: created.id,
          accessRecordId: record.id,
          // Assigned to the vendor's accountable owner.
          reviewerUserId: record.vendor.ownerUserId,
          challenges: challengesFor(record),
        })),
      });
    }

    await recordCreate({
      db: tx,
      entityType: "ReviewCycle",
      entityId: created.id,
      context,
      summary: `review cycle "${name}" opened covering ${live.length} account(s)`,
    });
    return created;
  });

  revalidatePath("/reviews");
  redirect(`/reviews/${cycle.id}`);
}

export async function recordReviewOutcome(formData: FormData): Promise<void> {
  const user = await requireWriter();
  const context = contextFor(user);

  const itemId = String(formData.get("itemId") ?? "");
  const outcome = String(formData.get("outcome") ?? "") as ReviewOutcome;
  const notes = String(formData.get("notes") ?? "").trim();

  const { accessRecord, cycle } = await prisma.reviewItem.findUniqueOrThrow({
    where: { id: itemId },
    include: { accessRecord: { select: { id: true, vendorId: true } }, cycle: true },
  });
  if (!canEditVendor(toActor(user), accessRecord.vendorId)) {
    throw new Error("You do not have edit access to this vendor");
  }

  const { id } = accessRecord;
  const now = new Date();
  const back = (lists: readonly string[], problem?: { code: string; row: string }) =>
    pathAfter(`/reviews/${cycle.id}`, lists, formData, problem, ["vendor"]);

  const { problem, before } = await prisma.$transaction(async (tx) => {
    // Written to first, unchanged, so that nothing about it can change meanwhile. The same
    // goes for the review: it cannot be closed now without counting this answer.
    const account = await tx.accessRecord.update({ where: { id }, data: { id }, include: { person: true } });
    const review = await tx.reviewCycle.update({ where: { id: cycle.id }, data: { id: cycle.id } });
    const before = await tx.reviewItem.findUniqueOrThrow({ where: { id: itemId } });
    // The page can be from before it was closed, somebody else answered, or the account changed.
    if (review.status === "CLOSED") return { problem: "closed", before };
    const shown = shownInReview({ ...before, accessRecord: account }, review);
    const after = { answer: outcome, note: notes, ...(outcome === "REMOVE" ? { removed: true } : {}) };
    if (isOutOfDate(formData.get("seen"), shown, after, REVIEW_FIELDS)) return { problem: "changed", before };

    await tx.reviewItem.update({
      where: { id: itemId },
      data: {
        outcome,
        notes,
        reviewerUserId: user.id,
        reviewedAt: now,
        challenges: shown.challenges,
        asReviewed: shown.details,
      },
    });

    // A review is a human confirming the row, whatever the outcome.
    await tx.accessRecord.update({
      where: { id },
      data: { lastReviewedAt: now, lastConfirmed: now },
    });

    await followAnswer(
      tx,
      account,
      { removedBefore: before.outcome === "REMOVE", removedNow: outcome === "REMOVE" },
      context,
    );

    await recordEvent({
      db: tx,
      entityType: "AccessRecord",
      entityId: id,
      context,
      field: "review_outcome",
      newValue: `${cycle.name}: ${outcome}${notes ? ` — ${notes}` : ""}`,
    });
    return { before };
  });
  if (problem) redirect(back(REVIEW_LISTS, { code: problem, row: itemId }));

  await refreshFlagsForRecords([id]);
  revalidatePath(`/reviews/${cycle.id}`);
  // The latest answer comes first, so a changed one has moved to the first page.
  redirect(back(before.outcome ? ["todo"] : REVIEW_LISTS));
}

export async function closeReviewCycle(formData: FormData): Promise<void> {
  const admin = await requireAdmin();
  const context = contextFor(admin);
  const cycleId = String(formData.get("cycleId") ?? "");

  await prisma.$transaction(async (tx) => {
    const { count } = await tx.reviewCycle.updateMany({
      where: { id: cycleId, status: "OPEN" },
      data: { status: "CLOSED", closedAt: new Date() },
    });
    if (!count) return;

    const outstanding = await tx.reviewItem.count({ where: { cycleId, outcome: null } });
    if (outstanding > 0 && formData.get("force") !== "1") {
      throw new Error(`${outstanding} account(s) have not been reviewed yet`);
    }
    await recordEvent({
      db: tx,
      entityType: "ReviewCycle",
      entityId: cycleId,
      context,
      newValue:
        outstanding > 0
          ? `cycle closed with ${outstanding} account(s) unreviewed`
          : "cycle closed with every account reviewed",
    });
  });

  revalidatePath(`/reviews/${cycleId}`);
  revalidatePath("/reviews");
  redirect(`/reviews/${cycleId}`);
}
