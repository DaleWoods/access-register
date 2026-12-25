import type { AccessRecord, AccountStatus, ChangeSource } from "@prisma/client";
import { recordChanges, type AuditContext } from "@/lib/audit";
import type { Tx } from "@/lib/db";

type Account = Pick<AccessRecord, "id" | "accountStatus">;

/** Where somebody can answer that an account is to be removed, or has been. */
const ANSWERED: ChangeSource[] = ["REVIEW", "LEAVER_PROCESS"];

/**
 * Keep an account's status in step with an answer given about it elsewhere.
 *
 * Saying Remove in a review, or Removed on a leaver's checklist, marks the account
 * Removed there and then. Changing that answer puts the account back as it was, or
 * the two would go on contradicting each other. `answer` has been saved already.
 */
export async function followAnswer(
  tx: Tx,
  account: Account,
  answer: { removedBefore: boolean; removedNow: boolean },
  context: AuditContext,
): Promise<void> {
  let next: AccountStatus = account.accountStatus;
  if (answer.removedNow) next = "REMOVED";
  else if (answer.removedBefore) next = await withoutThatAnswer(tx, account);
  if (next === account.accountStatus) return;

  await tx.accessRecord.update({
    where: { id: account.id },
    data: { accountStatus: next, ...(next === "REMOVED" ? {} : { stillListedAt: null }) },
  });
  await recordChanges({
    db: tx,
    entityType: "AccessRecord",
    entityId: account.id,
    context,
    changes: [{ field: "accountStatus", oldValue: account.accountStatus, newValue: next }],
  });
}

/**
 * What an account goes back to once an answer no longer says that it is gone. It
 * stays Removed if something other than an answer removed it, or if another answer
 * still says so, such as a leaver case with evidence beside a review.
 */
async function withoutThatAnswer(tx: Tx, { id, accountStatus }: Account): Promise<AccountStatus> {
  if (accountStatus !== "REMOVED") return accountStatus;
  const changes = await tx.auditEvent.findMany({
    where: { entityType: "AccessRecord", entityId: id, field: "accountStatus" },
    orderBy: [{ changedAt: "desc" }, { id: "desc" }],
  });
  const [removal] = changes;
  if (!removal?.oldValue || !ANSWERED.includes(removal.changeSource)) return accountStatus;

  // Anything said before the account was last put back has been overruled since.
  const putBack = changes.find((change) => change.oldValue === "REMOVED");
  const since = putBack && { gt: putBack.changedAt };
  const [inReviews, onChecklists] = await Promise.all([
    tx.reviewItem.count({ where: { accessRecordId: id, outcome: "REMOVE", reviewedAt: since } }),
    tx.leaverAction.count({ where: { accessRecordId: id, action: "REMOVED", actionedAt: since } }),
  ]);
  return inReviews + onChecklists > 0 ? accountStatus : (removal.oldValue as AccountStatus);
}
