import { prisma } from "@/lib/db";

export type Removal = { at: Date; by: string };

/** When each account was last marked Removed, and by whom, from the audit trail. */
export async function removalsFor(recordIds: string[]): Promise<Map<string, Removal>> {
  const events = recordIds.length
    ? await prisma.auditEvent.findMany({
        where: {
          entityType: "AccessRecord",
          entityId: { in: recordIds },
          field: "accountStatus",
          newValue: "REMOVED",
        },
        orderBy: { changedAt: "asc" },
        select: { entityId: true, changedAt: true, changedByLabel: true },
      })
    : [];
  return new Map(events.map((e) => [e.entityId, { at: e.changedAt, by: e.changedByLabel }]));
}

/**
 * Has the account been signed in to since it was marked Removed? If so it is
 * certainly live, and leaving it as Removed would hide it. Where the audit
 * trail does not say when it was removed, any login has to be looked at. The
 * same goes for one on the day itself with no time given.
 */
export function usedSinceRemoval(lastLogin: string | null, removal: Removal | undefined): boolean {
  if (!lastLogin) return false;
  if (!removal) return true;
  const dateOnly = lastLogin.endsWith("T00:00:00.000Z");
  const removed = removal.at.toISOString();
  return dateOnly ? lastLogin.slice(0, 10) >= removed.slice(0, 10) : lastLogin > removed;
}
