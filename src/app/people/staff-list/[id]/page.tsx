import Link from "next/link";
import { notFound } from "next/navigation";
import type { Prisma } from "@prisma/client";
import type { ReactNode } from "react";
import { answerStaffList, applyStaffListCheck, discardStaffListCheck } from "@/app/actions/staff";
import { KeepPlace } from "@/components/keep-place";
import { Panel, SectionPager } from "@/components/panel";
import { SlowButton } from "@/components/slow-button";
import { TickBox } from "@/components/tick-box";
import { AccessDenied, Alert, Card, PageHeader, Refusal, Stat, countRows, formatDateTime } from "@/components/ui";
import { requireUser } from "@/lib/auth/guards";
import { canViewStaffLists, isAdmin } from "@/lib/auth/policy";
import { prisma } from "@/lib/db";
import { fingerprint } from "@/lib/edits";
import { peopleStillHere } from "@/lib/flags";
import { orderName } from "@/lib/import/columns";
import { listRows } from "@/lib/import/normalise";
import { one, type SearchParams } from "@/lib/register-query";
import { pagesQuery, readPages } from "@/lib/section-pages";
import { planStaffList, takesDecision, type PlannedPerson, type StaffListSummary } from "@/lib/staff/check";
import { STAFF_FIELDS } from "@/lib/staff/columns";
import {
  CHECKS,
  checkPath,
  describeEffects,
  describeLeaveDate,
  describeLeaveDates,
  EFFECT_ORDER,
  effectTitle,
  NOT_STAFF,
  SECTIONS,
} from "@/lib/staff/preview";
import { spellDay } from "@/lib/staff/read";
import type { Effect, Section } from "@/lib/staff/settle";
import { reasonsGiven } from "@/lib/staff/standing";
import { Answers, type Answer } from "./answers";
import { Candidate, HEADINGS, LineRow, type Line } from "./lines";

export const dynamic = "force-dynamic";

const PAGE_SIZE = 50;

/** What each refusal means. Only these codes are ever shown, never text from the address bar. */
const PROBLEMS: Record<string, string> = {
  nobody: "Nothing was saved, because nobody was ticked who can be answered for.",
  reason: "Nothing was saved. Say why they still work here: they stay flagged, and whoever sees that has to be able to tell.",
  taken: "Nothing was saved. That person on the list is already somebody else in the register, so undo that answer first.",
  forgotten: "Nothing was saved. Names from the list are only kept for a day or two, and that one has gone. Load the list again to see it.",
  applied: "Nothing was changed, because this list had already been applied. This is what it did.",
  older: "Nothing was applied. The register has since been checked against a newer list.",
  changed: "Nothing was applied. Something has changed since this page was opened. This is how it stands now.",
  warnings: "Nothing was applied. Say that you have checked the warnings first.",
};

const STILL_HERE: Answer = { decision: "HERE", label: "They still work here", needsReason: true };
const LEFT: Answer = { decision: "LEFT", label: "Left" };
const NOT_STAFF_ANSWERS: Answer[] = Object.entries(NOT_STAFF).map(([decision, label]) => ({ decision, label }));

type Layout = { title: string; note?: string; tone?: "red" | "amber"; answers?: Answer[] };
const LAYOUT: Record<Section, Layout> = {
  left: {
    title: "Left, according to the list",
    note: "Applying the list marks them as Left, so any account they still have is flagged as a leaver's. If the list is wrong about somebody, say why. They stay flagged until a list agrees with you.",
    tone: "red",
    answers: [STILL_HERE, { decision: "CONTRACTOR", label: NOT_STAFF.CONTRACTOR }],
  },
  missing: {
    title: "Not on the list",
    note: "Lists leave people out for all sorts of reasons, so nobody here is marked as Left unless you say so. Anybody you say nothing about is flagged as not on the staff list, and so is anybody you say still works here, until a list has them.",
    tone: "amber",
    answers: [LEFT, STILL_HERE, ...NOT_STAFF_ANSWERS],
  },
  unclear: {
    title: "On the list, but not clear",
    note: "Somebody who knows them has to say. Nothing happens to anybody you do not answer for.",
    tone: "amber",
    answers: [{ decision: "HERE", label: "Works here" }, LEFT, ...NOT_STAFF_ANSWERS],
  },
  back: {
    title: "Marked as Left, but on the list as working here",
    note: "They may have come back, or the list may include people who have gone. They stay as Left unless you say otherwise.",
    tone: "amber",
    answers: [{ decision: "HERE", label: "Works here again" }],
  },
  edited: {
    title: "Changed since the list was loaded",
    note: "Their address or employee number has been edited, or they have been merged, so what the list says may be about somebody else. Load it again to check them. Your other answers are kept.",
    tone: "amber",
  },
  here: { title: "Works here, as expected" },
  agreed: { title: "Nothing to change" },
};

