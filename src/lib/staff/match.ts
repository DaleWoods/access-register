import type { StaffFinding } from "@prisma/client";
import {
  couldBeOnePerson,
  createPersonMatcher,
  nameFromEmail,
  normaliseEmail,
  normaliseName,
} from "@/lib/matching";
import type { ListEntry } from "@/lib/staff/read";
import { takeTurns } from "@/lib/take-turns";

/**
 * Working out who in the register each row of a staff list is about.
 *
 * An address or an employee number is proof, unless the list has it against
 * several names, or against a name with nothing in common with theirs. A name
 * never is: it only gets as far as asking somebody "is this them?". And where
 * the proof points two ways, nothing is concluded about anyone involved, because
 * the usual cause is one person recorded twice, or an old address given to a new
 * starter.
 *
 * Pure, so every case can be tested without a database.
 */

export type PersonToMatch = {
  id: string;
  fullName: string;
  primaryEmail: string | null;
  alternateEmails: string[];
  hrReference: string | null;
  /** Would be on a complete list of current staff, so being absent means something. */
  expected: boolean;
};

/** What the list says about one person in the register. */
export type PersonFinding = Pick<ListEntry, "leaveDate" | "number" | "emails" | "why"> & {
  personId: string;
  finding: StaffFinding;
  /** Other people in the register that `why` is about. */
  relatedIds: string[];
  /** Somebody on the list who might be them. */
  candidate: ListEntry | null;
};

export type MatchedList = {
  findings: PersonFinding[];
  /** How many people on the list have nothing to do with the register. */
  strangers: number;
  /** Addresses and numbers the list has against more than one name. */
  sharedOnList: number;
  /** People in the register whose number somebody else has too. */
  sharedNumbers: string[];
};

/** Excel drops leading zeros, so 00123 and 123 are the same employee. All zeros is nobody's number. */
export function numberKey(value: string | null): string {
  return (value ?? "").trim().toUpperCase().replace(/^0+/, "");
}

const addressesOf = ({ primaryEmail, alternateEmails }: PersonToMatch) =>
  [primaryEmail, ...alternateEmails].map(normaliseEmail).filter(Boolean);

/** What a row or a person can be recognised by. An address is itself, and a number has # before it. */
function marksOf(emails: string[], number: string | null): string[] {
  const key = numberKey(number);
  return [...emails.map(normaliseEmail), key && `#${key}`].filter(Boolean);
}

/** The rows that point at one person, by how far each can be trusted. */
type RowsAbout = {
  /** Theirs beyond doubt. */
  certain: ListEntry[];
  /** Theirs, or somebody else's who has their address or number now. */
  doubtful: Doubtful[];
  /** Other people in the register that a row could be about just as well. */
  tangled: Set<string>;
  /** Other people in the register that a row is about instead, going by the name on it. */
  passedOn: Set<string>;
};
type Doubtful = { entry: ListEntry; why: string; stranger: boolean };

