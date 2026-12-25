import type { AccountStatus } from "@prisma/client";

/**
 * Reading a vendor's status column.
 *
 * This used to look for fragments anywhere in the word, which read "Unlocked"
 * as locked and "Normal" as no, and called everything it did not recognise
 * Active — including "Deactivated" and "Revoked". In a register whose job is to
 * say who still has access, both directions matter.
 *
 * So: whole words only, a deliberately short list, and no default. A word that
 * is not listed is put in front of the person importing, once, and their answer
 * is saved with the vendor's column mapping.
 *
 * Pure, because the mapping screen uses it in the browser.
 */

/** Normalised status word → what the register records. Saved per mapping. */
export type StatusMap = Record<string, AccountStatus>;

/** Fold the differences that carry no meaning: case, separators, brackets, CamelCase. */
export function statusKey(value: string): string {
  const words = value
    .replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2")
    .toLowerCase()
    .replace(/[_\-./]+/g, " ")
    .replace(/[^\p{L}\p{N} ]+/gu, "")
    .replace(/\s+/g, " ")
    .trim();
  // A tick and a cross are nothing but symbols. Stripped, they were one word.
  return words || value.trim();
}

/**
 * Words that settle it on their own. Deliberately not here:
 *
 *  - deleted, removed, terminated, deprovisioned. Recording an account as
 *    Removed takes it off the leavers list, so a person always makes that call.
 *  - pending, invited, closed, archived, expired, unknown. Vendors use them for
 *    different things, and "Password expired" is still a live account.
 */
const WORDS: Record<Exclude<AccountStatus, "REMOVED">, string[]> = {
  ACTIVE: [
    "active", "activated", "enabled", "live", "open", "ok", "normal", "current", "unlocked",
    "unblocked", "unsuspended", "not locked", "not blocked", "not suspended", "not disabled",
  ],
  DISABLED: [
    "disabled", "inactive", "deactivated", "suspended", "blocked", "locked", "locked out",
    "revoked", "frozen", "paused", "on hold", "not active", "not enabled",
  ],
};

const KNOWN = new Map<string, AccountStatus>(
  (Object.entries(WORDS) as [AccountStatus, string[]][]).flatMap(([status, words]) =>
    words.map((word) => [word, status] as const),
  ),
);

const YES = new Set(["true", "yes", "y", "1", "on"]);
const NO = new Set(["false", "no", "n", "0", "off"]);

/** Columns where "yes" is good news, and ones where it is not. */
const YES_MEANS_ACTIVE = /\b(active|activated|enabled|live)\b/;
const YES_MEANS_DISABLED =
  /\b(disabled?|inactive|block(ed)?|suspend(ed)?|lock(ed)?|deactivated|revoked|frozen)\b/;
const YES_MEANS_GONE = /\b(deleted?|removed?|terminated|deprovisioned|archived)\b/;

/**
 * What a status value plainly means, or null if a person has to say.
 *
 * The column header matters for yes/no values: "True" under Enabled and "True"
 * under Blocked are opposites, both are common, and under a bare "Status" it
 * could be either. An empty cell settles nothing either: it can mean active, or
 * that a lookup failed, or that the line is not an account at all.
 */
export function suggestStatus(value: string, header: string): AccountStatus | null {
  const word = statusKey(value);
  const known = KNOWN.get(word);
  if (known) return known;

  const column = statusKey(header);
  const good = YES_MEANS_ACTIVE.test(column);
  const bad = YES_MEANS_DISABLED.test(column);
  const gone = YES_MEANS_GONE.test(column);
  if ([good, bad, gone].filter(Boolean).length !== 1) return null;

  if (YES.has(word)) return good ? "ACTIVE" : bad ? "DISABLED" : null;
  if (NO.has(word)) return good ? "DISABLED" : "ACTIVE";
  return null;
}