type Props = { params: Promise<{ id: string }>; searchParams: Promise<SearchParams> };

/**
 * What a staff list says about the people in the register, and what to do about
 * it. Nothing here has happened until the list is applied. After that, this is
 * the record of what it did.
 */
export default async function StaffListCheckPage({ params, searchParams }: Props) {
  const { id } = await params;
  const query = await searchParams;
  const user = await requireUser();
  if (!canViewStaffLists(user.role)) return <AccessDenied need="Admin or auditor" />;

  const check = await prisma.staffListCheck.findUnique({
    where: { id },
    include: { loadedBy: { select: { fullName: true } }, appliedBy: { select: { fullName: true } } },
  });
  if (!check) notFound();
  const summary = check.summary as unknown as StaffListSummary & { acceptedWarnings?: string[] };
  const problem = one(query, "problem") ?? "";

  return (
    <>
      <PageHeader
        title={`Staff list for ${spellDay(check.listDate)}`}
        subtitle={`${check.sourceFilename} · ${countRows(check.rowCount)} · loaded ${formatDateTime(check.loadedAt)} by ${check.loadedBy.fullName}`}
        actions={
          <Link href={CHECKS} className="btn-secondary">
            Back to staff lists
          </Link>
        }
      />
      {Object.hasOwn(PROBLEMS, problem) ? <Refusal>{PROBLEMS[problem]}</Refusal> : null}
      {check.appliedAt ? (
        <Applied check={{ ...check, summary }} query={query} />
      ) : (
        <Waiting check={{ ...check, summary }} query={query} mayEdit={isAdmin(user.role)} />
      )}
    </>
  );
}

type CheckProps = {
  check: {
    id: string;
    listDate: Date;
    rowCount: number;
    summary: StaffListSummary & { acceptedWarnings?: string[] };
    appliedAt: Date | null;
    appliedBy: { fullName: string } | null;
  };
  query: SearchParams;
};

// ---------------------------------------------------------------------------
// Before it is applied
// ---------------------------------------------------------------------------

