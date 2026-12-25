import type { AccountStatus, LeaverActionType, LeaverCase } from "@prisma/client";
import { prisma, type Tx } from "@/lib/db";
import {
  actorFrom,
  newCorrelationId,
  recordChanges,
  recordCreate,
  recordEvent,
  type AuditContext,
} from "@/lib/audit";
import { ANSWER_FIELDS, isOutOfDate, shownAnswer } from "@/lib/edits";
import { refreshFlagsForRecords } from "@/lib/flags";
import { followAnswer } from "@/lib/removal";

/**
 * The leaver workflow.
 *
 * Opening a case snapshots every account the person holds across every vendor
 * into a checklist. Working the checklist records an action and evidence
 * against each one, and the closed case is the audit proof that the leaver was
 * dealt with completely.
 */

type Actor = { id: string; fullName: string; email: string };

function contextFor(user: Actor, correlationId?: string): AuditContext {
  return {
    actor: actorFrom(user),
    source: "LEAVER_PROCESS",
    correlationId: correlationId ?? newCorrelationId(),
  };
}

/**
 * Accounts that were removed before are on the checklist too, so that the report is
 * the complete picture, but there is nothing to do about them.
 */
const newLine = (caseId: string, account: { id: string; accountStatus: AccountStatus }) => ({
  caseId,
  accessRecordId: account.id,
  action: (account.accountStatus === "REMOVED" ? "NOT_APPLICABLE" : "PENDING") as LeaverActionType,
});

/**
 * Put any account that has become theirs since on an open case. The checklist is made
 * when the case is opened, and an import or a merge can give them more after that.
 */
export async function addMissingAccounts(
  tx: Tx,
  { id, personId }: Pick<LeaverCase, "id" | "personId">,
  context: AuditContext,
): Promise<void> {
  const missing = await tx.accessRecord.findMany({
    where: { personId, leaverActions: { none: { case: { personId, status: "OPEN" } } } },
    select: { id: true, accountStatus: true },
  });
  if (!missing.length) return;
  await tx.leaverAction.createMany({ data: missing.map((account) => newLine(id, account)) });
  await recordEvent({
    db: tx,
    entityType: "LeaverCase",
    entityId: id,
    context,
    newValue: `${missing.length} account(s) added to the checklist, linked to them since it was opened`,
  });
}

export async function openLeaverCase(args: {
  personId: string;
  user: Actor;
  notes?: string;
  markAsLeft?: boolean;
  leaveDate?: Date | null;
}) {
  const { personId, user } = args;
  const markAsLeft = args.markAsLeft ?? true;
  const context = contextFor(user);

  const person = await prisma.person.findUnique({ where: { id: personId } });
  if (!person) throw new Error("Person not found");

  const existingOpen = await prisma.leaverCase.findFirst({
    where: { personId, status: "OPEN" },
  });
  if (existingOpen) return existingOpen;

  // Every account, every vendor.
  const records = await prisma.accessRecord.findMany({
    where: { personId },
    select: { id: true, accountStatus: true },
  });

  const leaverCase = await prisma.$transaction(async (tx) => {
    const created = await tx.leaverCase.create({
      data: {
        personId,
        openedById: user.id,
        notes: args.notes ?? "",
      },
    });

    if (records.length) {
      await tx.leaverAction.createMany({ data: records.map((r) => newLine(created.id, r)) });
    }

    if (markAsLeft && person.employeeStatus !== "LEFT") {
      await tx.person.update({
        where: { id: personId },
        data: {
          employeeStatus: "LEFT",
          leaveDate: args.leaveDate ?? person.leaveDate ?? new Date(),
        },
      });
      await recordChanges({
        db: tx,
        entityType: "Person",
        entityId: personId,
        context,
        changes: [
          {
            field: "employeeStatus",
            oldValue: person.employeeStatus,
            newValue: "LEFT",
          },
        ],
      });
    }

    await recordCreate({
      db: tx,
      entityType: "LeaverCase",
      entityId: created.id,
      context,
      summary: `leaver case opened for ${person.fullName} covering ${records.length} account(s)`,
    });

    return created;
  });

  await refreshFlagsForRecords(records.map((r) => r.id));
  return leaverCase;
}

/**
 * Save one answer on the checklist. False if it came from a page that was out of date:
 * somebody else has answered since, or closed the case, and nothing is saved.
 */
