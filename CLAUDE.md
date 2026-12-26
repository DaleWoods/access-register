# Notes for Claude working in this repository

Read [CONTRIBUTING.md](./CONTRIBUTING.md) first. The rules below are the ones
easiest to break without noticing.

## The requirements document is frozen

[`docs/requirements.md`](./docs/requirements.md) is the original brief, kept
verbatim. **Do not edit it** — not to correct it, not to bring it in line with
what was built. It exists so the build can be checked against something that did
not move.

What does need updating is the **requirements traceability** table in
[README.md](./README.md): when you finish something it lists as ⬜ or 🟡, change
its row in the same commit, and add anything built that the brief never asked
for to *Built beyond the brief*. Nothing enforces this, so it is on you.

## Always update the user guide

The app has a **User guide** tab, served from `src/content/user-guide.ts`.

**Treat a user-facing change as incomplete until that file is updated and
`GUIDE_UPDATED` is bumped to today's date.** This is a standing instruction from
the owner of this repository, not a per-task request — do it without being asked
each time, and mention in your summary that you did.

A change is user-facing if it adds or alters a screen, a flag, a role, a field,
a status, a workflow, a setting, or a default.

`npm test` enforces the structural half of this (navigation coverage, flag
descriptions, role coverage, the load-bearing rules, anchor uniqueness). It
cannot tell whether the prose still describes what a screen does — that part is
on you, so reread the section covering anything you changed.

Prefer deriving over duplicating: the flag glossary, the role list and the
configured thresholds are rendered from the app's own constants, so extending
`FLAG_LABELS`/`FLAG_DESCRIPTIONS` or `ROLE_LABELS` documents itself.

## Do not weaken these

They are what the acceptance criteria in the requirements rest on:

- The audit trail is append-only, enforced by a PostgreSQL trigger. There must
  be no code path that edits or deletes an `AuditEvent`.
- `AccessRecord` is never hard-deleted — removal is `accountStatus = REMOVED`.
- Blank and "N/A – not exposed" are distinct states. An account can only be
  called `dormant` when its last login is actually captured; where the vendor
  does not expose it the flag is `unverifiable`.
- Imports never remove an account or attach it to a person without an explicit
  human decision. Fuzzy name matches are suggestions only.
- Import commits are transactional and idempotent. They write what was previewed
  or nothing at all: if you change what a staged row holds or how a file is read,
  bump `IMPORT_READER` so previews made before the change are refused.
- An import never guesses what a file means. A date order or a status word that
  the file cannot settle is asked about, an empty status included, and the server
  refuses to stage until it is answered. An empty last login or expiry is "not
  captured" unless somebody has said this vendor means there is none. Teach
  `status.ts` or `dates.ts` a new word only if it can mean one thing. An unknown
  status is never Active.
- A cell that says nothing never erases a recorded last login, email address or
  justification. One bad export must not make a whole vendor look dormant.
- An account marked `REMOVED` never comes back as live without somebody saying so
  in the preview. If it is kept as removed while the vendor still lists it, it
  stays flagged `removed_still_listed`.
- An account somebody unlinked from a person is not linked back to them by an
  import, even on an exact address, unless somebody says so in the preview.
- One address is only ever one person. What an import knows about any account with
  an address counts for every account with it, so no bulk button gives one address
  to two people, or makes two for it (`lib/import/whose.ts`). A row that says to
  check whose it is (`personUnclear`) is out of reach of all of them.
- Being missing from a staff list never marks anybody as Left. It is flagged, and a
  person says what it means. A name never identifies anybody either: it is a
  suggestion, kept as `candidate` until the list is applied, replaced or discarded, or
  until the daily job finds it more than a day old. Nothing else about people who are
  not in the register is ever stored (`lib/staff/`).
- A row that says somebody has left only settles it if no other row could be them and
  says otherwise (`stillListed` in `lib/staff/match.ts`). If one could, it is asked.
- A list with no leave date for somebody never erases one that is still to come. An
  answer about somebody stands while the next list says the same, and only until their
  status, leave date or type is changed (`employmentKey` in `lib/staff/settle.ts`).
  Otherwise last month's answer wipes out a leave date that was recorded since.
- Whether somebody has left is `hasLeft` or `peopleWhoLeft` from `lib/flags.ts`, never
  `employeeStatus` by itself. A leave date that has passed counts as well.
- Anything that changes a staff list check runs inside `oneAtATime`, so that no answer
  can arrive while the list is being applied and look as if it counted.
