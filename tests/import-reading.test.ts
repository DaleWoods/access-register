import { describe, expect, it } from "vitest";
import {
  mergeChoices,
  profileColumns,
  settleColumns,
  startingMapping,
  suggestMapping,
  unusedStatusColumns,
  type ColumnChoices,
} from "@/lib/import/columns";
import { readDate } from "@/lib/import/dates";
import { combineRows, mergeDates, readRow, settleRow, type DateCell } from "@/lib/import/normalise";
import { parseTable } from "@/lib/import/parse";
import { suggestStatus } from "@/lib/import/status";

/**
 * How a vendor's file is understood, without a database. The theme throughout:
 * where a value could mean two things, nothing is recorded until somebody says
 * which, and a cell that says nothing never erases anything.
 */

const NOW = new Date("2026-12-25T12:00:00Z");
const iso = (value: string, order: "DMY" | "MDY" | null = null) => {
  const reading = readDate(value, order);
  return reading.kind === "date" ? reading.date.toISOString().slice(0, 10) : reading.kind;
};
const profile = (csv: string) => profileColumns(parseTable(csv), NOW);
/** Long enough to notice, and far less than the half a minute some of these once took. */
const quickly = (run: () => void) => {
  const started = performance.now();
  run();
  expect(performance.now() - started).toBeLessThan(1_000);
};

