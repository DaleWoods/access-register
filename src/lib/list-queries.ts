import type { ChangeSource, EmployeeStatus, Prisma } from "@prisma/client";
import { one, type SearchParams } from "@/lib/register-query";

/**
 * What the People list and the audit trail are filtered to. Each screen shares
 * this with its export, so the file holds what was on the screen.
 */

const containing = (q: string) => ({ contains: q, mode: "insensitive" as const });

export function peopleQuery(params: SearchParams) {
  const q = one(params, "q");
  const status = one(params, "status");
  return {
    where: {
      mergedIntoId: null,
      ...(status ? { employeeStatus: status as EmployeeStatus } : {}),
      ...(q
        ? { OR: [{ fullName: containing(q) }, { primaryEmail: containing(q) }, { department: containing(q) }] }
        : {}),
    },
    orderBy: [{ fullName: "asc" }, { id: "asc" }],
  } satisfies Prisma.PersonFindManyArgs;
}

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
