import Link from "next/link";
import { notFound } from "next/navigation";
import type { AccountStatus, Prisma, StagedRow } from "@prisma/client";
import type { ReactNode } from "react";
import { prisma } from "@/lib/db";
import { requireUser, toActor } from "@/lib/auth/guards";
import { canEditVendor, canViewVendor } from "@/lib/auth/policy";
import {
  Alert,
  Card,
  EmptyState,
  PageHeader,
  STATUS_LABELS,
  Stat,
  StatusBadge,
  formatDate,
  formatDateTime,
} from "@/components/ui";
import {
  bulkStagedDecision,
  commitStagedBatch,
  discardStagedBatch,
  toggleMissing,
} from "@/app/actions/imports";
import { orderName } from "@/lib/import/columns";
import { describeOutcome, plannedOutcome, type Outcome } from "@/lib/import/outcome";
import {
  canCreateFor,
  EXACT_NAME,
  inSection,
  readView,
  stillUnmatched,
  viewQuery,
  type PreviewView,
  type Section,
} from "@/lib/import/preview";
import { IMPORT_READER, type HowRead, type StageSummary } from "@/lib/import/stage";
import { removalsFor, usedSinceRemoval } from "@/lib/import/still-listed";
import {
  AccountCell,
  ChangeList,
  Decide,
  PeopleList,
  PersonCell,
  RemoveTick,
  RowCell,
  SkipCell,
  dateText,
  readCanonical,
  type PreviewContext,
} from "./diff-rows";
import { KeepPlace } from "./keep-place";

export const dynamic = "force-dynamic";

const PAGE_SIZE = 100;

/** What each refusal means. Only these codes are ever shown, never text from the address bar. */
const PROBLEMS: Record<string, string> = {
  "not-staged": "This import had already been committed or discarded, so nothing was changed.",
  "old-preview":
    "This preview was made by an earlier version of the import, so it cannot be committed. Load the file again.",
  undecided:
    "Nothing was committed. Some accounts marked Removed are still in this file, and each needs an answer first.",
  stale:
    "Nothing was committed. The register has changed since this preview was made. Load the file again to see where things stand now.",
};

/**
 * The diff preview: what the file would add, change and remove, with every
 * decision that needs a person put in front of one. Nothing on this page has
 * touched the register yet.
 */
