import Link from "next/link";
import type { StagedRow } from "@prisma/client";
import type { ReactNode } from "react";
import { updateStagedRow } from "@/app/actions/imports";
import { SlowButton } from "@/components/slow-button";
import { STATUS_LABELS, formatDate, formatDateTime } from "@/components/ui";
import type { FieldChange } from "@/lib/audit";
import { CANONICAL_FIELDS, STATEFUL_FIELDS } from "@/lib/canonical-fields";
import { createsPerson } from "@/lib/import/commit";
import { listRows } from "@/lib/import/normalise";
import type { StagedCanonical } from "@/lib/import/stage";
import { personLabel } from "@/lib/matching";

/** The pieces every section of the import preview is built from. */

export type PersonRef = { id: string; fullName: string; primaryEmail: string | null };

/** What a cell needs to know about the page it is on. */
export type PreviewContext = {
  editable: boolean;
  /** Which page of each section is showing, sent back with every decision. */
  view: string;
  people: Map<string, PersonRef>;
  /** The row whose typed name could not be matched to one person. */
  unknownPersonRow: string | null;
};

export const PEOPLE_LIST_ID = "people-in-register";

export function readCanonical(row: StagedRow): StagedCanonical {
  return row.canonical as unknown as StagedCanonical;
}

/**
 * The key of a form about a row, so that saving a decision draws a new one. While the form
 * that was sent is still there, the router empties the page and fetches it a second time.
 */
const decided = ({ skip, createPerson, decidedPersonId, applyStatus }: StagedRow) =>
  [skip, createPerson, decidedPersonId, applyStatus].join();

/** One button that records one decision about one row. */
export function Decide({
  row,
  action,
  on,
  context,
  className = "btn-secondary btn-sm",
  button,
  children,
}: {
  row: StagedRow;
  action: string;
  /** For one that is pressed again to undo it: what this press is for. */
  on?: boolean;
  context: PreviewContext;
  className?: string;
  /** Used instead of an ordinary button. */
  button?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <form key={decided(row)} action={updateStagedRow}>
      <input type="hidden" name="rowId" value={row.id} />
      <input type="hidden" name="action" value={action} />
      <input type="hidden" name="view" value={context.view} />
      {on === undefined ? null : <input type="hidden" name="on" value={on ? "1" : ""} />}
      {button ?? (
        <SlowButton name="" className={className}>
          {children}
        </SlowButton>
      )}
    </form>
  );
}

/**
 * Works like a tick box, but saves as soon as it is pressed. It used to read
 * "Leave as is", which on a page of buttons is a thing you press to leave it.
 */
export function RemoveTick({ on }: { on: boolean }) {
  return (
    <SlowButton
      name=""
      role="checkbox"
      aria-checked={on}
      className={`whitespace-nowrap ${on ? "btn-danger btn-sm" : "btn-secondary btn-sm"}`}
    >
      <span aria-hidden>{on ? "☑" : "☐"}</span> Mark as Removed
    </SlowButton>
  );
}

const QUIET =
  "text-[11px] text-slate-500 underline-offset-2 hover:text-slate-900 hover:underline disabled:opacity-50";

/** Where the account is in the file, which can be more than one place. */
export function RowCell({ row }: { row: StagedRow }) {
  return (
    <td className="max-w-24 tabular-nums text-xs text-slate-500">
      {listRows(readCanonical(row).rows ?? [row.rowNumber])}
    </td>
  );
}

/**
 * What an account is called. A row that says its account is gone carries nothing
 * to record, so for those the name comes from the account itself.
 */
export function AccountCell({ row, account }: { row: StagedRow; account?: { rawUsername: string; rawEmail: string } }) {
  const { values = {}, personName, email } = readCanonical(row);
  const address = values.rawEmail || email || account?.rawEmail || "";
  const name = values.rawUsername || account?.rawUsername || address || "—";
  return (
    <td>
      <div className="font-mono text-xs font-medium">
        {row.matchedRecordId ? (
          <Link href={`/register/${row.matchedRecordId}`} className="link">
            {name}
          </Link>
        ) : (
          name
        )}
      </div>
      {address && address !== name ? (
        <div className="font-mono text-[11px] text-slate-500">{address}</div>
      ) : null}
      {personName ? <div className="text-[11px] text-slate-500">{personName}</div> : null}
      {row.errors.length ? (
        <ul className="mt-1 max-w-md space-y-0.5 text-[11px] text-amber-800">
          {row.errors.map((note) => (
            <li key={note}>{note}</li>
          ))}
        </ul>
      ) : null}
    </td>
  );
}

