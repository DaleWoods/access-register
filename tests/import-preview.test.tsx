import type { AppRole } from "@prisma/client";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { removeMissing, updateStagedRow } from "@/app/actions/imports";
import ImportPreviewPage from "@/app/import/[batchId]/page";
import ImportPage from "@/app/import/page";
import { stageImport } from "@/lib/import/stage";
import { STANDARD_MAPPING, TEST_USER, asShown, makeVendor, press, prisma, resetDatabase } from "./helpers";

/** The import screens as somebody reading them sees them. */

let role: AppRole = "ADMIN";
vi.mock("@/lib/auth/session", () => ({ getSession: async () => ({ ...TEST_USER, role }) }));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw Object.assign(new Error("redirect"), { url });
  },
}));

beforeEach(async () => {
  role = "ADMIN";
  await resetDatabase();
});

const open = async (batchId: string, query: Record<string, string> = {}) =>
  renderToStaticMarkup(
    await ImportPreviewPage({ params: Promise.resolve({ batchId }), searchParams: Promise.resolve(query) }),
  );

/** The text of each panel, a line for each row, by the panel's id. */
async function preview(batchId: string, query?: Record<string, string>): Promise<Record<string, string[]>> {
  const html = await open(batchId, query);
  const panels: Record<string, string[]> = {};
  for (const panel of html.split(/(?=<div id="[a-z-]+" class="mb-4)/).slice(1)) {
    const id = /id="([^"]+)"/.exec(panel)![1];
    const body = /<tbody>(.*?)<\/tbody>/s.exec(panel)?.[1] ?? "";
    panels[id] = [...body.matchAll(/<tr.*?<\/tr>/gs)].map(([row]) =>
      row.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim(),
    );
  }
  return panels;
}

describe("the import preview", () => {
  it.each<AppRole>(["ADMIN", "AUDITOR"])("says which account every row is about, to an %s", async (as) => {
    const vendor = await makeVendor();
    const make = (rawUsername: string, accountStatus: "ACTIVE" | "REMOVED" = "ACTIVE") =>
      prisma.accessRecord.create({
        data: { vendorId: vendor.id, matchKey: `u:${rawUsername.toLowerCase()}`, rawUsername, role: "User", accountStatus },
      });
    await Promise.all([make("Till7"), make("absent1"), make("still1", "REMOVED"), make("changed1"), make("asked1")]);
    await prisma.person.create({ data: { fullName: "Asked For", primaryEmail: "asked@wosg.example" } });
    const staged = await stageImport({
      vendorId: vendor.id,
      instanceId: null,
      sourceFilename: "export.csv",
      text: [
        "username,email,name,role,status,last_login",
        "till7,,,,Deleted,",
        "still1,,,User,Active,",
        "changed1,,,Admin,Active,",
        "new1,,,User,Active,",
      ].join("\n"),
      mapping: STANDARD_MAPPING,
      choices: { status: { field: "accountStatus", statuses: { deleted: "REMOVED" } } },
      userId: TEST_USER.id,
    });
    if (!staged.ok) throw new Error(staged.errors.join("; "));

    role = as;
    const panels = await preview(staged.batchId);
    expect(panels["still-listed"]).toEqual([expect.stringMatching(/^still1 /)]);
    expect(panels.gone).toEqual([
      expect.stringMatching(/^Till7 Listed as “Deleted” User Active/),
      expect.stringMatching(/^absent1 Not in this file/),
      expect.stringMatching(/^asked1 Not in this file/),
    ]);
    expect(panels.new).toEqual([expect.stringMatching(/^5 new1 /)]);
    expect(panels.changed).toEqual([expect.stringMatching(/^4 changed1 Admin .*Role User → Admin/)]);
  });
});

