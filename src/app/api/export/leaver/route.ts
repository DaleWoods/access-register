import type { NextRequest } from "next/server";
import { currentUser } from "@/lib/auth/guards";
import { buildLeaverReport, type LeaverReportLine } from "@/lib/leaver";
import { exportResponse, type ExportColumn } from "@/lib/export";
import { formatDateTime } from "@/components/ui";

/**
 * The leaver report: every account the person held, the action taken against
 * each, and the evidence recorded. This is the audit proof the process ran.
 */

export const dynamic = "force-dynamic";

const COLUMNS: ExportColumn<LeaverReportLine>[] = [
  { header: "Vendor", value: (r) => r.vendorName },
  { header: "Instance", value: (r) => r.instanceName ?? "" },
  { header: "Username", value: (r) => r.rawUsername },
  { header: "Email", value: (r) => r.rawEmail },
  { header: "Role", value: (r) => r.role },
  { header: "Permission level", value: (r) => r.permissionLevel },
  { header: "Account status now", value: (r) => r.accountStatus },
  { header: "Action taken", value: (r) => r.action },
  { header: "Evidence note", value: (r) => r.evidenceNote },
  { header: "Evidence files", value: (r) => r.evidenceFiles.join(" | ") },
  { header: "Actioned by", value: (r) => r.actionedBy ?? "" },
  { header: "Actioned at", value: (r) => formatDateTime(r.actionedAt) },
];

export async function GET(request: NextRequest) {
  const user = await currentUser();
  if (!user) return new Response("Not signed in", { status: 401 });

  const url = new URL(request.url);
  const caseId = url.searchParams.get("caseId");
  if (!caseId) return new Response("caseId is required", { status: 400 });

  const report = await buildLeaverReport(caseId);
  const { person } = report;
  // A short block above the list, so that the file stands alone as evidence.
  const above = [
    ["Leaver report", person.fullName],
    ["Email", person.primaryEmail],
    ["Department", person.department],
    ["Line manager", person.lineManager],
    ["Leave date", person.leaveDate?.toISOString().slice(0, 10) ?? ""],
    ["Case opened", formatDateTime(report.openedAt)],
    ["Case closed", formatDateTime(report.closedAt) || "still open"],
    ["Opened by", report.openedBy],
    ["Accounts in scope", report.lines.length],
    ["Outstanding", report.outstanding],
    [],
  ];
  return exportResponse({
    name: `leaver-report-${person.fullName}`,
    format: url.searchParams.get("format"),
    sheet: "Leaver report",
    columns: COLUMNS,
    rows: [report.lines],
    above,
  });
}