// ---------------------------------------------------------------------------
// What changes
// ---------------------------------------------------------------------------

/** What it means for each date when the file says there isn't one. */
const NO_SUCH_DATE: Record<string, string> = {
  lastLogin: "never",
  accountExpiry: "does not expire",
  passwordExpiry: "does not expire",
};

/** A date and its state, as one thing: "not captured", "never", "2026-05-08". */
export function dateText(key: string, value: string | null | undefined, state: string | null | undefined) {
  if (state === "NOT_EXPOSED") return "N/A – not exposed";
  if (value) return formatDate(value);
  return state === "CAPTURED" ? (NO_SUCH_DATE[key] ?? "none") : "not captured";
}

/**
 * Field changes as a person would say them. A date is stored as a value and a
 * state, and both can change at once, so the pair is shown as a single line.
 */
function describeChanges(row: StagedRow): { label: string; from: string; to: string }[] {
  const { values = {}, states = {} } = readCanonical(row);
  const changes = new Map(
    ((row.changes ?? []) as unknown as FieldChange[]).map((change) => [change.field, change]),
  );
  const lines: { label: string; from: string; to: string }[] = [];

  for (const { key, column, stateColumn, label } of STATEFUL_FIELDS) {
    const date = changes.get(column);
    const state = changes.get(stateColumn!);
    if (!date && !state) continue;
    changes.delete(column);
    changes.delete(stateColumn!);
    const nextState = states[stateColumn!] ?? state?.newValue ?? "CAPTURED";
    const next = date ? date.newValue : (values[key] ?? null);
    // Two logins on one day differ only in the time, so without it nothing
    // would seem to have changed.
    const sameDay = date?.oldValue && date.newValue && formatDate(date.oldValue) === formatDate(date.newValue);
    lines.push(
      sameDay
        ? { label, from: formatDateTime(date.oldValue), to: formatDateTime(date.newValue) }
        : {
            label,
            from: dateText(key, date ? date.oldValue : next, state ? state.oldValue : nextState),
            to: dateText(key, next, nextState),
          },
    );
  }

  for (const { field, oldValue, newValue } of changes.values()) {
    const words = field === "accountStatus" ? (STATUS_LABELS as Record<string, string>) : {};
    lines.push({
      label: CANONICAL_FIELDS.find((f) => f.column === field)?.label ?? field,
      from: oldValue ? (words[oldValue] ?? oldValue) : "empty",
      to: newValue ? (words[newValue] ?? newValue) : "empty",
    });
  }
  return lines;
}

/** The exact before and after: "Role Admin → Read Only", not just "changed". */
export function ChangeList({ row }: { row: StagedRow }) {
  return (
    <ul className="space-y-0.5">
      {describeChanges(row).map((change) => (
        <li key={change.label} className="text-xs">
          <span className="font-medium">{change.label}</span>{" "}
          <span className="text-slate-500 line-through">{change.from}</span>{" "}
          <span className="text-slate-400">→</span>{" "}
          <span className="font-medium text-emerald-700">{change.to}</span>
        </li>
      ))}
    </ul>
  );
}

// ---------------------------------------------------------------------------
// Whose account it is
// ---------------------------------------------------------------------------

/**
 * Where the never-guess rule shows. An exact email match is applied to an
 * account nobody has linked yet. A similar name is offered with its score. An
 * account already linked to somebody stays with them unless a person says
 * otherwise, whatever address the file gives.
 */