export default async function ImportPreviewPage({
  params,
  searchParams,
}: {
  params: Promise<{ batchId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { batchId } = await params;
  const query = await searchParams;
  const param = (key: string) => (typeof query[key] === "string" ? (query[key] as string) : null);
  const view = readView(param);
  const user = await requireUser();

  const batch = await prisma.importBatch.findUnique({
    where: { id: batchId },
    include: { vendor: true, instance: true, importedBy: true },
  });
  if (!batch) notFound();
  const actor = toActor(user);
  if (!canViewVendor(actor, batch.vendorId)) notFound();

  const summary = batch.summary as Partial<StageSummary> & { committed?: Partial<Outcome> };
  const upToDate = summary.reader === IMPORT_READER;
  const staged = batch.status === "STAGED";
  const overtakenBy = staged
    ? await prisma.importBatch.findFirst({
        where: {
          vendorId: batch.vendorId,
          instanceId: batch.instanceId,
          status: "COMMITTED",
          importedAt: { gt: batch.createdAt },
        },
        select: { id: true },
      })
    : null;
  const mayEdit = canEditVendor(actor, batch.vendorId) && staged;
  const editable = mayEdit && upToDate && !overtakenBy;

  // --- Counts, over whole sections rather than the page showing -------------
  const count = (section: Section, narrow: Prisma.StagedRowWhereInput = {}) =>
    prisma.stagedRow.count({ where: inSection(batchId, section, narrow) });
  const total = await together({
    still: count("still"),
    goneRows: count("gone"),
    absent: prisma.disappearedCandidate.count({ where: { batchId } }),
    new: count("new"),
    changed: count("changed"),
    people: upToDate ? count("people") : Promise.resolve(0),
    noted: upToDate ? count("noted") : Promise.resolve(0),
    unchanged: prisma.stagedRow.count({
      where: { batchId, diff: "UNCHANGED", statusQuestion: null },
    }),
    invalid: count("invalid"),
  });
  const { unanswered, nobody, planned } = await together({
    unanswered: count("still", { applyStatus: null }),
    nobody: prisma.stagedRow.count({ where: stillUnmatched(batchId) }),
    planned: editable
      ? plannedOutcome(batchId, {
          removedUnread: summary.removedUnread ?? 0,
          noLongerListed: summary.noLongerListed ?? 0,
        })
      : Promise.resolve(null),
  });
  const { goneRows, absent: missing, unchanged, ...toLookAt } = total;
  const gone = goneRows + missing;
  const matchesExactly =
    staged && unchanged > 0 && !gone && !summary.noLongerListed && !Object.values(toLookAt).some(Boolean);

  // --- The page of each section that is showing ------------------------------
  const rowsOf = (section: Section) =>
    prisma.stagedRow.findMany({
      where: inSection(batchId, section),
      orderBy: { rowNumber: "asc" },
      skip: (view[section] - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
    });
  const rows = await together({
    still: rowsOf("still"),
    gone: rowsOf("gone"),
    new: rowsOf("new"),
    changed: rowsOf("changed"),
    people: upToDate ? rowsOf("people") : Promise.resolve([]),
    noted: upToDate ? rowsOf("noted") : Promise.resolve([]),
    invalid: rowsOf("invalid"),
  });
  const recordIds = Object.values(rows)
    .flat()
    .flatMap((r) => r.matchedRecordId ?? []);
  const personIds = Object.values(rows)
    .flat()
    .flatMap((r) => [r.currentPersonId, r.decidedPersonId, r.matchedPersonId, r.suggestedPersonId])
    .flatMap((id) => id ?? []);
  const { absent, heldRecords, removals, named, everyone, creatable } = await together({
    // The other half of the "gone" section carries on where its rows run out.
    absent: prisma.disappearedCandidate.findMany({
      where: { batchId },
      include: { accessRecord: { include: { person: true } } },
      orderBy: [{ accessRecord: { matchKey: "asc" } }, { id: "asc" }],
      skip: Math.max(0, (view.gone - 1) * PAGE_SIZE - goneRows),
      take: PAGE_SIZE - rows.gone.length,
    }),
    heldRecords: prisma.accessRecord.findMany({
      where: { id: { in: recordIds } },
      select: { id: true, rawUsername: true, rawEmail: true, accountStatus: true, role: true },
    }),
    removals: removalsFor(rows.still.flatMap((r) => r.matchedRecordId ?? [])),
    named: prisma.person.findMany({
      where: { id: { in: personIds } },
      select: { id: true, fullName: true, primaryEmail: true },
    }),
    everyone: editable
      ? prisma.person.findMany({
          where: { mergedIntoId: null },
          orderBy: { fullName: "asc" },
          select: { id: true, fullName: true, primaryEmail: true },
        })
      : Promise.resolve([]),
    creatable: editable ? canCreateFor(prisma, batchId) : Promise.resolve({}),
  });
  const held = new Map(heldRecords.map((r) => [r.id, r]));
  const heldBy = (row: StagedRow) => held.get(row.matchedRecordId ?? "");
  // What the vendor's file says, or what is on record where it doesn't say.
  const roleOf = (row: StagedRow) => readCanonical(row).values?.role ?? heldBy(row)?.role;

  const problem = param("problem") ?? "";
  const context: PreviewContext = {
    editable,
    view: viewQuery(view),
    people: new Map(named.map((p) => [p.id, p])),
    unknownPersonRow: problem === "person" ? param("at") : null,
  };
  const batchFields = (
    <>
      <input type="hidden" name="batchId" value={batch.id} />
      <input type="hidden" name="view" value={context.view} />
    </>
  );
  const bulk = (action: string, label: string, section?: Section) => (
    <form action={bulkStagedDecision} key={action}>
      {batchFields}
      <input type="hidden" name="action" value={action} />
      {section ? <input type="hidden" name="section" value={section} /> : null}
      <button type="submit" className="btn-secondary btn-sm">
        {label}
      </button>
    </form>
  );
  const peopleButtons = async (section: Section) => {
    if (!editable) return null;
    const { exact, create, creating } = await together({
      exact: count(section, EXACT_NAME),
      create: count(section, creatable),
      creating: count(section, { createPerson: true }),
    });
    return (
      <div className="flex flex-wrap gap-2">
        {exact ? bulk("acceptExactNames", `Accept ${exact} exact name match${exact === 1 ? "" : "es"}`, section) : null}
        {create ? bulk("createAll", `Create people for ${create} unmatched`, section) : null}
        {creating ? bulk("cancelCreates", `Cancel ${creating} new ${creating === 1 ? "person" : "people"}`, section) : null}
      </div>
    );
  };
  const pager = (section: Section, of: number) => (
    <Pager section={section} total={of} view={view} batchId={batch.id} />
  );
  const removalText = (ticked: boolean) => (
    <span className="text-xs text-slate-500">
      {batch.status === "COMMITTED"
        ? ticked
          ? "Marked Removed"
          : "Left as it was"
        : ticked
          ? "Ticked for removal"
          : "Not ticked"}
    </span>
  );

  return (
    <>
      <PageHeader
        title={`Import preview — ${batch.vendor.name}`}
        subtitle={
          <>
            {batch.sourceFilename}
            {batch.instance ? ` · ${batch.instance.name}` : ""} · staged{" "}
            {formatDateTime(batch.createdAt)} by {batch.importedBy.fullName}
          </>
        }
        actions={
          <Link href="/import" className="btn-secondary">
            Back to imports
          </Link>
        }
      />
      {everyone.length ? <PeopleList people={everyone} /> : null}

      <div className="mb-4 space-y-3">
        {Object.hasOwn(PROBLEMS, problem) ? <Alert tone="error">{PROBLEMS[problem]}</Alert> : null}

        {batch.status === "COMMITTED" ? (
          <Alert tone="success" title="Committed">
            Applied {formatDateTime(batch.importedAt)}
            {summary.committed ? `: ${describeOutcome(summary.committed)}` : ""}.{" "}
            <Link href={`/register?vendorId=${batch.vendorId}`} className="link">
              View these accounts in the register
            </Link>
            .
          </Alert>
        ) : null}
        {batch.status === "DISCARDED" ? (
          <Alert tone="info" title="Discarded">
            This staged batch was thrown away. The register was not changed.
          </Alert>
        ) : null}
        {staged && !upToDate ? (
          <Alert tone="error" title="This preview is out of date">
            {PROBLEMS["old-preview"]}
          </Alert>
        ) : null}
        {staged && upToDate && overtakenBy ? (
          <Alert tone="error" title="This preview is out of date">
            <Link href={`/import/${overtakenBy.id}`} className="link">
              Another import
            </Link>{" "}
            for {batch.vendor.name} was committed after this one was staged, so this one can no longer be
            committed. Load the file again if it is still needed.
          </Alert>
        ) : null}
        {editable ? (
          <Alert tone="warn" title="Nothing has been committed yet">
            This is a preview of what would change. Review each section below, then commit or discard.
          </Alert>
        ) : null}
        {summary.warnings?.length ? (
          <Alert tone="warn" title="Worth checking">
            <ul className="list-disc space-y-1 pl-5">
              {summary.warnings.map((warning) => (
                <li key={warning}>{warning}</li>
              ))}
            </ul>
          </Alert>
        ) : null}
        {summary.howRead ? <HowItWasRead how={summary.howRead} /> : null}
      </div>

      <div className="mb-4 grid grid-cols-2 gap-3 md:grid-cols-3 lg:grid-cols-6">
        <Stat label="New" value={total.new} tone={total.new ? "good" : "default"} />
        <Stat label="Changed" value={total.changed} tone={total.changed ? "warn" : "default"} />
        <Stat label="Unchanged" value={unchanged} />
        <Stat label="Gone at the vendor" value={gone} tone={gone ? "danger" : "default"} />
        <Stat label="Removed, still listed" value={total.still} tone={total.still ? "danger" : "default"} />
        <Stat label="Could not be read" value={total.invalid} tone={total.invalid ? "danger" : "default"} />
      </div>

      {matchesExactly ? (
        <div className="mb-4">
          <Alert tone="success" title="This export matches the register exactly">
            Every row is already recorded with the same values, and nothing has gone missing.
            Committing this batch changes nothing — which is exactly what a repeat import of an
            unchanged export should do.
          </Alert>
        </div>
      ) : null}

      <KeepPlace renderedAt={Date.now()}>
        {/* --- Marked Removed here, but the vendor still has them --- */}
        {total.still ? (
          <Panel
            id="still-listed"
            title={`Marked Removed, but still in this file (${total.still})`}
            note="The register says these accounts are gone and the vendor says they are not. Put an account back if it really does still exist. Keep it as Removed if the vendor just hasn't caught up: it will be flagged until they stop listing it."
            tone="red"
            actions={
              editable ? (
                <div className="flex flex-wrap gap-2">
                  {bulk("putAllBack", "Put all back")}
                  {unanswered ? bulk("keepRemoved", "Keep the rest as Removed") : null}
                </div>
              ) : null
            }
            footer={pager("still", total.still)}
            head={
              <>
                <th>Account</th>
                <th>Marked Removed</th>
                <th>In this file</th>
                <th>What else changes</th>
                <th className="w-72">Person</th>
                <th>Decision</th>
              </>
            }
          >
            {rows.still.map((row) => {
              const { fileStatus, statusWord, lastLogin } = readCanonical(row);
              const id = row.matchedRecordId ?? "";
              const removal = removals.get(id);
              const used = usedSinceRemoval(lastLogin, removal);
              const backTo: AccountStatus = fileStatus ?? "ACTIVE";
              return (
                <tr key={row.id} id={`r-${row.id}`} className="scroll-mt-24">
                  <AccountCell row={row} account={heldBy(row)} />
                  <td className="text-xs">
                    {removal ? (
                      <>
                        {formatDate(removal.at)}
                        <div className="text-slate-500">by {removal.by}</div>
                      </>
                    ) : (
                      <span className="text-slate-500">Date not recorded</span>
                    )}
                  </td>
                  <td className="text-xs">
                    <div>{fileStatus ? `Listed as “${statusWord || STATUS_LABELS[fileStatus]}”` : "Listed"}</div>
                    <div className={used ? "font-semibold text-red-700" : "text-slate-500"}>
                      {lastLogin ? `Last login ${formatDate(lastLogin)}` : "No last login given"}
                      {used && removal ? ", on or after the day it was marked Removed" : ""}
                    </div>
                  </td>
                  <td>
                    <ChangeList row={row} />
                  </td>
                  <PersonCell row={row} context={context} />
                  <td>
                    {editable ? (
                      <div className="flex flex-wrap gap-1">
                        <Decide
                          row={row}
                          action="putBack"
                          context={context}
                          className={row.applyStatus === true ? "btn-primary btn-sm" : undefined}
                        >
                          {row.applyStatus === true ? "✓ " : ""}Put back as {STATUS_LABELS[backTo]}
                        </Decide>
                        <Decide
                          row={row}
                          action="keepRemoved"
                          context={context}
                          className={row.applyStatus === false ? "btn-primary btn-sm" : undefined}
                        >
                          {row.applyStatus === false ? "✓ " : ""}Keep as Removed
                        </Decide>
                      </div>
                    ) : (
                      <span className="text-xs text-slate-600">
                        {row.applyStatus === null
                          ? "Not answered"
                          : row.applyStatus
                            ? `Put back as ${STATUS_LABELS[backTo]}`
                            : "Kept as Removed"}
                      </span>
                    )}
                  </td>
                </tr>
              );
            })}
          </Panel>
        ) : null}

        {/* --- The one section that can remove access --- */}
        {gone ? (
          <Panel
            id="gone"
            title={`Gone at the vendor — confirm each removal (${gone})`}
            note="In the register, but missing from this file or listed in it as gone. That usually means the account was removed at source, but it can also mean a partial export. Nothing is removed unless you tick it."
            tone="amber"
            actions={
              editable ? (
                <div className="flex gap-2">
                  {bulk("confirmAllRemovals", "Tick all")}
                  {planned?.removed ? bulk("clearAllRemovals", "Untick all") : null}
                </div>
              ) : null
            }
            footer={pager("gone", gone)}
            head={
              <>
                <th>Account</th>
                <th>Why it is listed</th>
                <th>Role</th>
                <th>Status now</th>
                <th className="w-72">Person</th>
                <th>Decision</th>
              </>
            }
          >
            {rows.gone.map((row) => {
              const record = heldBy(row);
              return (
                <tr key={row.id} id={`r-${row.id}`} className={`scroll-mt-24 ${row.applyStatus ? "bg-red-50" : ""}`}>
                  <AccountCell row={row} account={record} />
                  <td className="text-xs">Listed as “{readCanonical(row).statusWord}”</td>
                  <td className="text-sm">{record?.role || "—"}</td>
                  <td>{record ? <StatusBadge status={record.accountStatus} /> : null}</td>
                  <PersonCell row={row} context={context} />
                  <td>
                    {editable ? (
                      <Decide
                        row={row}
                        action="toggleRemoval"
                        context={context}
                        button={<RemoveTick on={Boolean(row.applyStatus)} />}
                      />
                    ) : (
                      removalText(Boolean(row.applyStatus))
                    )}
                  </td>
                </tr>
              );
            })}
            {absent.map(({ id, accessRecordId, accessRecord, confirmRemove }) => (
              <tr key={id} id={`r-${id}`} className={`scroll-mt-24 ${confirmRemove ? "bg-red-50" : ""}`}>
                <td>
                  <Link href={`/register/${accessRecordId}`} className="link font-mono text-xs">
                    {accessRecord.rawUsername || accessRecord.rawEmail}
                  </Link>
                </td>
                <td className="text-xs">Not in this file</td>
                <td className="text-sm">{accessRecord.role || "—"}</td>
                <td>
                  <StatusBadge status={accessRecord.accountStatus} />
                </td>
                <td className="text-sm">
                  {accessRecord.person?.fullName ?? <span className="text-xs text-slate-500">Unmatched</span>}
                </td>
                <td>
                  {editable ? (
                    <form action={toggleMissing}>
                      <input type="hidden" name="candidateId" value={id} />
                      <input type="hidden" name="view" value={context.view} />
                      <RemoveTick on={confirmRemove} />
                    </form>
                  ) : (
                    removalText(confirmRemove)
                  )}
                </td>
              </tr>
            ))}
          </Panel>
        ) : null}

        {/* --- New --- */}
        <Panel
          id="new"
          title={`New accounts (${total.new})`}
          actions={await peopleButtons("new")}
          footer={pager("new", total.new)}
          empty="No new accounts in this file."
          head={
            <>
              <th className="w-12">Row</th>
              <th>Account</th>
              <th>Role</th>
              <th>Status</th>
              <th>Last login</th>
              <th className="w-80">Person</th>
              <th className="w-20">Skip</th>
            </>
          }
        >
          {rows.new.map((row) => {
            const { values = {}, states = {} } = readCanonical(row);
            return (
              <tr key={row.id} id={`r-${row.id}`} className={`scroll-mt-24 ${row.skip ? "opacity-50" : ""}`}>
                <RowCell row={row} />
                <AccountCell row={row} />
                <td className="text-sm">{values.role || "—"}</td>
                <td>
                  <StatusBadge status={(values.accountStatus as AccountStatus) ?? "ACTIVE"} />
                </td>
                <td className="whitespace-nowrap text-xs text-slate-600">
                  {dateText("lastLogin", values.lastLogin, states.lastLoginState)}
                </td>
                <PersonCell row={row} context={context} />
                <SkipCell row={row} context={context} />
              </tr>
            );
          })}
        </Panel>

        {/* --- Changed --- */}
        <Panel
          id="changed"
          title={`Changed accounts (${total.changed})`}
          actions={await peopleButtons("changed")}
          footer={pager("changed", total.changed)}
          empty="No existing accounts changed."
          head={
            <>
              <th className="w-12">Row</th>
              <th>Account</th>
              <th>Role</th>
              <th>What changes</th>
              <th className="w-80">Person</th>
              <th className="w-20">Skip</th>
            </>
          }
        >
          {rows.changed.map((row) => (
            <tr key={row.id} id={`r-${row.id}`} className={`scroll-mt-24 ${row.skip ? "opacity-50" : ""}`}>
              <RowCell row={row} />
              <AccountCell row={row} account={heldBy(row)} />
              <td className="text-sm">{roleOf(row) || "—"}</td>
              <td>
                <ChangeList row={row} />
              </td>
              <PersonCell row={row} context={context} />
              <SkipCell row={row} context={context} />
            </tr>
          ))}
        </Panel>

        {/* --- Unchanged, but with something to look at --- */}
        {total.people ? (
          <Panel
            id="people"
            title={`Account unchanged, but check the person (${total.people})`}
            actions={await peopleButtons("people")}
            footer={pager("people", total.people)}
            head={
              <>
                <th className="w-12">Row</th>
                <th>Account</th>
                <th>Role</th>
                <th className="w-96">Person</th>
              </>
            }
          >
            {rows.people.map((row) => (
              <tr key={row.id} id={`r-${row.id}`} className="scroll-mt-24">
                <RowCell row={row} />
                <AccountCell row={row} account={heldBy(row)} />
                <td className="text-sm">{roleOf(row) || "—"}</td>
                <PersonCell row={row} context={context} />
              </tr>
            ))}
          </Panel>
        ) : null}
        {total.noted ? (
          <Panel
            id="noted"
            title={`Account unchanged, but not everything was used (${total.noted})`}
            footer={pager("noted", total.noted)}
            head={
              <>
                <th className="w-12">Row</th>
                <th>Account</th>
                <th>Role</th>
              </>
            }
          >
            {rows.noted.map((row) => (
              <tr key={row.id} id={`r-${row.id}`} className="scroll-mt-24">
                <RowCell row={row} />
                <AccountCell row={row} account={heldBy(row)} />
                <td className="text-sm">{roleOf(row) || "—"}</td>
              </tr>
            ))}
          </Panel>
        ) : null}

        {total.invalid ? (
          <Panel
            id="unread"
            title={`Rows that could not be read (${total.invalid})`}
            footer={pager("invalid", total.invalid)}
            head={
              <>
                <th>Row</th>
                <th>Problem</th>
                <th>What the row says</th>
              </>
            }
          >
            {rows.invalid.map((row) => (
              <tr key={row.id}>
                <td className="tabular-nums">{row.rowNumber}</td>
                <td className="max-w-xl text-sm text-red-700">{row.errors.join(" ")}</td>
                <td className="break-all font-mono text-[11px] text-slate-500">
                  {JSON.stringify(row.raw).slice(0, 160)}
                </td>
              </tr>
            ))}
          </Panel>
        ) : null}
      </KeepPlace>

      {/* --- Commit --- */}
      {mayEdit ? (
        <Card className="mt-6" title={editable ? "Commit" : "Discard"}>
          <div className="card-body space-y-3">
            {editable && unanswered ? (
              <Alert tone="error">
                <Link href="#still-listed" className="link">
                  {unanswered} account{unanswered === 1 ? "" : "s"} marked Removed
                </Link>{" "}
                {unanswered === 1 ? "is" : "are"} still in this file. Say what to do with{" "}
                {unanswered === 1 ? "it" : "each of them"} before committing.
              </Alert>
            ) : null}
            {editable && nobody ? (
              <Alert tone="info">
                {nobody} of the accounts above will stay unmatched to a person and be flagged for
                follow-up. That is fine — the register never guesses who an account belongs to. Use the
                buttons beside {nobody === 1 ? "it" : "them"} if you would rather say now.
              </Alert>
            ) : null}
            {planned ? (
              <p className="text-sm text-slate-600">
                <span className="font-medium text-slate-900">What this will do:</span>{" "}
                {describeOutcome(planned)}. It either all happens or none of it does.
              </p>
            ) : null}

            <div className="flex gap-2">
              {editable ? (
                <form action={commitStagedBatch}>
                  {batchFields}
                  <button type="submit" className="btn-primary" disabled={unanswered > 0}>
                    Commit this import
                  </button>
                </form>
              ) : null}
              <form action={discardStagedBatch}>
                {batchFields}
                <button type="submit" className="btn-secondary">
                  Discard
                </button>
              </form>
            </div>
          </div>
        </Card>
      ) : null}
    </>
  );
}

/** Start named queries at the same time and wait for them all. */
async function together<T extends Record<string, PromiseLike<unknown>>>(
  queries: T,
): Promise<{ [K in keyof T]: Awaited<T[K]> }> {
  const results = await Promise.all(
    Object.entries(queries).map(async ([key, query]) => [key, await query] as const),
  );
  return Object.fromEntries(results) as { [K in keyof T]: Awaited<T[K]> };
}

function Panel({
  id,
  title,
  note,
  tone,
  actions,
  head,
  footer,
  empty,
  children,
}: {
  id: string;
  title: string;
  note?: string;
  tone?: "red" | "amber";
  actions?: ReactNode;
  head: ReactNode;
  footer?: ReactNode;
  empty?: string;
  children: ReactNode;
}) {
  const blank = Array.isArray(children) && children.length === 0;
  return (
    <div id={id} className="mb-4 scroll-mt-24">
      <Card title={title} actions={actions} className={`overflow-hidden ${tone === "red" ? "border-red-300" : ""}`}>
        {note ? (
          <p
            className={`border-b px-5 py-2 text-xs ${
              tone === "red" ? "border-red-200 bg-red-50 text-red-900" : "border-slate-200 bg-amber-50 text-amber-900"
            }`}
          >
            {note}
          </p>
        ) : null}
        {blank && empty ? (
          <EmptyState>{empty}</EmptyState>
        ) : (
          <div className="overflow-x-auto">
            <table className="table">
              <thead>
                <tr>{head}</tr>
              </thead>
              <tbody>{children}</tbody>
            </table>
          </div>
        )}
        {footer}
      </Card>
    </div>
  );
}

function Pager({
  section,
  total,
  view,
  batchId,
}: {
  section: Section;
  total: number;
  view: PreviewView;
  batchId: string;
}) {
  const pages = Math.ceil(total / PAGE_SIZE);
  if (pages <= 1) return null;
  const page = view[section];
  const anchor = { still: "still-listed", invalid: "unread" }[section as string] ?? section;
  const to = (target: number) =>
    `/import/${batchId}?${viewQuery({ ...view, [section]: target })}#${anchor}`;
  return (
    <div className="flex items-center justify-between gap-3 px-5 py-3 text-xs text-slate-600">
      <span>
        {Math.min((page - 1) * PAGE_SIZE + 1, total)}–{Math.min(page * PAGE_SIZE, total)} of {total}
      </span>
      <span className="flex gap-2">
        {page > 1 ? (
          <Link href={to(page - 1)} className="btn-secondary btn-sm">
            Previous
          </Link>
        ) : null}
        {page < pages ? (
          <Link href={to(page + 1)} className="btn-secondary btn-sm">
            Next
          </Link>
        ) : null}
      </span>
    </div>
  );
}

/** How each column was understood, kept with the batch so it can be checked later. */
function HowItWasRead({ how }: { how: HowRead }) {
  const lines: ReactNode[] = [];
  if (how.status) {
    lines.push(
      <>
        <span className="font-medium">{how.status.header}</span>:{" "}
        {how.status.words
          .map((w) => `${w.value ? `“${w.value}”` : "empty"} is ${STATUS_LABELS[w.status]} (${w.count})`)
          .join(", ")}
        .
      </>,
    );
  }
  for (const date of how.dates) {
    lines.push(
      <>
        <span className="font-medium">{date.header}</span> is written {orderName(date.order)}
        {date.proven ? ", as its own dates show" : ", as chosen"}.
      </>,
    );
  }
  for (const { field, header, count, means } of how.empties) {
    lines.push(
      <>
        An empty cell in <span className="font-medium">{header}</span>{" "}
        {means === "never"
          ? `was read as ${field === "lastLogin" ? "never signed in" : "does not expire"}`
          : "changed nothing that was already recorded"}{" "}
        ({count}).
      </>,
    );
  }
  if (how.combined.accounts) {
    lines.push(
      `${how.combined.rows} rows describe ${how.combined.accounts} account${how.combined.accounts === 1 ? "" : "s"} ` +
        `between them, so they were combined.`,
    );
  }
  if (!lines.length) return null;
  return (
    <details className="rounded-md border border-slate-200 bg-white px-4 py-2 text-sm">
      <summary className="cursor-pointer font-medium text-slate-700">How this file was read</summary>
      <ul className="mt-2 list-disc space-y-1 pl-5 text-xs text-slate-600">
        {lines.map((line, index) => (
          <li key={index}>{line}</li>
        ))}
      </ul>
    </details>
  );
}