export async function recordLeaverAction(args: {
  actionId: string;
  action: LeaverActionType;
  evidenceNote: string;
  /** What the page showed. Only left out by something that is not a page. */
  seen?: FormDataEntryValue | null;
  user: Actor;
}): Promise<boolean> {
  const { actionId, action, evidenceNote, seen, user } = args;
  const context = contextFor(user);

  const line = await prisma.leaverAction.findUnique({ where: { id: actionId } });
  if (!line) throw new Error("Leaver action not found");
  const [id, caseId] = [line.accessRecordId, line.caseId];
  const now = new Date();

  const saved = await prisma.$transaction(async (tx) => {
    // Written to first, unchanged, so that nothing about them can change meanwhile.
    const account = await tx.accessRecord.update({ where: { id }, data: { id } });
    const { status } = await tx.leaverCase.update({ where: { id: caseId }, data: { id: caseId } });
    const before = await tx.leaverAction.findUniqueOrThrow({ where: { id: actionId } });
    if (status === "CLOSED") return false;
    if (seen !== undefined) {
      const shown = shownAnswer(before.action, before.evidenceNote, account);
      const after = { answer: action, note: evidenceNote, ...(action === "REMOVED" ? { removed: true } : {}) };
      if (isOutOfDate(seen, shown, after, ANSWER_FIELDS)) return false;
    }

    await tx.leaverAction.update({
      where: { id: actionId },
      data: {
        action,
        evidenceNote,
        actionedById: user.id,
        actionedAt: action === "PENDING" ? null : now,
      },
    });

    // Marking the checklist item Removed is what actually removes the access.
    await followAnswer(
      tx,
      account,
      { removedBefore: before.action === "REMOVED", removedNow: action === "REMOVED" },
      context,
    );
    if (action === "REMOVED" || action === "RETAINED") {
      await tx.accessRecord.update({ where: { id }, data: { lastConfirmed: now } });
    }

    await recordEvent({
      db: tx,
      entityType: "AccessRecord",
      entityId: id,
      context,
      field: "leaver_action",
      newValue: `${action}${evidenceNote ? ` — evidence: ${evidenceNote}` : ""}`,
    });
    return true;
  });

  if (saved) await refreshFlagsForRecords([id]);
  return saved;
}

/** Close a case. False if an account of theirs still has no answer, and it stays open. */
export async function closeLeaverCase({ caseId, user }: { caseId: string; user: Actor }): Promise<boolean> {
  const context = contextFor(user);
  return prisma.$transaction(async (tx) => {
    const leaverCase = await tx.leaverCase.update({ where: { id: caseId }, data: { id: caseId } });
    if (leaverCase.status === "CLOSED") return true;

    // What is closed is the proof that every account was dealt with.
    await addMissingAccounts(tx, leaverCase, context);
    if (await tx.leaverAction.count({ where: { caseId, action: "PENDING" } })) return false;

    await tx.leaverCase.update({ where: { id: caseId }, data: { status: "CLOSED", closedAt: new Date() } });
    await recordEvent({
      db: tx,
      entityType: "LeaverCase",
      entityId: caseId,
      context,
      newValue: "leaver case closed — all accounts actioned",
    });
    return true;
  });
}

export type LeaverReportLine = {
  vendorName: string;
  instanceName: string | null;
  rawUsername: string;
  rawEmail: string;
  role: string;
  permissionLevel: string;
  accountStatus: string;
  action: LeaverActionType;
  evidenceNote: string;
  evidenceFiles: string[];
  actionedBy: string | null;
  actionedAt: Date | null;
};

export type LeaverReport = {
  caseId: string;
  status: string;
  openedAt: Date;
  closedAt: Date | null;
  openedBy: string | null;
  notes: string;
  person: {
    id: string;
    fullName: string;
    primaryEmail: string | null;
    department: string | null;
    lineManager: string | null;
    leaveDate: Date | null;
  };
  lines: LeaverReportLine[];
  outstanding: number;
};

/** The single audit artefact produced by the leaver process. */
export async function buildLeaverReport(caseId: string): Promise<LeaverReport> {
  const leaverCase = await prisma.leaverCase.findUnique({
    where: { id: caseId },
    include: {
      person: true,
      openedBy: true,
      actions: {
        include: {
          accessRecord: { include: { vendor: true, instance: true } },
          actionedBy: true,
          evidence: true,
        },
        orderBy: { accessRecord: { vendor: { name: "asc" } } },
      },
    },
  });
  if (!leaverCase) throw new Error("Leaver case not found");

  return {
    caseId: leaverCase.id,
    status: leaverCase.status,
    openedAt: leaverCase.openedAt,
    closedAt: leaverCase.closedAt,
    openedBy: leaverCase.openedBy?.fullName ?? null,
    notes: leaverCase.notes,
    person: {
      id: leaverCase.person.id,
      fullName: leaverCase.person.fullName,
      primaryEmail: leaverCase.person.primaryEmail,
      department: leaverCase.person.department,
      lineManager: leaverCase.person.lineManager,
      leaveDate: leaverCase.person.leaveDate,
    },
    lines: leaverCase.actions.map((action) => ({
      vendorName: action.accessRecord.vendor.name,
      instanceName: action.accessRecord.instance?.name ?? null,
      rawUsername: action.accessRecord.rawUsername,
      rawEmail: action.accessRecord.rawEmail,
      role: action.accessRecord.role,
      permissionLevel: action.accessRecord.permissionLevel,
      accountStatus: action.accessRecord.accountStatus,
      action: action.action,
      evidenceNote: action.evidenceNote,
      evidenceFiles: action.evidence.map((e) => e.filename),
      actionedBy: action.actionedBy?.fullName ?? null,
      actionedAt: action.actionedAt,
    })),
    outstanding: leaverCase.actions.filter((a) => a.action === "PENDING").length,
  };
}
