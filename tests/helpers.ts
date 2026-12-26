import { PrismaClient } from "@prisma/client";

export const prisma = new PrismaClient();

export const TEST_USER = {
  id: "",
  fullName: "Test Runner",
  email: "test-runner@wosg.example",
};

/**
 * Wipe and rebuild a minimal fixture. AuditEvent cannot be deleted row by row
 * (the append-only trigger blocks DELETE), so the tests TRUNCATE instead —
 * which is a schema-level operation, not a row-level one.
 */
export async function resetDatabase(): Promise<void> {
  await prisma.$executeRawUnsafe(`
    TRUNCATE TABLE
      "EvidenceFile", "LeaverAction", "LeaverCase",
      "ReviewItem", "ReviewCycle",
      "DisappearedCandidate", "StagedRow", "ImportBatch", "ColumnMapping",
      "AccessRecord", "Person", "VendorInstance", "VendorGrant", "Vendor",
      "SavedView", "AuditEvent", "AppUser", "AppSetting", "LoginAttempt", "NotificationLog",
      "RegisterSnapshot", "StaffListPerson", "StaffListCheck"
    RESTART IDENTITY CASCADE
  `);

  const user = await prisma.appUser.create({
    data: {
      email: TEST_USER.email,
      fullName: TEST_USER.fullName,
      role: "ADMIN",
      passwordHash: "x",
    },
  });
  TEST_USER.id = user.id;
}

/**
 * Press a button, and say where it leads. The test file has to stand in for
 * `redirect` from next/navigation with something that throws its address as `url`.
 */
export async function press(
  action: (form: FormData) => Promise<unknown>,
  fields: Record<string, string>,
): Promise<string | null> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  try {
    await action(form);
  } catch (error) {
    const { url } = error as { url?: string };
    if (url) return url;
    throw error;
  }
  return null;
}

/**
 * What a browser sends when somebody opens a page and just presses the button of a
 * form on it: the main one, or the first with this in it. A box that is greyed out
 * is not sent.
 */
export function asShown(html: string, having = 'class="card-body'): Record<string, string> {
  const text = (value = "") => value.replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, "&");
  const [form] = [...html.matchAll(/<form.*?<\/form>/gs)].map(([all]) => all).filter((all) => all.includes(having));
  if (!form) throw new Error(`No form has ${having}`);
  const fields: Record<string, string> = {};
  const add = (tag: string, value: string) => {
    if (!/ disabled=/.test(tag)) fields[/ name="([^"]*)"/.exec(tag)![1]] = text(value);
  };
  for (const [, tag] of form.matchAll(/<input([^>]*)>/g)) {
    const tickBox = / type="checkbox"/.test(tag);
    if (tickBox && !/ checked=/.test(tag)) continue;
    add(tag, / value="([^"]*)"/.exec(tag)?.[1] ?? (tickBox ? "on" : ""));
  }
  for (const [, tag, options] of form.matchAll(/<select([^>]*)>(.*?)<\/select>/gs)) {
    add(tag, (/<option value="([^"]*)" selected/.exec(options) ?? /<option value="([^"]*)"/.exec(options)!)[1]);
  }
  for (const [, tag, value] of form.matchAll(/<textarea([^>]*)>(.*?)<\/textarea>/gs)) add(tag, value);
  return fields;
}

/** The same "random" numbers every time, so that a failure can be reproduced. */
export function sequence(seed: number) {
  let state = seed;
  return (below: number) => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    // The low digits of these repeat quickly, so the high ones are used.
    return Math.floor((state / 2_147_483_648) * below);
  };
}

export async function makeVendor(
  overrides: Partial<{
    name: string;
    exposesLastLogin: boolean;
    exposesPasswordExpiry: boolean;
    reviewFrequencyMonths: number;
    ownerUserId: string;
  }> = {},
) {
  return prisma.vendor.create({
    data: {
      name: overrides.name ?? `Vendor ${Math.random().toString(36).slice(2, 8)}`,
      category: "OTHER",
      captureMethod: "CSV_EXPORT",
      exposesLastLogin: overrides.exposesLastLogin ?? true,
      exposesPasswordExpiry: overrides.exposesPasswordExpiry ?? false,
      reviewFrequencyMonths: overrides.reviewFrequencyMonths ?? 3,
      ownerUserId: overrides.ownerUserId,
    },
  });
}

export const STANDARD_MAPPING = {
  username: "rawUsername",
  email: "rawEmail",
  name: "fullName",
  role: "role",
  status: "accountStatus",
  last_login: "lastLogin",
};

export const CSV_V1 = `username,email,name,role,status,last_login
dwoods,dale.woods@wosg.example,Dale Woods,Admin,Active,2026-08-01
pshah,priya.shah@wosg.example,Priya Shah,Support,Active,2026-07-20
treeves,tom.reeves@wosg.example,Tom Reeves,Admin,Active,2026-03-02
`;
