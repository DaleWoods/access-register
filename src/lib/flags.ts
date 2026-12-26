import type { AccountStatus, EmployeeStatus, FieldState, Prisma } from "@prisma/client";
import { gotInTheWay, inParts, LONG_WRITE, prisma } from "@/lib/db";
import { getSettings, type AppSettings } from "@/lib/settings";

/**
 * The dormancy / expiry rule engine.
 *
 * The rule that matters most: an account can only be called dormant if we can
 * actually see its last login. Where the vendor does not expose last login the
 * account is `unverifiable` — an honest "we cannot tell" — and never dormant.
 * Where the field is exposed but nobody has captured it yet, that is
 * outstanding work (`last_login_missing`), which is a different problem again.
 */

export const FLAGS = {
  dormant: "dormant",
  unverifiable: "unverifiable",
  lastLoginMissing: "last_login_missing",
  unmatched: "unmatched",
  leaverWithAccess: "leaver_with_access",
  notOnStaffList: "not_on_staff_list",
  expiringSoon: "expiring_soon",
  expired: "expired",
  noJustification: "no_justification",
  neverReviewed: "never_reviewed",
  reviewOverdue: "review_overdue",
  removedStillListed: "removed_still_listed",
} as const;

export type FlagKey = (typeof FLAGS)[keyof typeof FLAGS];

export const FLAG_LABELS: Record<FlagKey, string> = {
  dormant: "Dormant",
  unverifiable: "Unverifiable",
  last_login_missing: "Last login not captured",
  unmatched: "Unmatched to person",
  leaver_with_access: "Leaver with access",
  not_on_staff_list: "Not on staff list",
  expiring_soon: "Expiring soon",
  expired: "Expired",
  no_justification: "No justification",
  never_reviewed: "Never reviewed",
  review_overdue: "Review overdue",
  removed_still_listed: "Removed but still listed",
};

export const FLAG_DESCRIPTIONS: Record<FlagKey, string> = {
  dormant: "No login recorded within the dormancy window.",
  unverifiable: "This vendor does not expose last login, so dormancy cannot be assessed.",
  last_login_missing: "The vendor exposes last login but no value has been captured yet.",
  unmatched: "Not yet linked to a person in the register.",
  leaver_with_access:
    "The linked person has left, or their leave date has passed, but the account is not removed.",
  not_on_staff_list:
    "The latest staff list does not have the linked person as working here, but nobody has marked them as Left.",
  expiring_soon: "Account or password expiry falls inside the configured window.",
  expired: "Account or password expiry has already passed.",
  no_justification: "No recorded reason for this access.",
  never_reviewed: "This account has never been confirmed or reviewed by a human.",
  review_overdue: "Not reviewed or confirmed within this vendor's review frequency.",
  removed_still_listed:
    "Marked Removed here, but the vendor's latest export still lists it as an account that exists.",
};

/**
 * Whether somebody has gone. A leave date that has passed counts even if nobody
 * has got round to marking them as left, so a departure recorded ahead of time
 * raises the flag on the day. The leave date itself is still a working day.
 */
export function hasLeft(
  person: { employeeStatus: EmployeeStatus; leaveDate: Date | null },
  now: Date = new Date(),
): boolean {
  return (
    person.employeeStatus === "LEFT" ||
    (person.leaveDate !== null && person.leaveDate < startOfDay(now))
  );
}

/** The same rule as a query, so a count can never disagree with a flag. */
export function peopleWhoLeft(now: Date = new Date()): Prisma.PersonWhereInput {
  return { OR: [{ employeeStatus: "LEFT" }, { leaveDate: { lt: startOfDay(now) } }] };
}

/** Their recorded status, unless their leave date has overtaken it. */
export function employmentOf(
  person: { employeeStatus: EmployeeStatus; leaveDate: Date | null },
  now: Date = new Date(),
): EmployeeStatus {
  return hasLeft(person, now) ? "LEFT" : person.employeeStatus;
}

/** Everybody with that status, by the same rule. */
export function peopleWithStatus(status: EmployeeStatus, now: Date = new Date()): Prisma.PersonWhereInput {
  if (status === "LEFT") return peopleWhoLeft(now);
  // Written out, because "not before today" would leave out anybody with no leave date.
  return { employeeStatus: status, OR: [{ leaveDate: null }, { leaveDate: { gte: startOfDay(now) } }] };
}

