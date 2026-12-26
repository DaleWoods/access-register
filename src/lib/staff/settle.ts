import type {
  EmployeeStatus,
  PersonType,
  StaffDecision,
  StaffFinding,
} from "@prisma/client";
import { hasLeft } from "@/lib/flags";
import { normaliseEmail } from "@/lib/matching";
import { numberKey } from "@/lib/staff/match";
import type { ListEntry } from "@/lib/staff/read";

/**
 * What applying a staff list would do to one person.
 *
 * The preview and the commit both ask this, so what is shown is what is
 * written. It works from the person as they are now, not as they were when the
 * file was read, so an answer given elsewhere in the meantime counts.
 *
 * The rules that matter:
 *  - Being absent from a list never makes anybody a leaver. Lists leave people
 *    out for all sorts of reasons, so it raises a flag for somebody to answer.
 *  - Being on one never quietly brings a leaver back, whether they are marked as
 *    Left or only their leave date has passed.
 *  - A leave date the list does not have is not one it says is wrong. The register's
 *    own is only taken away if it has passed and somebody says they are still here.
 */

export type PersonNow = {
  employeeStatus: EmployeeStatus;
  personType: PersonType;
  leaveDate: Date | null;
  hrReference: string | null;
  primaryEmail: string | null;
  alternateEmails: string[];
  lastSeenOnStaffList: Date | null;
  missingFromStaffListSince: Date | null;
  mergedIntoId: string | null;
  /** Reinstating somebody would leave this running, ready to swallow their next departure. */
  leaverCaseOpen: boolean;
};

export type FindingNow = {
  finding: StaffFinding;
  leaveDate: Date | null;
  why: string;
  number: string;
  emails: string[];
  candidate: ListEntry | null;
  samePerson: boolean | null;
  decision: StaffDecision | null;
  /** Somebody answered for them, but their record has been changed since. */
  lapsed?: boolean;
  identity: string;
};

/** Which part of the preview somebody belongs in. */
export type Section =
  /** The list says they have gone. */
  | "left"
  /** The list does not have them. */
  | "missing"
  /** The list has them, and somebody has to say what that means. */
  | "unclear"
  /** The list has them as working here, and the register has them as gone. */
  | "back"
  /** The list has them as working here. */
  | "here"
  /** The list tells us nothing new. */
  | "agreed"
  /** Edited or merged since the file was read, so the finding may be wrong. */
  | "edited";

/** What applying the list does to them. Kept with the check as its result. */
export type Effect =
  /** Confirmed as working here. */
  | "confirmed"
  /** Was marked Left, and is not any more. */
  | "reinstated"
  | "marked-left"
  /** Flagged as not on the staff list. */
  | "flagged"
  /** Recorded as something other than an employee. */
  | "retyped"
  /** Left alone, because nobody has said what to do. */
  | "unanswered"
  /** Left alone, because there is nothing to do. */
  | "agreed";

export type PersonChanges = Partial<
  Pick<
    PersonNow,
    | "employeeStatus"
    | "personType"
    | "leaveDate"
    | "hrReference"
    | "alternateEmails"
    | "lastSeenOnStaffList"
    | "missingFromStaffListSince"
  >
>;

export type Settled = { section: Section; effect: Effect; changes: PersonChanges };

export type ListContext = {
  listDate: Date;
  /** Addresses and numbers that somebody in the register holds, or that two would be given. */
  taken: { emails: Set<string>; numbers: Set<string> };
  now: Date;
};

/** Who somebody can be recognised by. If this changes, the list has to be read again. */
export function identityOf(person: {
  primaryEmail: string | null;
  alternateEmails: string[];
  hrReference: string | null;
}): string {
  const addresses = [person.primaryEmail, ...person.alternateEmails].map(normaliseEmail).filter(Boolean);
  return [...new Set(addresses)].sort().concat(`#${numberKey(person.hrReference)}`).join(" ");
}

/** What an answer about somebody goes by. Once any of this has been changed, it has to be given again. */
export function employmentKey(person: Pick<PersonNow, "employeeStatus" | "leaveDate" | "personType">): string {
  return [person.employeeStatus, person.leaveDate?.toISOString().slice(0, 10), person.personType].join(" ");
}

/** Employees should be on every list, and so should anybody who has been on one before. */
export function belongsOnList(person: Pick<PersonNow, "personType" | "lastSeenOnStaffList">): boolean {
  return person.personType === "EMPLOYEE" || person.lastSeenOnStaffList !== null;
}

/** The finding once "is this them?" has been answered. */
export function findingAfterAnswer(
  row: FindingNow,
): Pick<FindingNow, "finding" | "leaveDate" | "number" | "emails"> {
  if (row.candidate && row.samePerson) {
    const { finding, leaveDate, number, emails } = row.candidate;
    return { finding, leaveDate: leaveDate ? new Date(leaveDate) : null, number, emails };
  }
  // Not the one the list has gone by, so it does not have them. If it has them as gone in
  // another row, that stands.
  if (row.samePerson === false && row.finding === "UNCLEAR") {
    return { finding: "MISSING", leaveDate: null, number: "", emails: [] };
  }
  return row;
}

