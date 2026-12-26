import type { ReviewCycle } from "@prisma/client";
import type { NextRequest } from "next/server";
import { formatDateTime } from "@/components/ui";
import { currentUser, toActor } from "@/lib/auth/guards";
import { vendorScope } from "@/lib/auth/policy";
import { partsOf, prisma } from "@/lib/db";
import { exportResponse, statefulText, type ExportColumn } from "@/lib/export";
import { flagNewLeavers } from "@/lib/flags";
import { reviewQuery, type ReviewedAccount } from "@/lib/list-queries";
import { one, paramsFrom } from "@/lib/register-query";
import { challengesOn, detailsOf, type ReviewedDetails } from "@/lib/review-challenges";

/**
 * The record of a review: every account in it, what was decided and by whom, and
 * which ones nobody got to. An auditor asks for this once the cycle is closed.
 */

export const dynamic = "force-dynamic";

/** An answer is about the account as it was then. Where there is none, it says how the account is now. */
const detailsIn = (r: ReviewedAccount) => (r.asReviewed as ReviewedDetails | null) ?? detailsOf(r.accessRecord);
const lastLoginIn = ({ lastLogin, lastLoginState }: ReviewedDetails) =>
  statefulText(lastLogin ? new Date(lastLogin) : null, lastLoginState, "Never");

const columnsFor = (cycle: ReviewCycle, now: Date): ExportColumn<ReviewedAccount>[] => [
  { header: "Vendor", value: (r) => r.accessRecord.vendor.name },
  { header: "Instance", value: (r) => r.accessRecord.instance?.name ?? "" },
  { header: "Username", value: (r) => r.accessRecord.rawUsername },
  { header: "Email", value: (r) => r.accessRecord.rawEmail },
  { header: "Details as of", value: (r) => formatDateTime(r.asReviewed ? r.reviewedAt : now) },
  { header: "Person", value: (r) => detailsIn(r).person },
  { header: "Role", value: (r) => detailsIn(r).role },
  { header: "Permission level", value: (r) => detailsIn(r).permissionLevel },
  { header: "Account status", value: (r) => detailsIn(r).accountStatus },
  { header: "Last login", value: (r) => lastLoginIn(detailsIn(r)) },
  { header: "Justification", value: (r) => detailsIn(r).justification },
  { header: "Worth challenging", value: (r) => challengesOn(r, cycle).join(" | ") },
  { header: "Outcome", value: (r) => r.outcome ?? "NOT REVIEWED" },
  { header: "Notes", value: (r) => r.notes },
  // Until somebody answers, this is only whose it was to do.
  { header: "Reviewer", value: (r) => (r.outcome && r.reviewer?.fullName) || "" },
  { header: "Reviewed at", value: (r) => formatDateTime(r.reviewedAt) },
  { header: "Account status now", value: (r) => r.accessRecord.accountStatus },
];

export async function GET(request: NextRequest) {
  const user = await currentUser();
  if (!user) return new Response("Not signed in", { status: 401 });

  const params = paramsFrom(request.url);
  const cycle = await prisma.reviewCycle.findUnique({
    where: { id: one(params, "cycleId") ?? "" },
    include: { openedBy: true },
  });
  if (!cycle) return new Response("There is no such review", { status: 404 });
  await flagNewLeavers();

  const scope = vendorScope(toActor(user));
  const { where, orderBy, include } = reviewQuery(cycle.id, scope, params);
  const listed = await prisma.reviewItem.findMany({
    where,
    orderBy,
    select: { id: true, outcome: true, accessRecord: { select: { vendor: { select: { name: true } } } } },
  });
  const now = new Date();
  const reviewed = listed.filter((item) => item.outcome).length;
  const vendors = [...new Set(listed.map((item) => item.accessRecord.vendor.name))];
  // A short block above the list, so that the file stands alone as evidence.
  const above = [
    ["Access review", cycle.name],
    ["Type", cycle.type.toLowerCase()],
    ["Opened", formatDateTime(cycle.openedAt)],
    ["Opened by", cycle.openedBy?.fullName ?? ""],
    ["Due", cycle.dueAt.toISOString().slice(0, 10)],
    ["Closed", formatDateTime(cycle.closedAt) || "still open"],
    ["Exported", formatDateTime(now)],
    // A part of a review that is finished must not pass for all of it.
    ["Vendors", !scope && !one(params, "vendor") ? "All" : vendors.length ? `Only ${vendors.join(", ")}` : "None"],
    ["Accounts", listed.length],
    ["Reviewed", reviewed],
    ["Not reviewed", listed.length - reviewed],
    [],
  ];
  return exportResponse({
    name: `review-${cycle.name}`,
    format: one(params, "format"),
    sheet: "Access review",
    columns: columnsFor(cycle, now),
    rows: partsOf(listed, (where) => prisma.reviewItem.findMany({ where, include })),
    above,
  });
}
