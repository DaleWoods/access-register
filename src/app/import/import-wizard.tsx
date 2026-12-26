"use client";

import { useActionState, useMemo, useState } from "react";
import type { AccountStatus } from "@prisma/client";
import { inspectUpload, stageUpload, type StageState, type UploadState } from "@/app/actions/imports";
import { CANONICAL_FIELDS } from "@/lib/canonical-fields";
import {
  settleColumns,
  startingMapping,
  unusedStatusColumns,
  validateMapping,
  type ColumnChoice,
  type ColumnChoices,
  type EmptyMeaning,
  type EmptyQuestion,
} from "@/lib/import/columns";
import {
  ColumnTable,
  DateOrderQuestion,
  MissingColumns,
  StatusWords,
  Undecided,
} from "@/components/column-questions";
import { FileOrPaste, Notice, Problem, submitTo } from "@/components/upload-form";
import { Card, countRows } from "@/components/ui";

type Vendor = {
  id: string;
  name: string;
  instances: { id: string; name: string }[];
  mappings: {
    name: string;
    isDefault: boolean;
    mapping: Record<string, string>;
    choices: ColumnChoices;
  }[];
};

const MEANINGS: Record<AccountStatus, string> = {
  ACTIVE: "Active — can sign in",
  DISABLED: "Disabled — exists, cannot sign in",
  REMOVED: "Removed — no longer exists",
};

/**
 * Two-step wizard: choose the vendor and the data, then confirm the column
 * mapping and how each column is to be read. Both are saved for the vendor, so
 * a routine monthly import is upload-then-review.
 */
export function ImportWizard({
  vendors,
  initialVendorId,
  initialInstanceId,
}: {
  vendors: Vendor[];
  /** From ?vendorId=, so "Upload data" on a vendor lands on that vendor. */
  initialVendorId?: string;
  initialInstanceId?: string;
}) {
  const [state, formAction, pending] = useActionState<UploadState, FormData>(inspectUpload, {});
  const [vendorId, setVendorId] = useState(
    vendors.find((v) => v.id === initialVendorId)?.id ?? vendors[0]?.id ?? "",
  );

  const vendor = vendors.find((v) => v.id === (state.vendorId ?? vendorId)) ?? vendors[0];

  if (state.profiles?.length) {
    return <MappingStep state={state} vendor={vendor} />;
  }

  return (
    <Card title="1. Choose the vendor and the data">
      <form onSubmit={submitTo(formAction)} className="card-body grid gap-4 md:grid-cols-2">
        <div>
          <label className="label" htmlFor="vendorId">Vendor</label>
          <select
            id="vendorId"
            name="vendorId"
            value={vendorId}
            onChange={(e) => setVendorId(e.target.value)}
            className="input"
            required
          >
            {vendors.map((v) => (
              <option key={v.id} value={v.id}>
                {v.name}
              </option>
            ))}
          </select>
          {vendor?.mappings.length ? (
            <p className="mt-1 text-[11px] text-slate-500">
              Saved mapping available: {vendor.mappings[0].name}
            </p>
          ) : (
            <p className="mt-1 text-[11px] text-slate-500">
              No saved mapping yet — you will map the columns on the next step.
            </p>
          )}
        </div>

        <div>
          <label className="label" htmlFor="instanceId">Instance</label>
          <select
            id="instanceId"
            name="instanceId"
            className="input"
            disabled={!vendor?.instances.length}
            defaultValue={
              vendor?.instances.some((i) => i.id === initialInstanceId) ? initialInstanceId : ""
            }
            key={vendor?.id}
          >
            <option value="">
              {vendor?.instances.length ? "None — vendor-wide" : "This vendor has no instances"}
            </option>
            {vendor?.instances.map((instance) => (
              <option key={instance.id} value={instance.id}>
                {instance.name}
              </option>
            ))}
          </select>
          <p className="mt-1 text-[11px] text-slate-500">
            Imports are scoped to the instance you pick, so one portal&apos;s export never lists
            another portal&apos;s accounts as missing.
          </p>
        </div>

        <FileOrPaste className="md:col-span-2" />

        {state.error ? <Problem className="md:col-span-2">{state.error}</Problem> : null}

        <div className="md:col-span-2">
          <button type="submit" className="btn-primary" disabled={pending}>
            {pending ? "Reading…" : "Read columns"}
          </button>
        </div>
      </form>
    </Card>
  );
}

