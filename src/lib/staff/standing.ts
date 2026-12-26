import type { Person, Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { hasLeft, peopleStillHere } from "@/lib/flags";
import { belongsOnList } from "@/lib/staff/settle";

/**
 * Where somebody stands with the latest staff list. Only for people who ought to
 * be on it, which leaves out anybody who has gone, and contractors who have never
 * been on one.
 */
export type Standing =
  | "missing"
  /**
   * Added since, or the list was not clear about them and nobody has said. Only for
   * people with a live account, because a list is not checked for anybody else.
   */
  | "unchecked"
  | "listed";

export const STANDINGS: Record<Standing, string> = {
  missing: "Not on the latest list",
  unchecked: "Not checked yet",
  listed: "On the latest list",
};

export function standingOf(
  person: Pick<
    Person,
    "employeeStatus" | "leaveDate" | "personType" | "lastSeenOnStaffList" | "missingFromStaffListSince"
  >,
  liveAccounts: number,
  latest: Date,
  now: Date = new Date(),
): Standing | null {
  if (hasLeft(person, now)) return null;
  if (person.missingFromStaffListSince) return "missing";
  if (!belongsOnList(person)) return null;
  if (person.lastSeenOnStaffList && person.lastSeenOnStaffList >= latest) return "listed";
  return liveAccounts ? "unchecked" : null;
}

/** Everybody with that standing, by the same rule. */
export function peopleStanding(standing: Standing, latest: Date, now: Date = new Date()): Prisma.PersonWhereInput {
  const stillHere = peopleStillHere(now);
  if (standing === "missing") return { AND: [stillHere, { missingFromStaffListSince: { not: null } }] };
  const seen: Prisma.PersonWhereInput =
    standing === "listed"
      ? { lastSeenOnStaffList: { gte: latest } }
      : {
          OR: [{ lastSeenOnStaffList: { lt: latest } }, { lastSeenOnStaffList: null, personType: "EMPLOYEE" }],
          accessRecords: { some: { accountStatus: { not: "REMOVED" } } },
        };
  return { AND: [stillHere, { missingFromStaffListSince: null }, seen] };
}

/**
 * Why somebody was said to still work here although no list has them, in the words of
 * whoever said it last. What was said about an earlier absence does not explain this one.
 */
export async function reasonsGiven(personIds: string[]): Promise<Map<string, string>> {
  const rows = await prisma.staffListPerson.findMany({
    where: { personId: { in: personIds }, decision: "HERE", note: { not: "" }, check: { appliedAt: { not: null } } },
    orderBy: [{ check: { listDate: "asc" } }, { check: { appliedAt: "asc" } }],
    select: {
      personId: true,
      note: true,
      check: { select: { listDate: true } },
      person: { select: { missingFromStaffListSince: true } },
    },
  });
  const now = rows.filter(({ check, person: { missingFromStaffListSince: since } }) => since && check.listDate >= since);
  return new Map(now.map((r) => [r.personId, r.note]));
}

/** A list a month, and a few days to get round to it. */
const DUE_AFTER_DAYS = 35;

export function listAge(latest: Date, now: Date = new Date()): { days: number; words: string; due: boolean } {
  const days = Math.max(0, Math.floor((now.getTime() - latest.getTime()) / 86_400_000));
  return { days, words: days === 0 ? "Today" : days === 1 ? "Yesterday" : `${days} days ago`, due: days > DUE_AFTER_DAYS };
}