it("shows the last page there is of a section when the one asked for has gone, and why something was refused", async () => {
  const vendor = await makeVendor();
  const held = Array.from({ length: 105 }, (_, i) => `held${i}`);
  await prisma.accessRecord.createMany({
    data: held.map((rawUsername) => ({ vendorId: vendor.id, matchKey: `u:${rawUsername}`, rawUsername })),
  });
  const staged = await stageImport({
    vendorId: vendor.id,
    instanceId: null,
    sourceFilename: "export.csv",
    text: [
      "username,email,name,role,status,last_login",
      ...held.slice(0, 3).map((name) => `${name},,,,Deleted,`),
      ...Array.from({ length: 102 }, (_, i) => `new${i},,,User,Active,`),
    ].join("\n"),
    mapping: STANDARD_MAPPING,
    choices: { status: { field: "accountStatus", statuses: { deleted: "REMOVED" } } },
    userId: TEST_USER.id,
  });
  if (!staged.ok) throw new Error(staged.errors.join("; "));

  // Three that the file says are gone and 102 that it leaves out are one section.
  const panels = await preview(staged.batchId, { new: "9", gone: "9" });
  expect([panels.new.length, panels.gone.length]).toEqual([2, 5]);
  expect((await preview(staged.batchId, { gone: "1" })).gone).toHaveLength(100);

  // Out of the box around the other notices, or it could not stay on the screen.
  const refused = await open(staged.batchId, { problem: "stale" });
  expect(refused).toMatch(/<div role="alert" class="sticky [^>]*>.*The register has changed since this preview was made/);
  expect(await open(staged.batchId)).not.toContain('role="alert"');
});

it("does what a button says once, even with a double click, and can be told to undo it", async () => {
  const vendor = await makeVendor();
  await prisma.accessRecord.createMany({
    data: ["listed", "absent"].map((name) => ({ vendorId: vendor.id, matchKey: `u:${name}`, rawUsername: name })),
  });
  const staged = await stageImport({
    vendorId: vendor.id,
    instanceId: null,
    sourceFilename: "export.csv",
    text: "username,email,name,role,status,last_login\nlisted,,,,Deleted,\nadded,,,User,Active,\n",
    mapping: STANDARD_MAPPING,
    choices: { status: { field: "accountStatus", statuses: { deleted: "REMOVED" } } },
    userId: TEST_USER.id,
  });
  if (!staged.ok) throw new Error(staged.errors.join("; "));

  const { batchId } = staged;
  for (const saved of [1, 0]) {
    const html = await open(batchId);
    for (const [action, having] of [
      [updateStagedRow, 'value="skip"'],
      [updateStagedRow, 'value="remove"'],
      [removeMissing, 'name="candidateId"'],
    ] as const) {
      // Both halves of it send what the page said when it was pressed.
      for (let i = 0; i < 2; i++) await press(action, asShown(html, having));
    }
    expect([
      await prisma.stagedRow.count({ where: { batchId, skip: true } }),
      await prisma.stagedRow.count({ where: { batchId, applyStatus: true } }),
      await prisma.disappearedCandidate.count({ where: { batchId, confirmRemove: true } }),
    ]).toEqual([saved, saved, saved]);
  }
});

describe("the list of imports", () => {
  it("lets an auditor reach every one, however long ago", async () => {
    const vendor = await makeVendor();
    await prisma.importBatch.createMany({
      data: Array.from({ length: 30 }, (_, i) => ({
        vendorId: vendor.id,
        importedById: TEST_USER.id,
        sourceFilename: `month-${i + 1}.csv`,
        rowCount: 1,
        status: "COMMITTED" as const,
        createdAt: new Date(Date.UTC(2024, i, 1)),
      })),
    });
    role = "AUDITOR";
    const list = async (query: Record<string, string>) => {
      const html = renderToStaticMarkup(await ImportPage({ searchParams: Promise.resolve(query) }));
      return { files: html.match(/month-\d+\.csv/g) ?? [], pages: html.match(/\/import\?page=\d+/g) ?? [], html };
    };

    const [first, second] = [await list({}), await list({ page: "2" })];
    expect(first.files).toHaveLength(25);
    expect(first.files[0]).toBe("month-30.csv");
    expect(first.pages).toEqual(["/import?page=2"]);
    expect(second.files).toEqual(["month-5.csv", "month-4.csv", "month-3.csv", "month-2.csv", "month-1.csv"]);
    expect(second.pages).toEqual(["/import?page=1"]);
    expect(first.html).not.toContain("Read columns");
  });
});
