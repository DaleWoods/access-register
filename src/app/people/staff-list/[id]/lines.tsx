import Link from "next/link";
import type { Person, PersonType, StaffDecision, StaffFinding } from "@prisma/client";
import type { ReactNode } from "react";
import { TickBox } from "@/components/tick-box";
import { effectTitle } from "@/lib/staff/preview";
import { spellDay, type ListEntry } from "@/lib/staff/read";
import type { Effect } from "@/lib/staff/settle";

/** One person on a staff-list check, before it is applied or after. */
export type Line = {
  id: string;
  person: Pick<Person, "id" | "fullName" | "primaryEmail" | "personType">;
  liveAccounts: number;
  finding: StaffFinding;
  leaveDate: Date | null;
  why: string;
  relatedIds: string[];
  effect: Effect;
  decision: StaffDecision | null;
  note: string;
};

const TYPE_NAMES: Record<PersonType, string> = {
  EMPLOYEE: "employee",
  CONTRACTOR: "contractor",
  PARTNER: "partner",
  SERVICE_ACCOUNT: "shared or service account",
};

/** The heading for each column that every table of people has. */
export const HEADINGS = (
  <>
    <th>Person</th>
    <th>Live accounts</th>
    <th className="w-96">The list says</th>
    <th className="w-80">Result</th>
  </>
);

/** What applying the list does to them. True before and after, so one wording serves for both. */
function resultFor({ effect, decision, liveAccounts }: Line): string {
  if (effect === "marked-left" && liveAccounts) return "Marked as Left, and their accounts flagged";
  if (effect === "retyped") return `Recorded as a ${TYPE_NAMES[decision as PersonType]}`;
  return effectTitle(effect);
}

function whatTheListSays({ finding, leaveDate, why }: Line): string {
  switch (finding) {
    case "LEFT":
      return `${leaveDate ? `Left on ${spellDay(leaveDate)}` : "Left, with no date"}. ${why}`.trim();
    case "HERE":
      return leaveDate ? `Works here until ${spellDay(leaveDate)}` : "Works here";
    case "MISSING":
      return `Not on it. ${why}`.trim();
    case "UNCLEAR":
      return why;
  }
}

export function LineRow({
  line,
  names,
  tick,
  known,
  question,
  extra,
}: {
  line: Line;
  /** People in the register that the finding is also about. */
  names: Map<string, string>;
  /** Whether they can be ticked and answered for. Undefined where nobody can be. */
  tick?: boolean;
  /** What was already known about them. */
  known?: ReactNode;
  /** Something to ask about them. */
  question?: ReactNode;
  /** Anything else about the result. */
  extra?: ReactNode;
}) {
  const { person } = line;
  return (
    <tr id={`r-${line.id}`} className="scroll-mt-24">
      {tick === undefined ? null : (
        <td>
          {tick ? (
            <TickBox name="chosen" value={line.id} aria-label={`Choose ${person.fullName}`} />
          ) : null}
        </td>
      )}
      <td>
        <Link href={`/people/${person.id}`} className="link font-medium">
          {person.fullName}
        </Link>
        <div className="text-[11px] text-slate-500">
          {[person.primaryEmail, TYPE_NAMES[person.personType]].filter(Boolean).join(" · ")}
        </div>
        {known}
      </td>
      <td className={`tabular-nums ${line.liveAccounts ? "" : "text-slate-400"}`}>{line.liveAccounts}</td>
      <td className="text-sm">
        {whatTheListSays(line)}
        {line.relatedIds.map((id) => (
          <div key={id}>
            <Link href={`/people/${id}`} className="link text-xs">
              {names.get(id) ?? "The other person"}
            </Link>
          </div>
        ))}
        {question}
      </td>
      <td className="text-sm">
        <span className={line.decision ? "font-medium" : ""}>{resultFor(line)}</span>
        {line.note ? <div className="text-xs text-slate-600">&ldquo;{line.note}&rdquo;</div> : null}
        {extra}
      </td>
    </tr>
  );
}

const SAID = { HERE: "works here", LEFT: "has left", UNCLEAR: "not clear whether they work here" };

/** Somebody on the list who may be them, for whoever knows them to look at. */
export function Candidate({ entry }: { entry: ListEntry }) {
  const known = [entry.name, ...entry.emails, entry.number ? `number ${entry.number}` : ""].filter(Boolean);
  return (
    <span className="font-medium">
      {known.join(" · ") || "Somebody with no name"}
      <span className="font-normal"> ({SAID[entry.finding]})</span>
    </span>
  );
}
