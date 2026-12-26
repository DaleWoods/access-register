import { describe, expect, it } from "vitest";
import { profileColumns } from "@/lib/import/columns";
import {
  mergeStaffChoices,
  settleStaffColumns,
  suggestStaffMapping,
  validateStaffMapping,
  type StaffChoices,
} from "@/lib/staff/columns";
import { matchList, strangersByName, type PersonFinding, type PersonToMatch } from "@/lib/staff/match";
import { readEntries, type ListEntry } from "@/lib/staff/read";
import { identityOf, settlePerson, type FindingNow, type PersonNow } from "@/lib/staff/settle";
import { suggestStaffStatus } from "@/lib/staff/status";

/** The rules for reading a staff list, one at a time and without a database. */

const day = (text: string) => new Date(`${text}T00:00:00.000Z`);

describe("what an HR status means", () => {
  const cases: [string, "HERE" | "LEFT" | null][] = [
    ["Active", "HERE"],
    ["On Leave", "HERE"],
    ["Maternity leave", "HERE"],
    ["Full-Time", "HERE"],
    // The vendor list reads these two as an account nobody can use.
    ["Suspended", "HERE"],
    ["Suspended - payroll eligible", "HERE"],
    ["Future Leaver", "HERE"],
    ["Leaver", "LEFT"],
    ["Terminated", "LEFT"],
    ["ex-employee", "LEFT"],
    // Different systems mean different things by these.
    ["Inactive", null],
    ["Inactive - payroll eligible", null],
    ["Resigned", null],
    ["Garden leave", null],
    ["Onboarding", null],
    ["Dormant", null],
    ["T", null],
    ["", null],
  ];
  it.each(cases)("reads %j as %s", (value, meaning) => {
    expect(suggestStaffStatus(value, "Employment Status")).toBe(meaning);
  });

  it("reads yes and no by what the heading asks", () => {
    expect(suggestStaffStatus("Yes", "Currently Active")).toBe("HERE");
    expect(suggestStaffStatus("Yes", "Leaver?")).toBe("LEFT");
    expect(suggestStaffStatus("No", "Leaver?")).toBe("HERE");
    expect(suggestStaffStatus("Yes", "On Leave")).toBeNull();
  });

  it("never takes a switched-off sign-in to mean that somebody left", () => {
    expect(suggestStaffStatus("True", "accountEnabled")).toBe("HERE");
    expect(suggestStaffStatus("False", "accountEnabled")).toBeNull();
    // The Microsoft 365 admin centre asks it the other way round.
    expect(suggestStaffStatus("False", "Block credential")).toBe("HERE");
    expect(suggestStaffStatus("True", "Block credential")).toBeNull();
  });
});

describe("which column is which", () => {
  const map = (...headers: string[]) =>
    suggestStaffMapping(profileColumns({ headers, rows: [] }, new Date()));
  const mapRow = (row: Record<string, string>) =>
    suggestStaffMapping(profileColumns({ headers: Object.keys(row), rows: [row] }, new Date()));

  it("recognises the usual exports", () => {
    expect(map("Employee #", "Last name, First name", "Work Email", "Employment Status", "Termination Date")).toEqual({
      "Employee #": "number",
      "Work Email": "email",
      "Employment Status": "status",
      "Termination Date": "leaveDate",
    });
    expect(map("displayName", "mail", "userPrincipalName", "accountEnabled", "employeeId", "employeeLeaveDateTime")).toEqual({
      displayName: "name",
      mail: "email",
      userPrincipalName: "email",
      accountEnabled: "status",
      employeeId: "number",
      employeeLeaveDateTime: "leaveDate",
    });
  });

  it("leaves alone what only looks right", () => {
    expect(
      map(
        "Personal Email", "Manager Email", "Manager Name", "Contract End Date", "Probation End Date",
        "Projected Termination Date", "Last Day of Work", "Marital Status", "Emergency Contact Name",
        "Reports To Work Email", "Team Leader Work Email", "HRBP Work Email", "Alternate Work Email",
      ),
    ).toEqual({});
    expect(map("Primary Work Email", "Employee's Work Email Address")).toEqual({
      "Primary Work Email": "email",
      "Employee's Work Email Address": "email",
    });
  });

  it("goes by what is in a column headed Employee", () => {
    expect(mapRow({ Employee: "Dana Cole", "Employee ID": "10021" })).toEqual({
      Employee: "name",
      "Employee ID": "number",
    });
    expect(mapRow({ Employee: "10021", Name: "Dana Cole" })).toEqual({ Employee: "number", Name: "name" });
  });

  it("suggests one whole name, or failing that its parts, and never what somebody is called for short", () => {
    const parts = { "First name": "Daniel", "Last name": "Cole", "Preferred name": "Danny" };
    expect(mapRow({ "Display name": "Daniel Cole", ...parts })).toEqual({ "Display name": "name" });
    expect(mapRow({ "Display name": "", ...parts })).toEqual({ "First name": "name", "Last name": "name" });
  });

  it("suggests the column that has something in it", () => {
    expect(mapRow({ Status: "", "Employment Status": "Active" })).toEqual({ "Employment Status": "status" });
  });

  it("knows the other ways of saying that somebody has gone", () => {
    expect(map("Block credential")).toEqual({ "Block credential": "status" });
    expect(map("Currently Employed", "Separation Date")).toEqual({
      "Currently Employed": "status",
      "Separation Date": "leaveDate",
    });
  });

  it("needs something that says who people are", () => {
    expect(validateStaffMapping({ Name: "name", Status: "status" })).toHaveLength(1);
    expect(validateStaffMapping({ Number: "number" })).toEqual([]);
    expect(validateStaffMapping({ Mail: "email", UPN: "email" })).toEqual([]);
    expect(validateStaffMapping({ Mail: "email", A: "status", B: "status" })).toHaveLength(1);
  });
});

