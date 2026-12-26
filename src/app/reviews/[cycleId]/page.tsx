import Link from "next/link";
import { notFound } from "next/navigation";
import { prisma } from "@/lib/db";
import { requireUser, toActor } from "@/lib/auth/guards";
import { aggregateScope, canEditVendor, isAdmin, vendorScope } from "@/lib/auth/policy";
import { flagNewLeavers } from "@/lib/flags";
import { REVIEW_LISTS, reviewQuery, type ReviewedAccount } from "@/lib/list-queries";
import { one, toQueryString, type SearchParams } from "@/lib/register-query";
import { readPages } from "@/lib/section-pages";
import { getSettings } from "@/lib/settings";
import { KeepPlace } from "@/components/keep-place";
import { SectionPager } from "@/components/panel";
import { SlowButton } from "@/components/slow-button";
import { TickBox } from "@/components/tick-box";
import { Alert, Card, EmptyState, PageHeader, Refusal, Stat, formatDate } from "@/components/ui";
import { closeReviewCycle } from "@/app/actions/reviews";
import { ReviewItem } from "./review-item";

export const dynamic = "force-dynamic";

const PAGE_SIZE = 50;
type List = (typeof REVIEW_LISTS)[number];

type Props = { params: Promise<{ cycleId: string }>; searchParams: Promise<SearchParams> };