describe("dates", () => {
  it("settles day and month for the whole column, never cell by cell", () => {
    const columns = profile("user,seen\na,05/08/2026\nb,08/25/2026\n");
    const settled = settleColumns({ user: "rawUsername", seen: "lastLogin" }, columns);
    expect(settled.undecided).toEqual([]);
    expect(settled.columns.find((c) => c.field === "lastLogin")?.order).toBe("MDY");
    expect(iso("05/08/2026", "MDY")).toBe("2026-05-08");
    // A value that does not fit is reported, not swapped round to make it fit.
    expect(iso("25/08/2026", "MDY")).toBe("unreadable");
  });

  it("asks when every date in the column could be read both ways", () => {
    const columns = profile("user,seen\na,05/08/2026\nb,01/02/2026\n");
    const settled = settleColumns({ user: "rawUsername", seen: "lastLogin" }, columns);
    expect(settled.undecided).toHaveLength(1);
    expect(settled.undecided[0]).toContain("day first or month first");
  });

  it("asks when the file contradicts itself", () => {
    const columns = profile("user,seen\na,25/08/2026\nb,08/25/2026\n");
    const [question] = settleColumns({ seen: "lastLogin" }, columns).questions;
    expect(question).toMatchObject({ kind: "date", proven: false, contradictory: true, order: null });
  });

  describe("in an order that was saved for an earlier file", () => {
    const mapping = { user: "rawUsername", seen: "lastLogin", made: "accountCreated" };
    const saved: ColumnChoices = {
      seen: { field: "lastLogin", dateOrder: "DMY" },
      made: { field: "accountCreated", dateOrder: "DMY" },
    };
    const orderOf = (csv: string, choices: ColumnChoices, now = NOW) => {
      const settled = settleColumns(mapping, profileColumns(parseTable(csv), now), choices);
      const question = settled.questions.find((q) => q.header === "seen");
      return { undecided: settled.undecided, question: question?.kind === "date" ? question : null };
    };

    it("does not ask again while nothing in the file speaks against it", () => {
      const { undecided, question } = orderOf("user,seen,made\na,05/08/2026,25/08/2020\n", saved);
      expect(undecided).toEqual([]);
      expect(question).toMatchObject({ order: "DMY", pointer: null, lastTime: null });
    });

    // The same report from a server set to the other country. Every login in it is
    // before the thirteenth, so read the old way they are all wrong and look fine.
    const other = "user,seen,made\na,12/10/2026,08/25/2020\nb,12/05/2026,11/30/2026\n";

    it("asks again when the dates in another column have turned round", () => {
      const { undecided, question } = orderOf(other, saved);
      expect(undecided).toEqual(["Choose whether “seen” is written day first or month first."]);
      expect(question).toMatchObject({ order: null, lastTime: "DMY", pointer: { order: "MDY" } });
      expect(question?.pointer?.why).toContain("“made”");
    });

    it("asks again when it would put logins in the future", () => {
      const july = "user,seen\na,07/11/2026\nb,06/05/2026\nc,07/01/2026\n";
      const { undecided, question } = orderOf(july, saved, new Date("2026-07-20T12:00:00Z"));
      expect(undecided).toHaveLength(1);
      expect(question).toMatchObject({ order: null, lastTime: "DMY", pointer: { order: "MDY" } });
    });

    it("asks again when the file contradicts itself", () => {
      expect(orderOf("user,seen\na,25/08/2026\nb,08/25/2026\n", saved).question).toMatchObject({
        order: null, contradictory: true, lastTime: "DMY",
      });
    });

    // Only a login can say that by being in the future. An expiry date can be, and
    // read the old way it would be wrong in every row and look fine.
    describe("when only the logins show that the file has turned round", () => {
      const csv = "user,seen,made,ends\na,1/8/2027,3/4/2024,\nb,1/5/2027,5/6/2025,2/3/2027\n";
      const columns = { ...mapping, ends: "accountExpiry" };
      const before: ColumnChoices = { ...saved, ends: { field: "accountExpiry", dateOrder: "DMY" } };
      const asked = (choices: ColumnChoices) =>
        settleColumns(columns, profileColumns(parseTable(csv), new Date("2027-01-10T12:00:00Z")), choices).questions.flatMap(
          (q) => (q.kind === "date" && !q.order ? [[q.header, q.pointer?.order, q.pointer?.why]] : []),
        );

      it("asks about the dates beside them as well", () => {
        expect(asked(before)).toEqual([
          ["seen", "MDY", "day first would put 2 of these in the future"],
          ["made", "MDY", "“seen” in this file looks written month first"],
          ["ends", "MDY", "“seen” in this file looks written month first"],
        ]);
      });

      it("still does once somebody has said how the logins are written", () => {
        const answer = (dateOrder: "DMY" | "MDY") => ({
          ...before, seen: { field: "lastLogin", dateOrder, orderChecked: true },
        });
        expect(asked(answer("MDY")).map(([header, , why]) => [header, why])).toEqual([
          ["made", "“seen” in this file is written month first"],
          ["ends", "“seen” in this file is written month first"],
        ]);
        // They know better: this vendor's clock is wrong, and nothing has turned round.
        expect(asked(answer("DMY"))).toEqual([]);
      });
    });

    it.each([
      ["the logins prove it", "user,seen,made\na,12/28/2026,03/04/2024\nb,01/08/2027,05/06/2025\nc,,02/01/2027\n"],
      [
        "most of the dates would be in the future",
        "user,seen,made\na,,03/04/2024\nb,,05/06/2025\nc,,02/01/2027\nd,,01/05/2027\ne,,01/06/2027\nf,,01/07/2027\n",
      ],
    ])("notices when %s, though one person starts next month", (_name, csv) => {
      const settled = settleColumns(mapping, profileColumns(parseTable(csv), new Date("2027-01-12T12:00:00Z")), saved);
      expect(settled.questions.find((q) => q.header === "made")).toMatchObject({
        order: null, lastTime: "DMY", pointer: { order: "MDY" },
      });
    });

    it("takes the answer for this file, and does not count on it for the next", () => {
      const answered: ColumnChoices = { ...saved, seen: { field: "lastLogin", dateOrder: "DMY", orderChecked: true } };
      expect(orderOf(other, answered)).toMatchObject({ undecided: [], question: { order: "DMY", lastTime: null } });

      const next = mergeChoices(answered, settleColumns(mapping, profile(other), answered));
      expect(next.seen).toEqual({ field: "lastLogin", dateOrder: "DMY", emptyMeans: "unknown" });
      expect(orderOf(other, next).undecided).toHaveLength(1);
      // Nor when the column was answered about and then ignored.
      expect(mergeChoices(answered, settleColumns({ user: "rawUsername" }, profile(other), answered)).seen).toEqual(
        saved.seen,
      );
    });
  });

  it("points to the order of the dates beside it the first time too", () => {
    const columns = profile("user,seen,made\na,12/10/2026,08/25/2020\n");
    const { questions } = settleColumns({ seen: "lastLogin", made: "accountCreated" }, columns);
    expect(questions[0]).toMatchObject({ order: null, lastTime: null, pointer: { order: "MDY" } });
  });

  it("points nowhere the first time when the dates beside it disagree", () => {
    const columns = profile("user,seen,made,ends\na,12/10/2026,08/25/2020,25/08/2027\n");
    const { questions } = settleColumns({ seen: "lastLogin", made: "accountCreated", ends: "accountExpiry" }, columns);
    expect(questions[0]).toMatchObject({ header: "seen", order: null, pointer: null });
  });

  it.each([
    ["2026-05-08", "2026-05-08"],
    ["2026-05-08T14:33:00Z", "2026-05-08"],
    ["8 May 2026", "2026-05-08"],
    ["May 8, 2026", "2026-05-08"],
    ["Version 2", "unreadable"],
    ["Room 5", "unreadable"],
    ["0", "unreadable"],
    ["2026", "unreadable"],
    ["31/02/2026", "unreadable"],
    ["", "blank"],
    ["-", "blank"],
    ["N/A", "unknown"],
    ["Never logged in", "never"],
    ["31/12/9999", "no-end"],
    ["2026-05-08 14:33:00.123+00", "2026-05-08"],
    ["2026-05-08T14:33:00+0100", "2026-05-08"],
    ["8 May 2026, 14:33 GMT+1", "2026-05-08"],
    ["May 8, 2026 2:33 PM GMT-5", "2026-05-08"],
    ["#N/A", "unknown"],
    ["#REF!", "unknown"],
  ])("reads %j as %s", (value, expected) => {
    expect(iso(value, "DMY")).toBe(expected);
  });

  it("gives up quickly on a value that fits nothing, however long it is", () => {
    quickly(() => {
      for (const start of ["2026-08-05 10:00", "5 Aug 2026", "05/08/2026"]) {
        expect(iso(`${start}${" ".repeat(20_000)}!`, "DMY")).toBe("unreadable");
      }
    });
  });
});

