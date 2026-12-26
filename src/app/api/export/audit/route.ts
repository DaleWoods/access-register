import type { AuditEvent } from "@prisma/client";
import type { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { currentUser } from "@/lib/auth/guards";
import { exportResponse, type ExportColumn } from "@/lib/export";
import { formatDateTime } from "@/components/ui";
import { auditQuery } from "@/lib/list-queries";
import { one, paramsFrom } from "@/lib/register-query";

/** The append-only trail, as a file, for audit sign-off. */

export const dynamic = "force-dynamic";

const PART = 1_000;

const COLUMNS: ExportColumn<AuditEvent>[] = [
  { header: "Changed at", value: (r) => formatDateTime(r.changedAt) },
  { header: "Entity type", value: (r) => r.entityType },
  { header: "Entity id", value: (r) => r.entityId },
  { header: "Field", value: (r) => r.field ?? "" },
  { header: "Old value", value: (r) => r.oldValue ?? "" },
  { header: "New value", value: (r) => r.newValue ?? "" },
  { header: "Changed by", value: (r) => r.changedByLabel },
  { header: "Via", value: (r) => r.changeSource },
  { header: "Correlation id", value: (r) => r.correlationId ?? "" },
];

export async function GET(request: NextRequest) {
  const user = await currentUser();
  if (!user) return new Response("Not signed in", { status: 401 });

  const params = paramsFrom(request.url);
  return exportResponse({
    name: "audit-trail",
    format: one(params, "format"),
    sheet: "Audit trail",
    columns: COLUMNS,
    rows: eventsFrom(auditQuery(params)),
  });
}

/**
 * There is no end to how long the trail gets, so not even its ids are read all at
 * once. Events never change, and new ones go before the first, so each part can
 * simply start where the last one stopped.
 */
async function* eventsFrom(query: ReturnType<typeof auditQuery>): AsyncGenerator<AuditEvent[]> {
  for (let after: { cursor: { id: string }; skip: number } | undefined; ; ) {
    const part = await prisma.auditEvent.findMany({ ...query, ...after, take: PART });
    yield part;
    if (part.length < PART) return;
    after = { cursor: { id: part[PART - 1].id }, skip: 1 };
  }
}
