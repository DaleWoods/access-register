"use client";

import Link from "next/link";
import { useMemo, useState, type ReactNode } from "react";
import { bulkConfirmRecords, bulkRemoveRecords } from "@/app/actions/records";
import { SORTABLE_COLUMNS, withParam, type SearchParams, type SortKey } from "@/lib/register-query";
import { FlagList, StatefulValue, StatusBadge, formatDate } from "@/components/ui";
import type { AccountStatus, FieldState } from "@prisma/client";

/**
 * The register table plus row selection. Selection drives three bulk actions:
 * confirm, remove and export — each one operating on exactly the rows ticked,
 * never on "everything matching the current filter" by surprise.
 */

type Record_ = {
  id: string;
  vendor: { id: string; name: string };
  instance: { id: string; name: string } | null;
  person: { id: string; fullName: string; employeeStatus: string } | null;
  rawUsername: string;
  rawEmail: string;
  role: string;
  permissionLevel: string;
  accountStatus: AccountStatus;
  lastLogin: Date | null;
  lastLoginState: FieldState;
  accountExpiry: Date | null;
  accountExpiryState: FieldState;
  passwordExpiry: Date | null;
  passwordExpiryState: FieldState;
  lastConfirmed: Date | null;
  flags: string[];
};

/**
 * The columns, in order, each with what goes under its heading. One list for
 * both, because when the headings and the cells were written separately they
 * drifted apart, and last logins were shown as account expiries.
 */
const COLUMNS: { key: SortKey; className?: string; cell: (record: Record_) => ReactNode }[] = [
  {
    key: "vendor",
    cell: (record) => (
      <>
        <Link href={`/register/${record.id}`} className="link font-medium">
          {record.vendor.name}
        </Link>
        {record.instance ? <div className="text-xs text-slate-500">{record.instance.name}</div> : null}
      </>
    ),
  },
  {
    key: "person",
    cell: (record) =>
      record.person ? (
        <Link href={`/people/${record.person.id}`} className="link">
          {record.person.fullName}
        </Link>
      ) : (
        <span className="badge bg-violet-100 text-violet-800">Unmatched</span>
      ),
  },
  { key: "rawUsername", className: "font-mono text-xs", cell: (record) => record.rawUsername || "—" },
  { key: "rawEmail", className: "font-mono text-xs", cell: (record) => record.rawEmail || "—" },
  {
    key: "role",
    cell: (record) => (
      <>
        {record.role || "—"}
        {record.permissionLevel ? (
          <div className="text-xs text-slate-500">{record.permissionLevel}</div>
        ) : null}
      </>
    ),
  },
  { key: "accountStatus", cell: (record) => <StatusBadge status={record.accountStatus} /> },
  {
    key: "lastLogin",
    className: "whitespace-nowrap",
    cell: (record) => <StatefulValue value={record.lastLogin} state={record.lastLoginState} none="Never" />,
  },
  {
    key: "accountExpiry",
    className: "whitespace-nowrap",
    cell: (record) => (
      <StatefulValue value={record.accountExpiry} state={record.accountExpiryState} none="Does not expire" />
    ),
  },
  {
    key: "passwordExpiry",
    className: "whitespace-nowrap",
    cell: (record) => (
      <StatefulValue value={record.passwordExpiry} state={record.passwordExpiryState} none="Does not expire" />
    ),
  },
  {
    key: "lastConfirmed",
    className: "whitespace-nowrap text-xs text-slate-600",
    cell: (record) => formatDate(record.lastConfirmed) || <span className="blank-cell">Never</span>,
  },
];

const LABELS = new Map<string, string>(SORTABLE_COLUMNS.map((column) => [column.key, column.label]));

export function RegisterTable({
  records,
  params,
  sort,
  dir,
  qs,
  canWrite,
}: {
  records: Record_[];
  params: SearchParams;
  sort: string;
  dir: "asc" | "desc";
  qs: string;
  canWrite: boolean;
}) {
  const [selected, setSelected] = useState<Set<string>>(new Set());

  const allOnPageSelected = records.length > 0 && records.every((r) => selected.has(r.id));

  function toggle(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleAll() {
    setSelected((prev) => {
      if (allOnPageSelected) return new Set();
      return new Set(records.map((r) => r.id));
    });
  }

  const exportHref = useMemo(() => {
    const search = new URLSearchParams();
    for (const id of selected) search.append("id", id);
    return (format: "csv" | "xlsx") => `/api/export/register?format=${format}&${search.toString()}`;
  }, [selected]);

  if (records.length === 0) {
    return <p className="p-6 text-sm text-slate-500">No accounts match these filters.</p>;
  }

  return (
    <form>
      <input type="hidden" name="qs" value={qs} />

      {selected.size > 0 ? (
        <div className="flex flex-wrap items-center gap-3 border-b border-amber-200 bg-amber-50 px-5 py-3 text-sm">
          <span className="font-medium text-amber-900">
            {selected.size} row{selected.size === 1 ? "" : "s"} selected
          </span>
          <a className="btn-secondary btn-sm" href={exportHref("csv")}>
            Export selected (CSV)
          </a>
          <a className="btn-secondary btn-sm" href={exportHref("xlsx")}>
            Export selected (Excel)
          </a>
          {canWrite ? (
            <>
              <button type="submit" formAction={bulkConfirmRecords} className="btn-secondary btn-sm">
                Confirm selected
              </button>
              <button
                type="submit"
                formAction={bulkRemoveRecords}
                className="btn-secondary btn-sm border-red-300 text-red-700 hover:border-red-500"
                onClick={(e) => {
                  if (
                    !window.confirm(
                      `Mark ${selected.size} account${selected.size === 1 ? "" : "s"} as removed? This does not delete history — it can be seen again in the audit trail.`,
                    )
                  ) {
                    e.preventDefault();
                  }
                }}
              >
                Remove selected
              </button>
            </>
          ) : null}
          <button
            type="button"
            className="text-xs text-amber-800 underline"
            onClick={() => setSelected(new Set())}
          >
            Clear selection
          </button>
        </div>
      ) : null}

      <div className="overflow-x-auto">
        <table className="table">
          <thead>
            <tr>
              <th className="w-8">
                <input
                  type="checkbox"
                  checked={allOnPageSelected}
                  onChange={toggleAll}
                  aria-label="Select all rows on this page"
                />
              </th>
              {COLUMNS.map(({ key }) => {
                const active = sort === key;
                const nextDir = active && dir === "asc" ? "desc" : "asc";
                return (
                  <th key={key}>
                    <Link
                      href={`/register${withParam({ ...params, dir: nextDir }, "sort", key)}`}
                      className="inline-flex items-center gap-1 hover:text-slate-900"
                    >
                      {LABELS.get(key)}
                      {active ? <span>{dir === "asc" ? "▲" : "▼"}</span> : null}
                    </Link>
                  </th>
                );
              })}
              <th>Flags</th>
            </tr>
          </thead>
          <tbody>
            {records.map((record) => (
              <tr key={record.id} className={selected.has(record.id) ? "bg-amber-50/60" : undefined}>
                <td>
                  <input
                    type="checkbox"
                    name="id"
                    value={record.id}
                    checked={selected.has(record.id)}
                    onChange={() => toggle(record.id)}
                    aria-label={`Select ${record.rawUsername || record.rawEmail || record.id}`}
                  />
                </td>
                {COLUMNS.map(({ key, className, cell }) => (
                  <td key={key} className={className}>
                    {cell(record)}
                  </td>
                ))}
                <td>
                  <FlagList flags={record.flags} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </form>
  );
}
