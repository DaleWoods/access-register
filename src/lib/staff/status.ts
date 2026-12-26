import { statusKey } from "@/lib/import/status";

/**
 * Reading an HR status column.
 *
 * HR and vendor systems use the same words for opposite things: nobody can sign
 * in to a suspended account, but a suspended employee still works here. So this
 * list is its own and never falls back to the vendor one.
 *
 * It follows the same rule as the vendor list, though: whole words only, and a
 * word that could mean either is put in front of a person instead. Getting it
 * wrong one way calls a colleague a leaver, and the other way hides a leaver.
 *
 * Pure, because the mapping screen uses it in the browser.
 */

/** What a staff list says about somebody: still working here, or gone. */
export type StaffStatus = "HERE" | "LEFT";

/** Normalised word → what it means. Saved with the mapping. */
export type StaffStatusMap = Record<string, StaffStatus>;

/**
 * Deliberately not here:
 *
 *  - inactive: gone in some systems, on leave or between assignments in others.
 *  - resigned, garden leave: still employed for now, but for how long?
 *  - hired, onboarding, pending: not started yet, so neither.
 *  - dormant: in SAP, somebody working for another part of the company.
 */
const WORDS: Record<StaffStatus, string[]> = {
  HERE: [
    "active", "current", "employed",
    // Away, and still employed.
    "leave", "on leave", "paid leave", "unpaid leave", "long leave", "parental leave", "maternity leave",
    "paternity leave", "adoption leave", "sick leave", "long term sick", "sabbatical", "furlough",
    "furloughed", "suspended",
    // Going, but not gone.
    "notice", "on notice", "working notice", "serving notice", "future leaver",
    // Kinds of contract, which many systems keep in the same column.
    "full time", "part time", "permanent", "fixed term", "temporary", "casual", "zero hours", "agency",
    "contractor", "probation", "on probation",
  ],
  LEFT: [
    "left", "leaver", "terminated", "retired", "dismissed", "made redundant", "former", "former employee",
    "ex employee", "contract ended", "end of contract", "deceased",
  ],
};

const KNOWN = new Map<string, StaffStatus>(
  (Object.entries(WORDS) as [StaffStatus, string[]][]).flatMap(([status, words]) =>
    words.map((word) => [word, status] as const),
  ),
);

/** Oracle writes "Suspended - payroll eligible". What follows is about pay, not employment. */
const ORACLE =
  /^(active|suspended) (payroll eligible|no payroll|process when earning|process nonrecurring element entry)$/;

const YES = new Set(["true", "yes", "y", "1"]);
const NO = new Set(["false", "no", "n", "0"]);
const YES_MEANS_HERE = /\b(active|current|currently|employed|enabled)\b/;
const NO_MEANS_HERE = /\b(leaver|left|terminated|block|blocked)\b/;
const YES_MEANS_LEFT = /\b(leaver|left|terminated)\b/;

/**
 * What a value plainly means, or null if a person has to say. An empty cell
 * says nothing. Nor does "no" under Active or Enabled, or "yes" under Block
 * credential: a switched-off sign-in can be a leaver, somebody on long leave,
 * or a shared mailbox.
 */
export function suggestStaffStatus(value: string, header: string): StaffStatus | null {
  const word = statusKey(value);
  const known = KNOWN.get(word) ?? (ORACLE.test(word) ? "HERE" : undefined);
  if (known) return known;

  const column = statusKey(header);
  const here = YES_MEANS_HERE.test(column);
  if (here === NO_MEANS_HERE.test(column)) return null;
  if (YES.has(word)) return here ? "HERE" : YES_MEANS_LEFT.test(column) ? "LEFT" : null;
  if (NO.has(word)) return here ? null : "HERE";
  return null;
}
