import Link from "next/link";
import { prisma } from "@/lib/db";
import { requireUser, toActor } from "@/lib/auth/guards";
import { canWrite, vendorScope } from "@/lib/auth/policy";
import { Pager } from "@/components/pager";
import { Alert, Card, EmptyState, PageHeader, ReadOnlyNotice, formatDateTime } from "@/components/ui";
import { readChoices } from "@/lib/import/choices";
import { describeOutcome, type Outcome } from "@/lib/import/outcome";
import { pageWithin } from "@/lib/section-pages";
import { ImportWizard } from "./import-wizard";

export const dynamic = "force-dynamic";

const PAGE_SIZE = 25;

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

function one(params: Record<string, string | string[] | undefined>, key: string) {
  const value = params[key];
  return (Array.isArray(value) ? value[0] : value) ?? undefined;
}

export default async function ImportPage({ searchParams }: Props) {
  const params = await searchParams;
  const user = await requireUser();
  const scope = vendorScope(toActor(user));
  const mayImport = canWrite(user.role);
  const theirs = scope ? { vendorId: { in: scope } } : {};
  const total = await prisma.importBatch.count({ where: theirs });
  const page = pageWithin(one(params, "page"), total, PAGE_SIZE);

  const [vendors, staged, batches] = await Promise.all([
    mayImport
      ? prisma.vendor.findMany({
          where: { isArchived: false, ...(scope ? { id: { in: scope } } : {}) },
          orderBy: { name: "asc" },
          include: {
            instances: { where: { isArchived: false }, orderBy: { name: "asc" } },
            columnMappings: { orderBy: [{ isDefault: "desc" }, { name: "asc" }] },
          },
        })
      : [],
    mayImport
      ? prisma.importBatch.findMany({
          where: { ...theirs, status: "STAGED" },
          orderBy: { createdAt: "desc" },
          include: { vendor: true },
        })
      : [],
    prisma.importBatch.findMany({
      where: theirs,
      orderBy: { createdAt: "desc" },
      skip: (page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
      include: { vendor: true, importedBy: true },
    }),
  ]);

  return (
    <>
      <PageHeader
        title="Import"
        subtitle={
          mayImport
            ? "Upload a vendor export, map its columns once, then review exactly what will change before anything is committed."
            : "Every vendor export that has been loaded: what was in it, what was decided, and what changed."
        }
      />

      {staged.length ? (
        <div className="mb-4">
          <Alert tone="warn" title="Staged imports awaiting review">
            <ul className="mt-1 space-y-1">
              {staged.map((batch) => (
                <li key={batch.id}>
                  <Link href={`/import/${batch.id}`} className="link">
                    {batch.vendor.name} — {batch.sourceFilename}
                  </Link>{" "}
                  <span className="text-xs">
                    staged {formatDateTime(batch.createdAt)}, nothing committed yet
                  </span>
                </li>
              ))}
            </ul>
          </Alert>
        </div>
      ) : null}

      {!mayImport ? (
        <ReadOnlyNotice />
      ) : vendors.length === 0 ? (
        <Card>
          <div className="card-body text-sm text-slate-600">
            There are no vendors set up yet. <Link href="/vendors" className="link">Add a vendor</Link>{" "}
            before importing.
          </div>
        </Card>
      ) : (
        <ImportWizard
          vendors={vendors.map((vendor) => ({
            id: vendor.id,
            name: vendor.name,
            instances: vendor.instances.map(({ id, name }) => ({ id, name })),
            mappings: vendor.columnMappings.map((m) => ({
              name: m.name,
              isDefault: m.isDefault,
              mapping: m.mapping as Record<string, string>,
              choices: readChoices(m.options),
            })),
          }))}
          initialVendorId={one(params, "vendorId")}
          initialInstanceId={one(params, "instanceId")}
        />
      )}

      <div className="mt-6">
        <Card title={`Imports (${total})`} className="overflow-hidden">
          {total === 0 ? (
            <EmptyState>No imports yet.</EmptyState>
          ) : (
            <div className="overflow-x-auto">
              <table className="table">
                <thead>
                  <tr>
                    <th>When</th>
                    <th>Vendor</th>
                    <th>File</th>
                    <th>Rows</th>
                    <th>Status</th>
                    <th>By</th>
                    <th>Result</th>
                  </tr>
                </thead>
                <tbody>
                  {batches.map((batch) => {
                    const { committed } = batch.summary as { committed?: Partial<Outcome> };
                    return (
                      <tr key={batch.id}>
                        <td className="whitespace-nowrap text-xs">
                          {formatDateTime(batch.importedAt ?? batch.createdAt)}
                        </td>
                        <td>{batch.vendor.name}</td>
                        <td>
                          <Link href={`/import/${batch.id}`} className="link">
                            {batch.sourceFilename}
                          </Link>
                        </td>
                        <td className="tabular-nums">{batch.rowCount}</td>
                        <td>
                          <span
                            className={`badge ${
                              batch.status === "COMMITTED"
                                ? "bg-emerald-100 text-emerald-800"
                                : batch.status === "STAGED"
                                  ? "bg-amber-100 text-amber-800"
                                  : "bg-slate-200 text-slate-600"
                            }`}
                          >
                            {batch.status.toLowerCase()}
                          </span>
                        </td>
                        <td className="text-xs">{batch.importedBy.fullName}</td>
                        <td className="text-xs text-slate-600">{committed ? describeOutcome(committed) : "—"}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          <Pager page={page} pages={Math.ceil(total / PAGE_SIZE)} href={(n) => `/import?page=${n}`} />
        </Card>
      </div>
    </>
  );
}