/** Read a small list the way the app would, with nothing left to ask. */
function read(rows: Record<string, string>[], opts: { listDate?: string; today?: string; onlyCurrent?: boolean } = {}) {
  const headers = Object.keys(rows[0]);
  const profiles = profileColumns({ headers, rows }, new Date());
  const settled = settleStaffColumns(suggestStaffMapping(profiles), profiles, {}, opts.onlyCurrent);
  const when = { listDate: opts.listDate ?? "2026-12-01", today: opts.today ?? "2026-12-01" };
  return { ...settled, entries: readEntries(rows, settled.columns, when) };
}

describe("settling how a list is read", () => {
  it("has to be told that a bare list holds only current staff", () => {
    const rows = [{ "Work Email": "a@wosg.example" }];
    expect(read(rows).undecided).toEqual(["Confirm that this file lists only people who work here now."]);
    expect(read(rows, { onlyCurrent: true }).undecided).toEqual([]);
    expect(read(rows, { onlyCurrent: true }).everybodyIsCurrent).toBe(true);
  });

  it("does not take an empty leave date column to mean that nobody has left", () => {
    const rows = [{ "Work Email": "a@wosg.example", "Termination Date": "" }];
    expect(read(rows).undecided).toEqual(["Confirm that this file lists only people who work here now."]);
    expect(read([...rows, { "Work Email": "b@wosg.example", "Termination Date": "N/A" }]).hasLeaveDates).toBe(false);
    const one = read([...rows, { "Work Email": "b@wosg.example", "Termination Date": "2027-01-31" }]);
    expect(one).toMatchObject({ undecided: [], hasLeaveDates: true, everybodyIsCurrent: false });
  });

  it("points at a column that might have told them apart", () => {
    const overlooked = (...headers: string[]) =>
      read([Object.fromEntries(["Work Email", ...headers].map((header) => [header, ""]))]).overlooked;
    for (const header of [
      "Assignment End Date", "Last Day of Work", "Last Working Day", "Finish Date", "Soft deletion time stamp",
      "deletedDateTime",
    ]) {
      expect(overlooked(header)).toEqual([header]);
    }
    expect(overlooked("Marital Status", "Active Directory ID", "Current Address")).toEqual([]);
  });

  it("asks about a status it does not know, and about a date that reads both ways", () => {
    const { undecided } = read([
      { Email: "a@wosg.example", Status: "Inactive", "Leave date": "03/04/2026" },
      { Email: "b@wosg.example", Status: "Active", "Leave date": "" },
    ]);
    expect(undecided).toEqual([
      "Choose what “Inactive” in “Status” means.",
      "Choose whether “Leave date” is written day first or month first.",
    ]);
  });

  it("does not treat a future leave date as a clue to its order", () => {
    const { questions } = read([{ Email: "a@wosg.example", Status: "Active", "Leave date": "05/02/2027" }]);
    expect(questions.find((q) => q.kind === "date")).toMatchObject({ pointer: null, proven: false });
  });

  it("asks again when this month's dates cannot all be read the way last month's were", () => {
    const settle = (leaveDates: string[], choices: StaffChoices) => {
      const rows = leaveDates.map((date, i) => ({ Email: `${i}@wosg.example`, "Leave date": date }));
      const profiles = profileColumns({ headers: ["Email", "Leave date"], rows }, new Date());
      return settleStaffColumns({ Email: "email", "Leave date": "leaveDate" }, profiles, choices);
    };
    const lastMonth: StaffChoices = { "Leave date": { field: "leaveDate", dateOrder: "DMY" } };
    expect(settle(["03/04/2026"], lastMonth).undecided).toEqual([]);

    const mixed = settle(["25/04/2026", "04/25/2026"], lastMonth);
    expect(mixed.undecided).toHaveLength(1);
    expect(mixed.questions).toMatchObject([{ order: null, lastTime: "DMY", contradictory: true }]);

    const checked: StaffChoices = { "Leave date": { ...lastMonth["Leave date"], orderChecked: true } };
    const answered = settle(["25/04/2026", "04/25/2026"], checked);
    expect(answered.undecided).toEqual([]);
    // It was only checked against this file, so next month asks again if it has to.
    expect(mergeStaffChoices(checked, answered)).toEqual(lastMonth);
  });

  it("warns that a sign-in switch says nothing about employment", () => {
    expect(read([{ mail: "a@wosg.example", accountEnabled: "True" }]).notices).toHaveLength(1);
    expect(read([{ mail: "a@wosg.example", "Block credential": "False" }]).notices).toHaveLength(1);
  });
});