export async function matchList(
  listed: ListEntry[],
  people: PersonToMatch[],
  threshold: number,
): Promise<MatchedList> {
  const turn = takeTurns();
  const { entries, shared } = dropShared(listed);
  const byAddress = new Map<string, PersonToMatch[]>();
  const byNumber = new Map<string, PersonToMatch[]>();
  for (const person of people) {
    for (const email of new Set(addressesOf(person))) add(byAddress, email, person);
    const number = numberKey(person.hrReference);
    if (number) add(byNumber, number, person);
  }

  const about = new Map<string, RowsAbout>();
  const rowsAbout = ({ id }: PersonToMatch): RowsAbout => {
    const rows = about.get(id) ?? { certain: [], doubtful: [], tangled: new Set(), passedOn: new Set() };
    about.set(id, rows);
    return rows;
  };
  const strangers = new Map<string, ListEntry[]>();
  /** Who in the register each row is about, or could be. */
  const holders = new Map<number, PersonToMatch[]>();

  for (const entry of entries) {
    await turn();
    const addressed = new Set(entry.emails.flatMap((email) => byAddress.get(email) ?? []));
    const numbered = byNumber.get(numberKey(entry.number)) ?? [];
    const owners = [...new Set([...addressed, ...(numbered.length === 1 ? numbered : [])])];
    if (!owners.length) {
      add(strangers, entry.emails[0] || numberKey(entry.number) || normaliseName(entry.name), entry);
      continue;
    }

    // If only one of them has the name that is on the row, it is theirs.
    const named = owners.length > 1 ? owners.filter((p) => !strangersByName(entry.name, p.fullName)) : owners;
    holders.set(entry.row, named.length === 1 ? named : owners);
    if (named.length !== 1) {
      for (const person of owners) {
        for (const other of owners) if (other !== person) rowsAbout(person).tangled.add(other.id);
      }
      continue;
    }
    const [person] = named;
    for (const other of owners) if (other !== person) rowsAbout(other).passedOn.add(person.id);
    const doubt = doubtAbout(entry, person, addressed.has(person));
    if (doubt) rowsAbout(person).doubtful.push({ entry, ...doubt });
    else rowsAbout(person).certain.push(entry);
  }

  /** Everybody who is not in the register, or might not be, with the rows they were put together from. */
  const rowsOf = new Map([...strangers.values()].map((rows) => [combine(rows), rows]));
  const unknown = [...rowsOf.keys()];
  const unknownAt = new Map([...rowsOf].flatMap(([entry, rows]) => rows.map(({ row }) => [row, entry] as const)));
  const suggest = namesakes(people, about, unknown, threshold);
  const listedToo = stillListed(listed, holders, unknownAt);

  const findings: PersonFinding[] = [];
  for (const person of people) {
    await turn();
    const found = conclude(person, about.get(person.id));
    const nothing = { leaveDate: null, number: "", emails: [], why: "", relatedIds: [], candidate: null };
    if (found) findings.push({ ...nothing, personId: person.id, ...found, ...warning(person, found) });
  }

  /**
   * Saying that somebody on the list is them takes what it says about that one. If that is
   * that they have left, any other row that could be them is mentioned before they do.
   */
  function warning(person: PersonToMatch, { candidate, relatedIds = [] }: Partial<PersonFinding>) {
    if (candidate?.finding !== "LEFT") return {};
    const { why, relatedIds: others = [] } = listedToo(person, rowsOf.get(candidate)!);
    return why ? { candidate: { ...candidate, why }, relatedIds: [...new Set([...relatedIds, ...others])] } : {};
  }

  function conclude(
    person: PersonToMatch,
    rows?: RowsAbout,
  ): (Partial<PersonFinding> & Pick<PersonFinding, "finding">) | null {
    const unsure = rows ? likeliest(rows.doubtful) : null;
    if (unsure) rowsOf.set(unsure.entry, unsure.rows);
    if (rows?.certain.length) {
      const { finding, leaveDate, number, emails, why } = combine(rows.certain);
      const fact = { finding, leaveDate, number, emails, why };
      // A row that is certainly them and says they work here settles it.
      if (finding !== "LEFT") return fact;
      // One that says they have left does not, if they may be on the list again.
      if (!rows.tangled.size) {
        return unsure && unsure.entry.finding !== "LEFT"
          ? { ...fact, why: unsure.why, candidate: unsure.entry }
          : { ...fact, ...listedToo(person, rows.certain) };
      }
    }
    if (rows?.tangled.size) {
      return {
        finding: "UNCLEAR",
        why: "One person on the list matches more than one person in the register. If they are the same person, merge them.",
        relatedIds: [...rows.tangled],
      };
    }
    if (unsure) {
      // Under somebody else's name. If the list has theirs as well, that is the one to ask about.
      const own = unsure.stranger ? suggest(person).candidate : null;
      return own
        ? { finding: "UNCLEAR", why: `${unsure.why} It has a name like theirs too.`, candidate: own }
        : { finding: "UNCLEAR", why: unsure.why, candidate: unsure.entry };
    }
    if (!person.expected) return null;
    if (rows?.passedOn.size) {
      return {
        finding: "MISSING",
        why: "It has their address or employee number, but against somebody else in the register.",
        relatedIds: [...rows.passedOn],
        candidate: suggest(person).candidate ?? null,
      };
    }
    const unused = marksOf(addressesOf(person), person.hrReference).some((mark) => shared.has(mark));
    return {
      finding: "MISSING",
      why: unused
        ? "The list has their address or employee number against more than one person, so it says nothing about them."
        : "",
      ...suggest(person),
    };
  }

  return {
    findings,
    strangers: unknown.length,
    sharedOnList: shared.size,
    sharedNumbers: [...byNumber.values()].flatMap((held) => (held.length > 1 ? held.map((p) => p.id) : [])),
  };
}

