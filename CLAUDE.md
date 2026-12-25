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
- Saving an edit form writes every box on it. Each one sends back `seen`, a
  fingerprint of what it was drawn from, and its action refuses if that has changed
  (`lib/edits.ts`). It is the form's `key` as well, because a button beside the form
  changes the record without a new page, and the boxes would keep what they said
  before. A new edit form needs all three, and a new box on one needs adding to its
  list of fields there. Answers in a review or a leaver case are the same. Without
  that, a page left open brings removed accounts back.
- An answer that removed an account puts it back when it is changed, but only once
  no other answer says that it is gone (`lib/removal.ts`).
- A paged list ends its sort with `id`, or rows that sort the same can appear twice
  or not at all. A list and its export share one query (`register-query.ts`,
  `list-queries.ts`), so that a download is what was on screen.
- A new server action needs a line in `tests/permissions.test.ts`, which sends every
  one of them as somebody who may not use it.
- The live server has 512 MB, and running out takes the whole site down. Write
  long lists with `inParts` from `lib/db.ts`, page anything that can grow (there
  is a `Pager` in `components/`), and measure before raising `MAX_ROWS`.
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
