import Link from "next/link";
import { prisma } from "@/lib/db";
import { requireUser } from "@/lib/auth/guards";
import { canViewStaffLists, canWrite } from "@/lib/auth/policy";
import { Panel, SectionPager } from "@/components/panel";
import { PageHeader, formatDate, formatDateTime } from "@/components/ui";
import { FLAGS, peopleWhoLeft } from "@/lib/flags";
import { one, type SearchParams } from "@/lib/register-query";
import { pagesQuery, readPages } from "@/lib/section-pages";

export const dynamic = "force-dynamic";

const PAGE_SIZE = 50;
const LISTS = ["people", "cases"] as const;

type Props = { searchParams: Promise<SearchParams> };

export default async function LeaversPage({ searchParams }: Props) {
  const user = await requireUser();
  const query = await searchParams;

  const live = { accountStatus: { not: "REMOVED" } } as const;
  const withoutCase = {
    ...peopleWhoLeft(),
    accessRecords: { some: live },
    leaverCases: { none: { status: "OPEN" } },
  } as const;
  const [peopleTotal, casesTotal] = await Promise.all([
    prisma.person.count({ where: withoutCase }),
    prisma.leaverCase.count(),
  ]);
  const totals = { people: peopleTotal, cases: casesTotal };
  const pages = readPages(LISTS, (list) => one(query, list), { rowsIn: (list) => totals[list], size: PAGE_SIZE });
  const pageOf = (list: (typeof LISTS)[number]) => ({ skip: (pages[list] - 1) * PAGE_SIZE, take: PAGE_SIZE });
  const pager = (list: (typeof LISTS)[number]) => (
    <SectionPager
      page={pages[list]}
      total={totals[list]}
      size={PAGE_SIZE}
      href={(page) => `/leavers?${pagesQuery({ ...pages, [list]: page })}#${list}`}
    />
  );
  const [people, cases] = await Promise.all([
    prisma.person.findMany({
      where: withoutCase,
      include: {
        _count: { select: { accessRecords: { where: live } } },
        leaverCases: { orderBy: [{ closedAt: "desc" }, { id: "asc" }], take: 1 },
      },
      orderBy: [{ fullName: "asc" }, { id: "asc" }],
      ...pageOf("people"),
    }),
    prisma.leaverCase.findMany({
      orderBy: [{ status: "asc" }, { openedAt: "desc" }, { id: "asc" }],
      include: { person: true, openedBy: true, actions: { select: { action: true } } },
      ...pageOf("cases"),
    }),
  ]);

  return (
    <>
      <PageHeader
        title="Leavers"
        subtitle="Open a case for someone who has left, work every account they hold as a checklist, and finish with an evidenced report."
        actions={
          canViewStaffLists(user.role) ? (
            <Link className="btn-secondary" href="/people/staff-list">
              Staff list check
            </Link>
          ) : null
        }
      />

      {peopleTotal ? (
        <Panel
          id="people"
          title={`People who have left but still hold access (${peopleTotal})`}
          note="No leaver case is open for them. Somebody whose case is finished is here too, if an account was kept or has been added since."
          tone="red"
          actions={
            <Link href={`/register?flag=${FLAGS.leaverWithAccess}`} className="btn-secondary btn-sm">
              See every account of a leaver
            </Link>
          }
          head={
            <>
              <th>Person</th>
              <th>Leave date</th>
              <th>Live accounts</th>
              <th aria-label="Next step" />
            </>
          }
          footer={pager("people")}
        >
          {people.map((person) => (
            <tr key={person.id}>
              <td>
                <Link href={`/people/${person.id}`} className="link font-medium">
                  {person.fullName}
                </Link>
              </td>
              <td className="text-xs">{formatDate(person.leaveDate) || "—"}</td>
              <td className="tabular-nums">{person._count.accessRecords}</td>
              <td>
                {canWrite(user.role) ? (
                  <Link href={`/people/${person.id}/leaver`} className="link">
                    Start leaver process
                  </Link>
                ) : null}
                {person.leaverCases.map((last) => (
                  <Link key={last.id} href={`/leavers/${last.id}`} className="link block text-xs">
                    Last case closed {formatDate(last.closedAt)}
                  </Link>
                ))}
              </td>
            </tr>
          ))}
        </Panel>
      ) : null}

      <Panel
        id="cases"
        title={`Leaver cases (${casesTotal})`}
        empty="No leaver cases have been opened yet."
        head={
          <>
            <th>Person</th>
            <th>Status</th>
            <th>Opened</th>
            <th>By</th>
            <th>Accounts</th>
            <th>Outstanding</th>
            <th>Closed</th>
          </>
        }
        footer={pager("cases")}
      >
        {cases.map((leaverCase) => {
          const outstanding = leaverCase.actions.filter((a) => a.action === "PENDING").length;
          return (
            <tr key={leaverCase.id}>
              <td>
                <Link href={`/leavers/${leaverCase.id}`} className="link font-medium">
                  {leaverCase.person.fullName}
                </Link>
              </td>
              <td>
                <span
                  className={`badge ${
                    leaverCase.status === "OPEN"
                      ? "bg-amber-100 text-amber-800"
                      : "bg-emerald-100 text-emerald-800"
                  }`}
                >
                  {leaverCase.status.toLowerCase()}
                </span>
              </td>
              <td className="text-xs">{formatDateTime(leaverCase.openedAt)}</td>
              <td className="text-xs">{leaverCase.openedBy?.fullName ?? "—"}</td>
              <td className="tabular-nums">{leaverCase.actions.length}</td>
              <td className="tabular-nums">
                {outstanding ? (
                  <span className="text-red-600">{outstanding}</span>
                ) : (
                  <span className="text-emerald-600">0</span>
                )}
              </td>
              <td className="text-xs">{formatDateTime(leaverCase.closedAt) || "—"}</td>
            </tr>
          );
        })}
      </Panel>
    </>
  );
}
