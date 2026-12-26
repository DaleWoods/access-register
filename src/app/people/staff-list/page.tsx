import Link from "next/link";
import { Pager } from "@/components/pager";
import { AccessDenied, Alert, Card, EmptyState, PageHeader, formatDateTime } from "@/components/ui";
import { requireUser } from "@/lib/auth/guards";
import { canViewStaffLists, isAdmin } from "@/lib/auth/policy";
import { prisma } from "@/lib/db";
import { one, type SearchParams } from "@/lib/register-query";
import { pageWithin } from "@/lib/section-pages";
import { savedStaffColumns } from "@/lib/staff/choices";
import { CHECKS, checkPath, describeEffects } from "@/lib/staff/preview";
import { spellDay, toDay } from "@/lib/staff/read";
import { StaffListWizard } from "./staff-wizard";

export const dynamic = "force-dynamic";

const PAGE_SIZE = 25;

type Props = { searchParams: Promise<SearchParams> };

export default async function StaffListsPage({ searchParams }: Props) {
  const params = await searchParams;
  const user = await requireUser();
  if (!canViewStaffLists(user.role)) return <AccessDenied need="Admin or auditor" />;

  const applied = { appliedAt: { not: null } };
  const total = await prisma.staffListCheck.count({ where: applied });
  const page = pageWithin(one(params, "page"), total, PAGE_SIZE);
  const [waiting, checks, saved] = await Promise.all([
    prisma.staffListCheck.findFirst({ where: { appliedAt: null } }),
    prisma.staffListCheck.findMany({
      where: applied,
      orderBy: [{ listDate: "desc" }, { appliedAt: "desc" }, { id: "desc" }],
      skip: (page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
      include: { appliedBy: { select: { fullName: true } } },
    }),
    savedStaffColumns(),
  ]);
  const results = await prisma.staffListPerson.groupBy({
    by: ["checkId", "outcome"],
    where: { checkId: { in: checks.map((c) => c.id) } },
    _count: true,
  });

  return (
    <>
      <PageHeader
        title="Staff list check"
        subtitle="Load a list of current staff from HR or Microsoft 365 to find the accounts of people who have left."
        actions={
          <Link href="/people" className="btn-secondary">
            Back to people
          </Link>
        }
      />

      <div className="mb-4 space-y-3">
        {one(params, "problem") === "gone" ? (
          <Alert tone="error">
            That list has been replaced or thrown away, so nothing was changed.
          </Alert>
        ) : null}
        {waiting ? (
          <Alert tone="warn" title="A list is waiting">
            The list for {spellDay(waiting.listDate)} ({waiting.sourceFilename}) has been compared with the
            register, but not applied.{" "}
            <Link href={checkPath(waiting.id)} className="link">
              See what it found
            </Link>
            .{isAdmin(user.role) ? " Loading another replaces it, and keeps your answers where the new list says the same." : ""}
          </Alert>
        ) : null}
      </div>

      {isAdmin(user.role) ? <StaffListWizard today={toDay(new Date())} saved={saved} /> : null}

      <Card title={`Lists applied (${total})`} className="mt-6 overflow-hidden">
        {total === 0 ? (
          <EmptyState>The register has not been checked against a staff list yet.</EmptyState>
        ) : (
          <div className="overflow-x-auto">
            <table className="table">
              <thead>
                <tr>
                  <th>List for</th>
                  <th>File</th>
                  <th>Rows</th>
                  <th>Applied</th>
                  <th>By</th>
                  <th>Result</th>
                </tr>
              </thead>
              <tbody>
                {checks.map((check) => (
                  <tr key={check.id}>
                    <td className="whitespace-nowrap">
                      <Link href={checkPath(check.id)} className="link font-medium">
                        {spellDay(check.listDate)}
                      </Link>
                    </td>
                    <td className="text-xs">{check.sourceFilename}</td>
                    <td className="tabular-nums">{check.rowCount}</td>
                    <td className="whitespace-nowrap text-xs">{formatDateTime(check.appliedAt)}</td>
                    <td className="text-xs">{check.appliedBy?.fullName ?? "—"}</td>
                    <td className="text-xs text-slate-600">
                      {describeEffects(
                        (effect) => results.find((r) => r.checkId === check.id && r.outcome === effect)?._count ?? 0,
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <Pager page={page} pages={Math.ceil(total / PAGE_SIZE)} href={(n) => `${CHECKS}?page=${n}`} />
      </Card>
    </>
  );
}