function add<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const held = map.get(key);
  if (held) held.push(value);
  else map.set(key, [value]);
}

/**
 * A shop's shared address, or a column that is not really an employee number,
 * turns up against several people. Somebody who still works there would then
 * vouch for somebody who has left, so neither is used to recognise anyone.
 */
function dropShared(entries: ListEntry[]): { entries: ListEntry[]; shared: Set<string> } {
  const names = new Map<string, Set<string>>();
  const others = new Map<string, Set<string>>();
  const note = (map: Map<string, Set<string>>, key: string, value: string) => {
    if (value) map.set(key, (map.get(key) ?? new Set()).add(value));
  };
  for (const { name, emails, number } of entries) {
    const key = numberKey(number);
    for (const email of emails) {
      note(names, email, normaliseName(name));
      note(others, email, key);
    }
    if (key) {
      note(names, `#${key}`, normaliseName(name));
      note(others, `#${key}`, emails[0] ?? "");
    }
  }
  // Where the list has no names, go by whatever else tells people apart.
  const keys = new Set([...names.keys(), ...others.keys()]);
  const shared = new Set([...keys].filter((key) => (names.get(key) ?? others.get(key)!).size > 1));
  if (!shared.size) return { entries, shared };
  return {
    entries: entries.map((entry) => ({
      ...entry,
      emails: entry.emails.filter((email) => !shared.has(email)),
      number: shared.has(`#${numberKey(entry.number)}`) ? "" : entry.number,
    })),
    shared,
  };
}

/** Why a row that points at one person might still be about somebody else, and whether it has somebody else's name. */
function doubtAbout(
  entry: ListEntry,
  person: PersonToMatch,
  byAddress: boolean,
): { why: string; stranger: boolean } | null {
  const [listed, held] = [numberKey(entry.number), numberKey(person.hrReference)];
  if (byAddress && listed && listed === held) return null;
  // Somebody the register only knows as dw1@ is called Dw1 in it, which says no more than the
  // address does. dale.woods@ says whose it is, so somebody else's name beside it counts.
  const known = normaliseName(person.fullName);
  const nameless =
    !known.includes(" ") &&
    addressesOf(person).some((email) => entry.emails.includes(email) && normaliseName(nameFromEmail(email)) === known);
  const stranger = !nameless && strangersByName(entry.name, person.fullName);
  if (byAddress && listed && held) {
    return {
      why: "The list has their address against a different employee number. Addresses get given to new starters, so this may be somebody else.",
      stranger,
    };
  }
  if (!stranger) return null;
  if (!byAddress) {
    return { why: "The list has their employee number against a different name and address.", stranger };
  }
  return {
    why:
      "The list has their address against a completely different name." +
      (listed ? "" : " If it is them, correct their name here, or every list will ask again."),
    stranger,
  };
}

/** In so many names that having one in common says nothing. */
const COMMON_WORDS = new Set([
  "mr", "mrs", "ms", "dr", "van", "von", "de", "der", "den", "di", "da", "la", "le", "el", "al", "bin",
]);