describe("status words", () => {
  it.each([
    ["Active", "ACTIVE"],
    ["Unlocked", "ACTIVE"],
    ["Normal", "ACTIVE"],
    ["Deactivated", "DISABLED"],
    ["Revoked", "DISABLED"],
    ["LOCKED_OUT", "DISABLED"],
    ["Not Active", "DISABLED"],
    // Anything that vendors use in more than one way is a question.
    ["Closed", null],
    ["Expired", null],
    ["Password expired", null],
    ["Pending", null],
    ["Unknown", null],
    ["", null],
    // Recording an account as Removed is always a person's call.
    ["Deleted", null],
    ["Terminated", null],
  ])("%j is %s", (word, expected) => {
    expect(suggestStatus(word, "Status")).toBe(expected);
  });

  it("reads yes and no by what the column asks", () => {
    expect(suggestStatus("True", "Enabled")).toBe("ACTIVE");
    expect(suggestStatus("True", "Is Blocked")).toBe("DISABLED");
    expect(suggestStatus("False", "Is Blocked")).toBe("ACTIVE");
    expect(suggestStatus("True", "Status")).toBeNull();
    expect(suggestStatus("Yes", "Deleted")).toBeNull();
  });

  it("refuses to go on until every unfamiliar word has been answered, then remembers", () => {
    const columns = profile("user,status\na,Active\nb,Closed\nc,Lapsed\n");
    const mapping = { user: "rawUsername", status: "accountStatus" };
    expect(settleColumns(mapping, columns).undecided).toHaveLength(2);

    const choices: ColumnChoices = {
      status: { field: "accountStatus", statuses: { closed: "REMOVED", lapsed: "DISABLED" } },
    };
    const settled = settleColumns(mapping, columns, choices);
    expect(settled.undecided).toEqual([]);

    // A word that is missing this month is still known next month.
    const later = settleColumns(mapping, profile("user,status\na,Active\n"), choices);
    expect(mergeChoices(choices, later).status.statuses).toMatchObject({
      closed: "REMOVED",
      lapsed: "DISABLED",
      active: "ACTIVE",
    });
  });

  it("asks about ticks, crosses, failed lookups and empty cells, each by itself", () => {
    // Stripped of symbols a tick and a cross were the same word, and it was Active.
    const columns = profile("user,Enabled\na,✓\nb,✗\nc,✗\nd,#N/A\ne,\n");
    const settled = settleColumns({ user: "rawUsername", Enabled: "accountStatus" }, columns);
    expect(settled.undecided).toHaveLength(4);
    expect(settled.undecided.join()).toContain("an empty cell");
    const [question] = settled.questions;
    expect(question.kind === "status" && question.words[0]).toMatchObject({ value: "✗", count: 2, status: null });
  });

  it("does not carry an answer over to a different field", () => {
    const columns = profile("user,when\na,05/08/2026\n");
    const choices: ColumnChoices = { when: { field: "accountCreated", dateOrder: "MDY" } };
    expect(settleColumns({ when: "lastLogin" }, columns, choices).undecided).toHaveLength(1);
    expect(settleColumns({ when: "accountCreated" }, columns, choices).undecided).toEqual([]);
  });
});