describe("does this row say they work here?", () => {
  const judge = (Status: string, leave: string, opts?: { listDate?: string; today?: string }) => {
    const [entry] = read([{ Email: "a@wosg.example", Status, "Leave date": leave }], opts).entries;
    return [entry.finding, entry.leaveDate];
  };

  it.each([
    ["Active", "", "HERE", null],
    ["Active", "2027-01-31", "HERE", "2027-01-31"],
    ["Active", "2026-11-03", "UNCLEAR", "2026-11-03"],
    ["Leaver", "", "LEFT", null],
    ["Leaver", "2026-11-03", "LEFT", "2026-11-03"],
    // Marked in advance. They are still at their desk.
    ["Terminated", "2027-01-31", "HERE", "2027-01-31"],
    // The last day is a day at work.
    ["Terminated", "2026-12-01", "HERE", "2026-12-01"],
    ["Terminated", "2026-11-30", "LEFT", "2026-11-30"],
    // How systems write "no leave date".
    ["Active", "31/12/9999", "HERE", null],
    ["Active", "31/12/4712", "HERE", null],
    ["Active", "31/12/2999", "HERE", null],
    ["Active", "31-Dec-99", "HERE", null],
    ["Active", "31/12/2099", "HERE", null],
    ["Active", "0000-00-00", "HERE", null],
    ["Active", "soon", "UNCLEAR", null],
    ["Leaver", "soon", "LEFT", null],
  ])("%s with %j is %s", (status, leave, finding, date) => {
    expect(judge(status, leave)).toEqual([finding, date]);
  });

  it("lets time pass between the list and today", () => {
    const later = { listDate: "2026-12-01", today: "2026-12-25" };
    expect(judge("Active", "2026-12-15", later)).toEqual(["LEFT", "2026-12-15"]);
    expect(judge("Active", "2026-11-30", later)).toEqual(["UNCLEAR", "2026-11-30"]);
  });

  it("puts a UTC leave date on the right day in a UK summer", () => {
    const [entry] = read([{ mail: "a@wosg.example", employeeLeaveDateTime: "2026-08-31T23:00:00Z" }], {
      today: "2026-09-01",
    }).entries;
    expect(entry).toMatchObject({ leaveDate: "2026-09-01", finding: "HERE" });
  });

  it("goes by the leave date alone when there is no status", () => {
    const { entries } = read([
      { Email: "a@wosg.example", "Leave date": "" },
      { Email: "b@wosg.example", "Leave date": "2026-06-30" },
    ]);
    expect(entries.map((e) => e.finding)).toEqual(["HERE", "LEFT"]);
  });

  it("asks about somebody whose row stops before it says", () => {
    const { entries } = read([
      { Email: "a@wosg.example", Status: "Active", "Leave date": "2027-01-31" },
      { Email: "b@wosg.example" } as unknown as Record<string, string>,
      { Email: "c@wosg.example", "Leave date": "2026-06-30" } as unknown as Record<string, string>,
    ]);
    expect(entries.map((e) => e.finding)).toEqual(["HERE", "UNCLEAR", "LEFT"]);
    const datesOnly = read([
      { Email: "a@wosg.example", "Leave date": "2027-01-31" },
      { Email: "b@wosg.example" } as unknown as Record<string, string>,
    ]);
    expect(datesOnly.entries.map((e) => e.finding)).toEqual(["HERE", "UNCLEAR"]);
  });

  it("reads each name once", () => {
    const name = (row: Record<string, string>, mapping: Record<string, string>) => {
      const profiles = profileColumns({ headers: Object.keys(row), rows: [row] }, new Date());
      const { columns } = settleStaffColumns(mapping, profiles, {}, true);
      return readEntries([row], columns, { listDate: "2026-12-01", today: "2026-12-01" })[0].name;
    };
    const parts = { Surname: "Cole", "First name": "Daniel" };
    const all = { "Display name": "name", Surname: "name", "First name": "name" };
    // A mapping saved by hand, or by an earlier version, may have the lot.
    expect(name({ "Display name": "Dan Cole", ...parts }, all)).toBe("Dan Cole");
    expect(name({ "Display name": "", ...parts }, all)).toBe("Daniel Cole");
    expect(name({ "Known as": "Danny", Surname: "Cole" }, { "Known as": "name", Surname: "name" })).toBe("Danny Cole");
  });

  it("knows a number from a cell that says there is none", () => {
    for (const [cell, number] of [["N/A", ""], ["-", ""], ["000", ""], ["00123", "00123"]]) {
      const [entry] = read([{ Email: "a@wosg.example", "Employee ID": cell }], { onlyCurrent: true }).entries;
      expect(entry.number).toBe(number);
    }
  });

  it.each([
    ["SMTP:ann@x.example", ["ann@x.example"]],
    // An alias may be the old address of somebody who has left, passed to a colleague.
    ["smtp:a.lee@x.example+SMTP:ann@x.example+X500:/o=x+sip:ann@y.example", ["ann@x.example"]],
    ["smtp:a.lee@x.example;smtp:b.lee@x.example", []],
    ["sip:ann@x.example", []],
    ["Ann Lee <ann@x.example>", ["ann@x.example"]],
    ["ann@x.example; a.lee@x.example", ["ann@x.example", "a.lee@x.example"]],
    ["ann+oxford@x.example", ["ann+oxford@x.example"]],
  ])("finds the addresses in %j", (cell, emails) => {
    expect(read([{ "Work Email": cell, Name: "Ann" }], { onlyCurrent: true }).entries[0].emails).toEqual(emails);
  });

  it("uses only real addresses, and every one of them", () => {
    const [entry] = read(
      [{ mail: "Dana.Cole@WOSG.example", userPrincipalName: "dana_gmail.com#EXT#@wosg.onmicrosoft.com" }],
      { onlyCurrent: true },
    ).entries;
    expect(entry.emails).toEqual(["dana.cole@wosg.example"]);
  });
});

// ---------------------------------------------------------------------------

const person = (id: string, extra: Partial<PersonToMatch> = {}): PersonToMatch => ({
  id,
  fullName: `Person ${id}`,
  primaryEmail: null,
  alternateEmails: [],
  hrReference: null,
  expected: true,
  ...extra,
});
const entry = (extra: Partial<ListEntry>): ListEntry => ({
  row: 1,
  name: "",
  emails: [],
  number: "",
  finding: "HERE",
  leaveDate: null,
  why: "",
  ...extra,
});
const match = async (entries: ListEntry[], people: PersonToMatch[]) => {
  const result = await matchList(entries.map((e, i) => ({ ...e, row: i + 1 })), people, 0.86);
  return { ...result, of: (id: string) => result.findings.find((f) => f.personId === id) };
};