/** Two names with nothing in common, not even "Smith" and "jsmith". */
export function strangersByName(a: string, b: string): boolean {
  const [left, right] = [a, b].map((name) => normaliseName(name).split(" ").filter(Boolean));
  if (!left.length || !right.length) return false;
  const [these, those] = [runTogether(left), runTogether(right)];
  const alike = [...these].some((name) => those.has(name)) || madeFrom(left, right) || madeFrom(right, left);
  return !alike && !couldBeOnePerson(a, b);
}

/** A name's words, and any of them that are next to each other as one: Mary Ann is also Maryann. */
function runTogether(words: string[]): Set<string> {
  const all = new Set<string>();
  words.forEach((_, first) => {
    let together = "";
    let telling = false;
    for (const word of words.slice(first)) {
      together += word;
      telling ||= word.length > 1 && !COMMON_WORDS.has(word);
      if (telling) all.add(together);
    }
  });
  return all;
}

/** Is the other one jsmith, smithj or jsmith2, for John Smith? Johnson is not, for all that it starts with John. */
function madeFrom(words: string[], [username, ...more]: string[]): boolean {
  if (more.length) return false;
  return words.some((word) => {
    if (word.length < 3 || !username.includes(word)) return false;
    const rest = username.replace(word, "").replace(/\p{N}/gu, "");
    if (rest.length > (word.length > 3 ? 2 : 1)) return false;
    return !rest || words.some((initial) => initial !== word && rest.includes(initial[0]));
  });
}

/**
 * Which of several doubtful rows to ask about. Rows with the same name are one person's,
 * as with certain ones, and the order the list happens to be in must not decide.
 */
function likeliest(rows: Doubtful[]): (Doubtful & { rows: ListEntry[] }) | null {
  const rank = ({ stranger, entry }: Doubtful) =>
    JSON.stringify([stranger, entry.finding !== "HERE", entry.name, entry.number, entry.emails, entry.leaveDate]);
  const [first, ...others] = rows.map((row) => ({ row, rank: rank(row) })).sort((a, b) => (a.rank < b.rank ? -1 : 1));
  if (!first) return null;
  const { row } = first;
  const same = others.map((o) => o.row.entry).filter((e) => normaliseName(e.name) === normaliseName(row.entry.name));
  const theirs = [row.entry, ...same];
  const entry = combine(theirs);
  // Two jobs, two numbers. Either will do to know them by next time.
  return { ...row, entry: { ...entry, number: entry.number || row.entry.number }, rows: theirs };
}

/**
 * Several rows about one person, which is what a second job or a return to work
 * looks like. Working here in any of them is working here, whatever the order.
 */
function combine(rows: ListEntry[]): ListEntry {
  const here = rows.filter((r) => r.finding === "HERE");
  const unclear = rows.filter((r) => r.finding === "UNCLEAR");
  const decisive = here.length ? here : unclear.length ? unclear : rows;
  const numbers = new Set(decisive.map((r) => numberKey(r.number)).filter(Boolean));
  const dates = decisive.map((r) => r.leaveDate);
  return {
    ...decisive[0],
    // Not every row need have it, and the order they are in must not matter.
    name: rows.map((r) => r.name).filter(Boolean).sort()[0] ?? "",
    // One job ending while another carries on is not leaving.
    leaveDate: here.length && dates.includes(null) ? null : (dates.filter(Boolean).sort().at(-1) ?? null),
    number: numbers.size === 1 ? decisive.find((r) => r.number)!.number : "",
    emails: [...new Set(rows.flatMap((r) => r.emails))].sort(),
  };
}

