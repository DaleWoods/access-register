import type { PersonType } from "@prisma/client";
import { pathAfter } from "@/lib/section-pages";
import { spellDay } from "@/lib/staff/read";
import type { Effect, PersonChanges, Section } from "@/lib/staff/settle";

/** How a staff-list check is laid out and described, shared by its pages, its actions and its audit entry. */

export const CHECKS = "/people/staff-list";

/** In the order they are shown: what needs somebody to look at it first. */
export const SECTIONS = [
  "left",
  "missing",
  "unclear",
  "back",
  "edited",
  "here",
  "agreed",
] as const satisfies readonly Section[];

/** One check, or where to go from it. Once it has been applied its page is laid out in another way. */
export function checkPath(checkId: string, formData?: FormData, problem?: string | null): string {
  if (problem === "gone") return `${CHECKS}?problem=gone`;
  const path = `${CHECKS}/${checkId}`;
  if (problem === "applied") return `${path}?problem=applied`;
  return formData ? pathAfter(path, SECTIONS, formData, problem ? { code: problem } : undefined) : path;
}

/** What to press for somebody the list is wrong to be asked about. */
export const NOT_STAFF: Record<Exclude<PersonType, "EMPLOYEE">, string> = {
  CONTRACTOR: "Contractor",
  PARTNER: "Partner",
  SERVICE_ACCOUNT: "Shared or service account",
};

/** Read as "will be" before a list is applied and "were" after, so the two always match. */
const EFFECTS: Record<Effect, string> = {
  "marked-left": "marked as Left",
  flagged: "flagged as not on the staff list",
  reinstated: "marked as working here again",
  retyped: "recorded as not staff",
  confirmed: "confirmed as working here",
  unanswered: "left alone because nobody has said",
  agreed: "already right",
};
export const EFFECT_ORDER = Object.keys(EFFECTS) as Effect[];

export function effectTitle(effect: Effect): string {
  return EFFECTS[effect].charAt(0).toUpperCase() + EFFECTS[effect].slice(1);
}

export function describeEffects(count: (effect: Effect) => number): string {
  const parts = EFFECT_ORDER.flatMap((effect) => (count(effect) ? [`${count(effect)} ${EFFECTS[effect]}`] : []));
  return parts.join(", ") || "nobody in the register is on it or missing from it";
}

type Dated = { person: { leaveDate: Date | null }; changes: PersonChanges; effect: Effect };

/** What happens to somebody's leave date, unless it is only the day they are marked as Left for. */
function dateChange({ person, changes, effect }: Dated): "added" | "changed" | "taken away" | null {
  if (changes.leaveDate === undefined) return null;
  if (changes.leaveDate === null) return "taken away";
  if (person.leaveDate) return "changed";
  return effect === "marked-left" ? null : "added";
}

/**
 * Leave dates decide when somebody's accounts are flagged as a leaver's, so a list that
 * changes any says how many before it is applied.
 */
export function describeLeaveDates(people: Dated[]): string {
  const changes = people.map(dateChange);
  const parts = (["added", "changed", "taken away"] as const).flatMap((kind) => {
    const count = changes.filter((change) => change === kind).length;
    return count ? [`${count} ${kind}`] : [];
  });
  return parts.length ? `Leave dates: ${parts.join(", ")}.` : "";
}

/** The same for one person, beside their name. */
export function describeLeaveDate(person: Dated): string {
  const [before, after] = [person.person.leaveDate, person.changes.leaveDate];
  switch (dateChange(person)) {
    case "added":
      return `leave date ${spellDay(after!)}`;
    case "changed":
      return `leave date ${spellDay(after!)} instead of ${spellDay(before!)}`;
    case "taken away":
      return `no leave date instead of ${spellDay(before!)}`;
    case null:
      return "";
  }
}