async function Waiting({ check, query, mayEdit }: CheckProps & { mayEdit: boolean }) {
  const { people, warnings, key } = await planStaffList(check);
  const inSection = (section: Section) => people.filter((p) => p.section === section);
  const count = (section: Section) => inSection(section).length;
  const unanswered = people.filter((p) => p.effect === "unanswered").length;
  const pages = readPages(SECTIONS, (section) => one(query, section), { rowsIn: count, size: PAGE_SIZE });
  const view = pagesQuery(pages);
  const shown = new Map(
    SECTIONS.map((section) => [
      section,
      inSection(section).slice((pages[section] - 1) * PAGE_SIZE, pages[section] * PAGE_SIZE),
    ]),
  );
  const [names, notes] = await Promise.all([
    namesOf([...shown.values()].flat()),
    reasonsGiven([...shown.values()].flat().filter((p) => p.missingSince).map((p) => p.person.id)),
  ]);

  const fields = (
    <>
      <input type="hidden" name="checkId" value={check.id} />
      <input type="hidden" name="view" value={view} />
    </>
  );
  const sameButton = (id: string, answer: "yes" | "no" | "undo", label: string) => (
    <SlowButton
      name="same"
      value={`${id} ${answer}`}
      working="Saving…"
      formNoValidate
      className="btn-secondary btn-sm"
    >
      {label}
    </SlowButton>
  );

  const question = (p: PlannedPerson) => {
    if (!p.candidate) return null;
    if (p.samePerson === null) {
      return (
        <div className="mt-1 text-xs">
          Is this them? <Candidate entry={p.candidate} />
          {p.candidate.why ? <div>{p.candidate.why}</div> : null}
          {mayEdit ? (
            <div className="mt-1 flex gap-2">
              {sameButton(p.id, "yes", "Same person")}
              {sameButton(p.id, "no", "Somebody else")}
            </div>
          ) : null}
        </div>
      );
    }
    return (
      <div className="mt-1 text-xs">
        {p.samePerson ? "The same person as" : "Not"} <Candidate entry={p.candidate} />
        {mayEdit ? <div className="mt-1">{sameButton(p.id, "undo", "Undo")}</div> : null}
      </div>
    );
  };

  const section = (key: Section) => {
    const total = count(key);
    if (!total) return null;
    const { title, note, tone, answers } = LAYOUT[key];
    const answerable = mayEdit && answers !== undefined;
    const panel = (
      <Panel
        id={key}
        title={`${title} (${total})`}
        note={note}
        tone={tone}
        toolbar={
          answerable ? <Answers answers={answers} clearable={inSection(key).some((p) => p.decision)} /> : null
        }
        head={
          <>
            {answerable ? <th className="w-10" aria-label="Choose" /> : null}
            {HEADINGS}
          </>
        }
        footer={
          <SectionPager
            page={pages[key]}
            total={total}
            size={PAGE_SIZE}
            href={(page) => `${checkPath(check.id)}?${pagesQuery({ ...pages, [key]: page })}#${key}`}
          />
        }
      >
        {shown.get(key)!.map((p) => (
          <LineRow
            key={p.id}
            line={p}
            names={names}
            tick={answerable ? takesDecision(p) : undefined}
            known={
              p.missingSince ? (
                <div className="text-[11px] text-amber-700">
                  Flagged since the list for {spellDay(p.missingSince)}
                  {notes.has(p.person.id) ? `: “${notes.get(p.person.id)}”` : ""}
                </div>
              ) : null
            }
            question={question(p)}
            extra={
              <>
                {p.lapsed ? (
                  <div className="text-xs text-amber-700">
                    Somebody answered for them, but their record has been changed since.
                  </div>
                ) : null}
                <AlsoRecorded person={p} />
              </>
            }
          />
        ))}
      </Panel>
    );
    // A new form once an answer is saved, or the router empties the page and fetches it again.
    const given = shown.get(key)!.map((p) => [p.id, p.decision, p.samePerson, p.note]);
    return answerable ? (
      <form key={fingerprint({ key, given }, ["key", "given"])} action={answerStaffList}>
        {fields}
        {panel}
      </form>
    ) : (
      <div key={key}>{panel}</div>
    );
  };

  return (
    <>
      <div className="mb-4 space-y-3">
        <Alert tone="warn" title="Nothing has been changed yet">
          This is what the list says about the people in the register.{" "}
          {mayEdit ? "Answer for anybody you can, then apply it at the bottom." : "It has not been applied."}
        </Alert>
        <HowItWasRead check={check} />
      </div>

      <div className="mb-4 grid grid-cols-2 gap-3 md:grid-cols-4">
        <Stat label="Left" value={count("left")} tone={count("left") ? "danger" : "default"} />
        <Stat label="Not on the list" value={count("missing")} tone={count("missing") ? "warn" : "default"} />
        <Stat label="Need an answer" value={unanswered} tone={unanswered ? "warn" : "default"} />
        <Stat label="Works here" value={count("here")} tone="good" />
      </div>

      <KeepPlace renderedAt={Date.now()}>
        {SECTIONS.filter((s) => s !== "here" && s !== "agreed").map(section)}
      </KeepPlace>
      <UnlinkedLeavers summary={check.summary} />

      {mayEdit ? (
        <Card title="Apply this list" className="mb-4">
          <div className="card-body space-y-3">
            <p className="text-sm text-slate-600">
              <span className="font-medium text-slate-900">What this will do:</span>{" "}
              {describeEffects((effect) => people.filter((p) => p.effect === effect).length)}.{" "}
              {describeLeaveDates(people)} It either all happens or none of it does.
            </p>
            <form action={applyStaffListCheck} className="space-y-3">
              {fields}
              <input type="hidden" name="key" value={key} />
              {warnings.length ? (
                <Alert tone="error" title="This may not be the list it should be">
                  <ul className="list-disc space-y-1 pl-5">
                    {warnings.map((warning) => (
                      <li key={warning}>{warning}</li>
                    ))}
                  </ul>
                  <label className="mt-2 flex items-center gap-2 font-medium">
                    <TickBox name="accept" required />I have checked, and this list is right
                  </label>
                </Alert>
              ) : null}
              <div className="flex gap-2">
                <SlowButton working="Applying…" className="btn-primary">
                  Apply this list
                </SlowButton>
                <SlowButton formAction={discardStaffListCheck} formNoValidate className="btn-secondary">
                  Discard
                </SlowButton>
              </div>
            </form>
          </div>
        </Card>
      ) : null}

      {(["here", "agreed"] as const).map(section)}
    </>
  );
}

