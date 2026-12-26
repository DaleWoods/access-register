import Link from "next/link";
import { prisma } from "@/lib/db";
import { requireUser } from "@/lib/auth/guards";
import { canViewStaffLists, canWrite } from "@/lib/auth/policy";
import { Pager } from "@/components/pager";
import { Card, EmploymentBadge, EmptyState, FlagBadge, PageHeader, formatDate } from "@/components/ui";
import { flagNewLeavers, FLAGS, hasLeft } from "@/lib/flags";
import { peopleQuery } from "@/lib/list-queries";
import { one, toQueryString, type SearchParams } from "@/lib/register-query";
import { pageWithin } from "@/lib/section-pages";
import { lastStaffList } from "@/lib/staff/check";
import { STANDINGS, standingOf } from "@/lib/staff/standing";
import { NewPersonForm } from "./new-person-form";

export const dynamic = "force-dynamic";

const PAGE_SIZE = 100;

type Props = { searchParams: Promise<SearchParams> };

export default async function PeoplePage({ searchParams }: Props) {
  const params = await searchParams;
  const user = await requireUser();

  const q = one(params, "q") ?? "";
  const status = one(params, "status") ?? "";

  await flagNewLeavers();
  const latestList = (await lastStaffList())?.listDate ?? null;
  const query = peopleQuery(params, latestList);
  const total = await prisma.person.count({ where: query.where });
  const page = pageWithin(one(params, "page"), total, PAGE_SIZE);
  const people = await prisma.person.findMany({
    ...query,
    include: {
      accessRecords: {
        where: { accountStatus: { not: "REMOVED" } },
        select: { id: true, flags: true, vendorId: true },
      },
    },
    skip: (page - 1) * PAGE_SIZE,
    take: PAGE_SIZE,
  });

  return (
    <>
      <PageHeader
        title="People"
        subtitle="One record per real human. Open anyone to see their whole access footprint."
        actions={
          <>
            {canViewStaffLists(user.role) ? (
              <Link className="btn-secondary" href="/people/staff-list">
                Staff list check
              </Link>
            ) : null}
            <a className="btn-secondary" href={`/api/export/people?${toQueryString({ ...params, format: "csv" })}`}>
              Export CSV
            </a>
          </>
        }
      />

      <form method="get" className="card mb-4">
        <div className="card-body flex flex-wrap items-end gap-3">
          <div>
            <label className="label">Search</label>
            <input name="q" defaultValue={q} className="input w-72" placeholder="Name, email or department" />
          </div>
          <div>
            <label className="label">Employee status</label>
            <select name="status" defaultValue={status} className="input w-48">
              <option value="">Any</option>
              <option value="ACTIVE">Active</option>
              <option value="LEFT">Left</option>
              <option value="UNKNOWN">Unknown</option>
            </select>
          </div>
          {latestList ? (
            <div>
              <label className="label" htmlFor="staffList">
                Staff list
              </label>
              <select
                id="staffList"
                name="staffList"
                defaultValue={one(params, "staffList") ?? ""}
                className="input w-48"
              >
                <option value="">Any</option>
                {Object.entries(STANDINGS).map(([standing, label]) => (
                  <option key={standing} value={standing}>
                    {label}
                  </option>
                ))}
              </select>
            </div>
          ) : null}
          <button type="submit" className="btn-primary">
            Search
          </button>
          <Link href="/people" className="btn-secondary">
            Reset
          </Link>
        </div>
      </form>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <div className="lg:col-span-2">
          <Card title={`${total} ${total === 1 ? "person" : "people"}`} className="overflow-hidden">
            {people.length === 0 ? (
              <EmptyState>No people match that search.</EmptyState>
            ) : (
              <div className="overflow-x-auto">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Name and email</th>
                      <th>Type</th>
                      <th>Status</th>
                      <th>Department</th>
                      <th>Live accounts</th>
                      <th>Vendors</th>
                      <th>Flagged</th>
                    </tr>
                  </thead>
                  <tbody>
                    {people.map((person) => {
                      const live = person.accessRecords.length;
                      const vendors = new Set(person.accessRecords.map((r) => r.vendorId)).size;
                      const flagged = person.accessRecords.filter((r) => r.flags.length).length;
                      const leaverRisk = hasLeft(person) && live > 0;
                      return (
                        <tr key={person.id} className={leaverRisk ? "bg-red-50" : ""}>
                          <td>
                            <Link href={`/people/${person.id}`} className="link font-medium">
                              {person.fullName}
                            </Link>
                            <div className="break-all text-[11px] text-slate-500">{person.primaryEmail}</div>
                          </td>
                          <td className="text-xs">{person.personType.replace("_", " ").toLowerCase()}</td>
                          <td>
                            <div className="flex flex-wrap gap-1">
                              <EmploymentBadge person={person} />
                              {latestList && standingOf(person, live, latestList) === "missing" ? (
                                <FlagBadge flag={FLAGS.notOnStaffList} />
                              ) : null}
                            </div>
                            {person.leaveDate ? (
                              <div className="mt-0.5 text-[11px] text-slate-500">
                                {hasLeft(person) ? "on" : "leaving"} {formatDate(person.leaveDate)}
                              </div>
                            ) : null}
                          </td>
                          <td className="text-xs">{person.department ?? "—"}</td>
                          <td className="tabular-nums">{live}</td>
                          <td className="tabular-nums">{vendors}</td>
                          <td className="tabular-nums">
                            {flagged ? <span className="text-amber-700">{flagged}</span> : "—"}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
            <Pager
              page={page}
              pages={Math.ceil(total / PAGE_SIZE)}
              href={(n) => `/people?${toQueryString({ ...params, page: String(n) })}`}
            />
          </Card>
        </div>

        {canWrite(user.role) ? (
          <div>
            <NewPersonForm />
          </div>
        ) : null}
      </div>
    </>
  );
}
