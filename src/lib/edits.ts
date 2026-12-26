import { createHash } from "node:crypto";
import type { AccessRecord } from "@prisma/client";

/** What can be changed on a page of its own, which is also what its history records. */
export const ACCOUNT_FIELDS = [
  "rawUsername",
  "rawEmail",
  "role",
  "permissionLevel",
  "accountStatus",
  "accountCreated",
  "accountExpiry",
  "passwordExpiry",
  "lastLogin",
  "accountCreatedState",
  "accountExpiryState",
  "passwordExpiryState",
  "lastLoginState",
  "justification",
  "instanceId",
];

export const PERSON_FIELDS = [
  "fullName",
  "primaryEmail",
  "alternateEmails",
  "personType",
  "employeeStatus",
  "department",
  "lineManager",
  "hrReference",
  "startDate",
  "leaveDate",
  "notes",
];

/** What the page that starts a leaver case is filled in from, and then writes. */
export const LEAVER_FIELDS = ["employeeStatus", "leaveDate"];

export const VENDOR_FIELDS = [
  "name",
  "category",
  "description",
  "ownerUserId",
  "captureMethod",
  "exposesLastLogin",
  "exposesPasswordExpiry",
  "exposesAccountExpiry",
  "exposesAccountCreated",
  "reviewFrequencyMonths",
  "notes",
];

/** What a review or a leaver's checklist shows about an account, whoever answered last. */
export const ANSWER_FIELDS = ["answer", "note", "removed"];
export function shownAnswer(answer: string | null, note: string, account: Pick<AccessRecord, "accountStatus">) {
  return { answer, note, removed: account.accountStatus === "REMOVED" };
}

/**
 * How something looked when a page showed it, sent back with the form on that page.
 *
 * Saving a form writes every box on it. An account marked Removed used to come
 * back as Active because somebody had its page open from before, typed a
 * justification and saved. A form drawn from something that has changed since is
 * refused instead.
 *
 * It is the form's React key as well. A button beside the form, such as Mark
 * removed, brings a new fingerprint without a new page, and without a new key the
 * boxes would keep what they said before beside it.
 */
export function fingerprint(row: object, fields: string[]): string {
  const shown = fields.map((field) => (row as Record<string, unknown>)[field] ?? null);
  return createHash("sha256").update(JSON.stringify(shown)).digest("hex");
}

/** Whether a form is one of those. Pressing Save twice is not: it changes nothing the second time. */
export function isOutOfDate(
  seen: FormDataEntryValue | null,
  before: object,
  after: object,
  fields: string[],
): boolean {
  const now = fingerprint(before, fields);
  return seen !== now && fingerprint({ ...before, ...after }, fields) !== now;
}
