import type { Prisma } from "@prisma/client";
import type { NextRequest } from "next/server";
import { partsOf, prisma } from "@/lib/db";
import { currentUser, toActor } from "@/lib/auth/guards";
import { vendorScope } from "@/lib/auth/policy";
import { employmentOf, flagNewLeavers } from "@/lib/flags";
import { buildRegisterQuery, one, paramsFrom } from "@/lib/register-query";
import { exportResponse, statefulText, type ExportColumn } from "@/lib/export";
import { formatDateTime } from "@/components/ui";

/**
 * Export the register exactly as filtered and sorted on screen.
 * Available to every role — an auditor's job is to take this away and read it.
 */

export const dynamic = "force-dynamic";

const include = {
  vendor: { select: { name: true, category: true } },
  instance: { select: { name: true } },
  person: {
    select: {
      fullName: true,
      primaryEmail: true,
      employeeStatus: true,
      leaveDate: true,
      personType: true,
      department: true,
      lineManager: true,
    },
  },
} satisfies Prisma.AccessRecordInclude;

type Row = Prisma.AccessRecordGetPayload<{ include: typeof include }>;

const COLUMNS: ExportColumn<Row>[] = [
  { header: "Vendor", value: (r) => r.vendor.name },
  { header: "Vendor category", value: (r) => r.vendor.category },
  { header: "Instance", value: (r) => r.instance?.name ?? "" },
  { header: "Person", value: (r) => r.person?.fullName ?? "" },
  { header: "Person email", value: (r) => r.person?.primaryEmail ?? "" },
  { header: "Person type", value: (r) => r.person?.personType ?? "" },
  { header: "Employee status", value: (r) => (r.person ? employmentOf(r.person) : "") },
  { header: "Department", value: (r) => r.person?.department ?? "" },
  { header: "Line manager", value: (r) => r.person?.lineManager ?? "" },
  { header: "Matched to person", value: (r) => (r.personId ? "Yes" : "No") },
  { header: "Username", value: (r) => r.rawUsername },
  { header: "Email", value: (r) => r.rawEmail },
  { header: "Role", value: (r) => r.role },
  { header: "Permission level", value: (r) => r.permissionLevel },
  { header: "Account status", value: (r) => r.accountStatus },
  { header: "Account created", value: (r) => statefulText(r.accountCreated, r.accountCreatedState) },
  { header: "Account expiry", value: (r) => statefulText(r.accountExpiry, r.accountExpiryState, "Does not expire") },
  { header: "Password expiry", value: (r) => statefulText(r.passwordExpiry, r.passwordExpiryState, "Does not expire") },
  { header: "Last login", value: (r) => statefulText(r.lastLogin, r.lastLoginState, "Never") },
  { header: "Justification", value: (r) => r.justification },
  { header: "Source", value: (r) => r.source },
  { header: "First seen", value: (r) => formatDateTime(r.firstSeen) },
  { header: "Last seen in source", value: (r) => formatDateTime(r.lastSeenInSource) },
  { header: "Last confirmed", value: (r) => formatDateTime(r.lastConfirmed) },
  { header: "Last reviewed", value: (r) => formatDateTime(r.lastReviewedAt) },
  { header: "Flags", value: (r) => r.flags.join(" | ") },
];

export async function GET(request: NextRequest) {
  const user = await currentUser();
  if (!user) return new Response("Not signed in", { status: 401 });

  const params = paramsFrom(request.url);
  await flagNewLeavers();
  const { where, orderBy } = buildRegisterQuery(params, vendorScope(toActor(user)));
  const listed = await prisma.accessRecord.findMany({ where, orderBy, select: { id: true } });
  return exportResponse({
    name: "access-register",
    format: one(params, "format"),
    sheet: "Access register",
    columns: COLUMNS,
    rows: partsOf(listed, (where) => prisma.accessRecord.findMany({ where, include })),
  });
}
