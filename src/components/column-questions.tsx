"use client";

import type { ReactNode } from "react";
import { Notice } from "@/components/upload-form";
import { orderName, type ColumnProfile, type DateQuestion, type StatusWord } from "@/lib/import/columns";
import { readDate, type DateOrder } from "@/lib/import/dates";

/** Saying what each column of a file is, and how to read the ones that could mean two things. */

/** Columns the last file had and this one does not, which usually means that one has been renamed. */
export function MissingColumns({
  saved = {},
  profiles,
}: {
  saved?: Record<string, string>;
  profiles: ColumnProfile[];
}) {
  const missing = Object.keys(saved).filter((header) => saved[header] && !profiles.some((p) => p.header === header));
  if (!missing.length) return null;
  return (
    <Notice>
      The saved mapping also uses {missing.map((m) => `“${m}”`).join(", ")}, which this file does not have.
      If a column has been renamed, check what the new one maps to below.
    </Notice>
  );
}

export function ColumnTable({
  profiles,
  fields,
  mapping,
  seenBefore,
  onMap,
}: {
  profiles: ColumnProfile[];
  fields: { key: string; label: string }[];
  mapping: Record<string, string>;
  /** The columns the last file had. Any others are pointed out. */
  seenBefore?: Record<string, string>;
  onMap: (header: string, key: string) => void;
}) {
  return (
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
                {seenBefore && !(header in seenBefore) ? (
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
                  onChange={(e) => onMap(header, e.target.value)}
                  className="input"
                >
                  <option value="">Ignore this column</option>
                  {fields.map((field) => (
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
  );
}

export function StatusWords<Status extends string>({
  question,
  meanings,
  onChoose,
  children,
}: {
  question: { header: string; words: (StatusWord & { status: Status | null })[] };
  meanings: Record<Status, string>;
  onChoose: (key: string, status: Status) => void;
  /** Anything worth adding underneath. */
  children?: ReactNode;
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
                    onChange={(e) => onChoose(word.key, e.target.value as Status)}
                  >
                    <option value="" disabled>
                      Choose…
                    </option>
                    {(Object.entries(meanings) as [Status, string][]).map(([status, meaning]) => (
                      <option key={status} value={status}>
                        {meaning}
                      </option>
                    ))}
                  </select>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {children ? <p className="mt-1 text-[11px] text-slate-500">{children}</p> : null}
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

export function DateOrderQuestion({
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

export function Undecided({ items }: { items: string[] }) {
  if (!items.length) return null;
  return (
    <Notice>
      <span className="font-medium">Before you can continue:</span>
      <ul className="mt-1 list-disc pl-5">
        {items.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
    </Notice>
  );
}