describe("who a row is about", () => {
  it("knows people by any address, or by number whatever Excel did to it", async () => {
    const { of, strangers } = await match(
      [
        entry({ emails: ["d.cole@wosg.example"] }),
        entry({ number: "123", emails: ["new@wosg.example"] }),
        entry({ emails: ["nobody@wosg.example"] }),
      ],
      [person("dana", { alternateEmails: ["D.Cole@wosg.example"] }), person("eli", { hrReference: "00123" })],
    );
    expect(of("dana")?.finding).toBe("HERE");
    expect(of("eli")).toMatchObject({ finding: "HERE", emails: ["new@wosg.example"] });
    expect(strangers).toBe(1);
  });

  it("says who is missing only if they should have been there", async () => {
    const { of } = await match([entry({ emails: ["x@wosg.example"] })], [person("a"), person("b", { expected: false })]);
    expect(of("a")?.finding).toBe("MISSING");
    expect(of("b")).toBeUndefined();
  });

  it("does not let an address that was given to somebody new vouch for a leaver", async () => {
    const { of } = await match(
      [entry({ name: "John Smith", emails: ["john.smith@wosg.example"], number: "456" })],
      [person("john", { fullName: "John Smith", primaryEmail: "john.smith@wosg.example", hrReference: "123" })],
    );
    expect(of("john")).toMatchObject({ finding: "UNCLEAR", candidate: { number: "456" } });
  });

  it("does not trust a number under somebody else's name", async () => {
    const people = [person("dana", { fullName: "Dana Cole", hrReference: "7" })];
    expect((await match([entry({ number: "7", name: "Omar Haddad" })], people)).of("dana")?.finding).toBe("UNCLEAR");
    // Married, and the same person.
    expect((await match([entry({ number: "7", name: "Dana Smith" })], people)).of("dana")?.finding).toBe("HERE");
  });

  it("asks when the list has their address against a completely different name", async () => {
    const priya = person("priya", { fullName: "Priya Shah", primaryEmail: "manager@wosg.example" });
    const tom = entry({ name: "Tom Reeves", emails: ["manager@wosg.example"], number: "2090", finding: "LEFT" });
    const found = (await match([tom], [priya])).of("priya");
    expect(found).toMatchObject({ finding: "UNCLEAR", candidate: { name: "Tom Reeves" } });
    // Tom has nothing to do with the register, so his name goes no further than the question.
    expect(found?.why).not.toContain("Tom");

    // The list has a Priya Shah too, and that is the one to ask about.
    const self = entry({ name: "Priya Shah", emails: ["priya.shah@wosg.example"], number: "2140" });
    expect((await match([tom, self], [priya])).of("priya")).toMatchObject({
      finding: "UNCLEAR",
      candidate: { number: "2140", finding: "HERE" },
    });
  });

  it.each([
    ["Dana Smith", "Dana Cole", null],
    ["Dr. D. Cole-Smith", "Dana Cole", null],
    ["Jonathan Smith", "jsmith", null],
    ["", "Dana Cole", null],
    // Made out of the address when the account was imported, so it says nothing more.
    ["Dana Cole", "Mgroxford", null],
    // The number says who it is.
    ["Dana Cole", "Olga Petrova", "7"],
  ])("does not ask when the list has %j for %j", async (listed, fullName, hrReference) => {
    const people = [person("p", { fullName, primaryEmail: "mgroxford@wosg.example", hrReference })];
    const row = entry({ name: listed, emails: ["mgroxford@wosg.example"], number: "7" });
    expect((await match([row], people)).of("p")?.finding).toBe("HERE");
  });

  it.each([
    // The start of somebody's name is not their name.
    ["Robert Webb", "Ian Roberts", true],
    ["Will Griffiths", "William Owen", true],
    ["James Adams", "Adam Scott", true],
    ["John Smith", "Mary Johnson", true],
    ["Mary Van Der Berg", "Piet Van Der Merwe", true],
    ["John Smith", "jsmith", false],
    ["John Smith", "Smithj2", false],
    ["John Smith", "SMITH, John", false],
    ["John Smith", "John Smith-Jones", false],
    ["Mary Ann Lee", "Maryann Cole", false],
    ["Siobhán O'Neill", "Siobhan ONeill", false],
    ["Liz Taylor", "Elizabeth Taylor", false],
  ])("whether %j and %j have nothing in common: %j", (a, b, strangers) => {
    expect([strangersByName(a, b), strangersByName(b, a)]).toEqual([strangers, strangers]);
  });

  it("asks when a name made out of the address could be somebody's", async () => {
    for (const fullName of ["Mgr Oxford", "John Smith"]) {
      const primaryEmail = `${fullName.toLowerCase().replace(" ", ".")}@wosg.example`;
      const row = entry({ name: "Dana Cole", emails: [primaryEmail], number: "7" });
      expect((await match([row], [person("p", { fullName, primaryEmail })])).of("p")?.finding).toBe("UNCLEAR");
    }
  });

  it("gives a row to the one person whose name is on it", async () => {
    const { of } = await match(
      [entry({ name: "Tom Reeves", emails: ["manager@wosg.example"], number: "2090", finding: "LEFT" })],
      [
        person("priya", { fullName: "Priya Shah", primaryEmail: "manager@wosg.example" }),
        person("tom", { fullName: "Tom Reeves", hrReference: "2090" }),
      ],
    );
    expect(of("tom")).toMatchObject({ finding: "LEFT", number: "2090" });
    expect(of("priya")).toMatchObject({ finding: "MISSING", relatedIds: ["tom"] });
  });

  it("concludes nothing when one row is two people here", async () => {
    const { of } = await match(
      [entry({ emails: ["dana@wosg.example"], number: "7", finding: "LEFT" })],
      [person("a", { primaryEmail: "dana@wosg.example" }), person("b", { hrReference: "7" })],
    );
    expect(of("a")).toMatchObject({ finding: "UNCLEAR", relatedIds: ["b"] });
    expect(of("b")).toMatchObject({ finding: "UNCLEAR", relatedIds: ["a"] });
  });

  it("does not let a colleague at a shared address vouch for a leaver", async () => {
    const { of, sharedOnList } = await match(
      [
        entry({ name: "Jo Marsh", emails: ["store@wosg.example"], number: "1" }),
        entry({ name: "Kai Boyd", emails: ["store@wosg.example"], number: "2", finding: "LEFT" }),
      ],
      [person("kai", { fullName: "Kai Boyd", primaryEmail: "store@wosg.example" })],
    );
    expect(of("kai")).toMatchObject({ finding: "MISSING", candidate: { name: "Kai Boyd", finding: "LEFT" } });
    expect(sharedOnList).toBe(1);
  });

  it("ignores a number that is really something else", async () => {
    const { of } = await match(
      [
        entry({ name: "Ann Lee", emails: ["ann@wosg.example"], number: "UK01" }),
        entry({ name: "Bob Ray", emails: ["bob@wosg.example"], number: "UK01" }),
      ],
      [person("ann", { fullName: "Ann Lee", primaryEmail: "ann@wosg.example" })],
    );
    expect(of("ann")).toMatchObject({ finding: "HERE", number: "" });
  });

  it("cannot use a number two people here share", async () => {
    const { of, sharedNumbers } = await match(
      [entry({ number: "7" })],
      [person("a", { hrReference: "7" }), person("b", { hrReference: "07" })],
    );
    expect([of("a")?.finding, of("b")?.finding]).toEqual(["MISSING", "MISSING"]);
    expect(sharedNumbers).toEqual(["a", "b"]);
  });

  it.each([[[0, 1]], [[1, 0]]])("counts anybody with one current job as here, in any order (%j)", async (order) => {
    const dana = { name: "Dana Cole", emails: ["dana@wosg.example"] };
    const rows = [
      entry({ ...dana, finding: "LEFT", leaveDate: "2025-01-31", number: "1" }),
      entry({ ...dana, finding: "HERE", number: "2" }),
    ];
    const people = [person("dana", { fullName: "Dana Cole", primaryEmail: "dana@wosg.example" })];
    expect((await match(order.map((i) => rows[i]), people)).of("dana")).toMatchObject({
      finding: "HERE",
      leaveDate: null,
      number: "2",
    });
    // Without names there is no telling a second job from a shared address.
    const nameless = order.map((i) => ({ ...rows[i], name: "" }));
    expect((await match(nameless, people)).of("dana")?.finding).toBe("MISSING");
  });

  it.each([[[0, 1, 2]], [[2, 1, 0]], [[1, 0, 2]]])("asks about the job they have now, in any order (%j)", async (order) => {
    const dana = { name: "Dana Cole", emails: ["dana@wosg.example"] };
    const rows = [
      entry({ ...dana, number: "240" }),
      entry({ ...dana, number: "180", finding: "LEFT", leaveDate: "2023-08-31" }),
      entry({ ...dana, number: "100", finding: "LEFT", leaveDate: "2020-05-31" }),
    ];
    // With their old number one row is certainly them, and it says when they left.
    for (const [hrReference, finding, leaveDate] of [["E-55", "UNCLEAR", null], ["100", "LEFT", "2020-05-31"]]) {
      const people = [person("dana", { fullName: "Dana Cole", primaryEmail: "dana@wosg.example", hrReference })];
      const found = (await match(order.map((i) => rows[i]), people)).of("dana");
      expect(found).toMatchObject({ finding, leaveDate, candidate: { number: "240", finding: "HERE" } });
      expect(found?.why).not.toBe("");
    }
  });

  it("does not take an old job for leaving when the list has the same name working here", async () => {
    const old = entry({ name: "Dana Cole", emails: ["dana@one.example"], number: "10100", finding: "LEFT", leaveDate: "2026-11-25" });
    const now = entry({ name: "Cole, Dana", emails: ["dana@two.example"], number: "30900" });
    const dana = person("dana", { fullName: "Dana Cole", primaryEmail: "dana@one.example" });
    const found = (await match([old, now], [dana])).of("dana");
    expect(found).toMatchObject({ finding: "LEFT", leaveDate: "2026-11-25", candidate: { number: "30900" } });
    expect(found?.why).not.toBe("");

    // Somebody with nearly the same name is somebody else.
    expect((await match([old, { ...now, name: "Dan Cole" }], [dana])).of("dana")).toMatchObject({ why: "", candidate: null });
    expect((await match([old, { ...now, finding: "LEFT" }], [dana])).of("dana")).toMatchObject({ why: "", candidate: null });

    const twin = person("twin", { fullName: "Dana Cole", primaryEmail: "dana@two.example" });
    expect((await match([old, now], [dana, twin])).of("dana")).toMatchObject({
      finding: "LEFT",
      candidate: null,
      relatedIds: ["twin"],
    });
  });

  describe("somebody the list has as gone, when another row has their address or number too", () => {
    const anyOrder = async (rows: ListEntry[], people: PersonToMatch[], check: (of: (id: string) => PersonFinding | undefined) => void) => {
      const orders = rows.flatMap((_, i) => [[...rows.slice(i), ...rows.slice(0, i)], [...rows.slice(i), ...rows.slice(0, i)].reverse()]);
      for (const order of orders) check((await match(order, people)).of);
    };
    const asks = (candidate: Partial<ListEntry> | null) => ({ finding: "LEFT", why: expect.stringMatching(/address or employee number/), candidate });
    const asksNothing = { finding: "LEFT", why: "", candidate: null, relatedIds: [] };

    it("asks, though a list without names cannot tell a second job from a shared address", async () => {
      const jack = person("jack", { fullName: "Jack Thomas", primaryEmail: "jack@one.example", alternateEmails: ["jack@two.example"] });
      const rows = [
        entry({ number: "1084", emails: ["jack@one.example"] }),
        entry({ number: "5084", emails: ["jack@one.example"], finding: "LEFT" }),
        entry({ number: "5085", emails: ["jack@two.example"], finding: "LEFT" }),
      ];
      await anyOrder(rows, [jack], (of) => expect(of("jack")).toMatchObject(asks(expect.objectContaining({ number: "1084", finding: "HERE" }))));
      // Nor is it any better if that row is itself unclear.
      const unclear = [{ ...rows[0], finding: "UNCLEAR" as const, why: "Their row stops early." }, rows[1], rows[2]];
      await anyOrder(unclear, [jack], (of) => expect(of("jack")).toMatchObject(asks(expect.objectContaining({ number: "1084", finding: "UNCLEAR" }))));
      await anyOrder([{ ...rows[0], finding: "LEFT" }, rows[1], rows[2]], [jack], (of) => expect(of("jack")).toMatchObject(asksNothing));
    });

    it("asks when only the list knows that the two rows are one person", async () => {
      const bo = person("bo", { fullName: "Bo Bell", hrReference: "1042" });
      const rows = [
        entry({ emails: ["bbell@one.example"] }),
        entry({ number: "1042", emails: ["bbell@one.example"], finding: "LEFT", leaveDate: "2019-08-31" }),
      ];
      await anyOrder(rows, [bo], (of) => expect(of("bo")).toMatchObject(asks(expect.objectContaining({ emails: ["bbell@one.example"] }))));
    });

    it("gives the same answer in any order when some rows have no name", async () => {
      const anne = person("anne", { fullName: "A Garcia", primaryEmail: "a.garcia@one.example" });
      const rows = [
        entry({ name: "Anne-Marie García", number: "1000" }),
        entry({ name: "Anne-Marie García", number: "1000", emails: ["a.garcia@one.example"], finding: "LEFT" }),
        entry({ number: "1000", emails: ["a.garcia@one.example"], finding: "LEFT" }),
      ];
      await anyOrder(rows, [anne], (of) => {
        expect(of("anne")).toMatchObject({ finding: "LEFT", candidate: { number: "1000", finding: "HERE" } });
      });
    });

    it("asks about a new surname, but not about a colleague at the same shop", async () => {
      const jane = person("jane", { fullName: "Jane Thomas", hrReference: "100" });
      const left = entry({ name: "Jane Thomas", number: "100", emails: ["shop12@wosg.example"], finding: "LEFT" });
      const at = (name: string, number: string) => entry({ name, number, emails: ["shop12@wosg.example"] });
      await anyOrder([left, at("Jane Smith", "200")], [jane], (of) => expect(of("jane")).toMatchObject(asks(expect.objectContaining({ name: "Jane Smith" }))));
      await anyOrder([left, at("Bob Ray", "101"), at("Kai Boyd", "102")], [jane], (of) => expect(of("jane")).toMatchObject(asksNothing));

      // The register can know what the colleague is called when the list does not say.
      const nameless = [left, at("", "101")].map((row) => ({ ...row, name: "" }));
      const bob = person("bob", { fullName: "Bob Ray", hrReference: "101" });
      await anyOrder(nameless, [jane, bob], (of) => expect(of("jane")).toMatchObject(asksNothing));
      await anyOrder(nameless, [jane, { ...bob, fullName: "J Thomas" }], (of) => expect(of("jane")).toMatchObject({ ...asks(null), relatedIds: ["bob"] }));
    });

    it("takes no notice of an address that is on more rows than anybody has jobs", async () => {
      const jane = person("jane", { fullName: "Jane Thomas", hrReference: "100" });
      const filler = Array.from({ length: 30 }, (_, i) => entry({ number: `${200 + i}`, emails: ["none@wosg.example"] }));
      const { of } = await match([entry({ number: "100", emails: ["none@wosg.example"], finding: "LEFT" }), ...filler], [jane]);
      expect(of("jane")).toMatchObject(asksNothing);
      const three = await match([entry({ number: "100", emails: ["none@wosg.example"], finding: "LEFT" }), ...filler.slice(0, 3)], [jane]);
      expect(three.of("jane")).toMatchObject(asks(null));
    });

    it("warns before anybody says that an old job is theirs, if the list has the same name working here", async () => {
      // Her address is against a number she does not have, so she is asked about, and "Same person" is right.
      const greta = person("greta", { fullName: "Greta Vale", primaryEmail: "greta.vale@wosg.example", hrReference: "3101" });
      const old = entry({ name: "Greta Vale", number: "9102", emails: ["greta.vale@wosg.example"], finding: "LEFT" });
      const now = entry({ name: "Greta Vale", number: "9103", emails: ["greta.vale@newbrand.example"] });
      const warned = "The list also has somebody of that name working here.";
      const asked = (number: string, why: string) => ({ finding: "UNCLEAR", candidate: { number, why } });
      await anyOrder([old, now], [greta], (of) => expect(of("greta")).toMatchObject(asked("9102", warned)));
      await anyOrder([old, { ...now, name: "Bob Ray" }], [greta], (of) => expect(of("greta")).toMatchObject(asked("9102", "")));
      await anyOrder([{ ...old, finding: "HERE" as const }, now], [greta], (of) => expect(of("greta")).toMatchObject(asked("9102", "")));
      const other = person("other", { fullName: "Greta Vale", primaryEmail: "greta.vale@newbrand.example" });
      await anyOrder([old, now], [greta, other], (of) =>
        expect(of("greta")).toMatchObject({ ...asked("9102", expect.stringMatching(/another person in the register/)), relatedIds: ["other"] }),
      );
    });

    it("warns about it when they are only on the list by name, too", async () => {
      const kai = person("kai", { fullName: "Kai Boyd", primaryEmail: "kai@old.example" });
      const gone = entry({ name: "Kai Boyd", number: "555", emails: ["kai.boyd@wosg.example"], finding: "LEFT" });
      const again = { ...gone, number: "556", emails: ["info@wosg.example"] };
      const back = entry({ name: "K Boyd", number: "557", emails: ["info@wosg.example"] });
      const why = "The list also has the same address or employee number against somebody working here.";
      const asked = { finding: "MISSING", why: "", candidate: { name: "Kai Boyd", finding: "LEFT", why } };
      await anyOrder([{ ...gone, emails: back.emails }, back], [kai], (of) => expect(of("kai")).toMatchObject(asked));
      // Whichever of several rows it is that has the address.
      const twice = [gone, { ...again, emails: [...gone.emails, ...again.emails] }, back];
      await anyOrder(twice, [kai], (of) => expect(of("kai")).toMatchObject(asked));
    });
  });

  it("says why it could not use an address that is on the list", async () => {
    const rows = ["1", "2"].map((number) => entry({ number, emails: ["store@wosg.example"] }));
    const { of } = await match(rows, [person("kai", { primaryEmail: "store@wosg.example" }), person("lee")]);
    expect(of("kai")).toMatchObject({ finding: "MISSING", why: expect.stringMatching(/more than one person/) });
    expect(of("lee")).toMatchObject({ finding: "MISSING", why: "" });
  });

  it("only treats every job ending as leaving, on the last of the dates", async () => {
    const people = [person("dana", { primaryEmail: "dana@wosg.example" })];
    const job = (extra: Partial<ListEntry>) => entry({ emails: ["dana@wosg.example"], ...extra });
    expect(
      (await match([job({ leaveDate: "2027-01-31" }), job({ leaveDate: null })], people)).of("dana")?.leaveDate,
    ).toBeNull();
    expect(
      (await match(
        [job({ finding: "LEFT", leaveDate: "2026-03-31" }), job({ finding: "LEFT", leaveDate: "2025-01-31" })],
        people,
      )).of("dana"),
    ).toMatchObject({ finding: "LEFT", leaveDate: "2026-03-31" });
  });

  it("asks about a name, and never answers for itself", async () => {
    const { of } = await match(
      [entry({ name: "Cole, Dana", emails: ["dana.cole@wosg.example"] })],
      [person("dana", { fullName: "Dana Cole", primaryEmail: "dcole@old.example" })],
    );
    expect(of("dana")).toMatchObject({ finding: "MISSING", candidate: { emails: ["dana.cole@wosg.example"] } });
  });

  it("points at the other record when somebody is in the register twice", async () => {
    const { of } = await match(
      [entry({ name: "Dana Cole", emails: ["dana.cole@wosg.example"] })],
      [
        person("one", { fullName: "Dana Cole", primaryEmail: "dana.cole@wosg.example" }),
        person("two", { fullName: "Dana Cole", primaryEmail: "dcole@old.example" }),
      ],
    );
    expect(of("one")?.finding).toBe("HERE");
    expect(of("two")).toMatchObject({ finding: "MISSING", relatedIds: ["one"], candidate: null });
  });
});

