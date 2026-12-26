import Link from "next/link";
import { prisma } from "@/lib/db";
import { requireUser } from "@/lib/auth/guards";
import { Alert, Card, EmptyState, PageHeader } from "@/components/ui";
import { HistoryTable } from "@/components/history-table";
import { Pager } from "@/components/pager";
import { auditQuery } from "@/lib/list-queries";
import { one, toQueryString, type SearchParams } from "@/lib/register-query";
import { pageWithin } from "@/lib/section-pages";

export const dynamic = "force-dynamic";

type Props = { searchParams: Promise<SearchParams> };

/** The whole append-only trail, filterable. Visible to every role. */
export default async function AuditPage({ searchParams }: Props) {
  const params = await searchParams;
  await requireUser();

  const entityType = one(params, "entityType") ?? "";
  const source = one(params, "changeSource") ?? "";
  const q = one(params, "q") ?? "";
  const pageSize = 100;

  const { where, orderBy } = auditQuery(params);
  const total = await prisma.auditEvent.count({ where });
  const page = pageWithin(one(params, "page"), total, pageSize);
  const events = await prisma.auditEvent.findMany({
    where,
    orderBy,
    skip: (page - 1) * pageSize,
    take: pageSize,
  });

  const pages = Math.max(1, Math.ceil(total / pageSize));

  return (
    <>
      <PageHeader
        title="Audit trail"
        subtitle={`${total.toLocaleString()} recorded changes. Append-only — nothing here can be edited or deleted.`}
        actions={
          <a className="btn-secondary" href={`/api/export/audit?${toQueryString({ ...params, format: "csv" })}`}>
            Export CSV
          </a>
        }
      />

      <div className="mb-4">
        <Alert tone="info">
          Every create, update, removal, import, staff list and leaver action writes a row here. The
          table is protected by a database trigger that rejects updates and deletes outright, so
          the trail holds even against direct database access.
        </Alert>
      </div>

      <form method="get" className="card mb-4">
        <div className="card-body flex flex-wrap items-end gap-3">
          <div>
            <label className="label">Search</label>
            <input
              name="q"
              defaultValue={q}
              className="input w-72"
              placeholder="Value, field, person or record id"
            />
          </div>
          <div>
            <label className="label">Entity</label>
            <select name="entityType" defaultValue={entityType} className="input w-48">
              <option value="">Any</option>
              <option value="AccessRecord">Access record</option>
              <option value="Person">Person</option>
              <option value="Vendor">Vendor</option>
              <option value="VendorInstance">Vendor instance</option>
              <option value="ImportBatch">Import batch</option>
              <option value="LeaverCase">Leaver case</option>
              <option value="ReviewCycle">Review cycle</option>
              <option value="StaffListCheck">Staff list check</option>
              <option value="AppUser">App user</option>
            </select>
          </div>
          <div>
            <label className="label">Via</label>
            <select name="changeSource" defaultValue={source} className="input w-48">
              <option value="">Any</option>
              <option value="MANUAL">Manual edit</option>
              <option value="IMPORT">Import</option>
              <option value="LEAVER_PROCESS">Leaver process</option>
              <option value="STAFF_LIST">Staff list</option>
              <option value="REVIEW">Review</option>
              <option value="SYSTEM">System</option>
            </select>
          </div>
          <button type="submit" className="btn-primary">
            Filter
          </button>
          <Link href="/audit" className="btn-secondary">
            Reset
          </Link>
        </div>
      </form>

      <Card className="overflow-hidden">
        {events.length === 0 ? (
          <EmptyState>No audit events match those filters.</EmptyState>
        ) : (
          <HistoryTable events={events} showEntity />
        )}

        <Pager
          page={page}
          pages={pages}
          href={(n) => `/audit?${new URLSearchParams({ q, entityType, changeSource: source, page: String(n) })}`}
        />
      </Card>
    </>
  );
}
