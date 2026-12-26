import { readDate, saysNothing, type DateOrder } from "@/lib/import/dates";
import { statusKey } from "@/lib/import/status";
import { isEmailAddress, normaliseEmail } from "@/lib/matching";
import { isWholeName, namePart, type StaffColumn } from "@/lib/staff/columns";
import { numberKey } from "@/lib/staff/match";
import type { StaffStatus } from "@/lib/staff/status";

/**
 * One row of a staff list, reduced to who it is about and whether they work
 * here. Everything else in the row is dropped at this point.
 */
export type ListEntry = {
  /** Which row it was, so that one row cannot be two people. */
  row: number;
  name: string;
  emails: string[];
  number: string;
  finding: StaffStatus | "UNCLEAR";
  /** YYYY-MM-DD */
  leaveDate: string | null;
  /** Why it is unclear. */
  why: string;
};

/**
 * How long a staff list may be: four times as long as a vendor's file, because most
 * of it is about nobody in the register and goes no further than being read.
 */
export const MAX_STAFF_ROWS = 20_000;

/** YYYY-MM-DD, compared as text. Employment runs in days, not moments. */
export type Day = string;

export function toDay(date: Date): Day {
  return date.toISOString().slice(0, 10);
}

export function fromDay(day: Day): Date {
  return new Date(`${day}T00:00:00.000Z`);
}

const longDay = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "long",
  year: "numeric",
  timeZone: "UTC",
});

export function spellDay(day: Day | Date): string {
  return longDay.format(typeof day === "string" ? fromDay(day) : day);
}

export function readEntries(
  rows: Record<string, string>[],
  columns: StaffColumn[],
  when: { listDate: Day; today: Day },
): ListEntry[] {
  const headed = (field: StaffColumn["field"]) => columns.filter((c) => c.field === field).map((c) => c.header);
  const [emailColumns, numberColumns] = [headed("email"), headed("number")];
  // Whole names first, and then the parts in the order they go in.
  const nameColumns = headed("name").map((header) => ({ header, whole: namePart(header) === 0 }));
  const status = columns.find((c) => c.field === "status");
  const leave = columns.find((c) => c.field === "leaveDate");

  return rows.flatMap((row, index) => {
    const cell = (header: string) => (row[header] ?? "").trim();
    const emails = [...new Set(emailColumns.flatMap((header) => addressesIn(cell(header))))];
    const number = numberColumns.map(cell).find((value) => !saysNothing(value) && numberKey(value)) ?? "";
    const names = nameColumns
      .map(({ header, whole }) => ({ value: cell(header), whole }))
      .filter(({ value }) => !saysNothing(value));
    const name =
      names.find(({ value, whole }) => whole && isWholeName(value))?.value ??
      [...new Set(names.map(({ value }) => value))].join(" ");
    if (!emails.length && !number && !name) return [];

    const word = status && row[status.header];
    // Some rows stop early. One that stops before it says whether they work here has not said so.
    const silent = status ? word === undefined : leave !== undefined && row[leave.header] === undefined;
    return {
      row: index + 1,
      name,
      emails,
      number,
      ...judge(
        word === undefined ? null : status!.statuses[statusKey(word)],
        silent,
        leave ? cell(leave.header) : "",
        leave?.order ?? null,
        when,
      ),
    };
  });
}

/**
 * The addresses in one cell, however many there are and however they are written.
 * Microsoft writes "smtp:old@x.com+SMTP:main@x.com+X500:/o=…". Of those only the main
 * one is used, because the others can have belonged to somebody who has left.
 */
function addressesIn(cell: string): string[] {
  const parts = cell.split(/[\s,;<>]+|\+(?=[a-z0-9]+:)/i).map((part) => /^(?:([a-z][a-z0-9]*):)?(.*)$/i.exec(part)!);
  const mail = parts.filter(([, type]) => type?.toLowerCase() === "smtp");
  const main = mail.length > 1 ? mail.filter(([, type]) => type === "SMTP") : mail;
  return (
    [...parts.filter(([, type]) => !type), ...main]
      .map(([, , address]) => normaliseEmail(address))
      // Entra gives a guest an address of its own making, which is nobody's.
      .filter((email) => isEmailAddress(email) && !email.includes("#ext#"))
  );
}

/**
 * Does this row say they work here? A leave date that is still to come means
 * they do, whatever the status says: ADP marks people Terminated in advance.
 */
function judge(
  status: StaffStatus | null,
  silent: boolean,
  leaveText: string,
  order: DateOrder | null,
  { listDate, today }: { listDate: Day; today: Day },
): Pick<ListEntry, "finding" | "leaveDate" | "why"> {
  const leaveDate = readLeaveDay(leaveText, order);

  if (leaveDate === undefined) {
    if (status === "LEFT") return { finding: "LEFT", leaveDate: null, why: "" };
    return {
      finding: "UNCLEAR",
      leaveDate: null,
      why: `The list gives them a leave date that cannot be read: “${leaveText.slice(0, 40)}”.`,
    };
  }
  if (leaveDate === null) {
    if (silent) return { finding: "UNCLEAR", leaveDate, why: "Their row on the list stops before it says whether they work here." };
    return { finding: status ?? "HERE", leaveDate, why: "" };
  }
  // The last day at work is still a day at work.
  if (leaveDate >= today) return { finding: "HERE", leaveDate, why: "" };
  // Gone since an older list was made is not a contradiction. Gone before it is.
  if (status === "HERE" && leaveDate < listDate) {
    return {
      finding: "UNCLEAR",
      leaveDate,
      why: `The list says they work here, and also that they left on ${spellDay(leaveDate)}.`,
    };
  }
  return { finding: "LEFT", leaveDate, why: "" };
}

const londonDay = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/London",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** A day, null when there is none, or undefined when it cannot be read. */
function readLeaveDay(text: string, order: DateOrder | null): Day | null | undefined {
  const reading = readDate(text, order);
  if (reading.kind === "unreadable") return undefined;
  if (reading.kind !== "date") return null;
  // Entra keeps these in UTC, so midnight on 1 September in a UK summer is
  // written as 23:00 on 31 August.
  const day = /\dZ$/i.test(text) ? londonDay.format(reading.date) : toDay(reading.date);
  // 31/12/2099 is how some HR systems write "no leave date", and with two digits it reads as 1999.
  return day >= "2099" || (day === "1999-12-31" && !text.includes("1999")) ? null : day;
}