export function settlePerson(row: FindingNow, person: PersonNow, list: ListContext): Settled {
  if (person.mergedIntoId || identityOf(person) !== row.identity) {
    return { section: "edited", effect: "unanswered", changes: {} };
  }
  const { section, effect, changes: wanted } = settle(row, person, list);
  const changes = whatDiffers(person, wanted);
  return {
    // Anybody asked about stays where they were, so the answer can be seen and undone.
    section: row.samePerson === null ? section : row.finding === "MISSING" ? "missing" : "unclear",
    // Said about an earlier list as well, so it is on record.
    effect: effect === "retyped" && !Object.keys(changes).length ? "agreed" : effect,
    changes,
  };
}

function settle(row: FindingNow, person: PersonNow, list: ListContext): Settled {
  const said = findingAfterAnswer(row);
  const { decision } = row;
  const gone = hasLeft(person, list.now);
  /** For somebody who is still here. A date that has passed is wrong, and one to come may well be right. */
  const notGone: PersonChanges = hasLeft({ ...person, employeeStatus: "ACTIVE" }, list.now) ? { leaveDate: null } : {};
  const settled = (section: Section, effect: Effect, changes: PersonChanges = {}): Settled => ({
    section,
    effect,
    changes,
  });

  /** Whatever the list knows about them that the register does not. */
  const details = (): PersonChanges => {
    const number = numberKey(said.number);
    // Once somebody has said that this is them, a number they had before is out of date.
    // Kept, it would have every list asking again.
    const wanted = !person.hrReference || row.samePerson === true;
    const held = new Set([person.primaryEmail, ...person.alternateEmails].map(normaliseEmail));
    const fresh = said.emails.filter((email) => !held.has(email) && !list.taken.emails.has(email));
    return {
      ...(number && wanted && !list.taken.numbers.has(number) ? { hrReference: said.number } : {}),
      ...(fresh.length ? { alternateEmails: [...person.alternateEmails, ...fresh] } : {}),
    };
  };
  const worksHere = (): PersonChanges => ({
    ...details(),
    employeeStatus: "ACTIVE",
    ...(said.finding === "HERE" && said.leaveDate ? { leaveDate: said.leaveDate } : notGone),
    lastSeenOnStaffList: list.listDate,
    missingFromStaffListSince: null,
  });
  const markLeft = (): PersonChanges => ({
    ...details(),
    employeeStatus: "LEFT",
    ...(said.leaveDate ? { leaveDate: said.leaveDate } : {}),
    missingFromStaffListSince: null,
  });

  if (said.finding === "HERE") {
    if (!gone) return settled("here", "confirmed", worksHere());
    // They went after this list was drawn up, so both are right.
    if (person.leaveDate && person.leaveDate >= list.listDate) return settled("agreed", "agreed");
    // Only a leave date said they had gone, and the list has another one for them.
    if (person.employeeStatus !== "LEFT" && said.leaveDate) return settled("here", "confirmed", worksHere());
    return decision === "HERE" && !person.leaverCaseOpen
      ? settled("back", "reinstated", worksHere())
      : settled("back", "unanswered");
  }

  if (person.employeeStatus === "LEFT") {
    const learned = said.leaveDate && !person.leaveDate ? { leaveDate: said.leaveDate } : {};
    return settled("agreed", "agreed", learned);
  }
  if (gone && said.finding !== "LEFT") return settled("agreed", "agreed");
  if (said.finding === "MISSING" && !belongsOnList(person)) return settled("agreed", "agreed");

  // A contractor the list has as gone may have been on the staff before, and
  // still be here. Only somebody who knows them can say.
  const oldJob = said.finding === "LEFT" && !belongsOnList(person);
  // They may be on it again, under another number or address, and nobody has said.
  const movedOn = said.finding === "LEFT" && row.why !== "" && row.samePerson === null;
  // Somebody once said that the list is wrong about them, and may still think so.
  const disputed = said.finding === "LEFT" && row.lapsed;
  const section = oldJob || movedOn || disputed
    ? "unclear"
    : ({ LEFT: "left", MISSING: "missing", UNCLEAR: "unclear" } as const)[said.finding];
  switch (decision) {
    case "LEFT":
      return settled(section, "marked-left", markLeft());
    case "CONTRACTOR":
    case "PARTNER":
    case "SERVICE_ACCOUNT":
      // Forgetting that they were ever on a list is what stops the next one
      // expecting them. The checks themselves still have it on record.
      return settled(section, "retyped", {
        ...notGone,
        personType: decision,
        lastSeenOnStaffList: null,
        missingFromStaffListSince: null,
      });
    case "HERE":
      // No list has them as working here, so the next one is not expected to.
      if (oldJob) return settled(section, "confirmed", { ...notGone, employeeStatus: "ACTIVE" });
      if (section === "unclear") return settled(section, "confirmed", worksHere());
      break;
    case null:
      if (section === "unclear") return settled(section, "unanswered");
      if (section === "left") return settled(section, "marked-left", markLeft());
  }
  // Not on the list, or somebody says the list is wrong. Either way it stays
  // flagged until a list agrees or somebody says what they are.
  return settled(section, "flagged", {
    ...(decision === "HERE" ? { ...notGone, employeeStatus: "ACTIVE" as const } : {}),
    missingFromStaffListSince: person.missingFromStaffListSince ?? list.listDate,
  });
}

function whatDiffers(person: PersonNow, changes: PersonChanges): PersonChanges {
  const plain = (value: unknown) => JSON.stringify(value ?? null);
  return Object.fromEntries(
    Object.entries(changes).filter(([key, value]) => plain(value) !== plain(person[key as keyof PersonNow])),
  );
}