export default async function ReviewCyclePage({ params, searchParams }: Props) {
  const { cycleId } = await params;
  const query = await searchParams;
  const user = await requireUser();
  const actor = toActor(user);
  const scope = vendorScope(actor);

  const cycle = await prisma.reviewCycle.findUnique({
    where: { id: cycleId },
    include: { openedBy: true },
  });
  if (!cycle) notFound();
  await flagNewLeavers();

  // Whose figures these are: everybody's, or only those of the vendors this person owns.
  const { vendorOwnerAggregateAccess } = await getSettings();
  const counted = aggregateScope(actor, vendorOwnerAggregateAccess);
  const vendors = await progressByVendor(cycleId, counted);
  const total = sum(vendors, (v) => v.total);
  const done = sum(vendors, (v) => v.done);
  const outstanding = total - done;

  // An answer that was not saved. Its account may be anywhere by now, because somebody else
  // has answered, so it is shown at the top instead of in its list, to be answered again.
  const problem = one(query, "problem");
  const everything = reviewQuery(cycleId, scope, {});
  const refused = problem
    ? await prisma.reviewItem.findFirst({ ...everything, where: { ...everything.where, id: one(query, "at") ?? "" } })
    : null;
  const again = problem === "changed" ? refused : null;

  // What this person may look at, which can be one vendor out of several.
  const vendorId = one(query, "vendor");
  const mayOpen = (id: string) => !scope || scope.includes(id);
  const picked = vendors.filter((v) => mayOpen(v.id) && (!vendorId || v.id === vendorId));
  const size: Record<List, number> = {
    todo: sum(picked, (v) => v.total - v.done),
    done: sum(picked, (v) => v.done),
  };
  if (again && picked.some((v) => v.id === again.accessRecord.vendorId)) size[again.outcome ? "done" : "todo"] -= 1;
  const pages = readPages(REVIEW_LISTS, (list) => one(query, list), { rowsIn: (list) => size[list], size: PAGE_SIZE });

  const shared = reviewQuery(cycleId, scope, query);
  const show = (list: List) =>
    prisma.reviewItem.findMany({
      ...shared,
      where: { ...shared.where, outcome: list === "todo" ? null : { not: null }, NOT: { id: again?.id ?? "" } },
      // Somebody who pressed the wrong thing finds it at the top.
      ...(list === "done" ? { orderBy: [{ reviewedAt: "desc" as const }, { id: "asc" as const }] } : {}),
      skip: (pages[list] - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
    });
  const [todoItems, doneItems] = await Promise.all([show("todo"), show("done")]);

  const address = (changes: SearchParams = {}) =>
    toQueryString({
      vendor: vendorId,
      ...Object.fromEntries(REVIEW_LISTS.flatMap((list) => (pages[list] > 1 ? [[list, String(pages[list])]] : []))),
      ...changes,
    });
  const open = cycle.status === "OPEN";
  const overdue = open && cycle.dueAt < new Date();

  const card = (item: ReviewedAccount) => (
    <ReviewItem
      item={item}
      cycle={cycle}
      view={address()}
      editable={open && canEditVendor(actor, item.accessRecord.vendorId)}
    />
  );
  const list = (key: List, title: string, items: ReviewedAccount[]) =>
    size[key] ? (
      <div id={key} className="mb-6 scroll-mt-24">
        <h2 className="mb-2 text-sm font-semibold text-slate-700">
          {title} ({size[key]})
        </h2>
        <div className="space-y-3">
          {items.map((item) => (
            // Not the same id in both, because an account that has been answered is not to be
            // followed to where it goes: the next one takes its place.
            <div key={item.id} id={`${key}-${item.id}`} className="scroll-mt-24">
              {card(item)}
            </div>
          ))}
        </div>
        <SectionPager
          page={pages[key]}
          total={size[key]}
          size={PAGE_SIZE}
          href={(page) => `/reviews/${cycleId}?${address({ [key]: String(page) })}#${key}`}
        />
      </div>
    ) : null;

  return (
    <>
      <PageHeader
        title={cycle.name}
        subtitle={`${cycle.type.toLowerCase()} review · due ${formatDate(cycle.dueAt)}${
          cycle.openedBy ? ` · opened by ${cycle.openedBy.fullName}` : ""
        }`}
        actions={
          <>
            <Link href="/reviews" className="btn-secondary">
              All cycles
            </Link>
            {(["csv", "xlsx"] as const).map((format) => (
              <a
                key={format}
                className="btn-secondary"
                href={`/api/export/review?${toQueryString({ cycleId, vendor: vendorId, format })}`}
              >
                Export {format === "csv" ? "CSV" : "Excel"}
              </a>
            ))}
          </>
        }
      />

      {problem ? (
        <Refusal title={`Nothing was saved${refused ? ` for ${nameOf(refused)}` : ""}`}>
          {problem === "closed" ? (
            <>
              This review was closed before your answer was saved, so your answer is not part of it. If the account
              should be removed, that can still be done{" "}
              {refused ? (
                <Link href={`/register/${refused.accessRecordId}`} className="link">
                  on the account itself
                </Link>
              ) : (
                "on the account itself"
              )}
              .
            </>
          ) : (
            "The account, or the answer for it, has changed since you opened the page. It is at the top of this page as it is now. Check it there, then answer again."
          )}
        </Refusal>
      ) : null}
      {again ? (
        <div id="refused" tabIndex={-1} className="mb-6 scroll-mt-24">
          {card(again)}
        </div>
      ) : null}

      {!open ? (
        <div className="mb-4">
          <Alert tone="success" title="Cycle closed">
            Closed {formatDate(cycle.closedAt)}. The export is the audit record for this review. It has every
            account, including any that nobody reviewed.
          </Alert>
        </div>
      ) : overdue && (outstanding || !counted) ? (
        <div className="mb-4">
          <Alert tone="error" title="Overdue">
            This cycle passed its due date of {formatDate(cycle.dueAt)}
            {outstanding
              ? ` with ${counted ? `${outstanding} of your accounts` : accounts(outstanding)} still unreviewed.`
              : ". Every account has been reviewed, so it can be closed."}
          </Alert>
        </div>
      ) : null}

      <div className="mb-4 grid grid-cols-2 gap-3 md:grid-cols-4">
        <Stat label={counted ? "Your accounts" : "Accounts in cycle"} value={total} />
        <Stat label="Reviewed" value={done} tone={outstanding ? "default" : "good"} />
        <Stat label="Outstanding" value={outstanding} tone={outstanding ? "warn" : "good"} />
        <Stat label={counted ? "Your vendors" : "Vendors"} value={vendors.length} />
      </div>

      <Card title="Progress by vendor" className="mb-4 overflow-hidden">
        <div className="overflow-x-auto">
          <table className="table">
            <thead>
              <tr>
                <th>Vendor</th>
                <th>Reviewed</th>
                <th>Total</th>
                <th>Progress</th>
              </tr>
            </thead>
            <tbody>
              {vendors.map((vendor) => (
                <tr key={vendor.id}>
                  <td className="font-medium">
                    {mayOpen(vendor.id) ? (
                      <Link href={`/reviews/${cycleId}?vendor=${vendor.id}`} className="link">
                        {vendor.name}
                      </Link>
                    ) : (
                      vendor.name
                    )}
                  </td>
                  <td className="tabular-nums">{vendor.done}</td>
                  <td className="tabular-nums">{vendor.total}</td>
                  <td>
                    <div className="h-2 w-40 overflow-hidden rounded-full bg-slate-200">
                      <div
                        className="h-full rounded-full bg-emerald-500"
                        style={{ width: `${(vendor.done / vendor.total) * 100}%` }}
                      />
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      {open && isAdmin(user.role) ? (
        <Card title="Close this review" className="mb-4">
          <form action={closeReviewCycle} className="card-body flex flex-wrap items-center justify-between gap-3">
            <input type="hidden" name="cycleId" value={cycleId} />
            <div className="text-sm text-slate-600">
              {outstanding ? (
                <label className="flex items-center gap-2 font-medium text-slate-900">
                  <TickBox name="force" value="1" required />
                  Close it with {accounts(outstanding)} not reviewed
                </label>
              ) : (
                <p className="font-medium text-slate-900">Every account has been reviewed.</p>
              )}
              <p className="mt-1 text-xs">Once it is closed, answers cannot be added or changed.</p>
            </div>
            <SlowButton working="Closing…" className="btn-primary">
              Close cycle
            </SlowButton>
          </form>
        </Card>
      ) : null}

      {vendorId ? (
        <p className="mb-4 text-sm text-slate-600">
          Showing only {picked[0]?.name ?? "a vendor with nothing for you to look at"}.{" "}
          <Link href={`/reviews/${cycleId}`} className="link">
            Show every vendor
          </Link>
        </p>
      ) : null}

      {size.todo + size.done === 0 && !again ? (
        <Card>
          <EmptyState>Nothing in this cycle is assigned to the vendors you can act on.</EmptyState>
        </Card>
      ) : null}

      <KeepPlace renderedAt={Date.now()}>
        {open && size.todo && todoItems.some((item) => canEditVendor(actor, item.accessRecord.vendorId)) ? (
          <p className="mb-3 text-xs text-slate-500">
            &ldquo;Remove&rdquo; sets the account to Removed in the register. Changing it afterwards puts the
            account back, unless a leaver case or another review still says it is gone. &ldquo;Downgrade&rdquo;
            records the decision: apply the new permission on the account itself once the vendor has actioned it.
          </p>
        ) : null}
        {list("todo", open ? (scope ? "Your accounts still to review" : "Still to review") : "Not reviewed", todoItems)}
        {list("done", scope ? "Your accounts already reviewed" : "Reviewed", doneItems)}
      </KeepPlace>
    </>
  );
}

const sum = <T,>(rows: T[], of: (row: T) => number) => rows.reduce((n, row) => n + of(row), 0);
const accounts = (n: number) => `${n} account${n === 1 ? "" : "s"}`;
const nameOf = ({ accessRecord: { rawUsername, rawEmail, vendor } }: ReviewedAccount) =>
  `${rawUsername || rawEmail} at ${vendor.name}`;

async function progressByVendor(cycleId: string, scope: string[] | null) {
  const items = await prisma.reviewItem.findMany({
    where: { cycleId, ...(scope ? { accessRecord: { vendorId: { in: scope } } } : {}) },
    select: { outcome: true, accessRecord: { select: { vendorId: true, vendor: { select: { name: true } } } } },
  });
  const vendors = new Map<string, { id: string; name: string; total: number; done: number }>();
  for (const { outcome, accessRecord } of items) {
    const { vendorId: id, vendor } = accessRecord;
    const entry = vendors.get(id) ?? { id, name: vendor.name, total: 0, done: 0 };
    entry.total += 1;
    if (outcome) entry.done += 1;
    vendors.set(id, entry);
  }
  return [...vendors.values()].sort((a, b) => a.name.localeCompare(b.name));
}