// ---------------------------------------------------------------------------

describe("what applying it does to somebody", () => {
  const base: PersonNow = {
    employeeStatus: "UNKNOWN",
    personType: "EMPLOYEE",
    leaveDate: null,
    hrReference: null,
    primaryEmail: "dana@wosg.example",
    alternateEmails: [],
    lastSeenOnStaffList: null,
    missingFromStaffListSince: null,
    mergedIntoId: null,
    leaverCaseOpen: false,
  };
  const list = {
    listDate: day("2026-12-01"),
    taken: { emails: new Set<string>(), numbers: new Set<string>() },
    now: day("2026-12-25"),
  };
  const settle = (
    row: Partial<FindingNow>,
    now: Partial<PersonNow> = {},
    context: Partial<typeof list> = {},
  ) => {
    const who = { ...base, ...now };
    return settlePerson(
      {
        finding: "HERE",
        leaveDate: null,
        why: "",
        number: "",
        emails: [],
        candidate: null,
        samePerson: null,
        decision: null,
        identity: identityOf(who),
        ...row,
      },
      who,
      { ...list, ...context },
    );
  };
  const seen = { lastSeenOnStaffList: day("2026-12-01") };

  it("confirms people who are on it and fills in what the register lacks", () => {
    const result = settle({ number: "42", emails: ["dana@wosg.example", "d.cole@wosg.example"] });
    expect(result).toEqual({
      section: "here",
      effect: "confirmed",
      changes: { ...seen, employeeStatus: "ACTIVE", hrReference: "42", alternateEmails: ["d.cole@wosg.example"] },
    });
  });

  it("does not give anybody an address or a number that is already somebody's", () => {
    const taken = { emails: new Set(["d.cole@wosg.example"]), numbers: new Set(["42"]) };
    const { changes } = settle({ number: "042", emails: ["d.cole@wosg.example"] }, {}, { taken });
    expect(changes).toEqual({ ...seen, employeeStatus: "ACTIVE" });
  });

  it("changes nothing the second time", () => {
    const { changes } = settle(
      { number: "42", emails: ["dana@wosg.example"] },
      { employeeStatus: "ACTIVE", hrReference: "42", lastSeenOnStaffList: day("2026-12-01") },
    );
    expect(changes).toEqual({});
  });

  it("keeps a leave date that the list does not have, because an empty cell says nothing", () => {
    const held = { employeeStatus: "ACTIVE" as const, leaveDate: day("2027-01-31") };
    expect(settle({}, held).changes).toEqual(seen);
    expect(settle({ finding: "UNCLEAR", decision: "HERE" }, held).changes).toEqual(seen);
    const later = day("2027-06-30");
    expect(settle({ leaveDate: later }, held).changes).toEqual({ ...seen, leaveDate: later });
  });

  it("asks about somebody whose leave date has passed, unless the list has a later one", () => {
    const gone = { employeeStatus: "ACTIVE" as const, leaveDate: day("2026-11-20") };
    expect(settle({}, gone)).toEqual({ section: "back", effect: "unanswered", changes: {} });
    expect(settle({ decision: "HERE" }, gone)).toEqual({
      section: "back",
      effect: "reinstated",
      changes: { ...seen, leaveDate: null },
    });
    const later = day("2027-06-30");
    expect(settle({ leaveDate: later }, gone)).toEqual({
      section: "here",
      effect: "confirmed",
      changes: { ...seen, leaveDate: later },
    });
  });

  it("does not miss anybody the register already has as gone", () => {
    const gone = { employeeStatus: "ACTIVE" as const, leaveDate: day("2026-11-20") };
    for (const finding of ["MISSING", "UNCLEAR"] as const) {
      expect(settle({ finding }, gone)).toEqual({ section: "agreed", effect: "agreed", changes: {} });
    }
    // But if the list says so as well, that settles it.
    expect(settle({ finding: "LEFT", leaveDate: day("2026-11-20") }, gone)).toEqual({
      section: "left",
      effect: "marked-left",
      changes: { employeeStatus: "LEFT" },
    });
  });

  it("asks about an old job when the list has the same name working here", () => {
    const row = {
      finding: "LEFT" as const,
      leaveDate: day("2026-11-25"),
      why: "The list has that name working here too.",
      candidate: entry({ row: 9, number: "30900", emails: ["dana@two.example"] }),
    };
    expect(settle(row)).toEqual({ section: "unclear", effect: "unanswered", changes: {} });
    // The name is only kept for a day. The question is not forgotten with it.
    expect(settle({ ...row, candidate: null }).effect).toBe("unanswered");
    expect(settle({ ...row, samePerson: true })).toMatchObject({ section: "unclear", effect: "confirmed" });
    expect(settle({ ...row, samePerson: false })).toMatchObject({
      section: "unclear",
      effect: "marked-left",
      changes: { leaveDate: day("2026-11-25") },
    });
    expect(settle({ ...row, decision: "LEFT" }).effect).toBe("marked-left");
  });

  it("marks people as left on the date the list gives, and never makes one up", () => {
    expect(settle({ finding: "LEFT", leaveDate: day("2026-11-03") })).toEqual({
      section: "left",
      effect: "marked-left",
      changes: { employeeStatus: "LEFT", leaveDate: day("2026-11-03") },
    });
    expect(settle({ finding: "LEFT" }).changes).toEqual({ employeeStatus: "LEFT" });
  });

  it("flags anybody who is absent, and decides nothing", () => {
    expect(settle({ finding: "MISSING" })).toEqual({
      section: "missing",
      effect: "flagged",
      changes: { missingFromStaffListSince: day("2026-12-01") },
    });
    // The first list they were missing from is the one that counts.
    expect(settle({ finding: "MISSING" }, { missingFromStaffListSince: day("2026-11-01") }).changes).toEqual({});
  });

  it("keeps the flag when somebody says the list is wrong", () => {
    for (const finding of ["LEFT", "MISSING"] as const) {
      expect(settle({ finding, decision: "HERE" })).toMatchObject({
        effect: "flagged",
        changes: { missingFromStaffListSince: day("2026-12-01") },
      });
    }
  });

  it("stops expecting people who turn out not to be staff", () => {
    const { effect, changes } = settle(
      { finding: "MISSING", decision: "CONTRACTOR" },
      { lastSeenOnStaffList: day("2026-11-01"), missingFromStaffListSince: day("2026-12-01") },
    );
    expect(effect).toBe("retyped");
    expect(changes).toEqual({
      personType: "CONTRACTOR",
      lastSeenOnStaffList: null,
      missingFromStaffListSince: null,
    });
    expect(settle({ finding: "MISSING" }, { personType: "CONTRACTOR" }).effect).toBe("agreed");
  });

  it("never brings a leaver back without being told", () => {
    const left = { employeeStatus: "LEFT" as const, leaveDate: day("2026-10-01") };
    expect(settle({}, left)).toEqual({ section: "back", effect: "unanswered", changes: {} });
    expect(settle({ decision: "HERE" }, left)).toEqual({
      section: "back",
      effect: "reinstated",
      changes: { ...seen, employeeStatus: "ACTIVE", leaveDate: null },
    });
    expect(settle({ decision: "HERE" }, { ...left, leaverCaseOpen: true }).effect).toBe("unanswered");
  });

  it("sees no contradiction in somebody who left after the list was drawn up", () => {
    const left = { employeeStatus: "LEFT" as const, leaveDate: day("2026-12-10") };
    expect(settle({}, left)).toEqual({ section: "agreed", effect: "agreed", changes: {} });
  });

  it("learns the leave date of somebody already marked as left", () => {
    expect(settle({ finding: "LEFT", leaveDate: day("2026-11-03") }, { employeeStatus: "LEFT" })).toEqual({
      section: "agreed",
      effect: "agreed",
      changes: { leaveDate: day("2026-11-03") },
    });
  });

  it("does nothing about anything unclear until somebody says", () => {
    const row = { finding: "UNCLEAR" as const, leaveDate: day("2026-11-03") };
    expect(settle(row)).toEqual({ section: "unclear", effect: "unanswered", changes: {} });
    // Still here, so the leave date must be wrong, and keeping it would flag them as a leaver.
    expect(settle({ ...row, decision: "HERE" }).changes).toEqual({ ...seen, employeeStatus: "ACTIVE" });
    expect(settle({ ...row, decision: "LEFT" }).changes).toEqual({
      employeeStatus: "LEFT",
      leaveDate: day("2026-11-03"),
    });
  });

  it("asks about a contractor the list has as gone, because that may be a job they had before", () => {
    const row = { finding: "LEFT" as const, leaveDate: day("2026-11-03") };
    const contractor = { personType: "CONTRACTOR" as const };
    expect(settle(row, contractor)).toEqual({ section: "unclear", effect: "unanswered", changes: {} });
    // Nor is the next list expected to have them.
    expect(settle({ ...row, decision: "HERE" }, contractor).changes).toEqual({ employeeStatus: "ACTIVE" });
    // Which is what they are already, so there is nothing to change.
    expect(settle({ ...row, decision: "CONTRACTOR" }, contractor)).toMatchObject({ effect: "agreed", changes: {} });
    expect(settle({ ...row, decision: "LEFT" }, contractor).changes).toEqual({
      employeeStatus: "LEFT",
      leaveDate: day("2026-11-03"),
    });
    // A list that used to have them as working here covers contractors too.
    const listed = { ...contractor, lastSeenOnStaffList: day("2026-11-01") };
    expect(settle(row, listed)).toMatchObject({ section: "left", effect: "marked-left" });
  });

  it("takes on what the list says once somebody has recognised them", () => {
    const candidate = entry({ row: 9, emails: ["dana.cole@wosg.example"], number: "42" });
    const same = settle({ finding: "MISSING", candidate, samePerson: true });
    expect(same).toMatchObject({
      // Still in its place on the page, so it can be undone.
      section: "missing",
      effect: "confirmed",
      changes: { hrReference: "42", alternateEmails: ["dana.cole@wosg.example"] },
    });
    expect(settle({ finding: "MISSING", candidate, samePerson: false }).effect).toBe("flagged");
    // Their number has changed. Left as it was, the next list would ask all over again.
    const renumbered = { finding: "UNCLEAR", candidate, samePerson: true } as const;
    expect(settle(renumbered, { hrReference: "7" }).changes).toMatchObject({ hrReference: "42" });
    const taken = { emails: new Set<string>(), numbers: new Set(["42"]) };
    expect(settle(renumbered, { hrReference: "7" }, { taken }).changes).not.toHaveProperty("hrReference");
    expect(settle({ finding: "UNCLEAR", candidate }).effect).toBe("unanswered");
    expect(settle({ finding: "UNCLEAR", candidate, samePerson: false })).toMatchObject({
      section: "unclear",
      effect: "flagged",
    });
  });

  it("concludes nothing about somebody who was edited after the list was read", () => {
    const stale = identityOf({ ...base, primaryEmail: "typo@wosg.example" });
    expect(settle({ finding: "LEFT", identity: stale })).toEqual({
      section: "edited",
      effect: "unanswered",
      changes: {},
    });
  });
});