describe("suggested columns", () => {
  it.each([
    [
      "User id,User name,email,User status,Last seen in Jira,Last seen in Confluence",
      "1,Dale Woods,d@x.example,Active,5 May 2026,Never accessed",
      { "User name": "fullName", email: "rawEmail", "User status": "accountStatus", "Last seen in Jira": "lastLogin", "Last seen in Confluence": "lastLogin" },
    ],
    [
      "displayName,userPrincipalName,accountEnabled,createdDateTime",
      "Dale Woods,d@x.example,True,2024-01-02T00:00:00Z",
      { displayName: "fullName", accountEnabled: "accountStatus", createdDateTime: "accountCreated" },
    ],
    [
      "Last Name,First Name,Username,Profile,tfa_enabled",
      "Woods,Dale,dwoods,Admin,true",
      { "Last Name": "fullName", "First Name": "fullName", Username: "rawUsername" },
    ],
  ])("reads %s", (headings, row, expected) => {
    expect(suggestMapping(profile(`${headings}\n${row}\n`))).toMatchObject(expected);
  });

  it.each(["tfa_enabled", "Two-step verification status", "2sv Enrolled", "Employment status", "SSO status"])(
    "never mistakes %s for the account's status",
    (heading) => {
      const mapping = suggestMapping(profile(`username,${heading}\ndwoods,Enabled\ntreeves,Disabled\n`));
      expect(mapping[heading]).toBeUndefined();
    },
  );

  // In both, "State" is part of a postal address that nobody has filled in. Taken for
  // the status, an empty one meant Active, and so somebody blocked was Active too.
  it.each([
    [
      "accountEnabled",
      "userPrincipalName,displayName,accountEnabled,usageLocation,streetAddress,state,country,city\n" +
        "dale@w.example,Dale Woods,True,GB,,,United Kingdom,Leeds\n" +
        "tom@w.example,Tom Reeves,False,GB,,,United Kingdom,Leeds\n",
    ],
    [
      "Block credential",
      "Block credential,City,Display name,Office,State,Street address,Title,User principal name\n" +
        "False,Leeds,Dale Woods,,,,Manager,dale@w.example\n" +
        "True,Leeds,Tom Reeves,,,,Buyer,tom@w.example\n",
    ],
  ])("takes %s for the status in Microsoft's own user list, not the empty State", (heading, csv) => {
    const mapping = suggestMapping(profile(csv));
    expect(Object.keys(mapping).filter((header) => mapping[header] === "accountStatus")).toEqual([heading]);
  });

  it("prefers a column with something in it to an empty one with a better heading", () => {
    const mapping = suggestMapping(profile("Username,Status,User status\ndwoods,,Active\n"));
    expect(mapping).toEqual({ Username: "rawUsername", "User status": "accountStatus" });
  });

  // An address is what links an account to somebody, so the store's in place of their
  // own would give everybody who works there to whoever has that mailbox.
  it.each([
    ["Email", "Sales email", "leeds@x.example"],
    ["Primary email", "Sales email", "leeds@x.example"],
    ["Account expiry", "Contract expiry date", "2027-05-01"],
    ["Created", "Password created", "2026-05-01"],
  ])("does not make do with something else when %s is empty, such as %s", (empty, other, value) => {
    const mapping = suggestMapping(profile(`Username,${empty},${other}\ndale,,${value}\ntom,,${value}\n`));
    expect(mapping[other]).toBeUndefined();
    expect(mapping[empty]).toBeDefined();
  });

  it("does not take the address of a store or a team for the person's", () => {
    const row = "leeds.dale,leeds@x.example,leeds@x.example,hr@x.example";
    expect(suggestMapping(profile(`Username,Store email,Email (branch),Team e-mail\n${row}\n`))).toEqual({
      Username: "rawUsername",
    });
  });

  it("puts names together from two columns when the one for all of it is empty", () => {
    // Okta has a displayName for everybody, which is empty unless somebody fills it in.
    const suggested = (displayName: string) =>
      suggestMapping(profile(`login,firstName,lastName,displayName\ndale@x.example,Dale,Woods,${displayName}\n`));
    expect(suggested("")).toEqual({ login: "rawUsername", firstName: "fullName", lastName: "fullName" });
    expect(suggested("Dale Woods")).toEqual({ login: "rawUsername", displayName: "fullName" });
  });

  it("leaves out columns about somebody else, or about sign-ins that failed", () => {
    const mapping = suggestMapping(
      profile(
        "Username,First name,Last name,Manager email,Last login,Last login attempt,Last login failure\n" +
          "dwoods,Dale,Woods,bo@x.example,2025-01-05,2026-12-20,2026-12-21\n",
      ),
    );
    expect(mapping).toEqual({
      Username: "rawUsername", "First name": "fullName", "Last name": "fullName", "Last login": "lastLogin",
    });
  });

  it("prefers the heading that names the field, and says which status column it left out", () => {
    const columns = profile("User ID,Username,Locked,Status\n1001,dwoods,No,Active\n1002,treeves,No,Inactive\n");
    const mapping = suggestMapping(columns);
    expect(mapping).toEqual({ Username: "rawUsername", Status: "accountStatus" });
    expect(unusedStatusColumns(mapping, columns)).toEqual(["Locked"]);
  });

  describe("beside the vendor's saved mapping", () => {
    const saved = { login: "rawUsername", role: "role", seen: "lastLogin", notes: "", state: "accountStatus" };
    const start = (suggestions: Record<string, string>) =>
      startingMapping(Object.keys(suggestions), suggestions, saved);

    it("leaves a column alone that was saved as one to ignore", () => {
      expect(start({ login: "rawEmail", notes: "justification" })).toEqual({ login: "rawUsername", notes: "" });
    });

    it("suggests what a renamed column is, or every column of a different report", () => {
      expect(start({ login: "rawUsername", "Account status": "accountStatus" })).toEqual({
        login: "rawUsername",
        "Account status": "accountStatus",
      });
      const different = { User: "rawUsername", First: "fullName", Last: "fullName", "Last seen": "lastLogin" };
      expect(start(different)).toEqual(different);
    });

    it("does not quietly add a new column to a field that is already covered", () => {
      expect(start({ role: "role", "Team role": "role", state: "accountStatus", Locked: "accountStatus" })).toEqual({
        role: "role",
        "Team role": "",
        state: "accountStatus",
        Locked: "",
      });
    });

    it("does add another product's last-seen column, because the latest of them is the answer", () => {
      // Left out, somebody who only uses the new product has never signed in.
      expect(start({ seen: "lastLogin", "Last seen in Confluence": "lastLogin" })).toEqual({
        seen: "lastLogin",
        "Last seen in Confluence": "lastLogin",
      });
    });
  });

  it("is not held up by a heading made to slow it down", () => {
    quickly(() => suggestMapping(profile(`user,${"[".repeat(50_000)}\na,b\n`)));
  });

  it("puts the given name first whichever way round the file has them", () => {
    const columns = profile("Last Name,First Name\nWoods,Dale\n");
    const settled = settleColumns({ "Last Name": "fullName", "First Name": "fullName" }, columns);
    const row = readRow({ "Last Name": "Woods", "First Name": "Dale" }, settled.columns, 2, NOW);
    expect(row.text.fullName).toEqual(["Dale Woods"]);
  });
});

