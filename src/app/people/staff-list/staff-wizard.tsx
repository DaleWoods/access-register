"use client";

import { useActionState, useMemo, useState } from "react";
import { compareStaffList, inspectStaffList, type StaffUploadState } from "@/app/actions/staff";
import {
  ColumnTable,
  DateOrderQuestion,
  MissingColumns,
  StatusWords,
  Undecided,
} from "@/components/column-questions";
import { Card, countRows } from "@/components/ui";
import { FileOrPaste, Notice, Problem, submitTo } from "@/components/upload-form";
import { startingMapping } from "@/lib/import/columns";
import type { SavedColumns } from "@/lib/staff/choices";
import {
  settleStaffColumns,
  STAFF_FIELDS,
  takesSeveral,
  validateStaffMapping,
  type StaffChoice,
  type StaffChoices,
  type StaffField,
} from "@/lib/staff/columns";
import type { StaffStatus } from "@/lib/staff/status";

const MEANINGS: Record<StaffStatus, string> = {
  HERE: "Works here",
  LEFT: "Has left",
};

/** Choose the list, then say what its columns are. The answers are kept for next month's. */
export function StaffListWizard({ today, saved }: { today: string; saved: SavedColumns | null }) {
  const [state, formAction, pending] = useActionState<StaffUploadState, FormData>(inspectStaffList, {});
  if (state.profiles?.length) return <ColumnsStep state={state} saved={saved} />;

  return (
    <Card title="1. Choose the list">
      <form onSubmit={submitTo(formAction)} className="card-body space-y-4">
        <div>
          <label className="label" htmlFor="listDate">What day is this list for?</label>
          <input
            id="listDate"
            name="listDate"
            type="date"
            defaultValue={today}
            max={today}
            required
            className="input w-48"
          />
          <p className="mt-1 text-[11px] text-slate-500">
            Usually the day it was exported. Anybody missing from it is recorded as missing since then.
          </p>
        </div>
        <FileOrPaste />
        {state.error ? <Problem>{state.error}</Problem> : null}
        <button type="submit" className="btn-primary" disabled={pending}>
          {pending ? "Reading…" : "Read columns"}
        </button>
      </form>
    </Card>
  );
}

function ColumnsStep({ state, saved }: { state: StaffUploadState; saved: SavedColumns | null }) {
  const profiles = state.profiles!;
  const [result, formAction, pending] = useActionState(compareStaffList, {});
  const [mapping, setMapping] = useState(() =>
    startingMapping(profiles.map((p) => p.header), state.suggestions ?? {}, saved?.mapping, takesSeveral),
  );
  const [choices, setChoices] = useState<StaffChoices>(saved?.choices ?? {});
  const [onlyCurrent, setOnlyCurrent] = useState(false);

  const settled = useMemo(
    () => settleStaffColumns(mapping, profiles, choices, onlyCurrent),
    [mapping, profiles, choices, onlyCurrent],
  );
  const mappingProblems = validateStaffMapping(mapping);
  const overlooked = settled.overlooked.map((header) => `“${header}”`).join(" and ");

  function choose(header: string, change: Partial<StaffChoice>) {
    setChoices((all) => {
      const field = mapping[header] as StaffField;
      const before = all[header]?.field === field ? all[header] : undefined;
      const statuses = { ...before?.statuses, ...change.statuses };
      return { ...all, [header]: { ...before, ...change, field, statuses } };
    });
  }

  return (
    <Card title={`2. Say what the columns are — ${state.filename} (${countRows(state.rowCount ?? 0)})`}>
      <form onSubmit={submitTo(formAction)} className="card-body space-y-4">
        {state.notices?.map((notice) => <Notice key={notice}>{notice}</Notice>)}
        <MissingColumns saved={saved?.mapping} profiles={profiles} />

        <div className="text-xs text-slate-600">
          <p>
            These are the only things the register reads. It ignores every other column, and does not keep
            the list.
          </p>
          <ul className="mt-1 list-disc space-y-0.5 pl-5">
            {STAFF_FIELDS.map(({ key, label, help }) => (
              <li key={key}>
                <span className="font-medium">{label}.</span> {help}
              </li>
            ))}
          </ul>
        </div>

        <ColumnTable
          profiles={profiles}
          fields={STAFF_FIELDS}
          mapping={mapping}
          seenBefore={saved?.mapping}
          onMap={(header, key) => setMapping((m) => ({ ...m, [header]: key }))}
        />
        {mappingProblems.map((problem) => <Problem key={problem}>{problem}</Problem>)}

        {settled.notices.map((notice) => <Notice key={notice}>{notice}</Notice>)}
        {settled.questions.map((question) =>
          question.kind === "status" ? (
            <StatusWords
              key={question.header}
              question={question}
              meanings={MEANINGS}
              onChoose={(key, status) => choose(question.header, { statuses: { [key]: status } })}
            >
              Somebody on leave, suspended or working their notice still works here.
            </StatusWords>
          ) : (
            <DateOrderQuestion
              key={question.header}
              question={question}
              onChoose={(dateOrder) => choose(question.header, { dateOrder, orderChecked: true })}
            />
          ),
        )}

        {settled.everybodyIsCurrent ? (
          <Notice>
            No column says who has left, so everybody in this file will count as working here.
            <label className="mt-2 flex items-center gap-2 font-medium">
              <input
                type="checkbox"
                name="onlyCurrentStaff"
                checked={onlyCurrent}
                onChange={(e) => setOnlyCurrent(e.target.checked)}
              />
              This file lists only people who work here now
            </label>
          </Notice>
        ) : null}
        {overlooked ? (
          <Notice>
            {overlooked} {settled.overlooked.length === 1 ? "looks" : "look"} as if it could say who has
            left, and {settled.overlooked.length === 1 ? "is" : "are"} being ignored.
          </Notice>
        ) : null}

        <Undecided items={settled.undecided} />
        {result.errors?.map((error) => <Problem key={error}>{error}</Problem>)}

        <div className="flex flex-wrap gap-3 border-t border-slate-200 pt-4">
          <button
            type="submit"
            className="btn-primary"
            disabled={pending || mappingProblems.length > 0 || settled.undecided.length > 0}
          >
            {pending ? "Comparing with the register…" : "Compare with the register"}
          </button>
          <a href="/people/staff-list" className="btn-secondary">
            Start again
          </a>
        </div>
        <p className="text-xs text-slate-500">
          This changes nothing. You will see who has left and who is missing before anything is recorded.
        </p>

        <input type="hidden" name="listDate" value={state.listDate ?? ""} />
        <input type="hidden" name="filename" value={state.filename ?? ""} />
        <input type="hidden" name="text" value={state.text ?? ""} />
        <input type="hidden" name="mapping" value={JSON.stringify(mapping)} />
        <input type="hidden" name="choices" value={JSON.stringify(choices)} />
      </form>
    </Card>
  );
}
