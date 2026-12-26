import type { Person } from "@prisma/client";
import type { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { currentUser } from "@/lib/auth/guards";
import { exportFilename, exportResponse, toCsv, toXlsx, type ExportColumn } from "@/lib/export";
import { formatDate } from "@/components/ui";
import { employmentOf, flagNewLeavers } from "@/lib/flags";
import { peopleQuery } from "@/lib/list-queries";
import { paramsFrom } from "@/lib/register-query";
import { lastStaffList } from "@/lib/staff/check";

/** People with a count of their access footprint. */

export const dynamic = "force-dynamic";

type Row = Person & {
  accessRecords: { accountStatus: string; vendorId: string; flags: string[] }[];
};

const COLUMNS: ExportColumn<Row>[] = [
  { header: "Full name", value: (r) => r.fullName },
  { header: "Primary email", value: (r) => r.primaryEmail ?? "" },
  { header: "Alternate emails", value: (r) => r.alternateEmails.join(" | ") },
  { header: "Person type", value: (r) => r.personType },
  { header: "Employee status", value: (r) => employmentOf(r) },
  { header: "Department", value: (r) => r.department ?? "" },
  { header: "Line manager", value: (r) => r.lineManager ?? "" },
  { header: "HR reference", value: (r) => r.hrReference ?? "" },
  { header: "Start date", value: (r) => formatDate(r.startDate) },
  { header: "Leave date", value: (r) => formatDate(r.leaveDate) },
  { header: "Last on a staff list", value: (r) => formatDate(r.lastSeenOnStaffList) },
  { header: "Not on staff list since", value: (r) => formatDate(r.missingFromStaffListSince) },
  {
    header: "Live accounts",
    value: (r) => r.accessRecords.filter((a) => a.accountStatus !== "REMOVED").length,
  },
  {
    header: "Vendors",
    value: (r) =>
      new Set(
        r.accessRecords.filter((a) => a.accountStatus !== "REMOVED").map((a) => a.vendorId),
      ).size,
  },
  { header: "Removed accounts", value: (r) => r.accessRecords.filter((a) => a.accountStatus === "REMOVED").length },
  {
    header: "Flagged accounts",
    value: (r) =>
      r.accessRecords.filter((a) => a.accountStatus !== "REMOVED" && a.flags.length > 0).length,
  },
];

export async function GET(request: NextRequest) {
  const user = await currentUser();
  if (!user) return new Response("Not signed in", { status: 401 });

  const params = paramsFrom(request.url);
  const format = params.format === "xlsx" ? "xlsx" : "csv";

  await flagNewLeavers();
  const people = await prisma.person.findMany({
    ...peopleQuery(params, (await lastStaffList())?.listDate ?? null),
    include: {
      accessRecords: { select: { accountStatus: true, vendorId: true, flags: true } },
    },
  });

  const filename = exportFilename("people", format);
  if (format === "xlsx") return exportResponse(await toXlsx(people, COLUMNS, "People"), filename, "xlsx");
  return exportResponse(toCsv(people, COLUMNS), filename, "csv");
}