describe("tables", () => {
  it("skips a report title and numbers rows as a spreadsheet does", () => {
    const table = parseTable("User report\nFrom,01/01/2026\n\nuser,name,role\na,Ann,Admin\n\nb,Bob,User\n");
    expect(table.headers).toEqual(["user", "name", "role"]);
    expect(table.rowNumbers).toEqual([5, 7]);
  });

  it.each([
    ["a title over two columns", "Users\nemail,name\na@x.example,Ann\n", ["email", "name"]],
    ["an Excel separator line", "sep=;\nuser;name;role\na;Ann;Admin\n", ["user", "name", "role"]],
    ["nothing to skip", "email\na@x.example\n", ["email"]],
    ["an unnamed first column", ",name,email\n1,Ann,a@x.example\n", ["Column 1 (no heading)", "name", "email"]],
    ["every row out of line", "user,name,role\na,Smith, John,Admin\nb,Doe, Jane,User\n", ["user", "name", "role"]],
  ])("finds the headings: %s", (_name, text, headers) => {
    expect(parseTable(text).headers).toEqual(headers);
  });

  it("sets aside a row an unquoted comma has pushed out of line", () => {
    const table = parseTable("user,name,role\na,Smith, John,Admin\nb,Bob,User\n");
    expect(table.rows).toEqual([{ user: "b", name: "Bob", role: "User" }]);
    expect(table.misfits.map((m) => m.rowNumber)).toEqual([2]);
  });

  it.each([
    ["and nothing else quoted", 'user,name,role\na,"Ann,Admin\nb,Bob,User\nc,Cy,User\n'],
    // The quotation mark in front of Dean closes it, and b is gone without a trace.
    ["and a later name quoted", 'user,name,role\na,"Ann,Admin\nb,Bob,User\nc,"Dean, Cy",User\nd,Di,Admin\n'],
  ])("refuses a file with an unclosed quote %s, rather than lose accounts", (_name, text) => {
    expect(parseTable(text).errors[0]).toContain("never closed");
  });

  it("still reads a name with quotation marks inside it", () => {
    const table = parseTable('user,name\na,"Dale "Woody" Woods"\nb,Bob\n');
    expect(table.errors).toEqual([]);
    expect(table.rows).toEqual([{ user: "a", name: 'Dale "Woody" Woods' }, { user: "b", name: "Bob" }]);
  });

  it("sets aside a row pushed out of line when its last cell happens to be empty", () => {
    const table = parseTable("user,status,name,role,team\na,Active,Smith, John,Manager,\nb,Active,Bob,User,Retail\n");
    expect(table.rows.map((row) => row.user)).toEqual(["b"]);
    expect(table.misfits.map((m) => m.rowNumber)).toEqual([2]);
  });

  it("sets aside the notes and totals under a report", () => {
    const table = parseTable(
      'user,name,role\na,Ann,Admin\nb,Bob,User\n\nActive Users\n"(c) 2026, Somebody Ltd"\nTotal users: 2\n',
    );
    expect(table.rows.map((row) => row.user)).toEqual(["a", "b"]);
    expect(table.misfits.map((m) => m.rowNumber)).toEqual([5, 6, 7]);
  });

  it.each([
    ["a spare comma on every line", "user,name\na,Ann,\nb,Bob,\n", 2],
    ["most of its rows nearly empty", `user,name,role\n${"x,,\n".repeat(30)}a,Ann,Admin\nb,Bob,User\n`, 32],
  ])("takes every row of a file with %s", (_name, text, rows) => {
    const table = parseTable(text);
    expect(table.misfits).toEqual([]);
    expect(table.rows).toHaveLength(rows);
  });

  it("leaves out the cells a row stops before, which are not empty ones", () => {
    const [row] = parseTable("user,name,status\na,Ann\nb,Bob,Active\n").rows;
    expect(row).toEqual({ user: "a", name: "Ann" });
  });

  it.each([["tabs", "\t"], ["semicolons", ";"], ["bars", "|"]])(
    "tells %s from the commas in a long list",
    (_name, separator) => {
      const lines = [
        ["Username", "Email", "Permissions"],
        ["dwoods", "dwoods@x.example", "orders, products, customers, reports, settings"],
        ["pshah", "pshah@x.example", "orders, products, customers, reports, discounts"],
      ];
      const table = parseTable(lines.map((cells) => cells.join(separator)).join("\n"));
      expect(table.headers).toEqual(lines[0]);
      expect(table.rows.map((row) => row.Permissions)).toEqual([lines[1][2], lines[2][2]]);
    },
  );

  it("copes with quotes after a space, headings over two lines and a file of nothing but commas", () => {
    const table = parseTable('"user", "Last\r\nlogin", "Role ""type"""\n"a", "2026-05-08", "Smith, Ann"\n');
    expect(table.headers).toEqual(["user", "Last login", 'Role "type"']);
    expect(table.rows[0]).toEqual({ user: "a", "Last login": "2026-05-08", 'Role "type"': "Smith, Ann" });
    expect(parseTable(",,,\n,,,\n").errors[0]).toContain("empty");
  });

  it("does not take the first account for the headings when there are none", () => {
    for (const text of [
      "Ann Lee,ann@wosg.example,Active\nBob Ray,bob@wosg.example,Leaver",
      "\nann@wosg.example\nbob@wosg.example",
    ]) {
      const { errors, rows } = parseTable(text);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatch(/^Row [12] has “ann@wosg\.example” in it, so it is not the headings\./);
      expect(rows).toEqual([]);
    }
    // An address in a title, or as part of a heading, is neither here nor there.
    const titled = parseTable("Exported by admin@wosg.example\nName,Email (such as ann@wosg.example)\nAnn Lee,ann@wosg.example");
    expect(titled.errors).toEqual([]);
    expect(titled.rows).toHaveLength(1);
  });

  it("keeps two columns with one heading apart", () => {
    const table = parseTable("user,Status,Status\na,Active,Paid\n");
    expect(table.headers).toEqual(["user", "Status", "Status (2)"]);
    expect(table.rows[0]).toMatchObject({ Status: "Active", "Status (2)": "Paid" });
  });
});