function MappingStep({ state, vendor }: { state: UploadState; vendor: Vendor }) {
  const profiles = state.profiles!;
  const saved = vendor.mappings.find((m) => m.isDefault) ?? vendor.mappings[0];
  const [result, formAction, pending] = useActionState<StageState, FormData>(stageUpload, {});

  const [mapping, setMapping] = useState(() =>
    startingMapping(profiles.map((p) => p.header), state.suggestions ?? {}, saved?.mapping),
  );
  const [choices, setChoices] = useState<ColumnChoices>(saved?.choices ?? {});

  const settled = useMemo(
    () => settleColumns(mapping, profiles, choices),
    [mapping, profiles, choices],
  );
  const mappingProblems = validateMapping(mapping);
  const alsoStatus = unusedStatusColumns(mapping, profiles).map((header) => `“${header}”`);
  const used = Object.values(mapping).filter(Boolean);

  function choose(header: string, change: Partial<ColumnChoice>) {
    setChoices((all) => {
      const field = mapping[header];
      const before = all[header]?.field === field ? all[header] : undefined;
      const statuses = change.statuses ? { ...before?.statuses, ...change.statuses } : before?.statuses;
      return { ...all, [header]: { ...before, ...change, field, ...(statuses ? { statuses } : {}) } };
    });
  }

  return (
    <Card
      title={`2. Map the columns — ${state.filename} (${countRows(state.rowCount ?? 0)})`}
      actions={
        saved ? (
          <span className="text-xs text-slate-500">
            Pre-filled from saved mapping &ldquo;{saved.name}&rdquo;
          </span>
        ) : null
      }
    >
      <form onSubmit={submitTo(formAction)} className="card-body space-y-4">
        {state.notices?.map((notice) => <Notice key={notice}>{notice}</Notice>)}
        <MissingColumns saved={saved?.mapping} profiles={profiles} />

        <ColumnTable
          profiles={profiles}
          fields={CANONICAL_FIELDS}
          mapping={mapping}
          seenBefore={saved?.mapping}
          onMap={(header, key) => setMapping((m) => ({ ...m, [header]: key }))}
        />

        <CombinedColumns columns={settled.columns} />
        {mappingProblems.map((problem) => <Problem key={problem}>{problem}</Problem>)}

        {settled.questions.length || settled.undecided.length ? (
          <section className="space-y-4 border-t border-slate-200 pt-4">
            <div>
              <h3 className="text-sm font-semibold text-slate-900">Check how this file will be read</h3>
              <p className="mt-1 text-xs text-slate-500">
                Nothing is guessed. Where a value could mean more than one thing you choose, and the
                answer is saved with the mapping for next time.
              </p>
            </div>
            {settled.notices.map((notice) => <Notice key={notice}>{notice}</Notice>)}
            {settled.questions.map((question) =>
              question.kind === "status" ? (
                <StatusWords
                  key={question.header}
                  question={question}
                  meanings={MEANINGS}
                  onChoose={(key, status) => choose(question.header, { statuses: { [key]: status } })}
                >
                  {question.words.some((w) => w.status === "REMOVED")
                    ? "This alone does not remove an account that is already in the register. You will be " +
                      "asked about each one on the next screen."
                    : null}
                </StatusWords>
              ) : question.kind === "date" ? (
                <DateOrderQuestion
                  key={question.header}
                  question={question}
                  onChoose={(dateOrder) => choose(question.header, { dateOrder, orderChecked: true })}
                />
              ) : (
                <EmptyCells
                  key={`${question.header}-empty`}
                  question={question}
                  onChoose={(emptyMeans) => choose(question.header, { emptyMeans })}
                />
              ),
            )}
          </section>
        ) : null}

        {!used.includes("accountStatus") ? (
          <Notice>
            No column is mapped to Account status, so every new account will be recorded as Active.
          </Notice>
        ) : null}
        {alsoStatus.length ? (
          <Notice>
            {alsoStatus.join(" and ")} {alsoStatus.length === 1 ? "looks" : "look"} like a status too, but
            only one column can be used for it. Check that the one you have chosen says whether somebody
            can sign in.
          </Notice>
        ) : null}

        <Undecided items={settled.undecided} />
        {result.errors?.map((error) => <Problem key={error}>{error}</Problem>)}

        <div className="flex flex-wrap items-end gap-3 border-t border-slate-200 pt-4">
          <div>
            <label className="label" htmlFor="saveMappingAs">Save this mapping for reuse</label>
            <input
              id="saveMappingAs"
              name="saveMappingAs"
              defaultValue={saved?.name ?? `${vendor.name} export`}
              className="input w-72"
              placeholder="Leave blank to use once without saving"
            />
          </div>
          <button
            type="submit"
            className="btn-primary"
            disabled={pending || mappingProblems.length > 0 || settled.undecided.length > 0}
          >
            {pending ? "Comparing with the register…" : "Stage and preview changes"}
          </button>
          <a href="/import" className="btn-secondary">
            Start again
          </a>
        </div>

        <p className="text-xs text-slate-500">
          Staging writes nothing to the register. You will see exactly what is new, what changed
          and what is missing before deciding whether to commit.
        </p>

        <input type="hidden" name="vendorId" value={state.vendorId ?? ""} />
        <input type="hidden" name="instanceId" value={state.instanceId ?? ""} />
        <input type="hidden" name="filename" value={state.filename ?? ""} />
        <input type="hidden" name="text" value={state.text ?? ""} />
        <input type="hidden" name="mapping" value={JSON.stringify(mapping)} />
        <input type="hidden" name="choices" value={JSON.stringify(choices)} />
      </form>
    </Card>
  );
}

