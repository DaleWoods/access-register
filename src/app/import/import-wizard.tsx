"use client";

import { startTransition, useActionState, useMemo, useRef, useState, type FormEvent } from "react";
import type { AccountStatus } from "@prisma/client";
import { inspectUpload, stageUpload, type StageState, type UploadState } from "@/app/actions/imports";
import { CANONICAL_FIELDS } from "@/lib/canonical-fields";
import {
  orderName,
  settleColumns,
  startingMapping,
  unusedStatusColumns,
  validateMapping,
  type ColumnChoice,
  type ColumnChoices,
  type DateQuestion,
  type EmptyMeaning,
  type EmptyQuestion,
  type StatusQuestion,
} from "@/lib/import/columns";
import { readDate, type DateOrder } from "@/lib/import/dates";
import { Card } from "@/components/ui";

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

/**
 * Submit through the action without letting React reset the form afterwards.
 * A reset puts the vendor picker back to the first vendor on screen while the
 * page still believes another is chosen, and the retry would then load the
 * file into the wrong one.
 */
function submitTo(action: (formData: FormData) => void) {
  return (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const formData = new FormData(event.currentTarget);
    startTransition(() => action(formData));
  };
}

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
  // Only one of the two is read, so using either clears the other.
  const file = useRef<HTMLInputElement>(null);
  const [pasted, setPasted] = useState("");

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

        <div className="md:col-span-2">
          <label className="label" htmlFor="file">CSV or Excel file</label>
          <input
            ref={file}
            id="file"
            type="file"
            name="file"
            accept=".csv,.tsv,.txt,.xlsx,.xls,text/csv"
            onChange={(e) => {
              if (e.target.files?.length) setPasted("");
            }}
            className="input"
          />
        </div>

        <div className="md:col-span-2">
          <label className="label" htmlFor="pasted">Or paste tabular data</label>
          <textarea
            id="pasted"
            name="pasted"
            value={pasted}
            onChange={(e) => {
              setPasted(e.target.value);
              if (e.target.value.trim() && file.current) file.current.value = "";
            }}
            rows={6}
            className="input font-mono text-xs"
            placeholder="Paste straight from a spreadsheet — commas or tabs both work. First row must be the column headers."
          />
        </div>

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
  const missing = Object.entries(saved?.mapping ?? {})
    .filter(([header, key]) => key && !profiles.some((p) => p.header === header))
    .map(([header]) => header);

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
      title={`2. Map the columns — ${state.filename} (${state.rowCount} rows)`}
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
        {missing.length ? (
          <Notice>
            The saved mapping also uses {missing.map((m) => `“${m}”`).join(", ")}, which this file does
            not have. If the vendor has renamed a column, check what the new one maps to below.
          </Notice>
        ) : null}

        <div className="overflow-x-auto">
          <table className="table">
            <thead>
              <tr>
                <th>Source column</th>
                <th>Sample values</th>
                <th className="w-72">Maps to</th>
              </tr>
            </thead>
            <tbody>
              {profiles.map(({ header, samples }) => (
                <tr key={header}>
                  <td className="font-mono text-xs font-medium">
                    {header}
                    {saved && !(header in saved.mapping) ? (
                      <span className="badge ml-2 bg-sky-100 font-sans text-sky-800">new column</span>
                    ) : null}
                  </td>
                  <td className="text-xs text-slate-500">
                    {samples.length ? (
                      samples.map((s) => (s.length > 60 ? `${s.slice(0, 60)}…` : s)).join(" · ")
                    ) : (
                      <span className="italic">empty</span>
                    )}
                  </td>
                  <td>
                    <select
                      aria-label={`What “${header}” maps to`}
                      value={mapping[header] ?? ""}
                      onChange={(e) => setMapping((m) => ({ ...m, [header]: e.target.value }))}
                      className="input"
                    >
                      <option value="">Ignore this column</option>
                      {CANONICAL_FIELDS.map((field) => (
                        <option key={field.key} value={field.key}>
                          {field.label}
                        </option>
                      ))}
                    </select>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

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
                  onChoose={(key, status) => choose(question.header, { statuses: { [key]: status } })}
                />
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

        {settled.undecided.length ? (
          <Notice>
            <span className="font-medium">Before you can continue:</span>
            <ul className="mt-1 list-disc pl-5">
              {settled.undecided.map((item) => <li key={item}>{item}</li>)}
            </ul>
          </Notice>
        ) : null}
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

function StatusWords({
  question,
  onChoose,
}: {
  question: StatusQuestion;
  onChoose: (key: string, status: AccountStatus) => void;
}) {
  return (
    <div>
      <p className="mb-2 text-sm text-slate-700">
        What each value in <span className="font-mono text-xs font-medium">{question.header}</span> means
      </p>
      <div className="overflow-x-auto">
        <table className="table max-w-2xl">
          <thead>
            <tr>
              <th>In the file</th>
              <th className="w-20">Rows</th>
              <th className="w-72">Recorded as</th>
            </tr>
          </thead>
          <tbody>
            {question.words.map((word) => (
              <tr key={word.key} className={word.status ? "" : "bg-amber-50"}>
                <td className="text-sm">
                  {word.value || <span className="italic text-slate-500">empty</span>}
                </td>
                <td className="tabular-nums text-sm">{word.count}</td>
                <td>
                  <select
                    className="input"
                    aria-label={`What “${word.value || "empty"}” means`}
                    value={word.status ?? ""}
                    onChange={(e) => onChoose(word.key, e.target.value as AccountStatus)}
                  >
                    <option value="" disabled>
                      Choose…
                    </option>
                    <option value="ACTIVE">Active — can sign in</option>
                    <option value="DISABLED">Disabled — exists, cannot sign in</option>
                    <option value="REMOVED">Removed — no longer exists</option>
                  </select>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {question.words.some((w) => w.status === "REMOVED") ? (
        <p className="mt-1 text-[11px] text-slate-500">
          This alone does not remove an account that is already in the register. You will be asked
          about each one on the next screen.
        </p>
      ) : null}
    </div>
  );
}

const longDate = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "long",
  year: "numeric",
  timeZone: "UTC",
});

function spellOut(value: string | null, order: DateOrder): string {
  const reading = value ? readDate(value, order) : null;
  return reading?.kind === "date" ? longDate.format(reading.date) : "";
}

function DateOrderQuestion({
  question,
  onChoose,
}: {
  question: DateQuestion;
  onChoose: (order: DateOrder) => void;
}) {
  const { profile, order, header, label, pointer, lastTime } = question;

  if (question.proven && order) {
    const proof = order === "DMY" ? profile.dayFirstExample : profile.monthFirstExample;
    return (
      <p className="text-sm text-slate-700">
        <span className="font-medium">{label}</span> is written {orderName(order)}: {proof} can only be{" "}
        {spellOut(proof, order)}.
      </p>
    );
  }

  const example = profile.example ?? profile.dayFirstExample;
  return (
    <div className="max-w-2xl">
      <label className="mb-1 block text-sm text-slate-700" htmlFor={`order-${header}`}>
        <span className="font-medium">{label}</span>:{" "}
        {question.contradictory
          ? `some dates can only be day first (${profile.dayFirstExample}) and some only month first ` +
            `(${profile.monthFirstExample}). Dates that do not fit your choice will not be recorded.`
          : `what date is ${example}?`}
      </label>
      <select
        id={`order-${header}`}
        className={`input w-72 ${order ? "" : "border-amber-400"}`}
        value={order ?? ""}
        onChange={(e) => onChoose(e.target.value as DateOrder)}
      >
        <option value="" disabled>
          Choose…
        </option>
        {(["DMY", "MDY"] as const).map((option) => (
          <option key={option} value={option}>
            {[spellOut(profile.example, option), `(${orderName(option)})`].filter(Boolean).join(" ")}
          </option>
        ))}
      </select>
      {pointer || lastTime ? (
        <p className="mt-1 text-[11px] text-slate-500">
          {pointer ? `${pointer.why.charAt(0).toUpperCase()}${pointer.why.slice(1)}, so ${orderName(pointer.order)} looks right. ` : ""}
          {lastTime ? `Last time this column was read ${orderName(lastTime)}.` : ""}
        </p>
      ) : null}
    </div>
  );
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

function Problem({ children, className = "" }: { children: React.ReactNode; className?: string }) {
  return (
    <p
      role="alert"
      className={`rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800 ${className}`}
    >
      {children}
    </p>
  );
}

function Notice({ children }: { children: React.ReactNode }) {
  return (
    <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
      {children}
    </div>
  );
}