describe("one row", () => {
  const read = (csv: string, mapping: Record<string, string>) => {
    const table = parseTable(csv);
    const { columns } = settleColumns(mapping, profileColumns(table, NOW));
    return table.rows.map((row, i) => readRow(row, columns, table.rowNumbers[i], NOW));
  };

  it.each(["N/A", "-", "none", "NULL", "#N/A", "unknown", "no email"])(
    "does not take %j for an email address",
    (value) => {
      // Everybody who had it became one person, across every vendor.
      const [row, nameless] = read(`user,email\na,${value}\n${value},\n`, { user: "rawUsername", email: "rawEmail" });
      expect(row.text.rawEmail).toEqual([]);
      expect(row.matchKey).toBe("u:a");
      if (value !== "no email") expect(nameless.problem).toContain("neither a username nor an email");
    },
  );

  it("does not take filler for a name or a reason, but does for a role", () => {
    const [row, named] = read("user,name,why,role\na,N/A,none,None\nna,Null,Runs payments,\n", {
      user: "rawUsername", name: "fullName", why: "justification", role: "role",
    });
    expect(row.text).toEqual({ rawUsername: ["a"], fullName: [], justification: [], role: ["None"] });
    // Somebody's initials.
    expect(named.matchKey).toBe("u:na");
  });

  it("will not say an account is active when the row stops before its status", () => {
    // A line break in the middle of ann's role makes two rows of one.
    const rows = read("user,name,role,status\nann,Ann,Shop\nManager,Disabled\nbob,Bob,User,Active\n", {
      user: "rawUsername", name: "fullName", role: "role", status: "accountStatus",
    });
    expect(rows.map((row) => Boolean(row.problem))).toEqual([true, true, false]);
    expect(rows[0].problem).toContain("does not say whether the account is active");
  });

  it("does not guess the century of an expiry", () => {
    const [last, next] = read("user,ends\na,31/12/99\nb,31/12/27\n", { user: "rawUsername", ends: "accountExpiry" });
    expect(last.dates.accountExpiry).toEqual({ kind: "unread" });
    expect(last.notes.join()).toContain("last century");
    expect(next.dates.accountExpiry).toEqual({ kind: "date", date: new Date("2027-12-31") });
  });

  it("refuses a username too long for the database to look up", () => {
    const [row] = read(`user\n${"x".repeat(4_000)}\n`, { user: "rawUsername" });
    expect(row.problem).toContain("too long");
  });
});