/** Everybody who has not left, by the same rule. */
export function peopleStillHere(now: Date = new Date()): Prisma.PersonWhereInput {
  return { OR: [peopleWithStatus("ACTIVE", now), peopleWithStatus("UNKNOWN", now)] };
}

export function startOfDay(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

export type FlagInput = {
  accountStatus: AccountStatus;
  personId: string | null;
  person: {
    employeeStatus: EmployeeStatus;
    leaveDate: Date | null;
    missingFromStaffListSince: Date | null;
  } | null;
  lastLogin: Date | null;
  lastLoginState: FieldState;
  accountExpiry: Date | null;
  accountExpiryState: FieldState;
  passwordExpiry: Date | null;
  passwordExpiryState: FieldState;
  justification: string;
  lastConfirmed: Date | null;
  lastReviewedAt: Date | null;
  reviewFrequencyMonths: number;
  stillListedAt: Date | null;
};

function monthsAgo(from: Date, months: number): Date {
  const d = new Date(from);
  d.setMonth(d.getMonth() - months);
  return d;
}

function daysAhead(from: Date, days: number): Date {
  const d = new Date(from);
  d.setDate(d.getDate() + days);
  return d;
}

/** Pure: given a record's state and the settings, what should it be flagged? */
export function computeFlags(
  input: FlagInput,
  settings: AppSettings,
  now: Date = new Date(),
): FlagKey[] {
  const flags = new Set<FlagKey>();

  if (!input.personId) flags.add(FLAGS.unmatched);

  // A removed account is history. Dormancy, expiry and review pressure no
  // longer apply to it, so we stop flagging beyond the matching gap above —
  // unless the vendor says it is not gone at all, which is the one thing about
  // a removed account that must not be allowed to go quiet.
  if (input.accountStatus === "REMOVED") {
    if (input.stillListedAt) flags.add(FLAGS.removedStillListed);
    return [...flags].sort();
  }

  // --- Dormancy, and its honest alternatives -------------------------------
  if (input.lastLoginState === "NOT_EXPOSED") {
    flags.add(FLAGS.unverifiable);
  } else if (input.lastLogin) {
    if (input.lastLogin < monthsAgo(now, settings.dormantMonths)) flags.add(FLAGS.dormant);
  } else if (input.lastLoginState === "BLANK") {
    flags.add(FLAGS.lastLoginMissing);
  } else {
    // CAPTURED with no value: the vendor told us this account has never been
    // used. That is dormant by any reading.
    flags.add(FLAGS.dormant);
  }

  // --- Leavers -------------------------------------------------------------
  if (input.person && hasLeft(input.person, now)) flags.add(FLAGS.leaverWithAccess);
  else if (input.person?.missingFromStaffListSince) flags.add(FLAGS.notOnStaffList);

  // --- Expiry --------------------------------------------------------------
  const horizon = daysAhead(now, settings.expiryWindowDays);
  for (const [value, state] of [
    [input.accountExpiry, input.accountExpiryState],
    [input.passwordExpiry, input.passwordExpiryState],
  ] as const) {
    if (state === "NOT_EXPOSED" || !value) continue;
    if (value < now) flags.add(FLAGS.expired);
    else if (value <= horizon) flags.add(FLAGS.expiringSoon);
  }

  // --- Review hygiene ------------------------------------------------------
  if (!input.justification.trim()) flags.add(FLAGS.noJustification);

  const lastHumanTouch = [input.lastReviewedAt, input.lastConfirmed]
    .flatMap((date) => date ?? [])
    .sort((a, b) => +b - +a)[0];
  if (!lastHumanTouch) {
    flags.add(FLAGS.neverReviewed);
  } else if (lastHumanTouch < monthsAgo(now, input.reviewFrequencyMonths)) {
    flags.add(FLAGS.reviewOverdue);
  }

  return [...flags].sort();
}

/** Longer than anything can hold on to an account. */
const KEEP_TRYING_FOR_MS = LONG_WRITE.timeout + 30_000;

/**
 * Recompute and persist flags for a set of records.
 * Flags are derived state, so this is safe to re-run at any time; it writes
 * only where the computed set actually differs.
 *
 * Whoever changes an account or its person calls this afterwards, so two of these can be
 * at work on one account, and what one of them read may be out of date by the time it
 * writes. So each looks again at what it wrote, until there is nothing left to change.
 */
export async function refreshFlagsForRecords(recordIds: string[], { patient = true } = {}): Promise<number> {
  const changed = new Set<string>();
  const giveUpAt = Date.now() + (patient ? KEEP_TRYING_FOR_MS : 0);
  await inParts(recordIds, async (part) => {
    for (let ids = part; ids.length; ) {
      try {
        ids = await writeFlags(ids);
        for (const id of ids) changed.add(id);
      } catch (error) {
        if (!gotInTheWay(error)) throw error;
        if (!patient) return;
        if (Date.now() > giveUpAt) throw error;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
  });
  return changed.size;
}

/** Bring them up to date as they are now, and say which of them needed it. */
async function writeFlags(recordIds: string[]): Promise<string[]> {
  const settings = await getSettings();
  const now = new Date();
  const records = await prisma.accessRecord.findMany({
    where: { id: { in: recordIds } },
    select: {
      id: true,
      flags: true,
      accountStatus: true,
      personId: true,
      lastLogin: true,
      lastLoginState: true,
      accountExpiry: true,
      accountExpiryState: true,
      passwordExpiry: true,
      passwordExpiryState: true,
      justification: true,
      lastConfirmed: true,
      lastReviewedAt: true,
      stillListedAt: true,
      person: { select: { employeeStatus: true, leaveDate: true, missingFromStaffListSince: true } },
      vendor: { select: { reviewFrequencyMonths: true } },
    },
  });

  // Most accounts share one of a handful of flag combinations, so write each
  // combination once rather than each account.
  const byFlags = new Map<string, { flags: FlagKey[]; ids: string[] }>();
  for (const { vendor, ...record } of records) {
    const next = computeFlags(
      { ...record, reviewFrequencyMonths: vendor.reviewFrequencyMonths },
      settings,
      now,
    );
    const key = [...next].sort().join(",");
    if (key === [...record.flags].sort().join(",")) continue;
    const group = byFlags.get(key);
    if (group) group.ids.push(record.id);
    else byFlags.set(key, { flags: next, ids: [record.id] });
  }
  const groups = [...byFlags.values()];
  if (!groups.length) return [];

  await prisma.$transaction([
    // An import holds on to every account it has written to until it is done. Waiting for one
    // of those would keep a page from opening, and waiting while holding others would have the
    // database stop one of the two, after a second. So this always lets go first. Prisma writes
    // that to the log as an error, which it is not.
    prisma.$executeRaw`SET LOCAL lock_timeout = '200ms'`,
    ...groups.map(({ flags, ids }) =>
      prisma.accessRecord.updateMany({ where: { id: { in: ids } }, data: { flags, flagsSyncedAt: now } }),
    ),
  ]);
  return groups.flatMap(({ ids }) => ids);
}

/** Some flags are really about the person, so when a person changes so may their accounts. */
export async function refreshFlagsForPeople(personIds: string[]): Promise<number> {
  const records = await prisma.accessRecord.findMany({
    where: { personId: { in: personIds } },
    select: { id: true },
  });
  return refreshFlagsForRecords(records.map((r) => r.id));
}

/**
 * Flag the accounts of anybody whose leave date has passed since flags were last worked
 * out. The daily job does that for everybody, but not until the morning, and not at all if
 * it is switched off. Until then the register would have somebody as Left and nothing to
 * do about it, so every screen that goes by these flags calls this first. None of them waits
 * for it: whoever is writing to the account brings its flags up to date afterwards anyway.
 */
export async function flagNewLeavers(): Promise<void> {
  const accounts = await prisma.accessRecord.findMany({
    where: {
      accountStatus: { not: "REMOVED" },
      person: peopleWhoLeft(),
      NOT: { flags: { has: FLAGS.leaverWithAccess } },
    },
    select: { id: true },
  });
  await refreshFlagsForRecords(accounts.map((a) => a.id), { patient: false });
}

/** Recompute flags across the whole register. */
export async function refreshAllFlags(): Promise<number> {
  const records = await prisma.accessRecord.findMany({ select: { id: true } });
  return refreshFlagsForRecords(records.map((r) => r.id));
}