/** What else applying the list changes about them. */
function AlsoRecorded({ person: planned }: { person: PlannedPerson }) {
  const { person, changes, section, leaverCaseId } = planned;
  if (section === "back" && leaverCaseId) {
    return (
      <div className="text-xs">
        Their{" "}
        <Link href={`/leavers/${leaverCaseId}`} className="link">
          leaver case
        </Link>{" "}
        is still open. Finish it before bringing them back.
      </div>
    );
  }
  const learned = [
    changes.hrReference
      ? `employee number ${changes.hrReference}${person.hrReference ? ` instead of ${person.hrReference}` : ""}`
      : "",
    ...(changes.alternateEmails?.filter((email) => !person.alternateEmails.includes(email)) ?? []),
    describeLeaveDate(planned),
  ].filter(Boolean);
  return learned.length ? <div className="text-xs text-slate-500">Also records {learned.join(", ")}</div> : null;
}

async function namesOf(lines: Pick<Line, "relatedIds">[]): Promise<Map<string, string>> {
  const ids = [...new Set(lines.flatMap((line) => line.relatedIds))];
  if (!ids.length) return new Map();
  const people = await prisma.person.findMany({ where: { id: { in: ids } }, select: { id: true, fullName: true } });
  return new Map(people.map((p) => [p.id, p.fullName]));
}

/**
 * The list says whoever has this address has left, but nobody had been linked to the
 * account when it was compared, so applying it marks nobody as Left for it. Linking it to
 * somebody is not enough by itself, so it stays here until they are marked as Left.
 */
async function UnlinkedLeavers({ summary }: { summary: StaffListSummary }) {
  const where = {
    id: { in: summary.unlinkedLeft },
    accountStatus: { not: "REMOVED" },
    OR: [{ personId: null }, { person: peopleStillHere() }],
  } satisfies Prisma.AccessRecordWhereInput;
  const [accounts, total] = await Promise.all([
    prisma.accessRecord.findMany({
      where,
      include: { vendor: { select: { name: true } }, person: { select: { id: true, fullName: true } } },
      orderBy: [{ rawEmail: "asc" }, { id: "asc" }],
      take: PAGE_SIZE,
    }),
    prisma.accessRecord.count({ where }),
  ]);
  if (!total) return null;
  return (
    <Panel
      id="unlinked"
      title={`Accounts nobody was linked to, whose address the list says has left (${total})`}
      note="Applying the list does nothing about these, because it could not tell whose they were when it was loaded. Open each one and link it to its person, or mark it as Removed once the vendor has closed it. Then load the list again, so that it finds whoever you linked."
      tone="red"
      head={
        <>
          <th>Account</th>
          <th>Vendor</th>
          <th>Address</th>
          <th>Linked to</th>
        </>
      }
      footer={
        total > accounts.length ? (
          <p className="px-5 py-3 text-xs text-slate-600">
            The first {accounts.length} of {total}. The rest appear as these are dealt with.
          </p>
        ) : null
      }
    >
      {accounts.map((account) => (
        <tr key={account.id}>
          <td>
            <Link href={`/register/${account.id}`} className="link font-mono text-xs">
              {account.rawUsername || account.rawEmail}
            </Link>
          </td>
          <td>{account.vendor.name}</td>
          <td className="font-mono text-xs">{account.rawEmail}</td>
          <td className="text-sm">
            {account.person ? (
              <>
                <Link href={`/people/${account.person.id}`} className="link">
                  {account.person.fullName}
                </Link>
                , who is not marked as Left
              </>
            ) : (
              "Nobody yet"
            )}
          </td>
        </tr>
      ))}
    </Panel>
  );
}

// ---------------------------------------------------------------------------
// Afterwards
// ---------------------------------------------------------------------------