describe("several rows for one account", () => {
  const columns = settleColumns(
    { user: "rawUsername", email: "rawEmail", role: "role", status: "accountStatus", seen: "lastLogin" },
    profile("user,email,role,status,seen\na,a@x.example,Admin,Active,2026-01-01\nb,,V,Disabled,\n"),
  ).columns;
  const row = (n: number, user: string, email: string, role: string, status: string, seen: string) =>
    readRow({ user, email, role, status, seen }, columns, n, NOW);

  it("keeps every role, in the same order however the file is sorted", () => {
    const rows = [
      row(2, "a", "a@x.example", "Viewer", "Active", "2026-01-01"),
      row(3, "A", "", "Admin", "Active", "2026-05-05"),
      row(4, "a", "a@x.example", "Billing", "Disabled", ""),
    ];
    const orders = [rows, [...rows].reverse(), [rows[1], rows[2], rows[0]]];
    const results = orders.map((order) => {
      const combined = combineRows(order);
      if (!combined.ok) throw new Error(combined.problem);
      const { text, status, dates } = combined.row;
      return { text, status, dates };
    });
    expect(results[1]).toEqual(results[0]);
    expect(results[2]).toEqual(results[0]);
    // A role on a row the vendor has switched off is not access anyone has.
    expect(results[0].text.role).toEqual(["Admin", "Viewer"]);
    expect(results[0].status).toBe("ACTIVE");
    expect(results[0].dates.lastLogin).toEqual({ kind: "date", date: new Date("2026-05-05") });
  });

  it("will not fold together two people who share a username", () => {
    const combined = combineRows([
      row(2, "admin", "a@x.example", "Admin", "Active", ""),
      row(3, "admin", "b@x.example", "Admin", "Active", ""),
    ]);
    expect(combined.ok).toBe(false);
  });

  it("does not let a blank status or expiry overrule what another row says", () => {
    const columns = settleColumns(
      { user: "rawUsername", role: "role", status: "accountStatus", ends: "accountExpiry" },
      profile("user,role,status,ends\na,A,Disabled,2027-01-04\na,V,,\na,W,Active,\n"),
      { status: { field: "accountStatus", statuses: { "": "ACTIVE" } } },
    ).columns;
    const read = (role: string, status: string, ends: string, n: number) =>
      readRow({ user: "a", role, status, ends }, columns, n, NOW);
    const combined = (...rows: ReturnType<typeof read>[]) => {
      const result = combineRows(rows);
      if (!result.ok) throw new Error(result.problem);
      return result.row;
    };
    const ending = { accountExpiry: { kind: "date", date: new Date("2027-01-04") } };
    expect(combined(read("Admin", "Disabled", "2027-01-04", 2), read("Viewer", "", "", 3))).toMatchObject({
      status: "DISABLED", text: { role: ["Admin", "Viewer"] }, dates: ending,
    });
    expect(combined(read("Admin", "Active", "2027-01-04", 2), read("Viewer", "Active", "", 3)).dates).toEqual(ending);
    // An expiry on a row that is switched off is not when the rest of it ends.
    expect(
      combined(read("Admin", "Disabled", "2026-01-04", 2), read("Viewer", "Active", "2027-01-04", 3)).dates,
    ).toEqual(ending);
  });

  it("will not fold together two people with one username and no address", () => {
    const columns = settleColumns({ user: "rawUsername", name: "fullName" }, profile("user,name\na,Ann\n")).columns;
    const read = (name: string, n: number) => readRow({ user: "admin", name }, columns, n, NOW);
    const refused = combineRows([read("Ann Archer", 2), read("Bob Bakerson", 3)]);
    expect(refused).toMatchObject({ ok: false, problem: expect.stringContaining("Ann Archer, Bob Bakerson") });
    // One person, more or less fully named.
    expect(combineRows([read("Dale Woods", 2), read("Dale A. Woods", 3), read("", 4)]).ok).toBe(true);
  });

  const date = (day: string): DateCell => ({ kind: "date", date: new Date(day) });
  const never: DateCell = { kind: "never" };
  const unread: DateCell = { kind: "unread" };
  it.each([
    ["the latest login wins", "lastLogin", [date("2026-01-01"), date("2026-03-01"), never], date("2026-03-01")],
    ["never only if every row says never", "lastLogin", [never, never], never],
    ["one unreadable login means we cannot say never", "lastLogin", [never, unread], unread],
    ["the earliest creation date wins", "accountCreated", [date("2026-01-01"), date("2025-01-01")], date("2025-01-01")],
    ["one row that never expires keeps it alive", "accountExpiry", [date("2026-01-01"), never], never],
    ["one unreadable expiry means we cannot tell", "accountExpiry", [date("2026-01-01"), unread], unread],
    ["an empty expiry gives way to a real one", "accountExpiry", [date("2027-01-01"), { kind: "never", empty: true }], date("2027-01-01")],
    ["the latest expiry wins", "accountExpiry", [date("2026-01-01"), date("2027-01-01")], date("2027-01-01")],
  ] as const)("%s", (_name, key, cells, expected) => {
    expect(mergeDates(key, [...cells])).toEqual(expected);
    expect(mergeDates(key, [...cells].reverse())).toEqual(expected);
  });
});