/** For somebody who is not on the list: is there a name on it like theirs? */
function namesakes(
  people: PersonToMatch[],
  about: Map<string, RowsAbout>,
  unknown: ListEntry[],
  threshold: number,
): (person: PersonToMatch) => Partial<PersonFinding> {
  const known = people.filter((p) => about.get(p.id)?.certain.length);
  const matcher = createPersonMatcher([
    ...known.map(({ id, fullName }) => ({ id, fullName, primaryEmail: null, alternateEmails: [] })),
    ...unknown.map(({ name }, i) => ({ id: `#${i}`, fullName: name, primaryEmail: null, alternateEmails: [] })),
  ]);

  return (person) => {
    const { suggestion, shared } = matcher.byName(person.fullName, threshold);
    if (shared) return { why: "The list has more than one name like theirs." };
    if (!suggestion) return {};
    const { personId: id } = suggestion;
    if (id.startsWith("#")) return { candidate: unknown[Number(id.slice(1))] };
    return {
      why: "The list has this name, but it belongs to another person in the register. If they are the same person, merge them.",
      relatedIds: [id],
    };
  };
}

/** Nobody has this many jobs at once. What is on more rows is a shop's, or only fills a gap. */
const MOST_JOBS = 10;

/**
 * For somebody the list has as gone: is there another row that may be them, and does not
 * say so? Moving to another part of the company often means a new number and a new
 * address, and then the old job is on the list as one that has ended. A row counts if it
 * has exactly the same name, or an address or number of theirs and not somebody else's
 * name. That includes the ones that are no use for recognising anybody, because all this
 * does is ask.
 */
function stillListed(
  listed: ListEntry[],
  holders: Map<number, PersonToMatch[]>,
  unknownAt: Map<number, ListEntry>,
): (person: PersonToMatch, gone: ListEntry[]) => Partial<PersonFinding> {
  const asListed = new Map(listed.map((row) => [row.row, row]));
  const byName = new Map<string, ListEntry[]>();
  const byMark = new Map<string, ListEntry[]>();
  const namesOn = ({ name, row }: ListEntry) =>
    name ? [name] : (holders.get(row) ?? []).map((person) => person.fullName);
  for (const row of listed) {
    if (row.finding === "LEFT") continue;
    const names = [row.name, ...(holders.get(row.row) ?? []).map((person) => person.fullName)];
    for (const name of new Set(names.map(normaliseName))) if (name) add(byName, name, row);
    for (const mark of marksOf(row.emails, row.number)) add(byMark, mark, row);
  }

  return (person, gone) => {
    const names = [person.fullName, ...gone.map((row) => row.name)].filter(Boolean);
    const marks = new Set(marksOf(addressesOf(person), person.hrReference));
    for (const { row } of gone) {
      const { emails, number } = asListed.get(row)!;
      for (const mark of marksOf(emails, number)) marks.add(mark);
    }
    const somebodyElse = (row: ListEntry) => {
      const others = namesOn(row);
      return others.length > 0 && others.every((other) => names.every((name) => strangersByName(other, name)));
    };
    const sameName = new Set(names.flatMap((name) => byName.get(normaliseName(name)) ?? []));
    const sameMark = [...marks].flatMap((mark) => {
      const rows = byMark.get(mark) ?? [];
      return rows.length > MOST_JOBS ? [] : rows.filter((row) => !somebodyElse(row));
    });
    // Rows that point at them have been dealt with already.
    const found = [...new Set([...sameName, ...sameMark])].filter((row) => !holders.get(row.row)?.includes(person));
    if (!found.length) return {};

    const candidates = [...new Set(found.flatMap((row) => unknownAt.get(row.row) ?? []))];
    const relatedIds = [...new Set(found.flatMap((row) => holders.get(row.row) ?? []).map(({ id }) => id))];
    const who = found.some((row) => sameName.has(row))
      ? "somebody of that name"
      : "the same address or employee number against somebody";
    const why = `The list also has ${who} ${found.some((row) => row.finding === "HERE") ? "working here" : "who may be working here"}`;
    if (candidates.length + relatedIds.length > 1) return { why: `${why}, more than once.`, relatedIds };
    if (candidates.length) return { why: `${why}.`, candidate: candidates[0] };
    return {
      why: `${why}, who is another person in the register. If they are the same person, merge them.`,
      relatedIds,
    };
  };
}