async function Applied({ check, query }: CheckProps) {
  const totals = await prisma.staffListPerson.groupBy({
    by: ["outcome"],
    where: { checkId: check.id },
    _count: true,
  });
  const count = (effect: Effect) => totals.find((t) => t.outcome === effect)?._count ?? 0;
  const pages = readPages(EFFECT_ORDER, (effect) => one(query, effect), { rowsIn: count, size: PAGE_SIZE });
  const shown = await Promise.all(
    EFFECT_ORDER.filter(count).map(async (effect) => {
      const rows = await prisma.staffListPerson.findMany({
        where: { checkId: check.id, outcome: effect },
        include: {
          person: {
            include: { _count: { select: { accessRecords: { where: { accountStatus: { not: "REMOVED" } } } } } },
          },
        },
        orderBy: [{ person: { fullName: "asc" } }, { id: "asc" }],
        skip: (pages[effect] - 1) * PAGE_SIZE,
        take: PAGE_SIZE,
      });
      const lines = rows.map((row): Line => ({ ...row, effect, liveAccounts: row.person._count.accessRecords }));
      return { effect, lines };
    }),
  );
  const names = await namesOf(shown.flatMap((s) => s.lines));

  return (
    <>
      <div className="mb-4 space-y-3">
        <Alert tone="success" title="Applied">
          {formatDateTime(check.appliedAt)} by {check.appliedBy?.fullName ?? "somebody no longer here"}:{" "}
          {describeEffects(count)}.{" "}
          <Link href="/leavers" className="link">
            Go to Leavers
          </Link>{" "}
          to close the accounts of anybody who has left.
        </Alert>
        {check.summary.acceptedWarnings?.length ? (
          <Alert tone="info" title="Applied in spite of">
            <ul className="list-disc space-y-1 pl-5">
              {check.summary.acceptedWarnings.map((warning) => (
                <li key={warning}>{warning}</li>
              ))}
            </ul>
          </Alert>
        ) : null}
        <HowItWasRead check={check} />
      </div>
      {shown.map(({ effect, lines }) => (
        <Panel
          key={effect}
          id={effect}
          title={`${effectTitle(effect)} (${count(effect)})`}
          head={HEADINGS}
          footer={
            <SectionPager
              page={pages[effect]}
              total={count(effect)}
              size={PAGE_SIZE}
              href={(page) => `${checkPath(check.id)}?${pagesQuery({ ...pages, [effect]: page })}#${effect}`}
            />
          }
        >
          {lines.map((line) => (
            <LineRow key={line.id} line={line} names={names} />
          ))}
        </Panel>
      ))}
      <UnlinkedLeavers summary={check.summary} />
    </>
  );
}

// ---------------------------------------------------------------------------
// How the list was read, and who it could not settle
// ---------------------------------------------------------------------------

function HowItWasRead({ check: { summary, appliedAt } }: Pick<CheckProps, "check">) {
  const some = (n: number, singular: string, plural: string) => (n ? `${n} ${n === 1 ? singular : plural}` : null);
  const unlessAsked = appliedAt ? "" : ", except for anybody this page asks about, and that only until it is applied";
  const lines: ReactNode[] = [
    ...summary.columns.map(({ header, field, order, statuses }) => (
      <>
        <span className="font-medium">{header}</span> was read as{" "}
        {STAFF_FIELDS.find((f) => f.key === field)?.label.toLowerCase()}
        {order ? `, written ${orderName(order)}` : ""}
        {statuses.length
          ? `: ${statuses.map((s) => `“${s.value || "empty"}” ${s.means === "HERE" ? "works here" : "has left"} (${s.count})`).join(", ")}`
          : ""}
        .
      </>
    )),
    summary.everybodyIsCurrent ? "Everybody on it was taken to work here, as confirmed when it was loaded." : null,
    some(
      summary.strangers,
      `person on it is not in the register. Nothing about them is kept${unlessAsked}.`,
      `people on it are not in the register. Nothing about them is kept${unlessAsked}.`,
    ),
    some(
      summary.withoutAccounts,
      "person who should be on it is not, but has no live account to worry about.",
      "people who should be on it are not, but have no live accounts to worry about.",
    ),
    summary.unlinked ? (
      <>
        <Link href="/register?unmatched=1&accountStatus=ACTIVE,DISABLED" className="link">
          {some(summary.unlinked, "live account", "live accounts")}
        </Link>{" "}
        {summary.unlinked === 1 ? "belongs" : "belong"} to nobody in the register, so{" "}
        {summary.unlinked === 1 ? "its owner" : "their owners"} could not be checked.
      </>
    ) : null,
    some(
      summary.unidentified,
      "row has no work address or employee number, so nobody could be recognised by it.",
      "rows have no work address or employee number, so nobody could be recognised by them.",
    ),
    summary.unreadable.length ? `These rows could not be read: ${listRows(summary.unreadable)}.` : null,
    some(
      summary.sharedOnList,
      "address or number is on it against more than one name, so it was not used to recognise anybody.",
      "addresses or numbers are on it against more than one name, so they were not used to recognise anybody.",
    ),
    summary.sharedNumbers ? "Some people in the register have the same employee number as somebody else, so it was not used to recognise them." : null,
  ];
  return (
    <details className="rounded-md border border-slate-200 bg-white px-4 py-2 text-sm">
      <summary className="cursor-pointer font-medium text-slate-700">How this list was read</summary>
      <ul className="mt-2 list-disc space-y-1 pl-5 text-xs text-slate-600">
        {lines.map((line, index) => (line ? <li key={index}>{line}</li> : null))}
      </ul>
    </details>
  );
}