describe("against what the register holds", () => {
  const vendor = {
    exposesLastLogin: true,
    exposesPasswordExpiry: true,
    exposesAccountExpiry: true,
    exposesAccountCreated: true,
  };
  const held = {
    accountStatus: "ACTIVE" as const,
    lastLogin: new Date("2026-06-01"),
    lastLoginState: "CAPTURED",
    accountExpiry: new Date("2027-01-01"),
    accountExpiryState: "CAPTURED",
  };
  const settle = (csv: string, mapping: Record<string, string>, record: typeof held | null) => {
    const table = parseTable(csv);
    const { columns } = settleColumns(mapping, profileColumns(table, NOW));
    return settleRow(readRow(table.rows[0], columns, 2, NOW), record, vendor);
  };
  const seen = { user: "rawUsername", seen: "lastLogin" };
  const ends = { user: "rawUsername", ends: "accountExpiry" };

  it("keeps the later login when a file has an earlier one, and says so", () => {
    const older = settle("user,seen\na,2025-06-01\n", seen, held);
    expect(older.values).not.toHaveProperty("lastLogin");
    expect(older.olderLogin).toBe(true);
    expect(older.notes.join()).toContain("1 Jun 2025");
    // The same day with no time given is not an earlier login.
    const timed = { ...held, lastLogin: new Date("2026-06-01T14:30:00Z") };
    expect(settle("user,seen\na,2026-06-01\n", seen, timed)).toMatchObject({ olderLogin: false, notes: [] });
  });

  it.each(["", "N/A", "soon", "Never", "2031-01-01"])("a last login of %j never erases a real one", (value) => {
    const { values, states } = settle(`user,seen\na,${value}\n`, seen, held);
    expect(values).not.toHaveProperty("lastLogin");
    expect(states).not.toHaveProperty("lastLoginState");
  });

  it("records a new account's empty last login as not captured, not as never", () => {
    expect(settle("user,seen\na,\n", seen, null).states.lastLoginState).toBe("BLANK");
    expect(settle("user,seen\na,Never\n", seen, null)).toMatchObject({
      values: { lastLogin: null },
      states: { lastLoginState: "CAPTURED" },
    });
  });

  it("takes an expiry away only when the file says there isn't one", () => {
    expect(settle("user,ends\na,No expiry\n", ends, held).values.accountExpiry).toBeNull();
    expect(settle("user,ends\na,whenever\n", ends, held).values).not.toHaveProperty("accountExpiry");
  });

  it("asks what an empty expiry means, and until told otherwise says nothing about it", () => {
    const [question] = settleColumns(ends, profile("user,ends\na,\nb,2027-01-01\n")).questions.filter((q) => q.kind === "empty");
    expect(question).toMatchObject({ header: "ends", count: 1, emptyMeans: "unknown" });
    expect(settle("user,ends\na,\n", ends, held).values).not.toHaveProperty("accountExpiry");
    expect(settle("user,ends\na,\n", ends, null).states.accountExpiryState).toBe("BLANK");
  });

  it("stops claiming an account never signed in once the file can no longer say so", () => {
    const neverUsed = { ...held, lastLogin: null as unknown as Date };
    expect(settle("user,seen\na,Unknown\n", seen, neverUsed).states.lastLoginState).toBe("BLANK");
  });
});
