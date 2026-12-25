/**
 * The in-app user guide.
 *
 * Content lives here as data rather than as markup so that
 * `tests/user-guide.test.ts` can prove it stays in step with the app: every
 * navigation entry must be covered by a section, and the flag glossary and role
 * list are derived from the same constants the app itself renders, so they
 * cannot drift.
 *
 * See CONTRIBUTING.md — a user-facing change is not finished until this file
 * and GUIDE_UPDATED are updated with it.
 */

export const GUIDE_UPDATED = "2026-12-25";

export type GuideCallout = {
  tone: "info" | "warn" | "tip";
  title?: string;
  body: string;
};

export type GuideSection = {
  id: string;
  title: string;
  /** One-line summary shown in the contents list. */
  summary: string;
  /**
   * Navigation hrefs this section documents. The coverage test fails if a
   * navigation entry has no section claiming it.
   */
  covers: string[];
  /** Roles that can use what this section describes. */
  roles?: ("Admin" | "Vendor owner" | "Auditor")[];
  paragraphs: string[];
  steps?: { title: string; body: string }[];
  points?: { term: string; body: string }[];
  callouts?: GuideCallout[];
};

export const GUIDE_SECTIONS: GuideSection[] = [
  {
    id: "what-this-is",
    title: "What the register is for",
    summary: "The question the register exists to answer, and where its data comes from.",
    covers: [],
    paragraphs: [
      "The register is a single, auditable list of every account your people hold in third-party systems — payment portals, courier sites, dev tooling, analytics, brand partner sites. It answers one question at any moment: who has access to what, at what level, since when, when they last used it, and whether they should still have it.",
      "The data is owned by people, not by machines. It arrives through per-vendor CSV or Excel exports and manual entry, not live sync. The app's job is to make that manual process fast, consistent, and evidenced — so that when an auditor asks how you know a leaver's access was removed, there is a dated, attributed answer.",
    ],
    callouts: [
      {
        tone: "info",
        title: "Two ideas worth learning first",
        body: "Blank and “N/A – not exposed” are different things, and nothing is ever removed or matched to a person without a human deciding. Everything else follows from those two.",
      },
    ],
  },
  {
    id: "roles",
    title: "Roles and what each can do",
    summary: "Admin, vendor owner and auditor, and where the boundaries sit.",
    covers: ["/admin"],
    paragraphs: [
      "Every screen enforces your role on the server, not just in what it shows you. Hiding a button and refusing the action are separate things, and the app does both.",
    ],
    points: [
      {
        term: "Admin",
        body: "Everything: manage vendors and instances, run imports, edit any record, manage app users, open review cycles, and change the rule-engine thresholds.",
      },
      {
        term: "Vendor owner",
        body: "View and edit accounts for the vendors assigned to them, run those vendors' imports, and complete their reviews. The Register, Vendors and Import screens hide every other vendor. People, Leavers and the Audit trail do not: they show accounts at every vendor, and a vendor owner can action any account in a leaver case. Whole-estate totals on the dashboard can be shown read-only, which an admin controls in settings.",
      },
      {
        term: "Auditor",
        body: "Read and export everything, change nothing. Write actions are refused by the server, not merely hidden. This role exists so audit sign-off does not require handing out edit rights.",
      },
    ],
    callouts: [
      {
        tone: "info",
        title: "Signing in",
        body: "Local email and password for now. Single sign-on with Microsoft Entra is a later phase.",
      },
      {
        tone: "warn",
        title: "Five wrong passwords locks the account for fifteen minutes",
        body: "This applies even to the correct password once the lock is active — a stolen-but-since-changed password must not walk straight past a lockout that is already running. Another admin can see the lock on the Admin screen and clear it with Unlock, without needing to reset the password. Repeated failed sign-ins from one network are also rate-limited, independent of which account is being tried.",
      },
    ],
  },
  {
    id: "dashboard",
    title: "Dashboard",
    summary: "Split in two: what to go and do, and evidence the process is running.",
    covers: ["/"],
    paragraphs: [
      "The dashboard is the standing view of where the estate is uncomfortable. Every tile is a saved filter over the register rather than a separate calculation, so clicking one shows exactly the accounts behind the number — and you can export precisely that.",
      "Needs attention is the worklist: leavers with access, overdue reviews, expiring accounts, dormant accounts and anything not yet matched to a person, most urgent first. Leavers with access is the headline figure — how many people have left and still hold live access — because it is the number an auditor will ask about first. Where those people hold more than one account between them, the tile also names the account total, because the accounts are the work.",
      "Red alerts above the tiles name the two things that should never be true: somebody has left and still has access, or an account marked Removed here is still in its vendor's latest export.",
      "Assurance is the half you would show someone else: how much of the estate has ever been reviewed, how current each vendor's data is, and which way the numbers are moving. Data freshness judges each vendor against its own review frequency, so a vendor reviewed quarterly is called overdue sooner than one reviewed annually.",
      "Open issues over time charts dormant, unmatched and overdue-review accounts across the last ninety days.",
    ],
    points: [
      {
        term: "Change since last week",
        body: "Tiles show movement against the snapshot from a week ago, once that much history exists. An arrow and a sign carry the direction, so the colour is never the only clue.",
      },
      {
        term: "Reviewed at least once",
        body: "The share of live accounts a human has confirmed or reviewed at any point. The single best answer to \"is this register actually maintained?\".",
      },
    ],
    callouts: [
      {
        tone: "tip",
        body: "Recalculate flags re-runs the rule engine over every account and confirms when it is done. Editing a person or an account already recalculates what it needs to, so this is only for a sweep after changing the dormancy threshold or a vendor's exposure settings.",
      },
      {
        tone: "warn",
        title: "The trend chart starts empty, and cannot be backfilled",
        body: "Flags are recalculated from scratch every time and never stored per day, so there is no record of what they used to be. A snapshot is taken once a day by the daily job, and the chart can only ever show days that job actually ran — history before the first run does not exist and cannot be reconstructed. The chart says so plainly until there are at least two days to plot.",
      },
      {
        tone: "info",
        title: "What a vendor owner sees",
        body: "Needs attention counts only the vendors they look after, so every number there opens a list they can work through. Assurance and the trend chart cover every vendor, if an admin has allowed that, as totals with no list behind them. If not, Assurance is limited to their own vendors as well, and the chart is left out, because it is only ever counted across the whole estate.",
      },
    ],
  },
  {
    id: "register",
    title: "Register",
    summary: "Every account row, filterable on any field, with saved views and export.",
    covers: ["/register"],
    roles: ["Admin", "Vendor owner", "Auditor"],
    paragraphs: [
      "One row per account on one system. Filter and sort on any field; every filter lands in the URL, so a view is shareable, bookmarkable and saveable, and an export always contains exactly what is on screen.",
      "Open any row to see its full detail and its complete history — who changed what, when, and through which process.",
      "Tick the checkbox on one or more rows to act on them together: confirm several accounts at once, mark several as removed, or export just the ones ticked instead of everything the current filter matches. This works on the page you are looking at, so filter down to the accounts you mean before selecting.",
    ],
    points: [
      {
        term: "A value",
        body: "The data, captured from an import or entered by hand.",
      },
      {
        term: "Never, or Does not expire",
        body: "Also captured: the vendor says there is no such date. The account has never been signed in to, or has no end date. An account that has never been used counts as dormant.",
      },
      {
        term: "Not captured",
        body: "Shown in amber italics. The vendor does publish this field, but nobody has recorded it yet. This is outstanding work.",
      },
      {
        term: "N/A – not exposed",
        body: "Shown as a grey chip. This vendor will never publish this field, so no amount of work will fill it in. Both states are filterable separately.",
      },
      {
        term: "Changing a date",
        body: "On an account's own page, each date has a second box saying what is known about it: Date given, Never (or Does not expire), Not captured, or N/A – not exposed. The two move together. Emptying a date sets it to Not captured, so clearing a wrong last login never marks somebody as having never signed in.",
      },
    ],
    callouts: [
      {
        tone: "warn",
        title: "Why the distinction matters",
        body: "Conflating them is how a register quietly rots: a blank that means “nobody has looked” gets treated like a blank that means “this cannot be known”. It also decides whether an account can be called dormant at all.",
      },
      {
        tone: "warn",
        title: "If it says “Nothing was saved”",
        body: "Something changed while you had the page open: an import was committed, or a colleague saved something. Saving sends every box on the page, so it would have put the old details back, and an account somebody had just marked Removed would have become Active again. The page now shows how things are. Check it, then make your change again. People, vendors, leaver checklists and reviews work the same way.",
      },
      {
        tone: "tip",
        title: "Saved views",
        body: "Save a filter combination you use often. Personal by default; tick Share to make it available to everyone.",
      },
      {
        tone: "info",
        title: "Bulk actions are still one action per row",
        body: "Selecting 20 rows and confirming them writes 20 separate audit events, exactly as if each had been confirmed one at a time. Removal is still a status change, not a delete — nothing selected in bulk is ever destroyed.",
      },
    ],
  },
  {
    id: "flags",
    title: "Flags",
    summary: "What the rule engine marks automatically, and what each flag means.",
    covers: [],
    paragraphs: [
      "Flags are derived, never typed. The rule engine recalculates them whenever a record changes, and an admin can re-run it across the whole register from the dashboard. Filter the register by any flag to work through them.",
    ],
    callouts: [
      {
        tone: "warn",
        title: "Dormant versus unverifiable",
        body: "An account can only be called dormant if its last login is actually visible. Where a vendor does not publish last login, its accounts are unverifiable — an honest “we cannot tell” — and never dormant. Confirm the need for those directly with the account holder.",
      },
      {
        tone: "warn",
        title: "Removed but still listed",
        body: "The register says the account is gone and the vendor's latest export says it is not. Either nobody actually removed it, or the vendor is slow to drop it from the export: ask them. The flag clears by itself once an import no longer lists the account, or when you put the account back as live.",
      },
    ],
  },
  {
    id: "people",
    title: "People",
    summary: "One record per human, and the cross-vendor view of everything they hold.",
    covers: ["/people"],
    paragraphs: [
      "A person is a real human; an account belongs to one. Opening a person shows every account they hold across every vendor, live and removed, with status, role, last login and flags. This is the most important screen in the app and the one the leaver process runs from.",
      "Matching is never perfect. A duplicate can be merged into the person it belongs with, and is kept as a tombstone rather than deleted, so its history still resolves. Its accounts, addresses and leaver cases move across, and so do an employee status, leave date or HR reference that the other record did not have. If one says the person has left and the other says they still work here, nothing is merged until you have corrected one of them. If an account is not theirs, open the account and press Unlink: it becomes unmatched, and an import will not link it back to them without being asked.",
    ],
    points: [
      {
        term: "Alternate emails",
        body: "The addresses this person uses in other systems. Future imports match on these too, which is how one human's accounts stay together across vendors that know them by different addresses.",
      },
      {
        term: "Employee status",
        body: "Active, Left or Unknown. Setting someone to Left immediately flags every live account they hold, and they appear on the dashboard and the Leavers screen straight away — there is no need to recalculate flags by hand.",
      },
    ],
  },
  {
    id: "import",
    title: "Import",
    summary: "Upload a vendor export, settle what is unclear, review the diff, then commit.",
    covers: ["/import"],
    roles: ["Admin", "Vendor owner"],
    paragraphs: [
      "There is no live connection to any vendor. Data arrives because somebody exports it from the vendor's own admin screens and uploads that file here, one vendor at a time. This is the main way the register is kept current.",
      "Start either from the Import tab and pick the vendor, or from Vendors by pressing Upload data on the one you are working through — that lands here with the vendor already chosen. Either way it is deliberately a review step rather than a sync: nothing touches the register until you press Commit.",
      "Auditors see every past import and can open it to read what was in the file, what was decided and what changed. They cannot load a file or answer for anybody.",
    ],
    steps: [
      {
        title: "1. Choose the vendor and the data",
        body: "Pick the vendor, and the instance if that vendor has several portals. Coming from a vendor's Upload data button, both are already filled in. Upload the export as CSV or Excel (.xlsx), or paste straight from a spreadsheet. Title lines above the headings are skipped. An older .xls file or a PDF is refused: save it as .xlsx or CSV first. A file can hold up to 5,000 rows. Do not split a longer one, because the accounts in one part would look missing from the other: ask the vendor for an export without closed accounts instead. Choosing the instance matters, because one portal's export must not mark another portal's accounts as gone.",
      },
      {
        title: "2. Confirm the column mapping",
        body: "Line the export's columns up with the register's fields, and ignore the ones you do not need. Headings the register recognises are filled in for you, so check them. The mapping is saved against the vendor and used exactly as you left it, so next month's file is already mapped. A column the vendor has added since is labelled new. Where a vendor splits something over several columns, such as first and last name, map each of them to the same field and they are put together.",
      },
      {
        title: "3. Answer what the file leaves unclear",
        body: "The screen asks rather than guesses: whether 05/08/2026 is 5 August or 8 May, and what a status such as “Lapsed”, or an empty one, means. You cannot go on until those are answered. An empty last login or expiry date is recorded as not captured, unless you say this vendor leaves it empty when somebody has never signed in, or when there is no expiry. Your answers are saved with the mapping, so next month you are only asked about something new, or about a date order that no longer fits the file.",
      },
      {
        title: "4. Review the diff",
        body: "Accounts marked Removed that are still in the file come first, and each needs an answer before you can commit: put it back, or keep it as Removed and have it flagged until the vendor drops it. Next is Gone at the vendor: accounts missing from the file, or listed in it with a status you said means removed. Tick each one that really has gone. Then come new accounts, and changed accounts with the exact before and after for each field. An unchanged account is listed only if there is a question about whose it is, or something in its row was not used. Rows that could not be read come last, each with the reason.",
      },
      {
        title: "5. Decide about people",
        body: "An account nobody holds yet is linked automatically when its email address belongs to somebody in the register, and Clear undoes that. A similar name is only a suggestion, shown with a score, and so is whoever holds another account with the same address. You can also pick anyone from the list, or create a new person. If somebody has already said that an account is not a person's, the preview says so and leaves it to you. An account that already belongs to somebody stays with them, even if the file gives another person's address: the preview points that out and offers the move. Anything left unmatched is flagged for follow-up.",
      },
      {
        title: "6. Commit",
        body: "A line above the button says exactly what the import will do. Everything applies in a single transaction: it either all lands or none of it does. The batch and every field change are written to the audit trail. If the register has changed since the preview was made, nothing is applied and you are asked to load the file again.",
      },
    ],
    callouts: [
      {
        tone: "warn",
        title: "Missing accounts are never removed automatically",
        body: "An account missing from an export usually means it was removed at source — but it can also mean a partial export. Each one needs an explicit tick before it is marked Removed.",
      },
      {
        tone: "tip",
        title: "Re-importing is safe",
        body: "Importing the same unchanged export twice produces no changes the second time, even if its rows are in a different order. If the preview says the file matches the register exactly, that is the system working, not a failure.",
      },
      {
        tone: "info",
        title: "Nothing is guessed",
        body: "The register will leave an account unmatched rather than assume whose it is. Unmatched accounts are invisible to the leaver process, so they are worth clearing. The bulk buttons follow the same rule: one accepts only names that match exactly one person exactly, and the other creates people only where nobody in the register is like them. Both leave out a row that says to check whose it is, so look at those one at a time. One address is only ever one person, so accounts that share one get one new person between them.",
      },
      {
        tone: "info",
        title: "An empty or unreadable cell never erases a login",
        body: "A last login the register already holds stays when the file has nothing there, says “never”, or gives a date that cannot be read. An email address or justification also survives an empty cell. An empty role is different: the vendor is saying the account has none, so it is shown as a change.",
      },
      {
        tone: "info",
        title: "Several rows for one account",
        body: "Many vendors write one row per role. Rows with the same username, or the same email address where there is no username, are combined, so every role is kept and the latest login wins. If those rows give different email addresses they may be different people, so none of them is read until you map a column that is unique to each account.",
      },
      {
        tone: "warn",
        title: "Check what the vendor's columns really record",
        body: "Some vendors' “last seen” or “last active” counts any activity, not only signing in, which can hide a dormant account. Some keep locked or frozen in a column of its own, so an account can be listed as Active when nobody can sign in to it. Only one column can be mapped to Account status, so choose the one that decides whether the account works.",
      },
    ],
  },
  {
    id: "vendors",
    title: "Vendors and instances",
    summary: "Each third-party system, who owns it, and which fields it actually exposes.",
    covers: ["/vendors"],
    roles: ["Admin", "Vendor owner"],
    paragraphs: [
      "A vendor is a third-party system. Give each one an accountable owner: they get its accounts to review and can run its imports.",
      "Use instances where one vendor has several portals or tenants — a separate payment portal per retail brand, for example. Imports, and the check for accounts that have gone, are scoped per instance.",
      "The vendor list doubles as a record of which vendors are up to date. Each row shows when its data was last uploaded, and carries an Upload data button that takes you straight into the import with that vendor selected. Vendors captured by hand show “Entered by hand” instead, because there is no export to upload for them.",
      "Staleness is judged against that vendor's own review frequency rather than one fixed age: past the frequency it reads “refresh due” in amber, past twice it reads “overdue” in red. So a vendor reviewed quarterly is chased sooner than one reviewed annually, and the same figure appears on the dashboard's vendor coverage table.",
    ],
    points: [
      {
        term: "Fields this vendor exposes",
        body: "The most consequential setting in the app. Unticking a field marks it “N/A – not exposed” on every one of that vendor's accounts. Unticking last login makes them unverifiable rather than dormant. Re-ticking brings back any date that was recorded before, and leaves the rest blank, as outstanding work, rather than inventing a value. Every one of those transitions is audited.",
      },
      {
        term: "Review frequency",
        body: "How often this vendor's accounts should be reviewed. Drives the overdue-review flag.",
      },
      {
        term: "Saved column mappings",
        body: "How this vendor's export columns line up with the register's fields, and how its dates, status words and empty logins are read, so a routine import has nothing to set up. Shown on the vendor's own page, where a mapping can also be deleted.",
      },
    ],
  },
  {
    id: "leavers",
    title: "Leavers",
    summary: "Work every account a leaver holds as an evidenced checklist.",
    covers: ["/leavers"],
    roles: ["Admin", "Vendor owner"],
    paragraphs: [
      "Opening a leaver case marks the person as having left and snapshots every account they hold — across every vendor — into a checklist. Removed accounts are included so the report is a complete picture.",
      "Work down the list. Each row takes an action and an evidence note, and optionally a file: a confirmation screenshot, an email, a ticket PDF. Choosing Removed also sets the account to Removed in the register and writes it to history. Changing that answer afterwards puts the account back as it was, unless somebody has changed its status in the meantime, or a review or another leaver case still says it is gone.",
      "When every row is actioned you can close the case. If an account has been linked to them since the case was opened, by an import or by hand, it is added to the list then, and the case stays open until that one is answered too. The result is a single report — every account, the action taken, the evidence, who did it and when — exportable as CSV or Excel. That report is the audit proof the process ran.",
    ],
    callouts: [
      {
        tone: "tip",
        body: "The Leavers screen also lists people marked as having left who still hold live access and have no open case. That list should normally be empty.",
      },
      {
        tone: "warn",
        title: "Evidence files on the free hosting plan",
        body: "Uploaded evidence is stored on the container's local disk, which is wiped on every deployment. Evidence notes are in the database and safe. Until the app moves to a plan with a persistent disk, treat the note as the record and keep files elsewhere.",
      },
    ],
  },
  {
    id: "reviews",
    title: "Review cycles",
    summary: "Periodic access reviews with challenge prompts and progress tracking.",
    covers: ["/reviews"],
    roles: ["Admin", "Vendor owner"],
    paragraphs: [
      "An admin opens a cycle with a due date. Every live account is pulled in and assigned to its vendor's owner. Each reviewer records keep, downgrade or remove against their accounts, with notes.",
      "Progress is tracked per vendor and overall. Closing the cycle produces the exportable audit record.",
    ],
    points: [
      {
        term: "Challenge prompts",
        body: "Each account carries the awkward questions worth asking: dormant, dormancy unverifiable, no justification recorded, permission level above the named role, never reviewed before, or the holder has left. The point of a review is not to click keep two hundred times.",
      },
      {
        term: "Remove",
        body: "Sets the account to Removed in the register straight away. Changing the outcome afterwards puts it back as it was, unless somebody has changed its status in the meantime, or a leaver case or another review still says it is gone. Downgrade records the decision — apply the new permission on the account once the vendor has actioned it.",
      },
    ],
  },
  {
    id: "audit",
    title: "Audit trail",
    summary: "Every change ever made, and why it cannot be edited.",
    covers: ["/audit"],
    roles: ["Admin", "Vendor owner", "Auditor"],
    paragraphs: [
      "Every create, edit, removal, import commit, review outcome and leaver action writes a row here: what changed, from what to what, who did it, when, and through which process. Filter by entity, by process, or by searching the values themselves. Each record and each person also shows its own history in place.",
      "The trail cannot be edited or deleted by anyone, including an administrator. That is enforced by the database itself, not by application code, so the guarantee holds even against direct database access.",
    ],
    callouts: [
      {
        tone: "info",
        body: "Accounts are never destroyed either. Removal sets the status to Removed and keeps the history, so “what did they used to have” stays answerable.",
      },
    ],
  },
  {
    id: "exports",
    title: "Exports",
    summary: "Getting data out for auditors, in CSV or Excel.",
    covers: [],
    roles: ["Admin", "Vendor owner", "Auditor"],
    paragraphs: [
      "Any view can be exported as CSV or as a real Excel workbook, including by an auditor. Exports honour the filters and sort you have applied, so what you download is what you were looking at.",
      "The register export spells out “N/A - not exposed” in full rather than leaving a blank cell, and writes “Never” or “Does not expire” where the vendor says there is no such date, so the distinctions survive into a spreadsheet. A person's footprint and a leaver report can be exported from their own screens, and the leaver report carries a header block naming the person, their manager and the case dates so the file stands alone as evidence.",
    ],
  },
  {
    id: "admin",
    title: "Admin settings",
    summary: "App users, roles, and the thresholds the rule engine uses.",
    covers: ["/admin"],
    roles: ["Admin"],
    paragraphs: [
      "Add app users, set their role, disable them, or reset a password. The system will not let you remove the last active admin.",
      "The Sign-in column shows failed attempts and, once an account has locked itself out after five wrong passwords, a Locked badge with the time remaining. Unlock clears the lockout without changing the password — use it for a genuine user who mistyped it too many times. Resetting the password clears any lockout at the same time.",
      "The daily job does two things: it records a snapshot of the register's headline counts, which is what the dashboard's trend chart is built from, and it emails each vendor owner about newly dormant accounts, leavers who still have access, accounts expiring soon, and reviews due soon or overdue — one email per condition, the day it starts being true, never a repeat while it stays true. A scheduled job triggers it in production; Run daily job now on this page does the identical thing on demand. Snapshots are recorded whether or not email is configured, because trend history cannot be caught up later.",
    ],
    points: [
      {
        term: "Dormancy threshold",
        body: "How many months without a login before an account is flagged dormant. Twelve by default.",
      },
      {
        term: "Expiry warning window",
        body: "How far ahead account and password expiries are surfaced. Thirty days by default.",
      },
      {
        term: "Fuzzy name match threshold",
        body: "How similar a name must be before the import suggests it as a match. Suggestions always need a human to accept them, whatever this is set to.",
      },
      {
        term: "Vendor owner aggregate access",
        body: "Whether vendor owners see totals for every vendor under Assurance on the dashboard, or only for their own.",
      },
      {
        term: "Review \"due soon\" window",
        body: "How far ahead of a review cycle's due date the email digest starts warning its vendor owners.",
      },
    ],
    callouts: [
      {
        tone: "tip",
        body: "Changing a threshold recalculates every flag immediately, so the register reflects the new rule at once.",
      },
    ],
  },
  {
    id: "not-yet",
    title: "What is not built yet",
    summary: "Later phases, so nobody waits for something that is not there.",
    covers: [],
    paragraphs: [
      "These are deliberately later-phase, not oversights.",
    ],
    points: [
      {
        term: "Microsoft Entra single sign-on",
        body: "Local email and password for now. The session layer is already provider-agnostic, so adding it does not disturb anything else.",
      },
      {
        term: "HR reconciliation",
        body: "The HR reference field and employee statuses exist, and the leavers-with-access report already works from them. What is missing is bulk-importing an HR active-employee list to set those statuses automatically.",
      },
      {
        term: "Vendor API pulls",
        body: "A later spot-check against the manual truth, not a live feed. The register stays manually owned by design.",
      },
    ],
  },
  {
    id: "about-this-guide",
    title: "About this guide",
    summary: "How it is kept current, and how to take a copy away.",
    covers: ["/guide"],
    paragraphs: [
      "This guide lives inside the app rather than in a separate document, so it is always the version that matches what you are looking at. The date in the header is when it was last revised.",
      "Use Print or save as PDF to take a copy — for an induction pack, or to attach to an audit submission. The contents list and navigation are left out of the printed version.",
    ],
    callouts: [
      {
        tone: "info",
        title: "It cannot quietly fall behind",
        body: "The build fails if a screen is added to the navigation without a section here covering it, if a flag exists with no explanation, or if a role goes undescribed. The flag list and role names on this page are generated from the same definitions the rest of the app uses, so they are never a second copy that can go stale.",
      },
      {
        tone: "tip",
        body: "Something unclear or missing? That is a defect in the guide. Say so, and it gets fixed alongside the code.",
      },
    ],
  },
];