/** Says how two or more columns for one field are put together. */
function CombinedColumns({ columns }: { columns: { header: string; field: string }[] }) {
  const lines = CANONICAL_FIELDS.filter((field) => field.several).flatMap((field) => {
    const headers = columns.filter((c) => c.field === field.key).map((c) => `“${c.header}”`);
    if (headers.length < 2) return [];
    return field.key === "lastLogin"
      ? [`Last login will be the latest date in ${headers.join(", ")}.`]
      : [`${field.label} will be ${headers.join(" and ")} together.`];
  });
  return lines.length ? <p className="text-xs text-slate-600">{lines.join(" ")}</p> : null;
}

function EmptyCells({
  question,
  onChoose,
}: {
  question: EmptyQuestion;
  onChoose: (means: EmptyMeaning) => void;
}) {
  const { header, field, count, emptyMeans } = question;
  return (
    <div className="max-w-2xl">
      <label className="mb-1 block text-sm text-slate-700" htmlFor={`empty-${header}`}>
        <span className="font-medium">
          {count} row{count === 1 ? " has" : "s have"} nothing in {header}.
        </span>{" "}
        What does this vendor mean by that?
      </label>
      <select
        id={`empty-${header}`}
        className="input"
        value={emptyMeans}
        onChange={(e) => onChoose(e.target.value as EmptyMeaning)}
      >
        <option value="unknown">It does not say. Keep any date already recorded</option>
        <option value="never">
          {field === "lastLogin" ? "They have never signed in. Flag as dormant" : "It does not expire"}
        </option>
      </select>
    </div>
  );
}
