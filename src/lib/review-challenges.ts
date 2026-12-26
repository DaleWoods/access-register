import type { AccessRecord, ReviewCycle, ReviewItem } from "@prisma/client";
import { ANSWER_FIELDS, shownAnswer } from "@/lib/edits";

type Reviewed = Pick<
  AccessRecord,
  "flags" | "justification" | "role" | "permissionLevel" | "lastReviewedAt" | "lastConfirmed"
>;
type Account = AccessRecord & { person: { fullName: string } | null };

/** What a reviewer is shown about an account, and so what they are answering about. */
export function detailsOf(account: Account) {
  const { person, role, permissionLevel, accountStatus, justification, lastLogin, lastLoginState } = account;
  return {
    person: person?.fullName ?? "",
    role,
    permissionLevel,
    accountStatus,
    justification,
    lastLogin: lastLogin?.toISOString() ?? null,
    lastLoginState,
  };
}
export type ReviewedDetails = ReturnType<typeof detailsOf>;

/** The same with the answer so far, for `fingerprint`: nobody has agreed to what changed after they looked. */
export const REVIEW_FIELDS = [...ANSWER_FIELDS, "details", "challenges"];
export function shownInReview(
  item: Pick<ReviewItem, "outcome" | "notes" | "challenges"> & { accessRecord: Account },
  cycle: Pick<ReviewCycle, "status">,
) {
  return {
    ...shownAnswer(item.outcome, item.notes, item.accessRecord),
    details: detailsOf(item.accessRecord),
    challenges: challengesOn(item, cycle),
  };
}

/**
 * What to put in front of a reviewer. Until they answer, that is how things stand now:
 * a staff list loaded since the review was opened can have found somebody it was asking
 * about, or have found that somebody has left. What they were asked is kept with their
 * answer, and nothing about a review changes once it is closed.
 */
export function challengesOn(
  item: Pick<ReviewItem, "outcome" | "challenges"> & { accessRecord: Reviewed },
  cycle: Pick<ReviewCycle, "status">,
): string[] {
  return cycle.status === "OPEN" && !item.outcome ? challengesFor(item.accessRecord) : item.challenges;
}

/**
 * Challenge prompts surfaced to a reviewer against a specific account.
 *
 * The point of a review is not to click "keep" 200 times. These prompts put
 * the awkward question in front of the reviewer at the moment they decide.
 */
export function challengesFor(record: Reviewed): string[] {
  const challenges: string[] = [];

  if (record.flags.includes("dormant")) {
    challenges.push("Dormant — no recorded login inside the dormancy window. Is this still needed?");
  }
  if (record.flags.includes("unverifiable")) {
    challenges.push(
      "Dormancy cannot be checked: this vendor does not expose last login. Confirm the need directly with the account holder.",
    );
  }
  if (!record.justification.trim()) {
    challenges.push("No justification recorded. Why does this person have this access?");
  }
  if (
    record.permissionLevel.trim() &&
    record.role.trim() &&
    record.permissionLevel.trim().toLowerCase() !== record.role.trim().toLowerCase()
  ) {
    challenges.push(
      `Permission level ("${record.permissionLevel}") differs from the named role ("${record.role}"). Is the extra permission warranted?`,
    );
  }
  if (!record.lastReviewedAt && !record.lastConfirmed) {
    challenges.push("This account has never been reviewed or confirmed by a human.");
  }
  if (record.flags.includes("leaver_with_access")) {
    challenges.push("The linked person has left. This should almost certainly be removed.");
  }
  if (record.flags.includes("not_on_staff_list")) {
    challenges.push("The latest staff list does not have the linked person as working here. Have they left?");
  }
  return challenges;
}
