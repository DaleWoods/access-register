import type { ChangeSource, EmployeeStatus, Prisma } from "@prisma/client";
import { peopleWithStatus } from "@/lib/flags";
import { one, type SearchParams } from "@/lib/register-query";
import { peopleStanding, STANDINGS, type Standing } from "@/lib/staff/standing";

/**
 * What the People list, the audit trail and a review are filtered to. Each screen
 * shares this with its export, so the file holds what was on the screen.
 */

const containing = (q: string) => ({ contains: q, mode: "insensitive" as const });

/** `latestList` is the date of the latest staff list, if there has been one. */
export function peopleQuery(params: SearchParams, latestList: Date | null) {
  const q = one(params, "q");
  const status = one(params, "status");
  const standing = one(params, "staffList");
  return {
    where: {
      mergedIntoId: null,
      AND: [
        ...(status ? [peopleWithStatus(status as EmployeeStatus)] : []),
        ...(latestList && standing && standing in STANDINGS
          ? [peopleStanding(standing as Standing, latestList)]
          : []),
      ],
      ...(q
        ? { OR: [{ fullName: containing(q) }, { primaryEmail: containing(q) }, { department: containing(q) }] }
        : {}),
    },
    orderBy: [{ fullName: "asc" }, { id: "asc" }],
  } satisfies Prisma.PersonFindManyArgs;
}

/** The two lists on a review's page: what is still to be looked at, and what has been. */
export const REVIEW_LISTS = ["todo", "done"] as const;

/** `scope` is the vendors somebody may see the accounts of, or null for all of them. */
export function reviewQuery(cycleId: string, scope: string[] | null, params: SearchParams) {
  const vendorId = one(params, "vendor");
  return {
    where: {
      cycleId,
      accessRecord: {
        AND: [...(scope ? [{ vendorId: { in: scope } }] : []), ...(vendorId ? [{ vendorId }] : [])],
      },
    },
    orderBy: [
      { accessRecord: { vendor: { name: "asc" } } },
      { accessRecord: { rawUsername: "asc" } },
      { accessRecord: { rawEmail: "asc" } },
      { id: "asc" },
    ],
    include: { accessRecord: { include: { vendor: true, instance: true, person: true } }, reviewer: true },
  } satisfies Prisma.ReviewItemFindManyArgs;
}
export type ReviewedAccount = Prisma.ReviewItemGetPayload<ReturnType<typeof reviewQuery>>;

export function auditQuery(params: SearchParams) {
  const q = one(params, "q");
  const entityType = one(params, "entityType");
  const source = one(params, "changeSource");
  return {
    where: {
      ...(entityType ? { entityType } : {}),
      ...(source ? { changeSource: source as ChangeSource } : {}),
      ...(q
        ? {
            OR: [
              { changedByLabel: containing(q) },
              { field: containing(q) },
              { oldValue: containing(q) },
              { newValue: containing(q) },
              { entityId: containing(q) },
            ],
          }
        : {}),
    },
    orderBy: [{ changedAt: "desc" }, { id: "desc" }],
  } satisfies Prisma.AuditEventFindManyArgs;
}