- An import and a staff list take turns, because each writes to its vendors before it
  reads anybody's address. Anything else that gives out addresses in bulk has to do the
  same, or one address ends up on two people.
- Flags are written by `refreshFlagsForRecords`, after the change they follow from and
  never inside its transaction. An import holds on to its accounts for up to a minute, so
  it gives way, tries again, and looks once more at what it wrote. A page does not even
  wait. Without that, pages hang during an import, and a flag can stay wrong for good.
- Saving an edit form writes every box on it. Each one sends back `seen`, a
  fingerprint of what it was drawn from, and its action refuses if that has changed
  (`lib/edits.ts`). It is the form's `key` as well, because a button beside the form
  changes the record without a new page, and the boxes would keep what they said
  before. A new edit form needs all three, and a new box on one needs adding to its
  list of fields. Answers in a review or a leaver case are the same. Without that, a
  page left open brings removed accounts back. `tests/save-freshness.test.ts` finds a
  form that has filled-in boxes and no `seen`.
- A form that is still on the page after what it sent has been saved needs a new `key`
  (`decided` in the import preview). With the old one, the router empties the page and
  fetches all of it a second time, which takes seconds on the live server.
- A button that is pressed again to undo it sends what it says (`on`). An action that
  turns round whatever is saved undoes itself on a double click.
- An answer in a review is about what its page showed: the details in `detailsOf` and
  the prompts beside them (`lib/review-challenges.ts`). They are kept with it for the
  export, and it is refused if any of them has changed. Anything new on the page that
  somebody could decide by belongs in there, or the record says they agreed to
  something they never saw.
- An answer that removed an account puts it back when it is changed, but only once
  no other answer says that it is gone (`lib/removal.ts`).
- A leave date passes without anybody saving anything. A screen or export that goes by
  leaver flags calls `flagNewLeavers` from `lib/flags.ts` first, or it says nobody has
  left until the daily job runs.
- A paged list ends its sort with `id`, or rows that sort the same can appear twice
  or not at all, and gets its page number from `pageWithin` or `readPages`
  (`lib/section-pages.ts`), or a page past the end is empty. A list and its export share
  one query (`register-query.ts`, `list-queries.ts`), so that a download is what was on
  screen.
- A new server action needs a line in `tests/permissions.test.ts`, which sends every
  one of them as somebody who may not use it.
- The live server has 512 MB, and running out takes the whole site down. Write
  long lists with `inParts` from `lib/db.ts` and read them with `partsOf`, page
  anything that can grow (there is a `Pager` in `components/`), and measure before
  raising `MAX_ROWS` or `MAX_STAFF_ROWS`. Do it with memory capped at 512 MB and
  `NODE_OPTIONS` unset: a cloud container can tell Node to use 8 GB, which the live
  server does not. An export is sent as it is written (`lib/export.ts`), because
  10,000 accounts put together as a workbook first stopped the server.
- It also has a tenth of a processor, and Render restarts it when `/api/health` goes
  unanswered for 60 seconds. Two seconds of computing here is twenty there, so a loop
  that does not wait for the database has to pause with `takeTurns`
  (`lib/take-turns.ts`).
- A file may be up to 10 MB (`import/upload-size.ts`). Both limits in
  `next.config.ts` have to stay above that, or bigger files arrive cut short.
- A password reset — from the Admin screen or via `BOOTSTRAP_ADMIN_FORCE_RESET`
  — always clears `failedLoginAttempts`/`lockedUntil` in the same write. A
  reset that left an old lockout standing would refuse the new password too.
- Every response carries the CSP set by `src/middleware.ts`. If a change needs
  an inline `<script>`, wire the nonce through rather than adding
  `'unsafe-inline'` to `script-src`.
- The email digest notifies once per condition, not once a day while it holds.
  A new alert kind must write a `NotificationLog` row and check for an existing
  one first, and must delete the row once the condition clears — otherwise
  either nothing gets sent, or the same person gets emailed forever.
- `RegisterSnapshot` rows are measurements, never estimates. A day the daily job
  did not run has no row and must stay that way: never interpolate a gap, and
  never synthesise history from audit events. Charts read the days that exist.

## Verifying changes

Run `npm run typecheck`, `npm test` and `npm run build`. The tests need a real
PostgreSQL database (`access_register_test`); they truncate every table, so
never point them at a database holding real data.

For anything touching the deploy path, exercise the real start command with a
bare `DATABASE_URL` rather than assuming — `scripts/bootstrap.mjs` runs before
the server and has caught several deploy failures that unit tests could not.