export function PersonCell({ row, context }: { row: StagedRow; context: PreviewContext }) {
  const { people, editable } = context;
  const person = (id: string | null) => (id ? people.get(id) : undefined);
  const current = person(row.currentPersonId);
  const chosen = person(row.decidedPersonId);
  const owner = person(row.matchedPersonId);

  if (current) {
    if (!owner) return <td className="text-sm">{current.fullName}</td>;
    return (
      <td className="space-y-1 text-sm">
        {chosen ? (
          <div>
            <span className="badge bg-amber-100 text-amber-900">Will move</span> from {current.fullName}{" "}
            to {chosen.fullName}
          </div>
        ) : (
          <div>
            {current.fullName} <span className="text-xs text-slate-500">(stays linked)</span>
            <p className="text-xs text-amber-800">
              The address in this file belongs to {owner.fullName}.
            </p>
          </div>
        )}
        {editable ? (
          <Decide row={row} action={chosen ? "clearPerson" : "useMatch"} context={context} className={QUIET}>
            {chosen ? `Keep with ${current.fullName}` : `Move to ${owner.fullName}`}
          </Decide>
        ) : null}
      </td>
    );
  }

  if (chosen) {
    return (
      <td className="space-y-1 text-sm">
        <div>
          <span className="badge bg-emerald-100 text-emerald-800">
            {row.matchedPersonId === row.decidedPersonId ? "Matched on email" : "Chosen"}
          </span>{" "}
          {chosen.fullName}
        </div>
        {editable ? (
          <Decide row={row} action="clearPerson" context={context} className={QUIET}>
            Clear
          </Decide>
        ) : null}
      </td>
    );
  }

  if (row.createPerson) {
    return (
      <td className="space-y-1">
        <span className="badge bg-sky-100 text-sky-800">New person will be created</span>
        {editable ? (
          <Decide row={row} action="clearPerson" context={context} className={QUIET}>
            Cancel
          </Decide>
        ) : null}
      </td>
    );
  }

  const suggested = person(row.suggestedPersonId);
  const canonical = readCanonical(row);
  const { suggestedBecause, turnedDown } = canonical;
  const canCreate = !owner && createsPerson({ ...row, createPerson: true }, canonical);
  return (
    <td className="space-y-1.5">
      <span className="badge bg-violet-100 text-violet-800">Unmatched</span>
      {owner ? (
        <div className="space-y-1 text-xs">
          <p>
            This address belongs to <span className="font-medium">{owner.fullName}</span>.
            {turnedDown ? " The account was left unlinked from them before." : ""}
          </p>
          {editable ? (
            <Decide row={row} action="useMatch" context={context}>
              Link to {owner.fullName}
            </Decide>
          ) : null}
        </div>
      ) : null}
      {suggested ? (
        <div className="space-y-1 text-xs">
          <p>
            Possible match: <span className="font-medium">{suggested.fullName}</span>{" "}
            <span className="text-slate-500">
              ({suggestedBecause ?? `${Math.round((row.suggestedPersonScore ?? 0) * 100)}% name similarity`})
            </span>
            {turnedDown ? ". The account was left unlinked from them before." : ""}
          </p>
          {editable ? (
            <Decide row={row} action="acceptSuggestion" context={context}>
              Accept
            </Decide>
          ) : null}
        </div>
      ) : null}
      {editable ? (
        <div className="flex flex-wrap items-start gap-1">
          <form key={decided(row)} action={updateStagedRow} className="flex items-center gap-1">
            <input type="hidden" name="rowId" value={row.id} />
            <input type="hidden" name="action" value="setPerson" />
            <input type="hidden" name="view" value={context.view} />
            <input
              name="person"
              list={PEOPLE_LIST_ID}
              autoComplete="off"
              aria-label="Link to a person"
              placeholder="Link to…"
              className="input h-7 w-44 px-2 py-0 text-xs"
            />
            <SlowButton name="" className="btn-secondary btn-sm">
              Link
            </SlowButton>
          </form>
          {canCreate ? (
            <Decide row={row} action="createPerson" context={context}>
              Create person
            </Decide>
          ) : null}
        </div>
      ) : null}
      {context.unknownPersonRow === row.id ? (
        <p role="alert" className="text-xs text-red-700">
          That matches nobody, or more than one person. Pick a name from the list.
        </p>
      ) : null}
    </td>
  );
}

/** Everyone who can be linked. Once per page: a copy in every row made it enormous. */
export function PeopleList({ people }: { people: PersonRef[] }) {
  return (
    <datalist id={PEOPLE_LIST_ID}>
      {people.map((person) => (
        <option key={person.id} value={personLabel(person)} />
      ))}
    </datalist>
  );
}

export function SkipCell({ row, context }: { row: StagedRow; context: PreviewContext }) {
  if (!context.editable) return row.skip ? <td className="text-xs text-slate-500">Skipped</td> : <td />;
  return (
    <td>
      <Decide row={row} action="skip" on={!row.skip} context={context}>
        {row.skip ? "Include" : "Skip"}
      </Decide>
    </td>
  );
}
