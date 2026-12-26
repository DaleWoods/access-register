# Working on the register

## Which document to update

Four places hold documentation, and they do different jobs:

| File | Job | When you touch it |
|---|---|---|
| [`docs/requirements.md`](./docs/requirements.md) | The original brief, **frozen** | **Never.** It is the record of what was asked for. Editing it to match the build destroys the only thing the build can be checked against |
| [`README.md`](./README.md) | The spec of record — traceability, decisions, ops | When you build something the brief asked for (update its row), build something it didn't (add it to *Built beyond the brief*), or close a gap (move it out of *What is pending*) |
| `CONTRIBUTING.md` / [`CLAUDE.md`](./CLAUDE.md) | How to work here, and the invariants | When you add an invariant others could break without noticing |
| `src/content/user-guide.ts` | End-user docs, served at `/guide` | Any user-facing change — see below |

The README's [requirements traceability](./README.md#requirements-traceability)
table is the one most likely to rot, because nothing enforces it. If you finish
something listed as ⬜ or 🟡, change it in the same pull request — a status table
that lies is worse than not having one.

## The user guide is part of the app, not an afterthought

There is a **User guide** tab in the app, served from
[`src/content/user-guide.ts`](./src/content/user-guide.ts). It is the only
documentation most users will ever read.

**A user-facing change is not finished until the guide is updated with it.**
That includes:

- a new screen or navigation entry
- a new or renamed flag, role, field or status
- a change to how a workflow behaves — import, leaver, review, matching
- a new setting, or a changed default
- anything a user could be surprised by

When you touch the guide, bump `GUIDE_UPDATED` to today's date. The page shows
it, so a reader can tell whether the guide predates the behaviour they are
looking at.

### What is enforced automatically

`npm test` fails if the guide falls behind the app in ways a machine can see:

| Check | Fails when |
|---|---|
| Navigation coverage | A nav entry has no section listing it in `covers`. The failure names the missing route. |
| Flag descriptions | A flag exists with no description — it would render in the guide with a blank meaning. |
| Role coverage | A role in `ROLE_LABELS` is not mentioned in the roles section. |
| Load-bearing rules | The guide stops explaining "N/A – not exposed", dormant vs unverifiable, or that missing accounts are never removed automatically. |
| Structure | Duplicate anchor ids, or a section with no title, summary or body. |

### What is derived, so it cannot drift at all

Some of the guide is not written down twice. The page renders it from the same
constants the rest of the app uses:

- the **flag glossary** comes from `FLAG_LABELS` and `FLAG_DESCRIPTIONS` in
  [`src/lib/flags.ts`](./src/lib/flags.ts)
- the **role names** come from `ROLE_LABELS` in
  [`src/lib/auth/policy.ts`](./src/lib/auth/policy.ts)
- the **configured thresholds** shown in the flags section are read live from
  app settings

Add a flag with a description and it appears in the guide by itself. Prefer
extending these over adding prose that repeats them.

### What a machine cannot check

Tests catch structural drift, not staleness of meaning. If you change what a
screen *does* without adding a route or a flag, only you can catch that. Reread
the section covering the screen you changed before opening the pull request.

---

## Before pushing

```bash
npm run typecheck
npm test          # needs the test database, see README
npm run build
```

Tests run against a real PostgreSQL database because the append-only audit
trigger and the transactional import cannot be meaningfully tested against a
mock. They point at `access_register_test` and truncate every table between
tests, so they will never touch working data.

## Things to hold firm on

These are the parts of the design that the acceptance criteria depend on. Change
them only deliberately:

- **The audit trail is append-only**, enforced by a database trigger rather than
  application code. Never add an edit or delete path.
- **Accounts are never hard-deleted.** Removal is `accountStatus = REMOVED`.
- **Blank and "N/A – not exposed" stay distinct**, and only a captured last
  login can make an account dormant.
- **Nothing is removed or matched to a person without a human deciding.** The
  import may suggest; it must never apply a guess.
- **Imports are transactional and idempotent.** Re-importing an unchanged export
  writes no field changes and no audit events. A commit writes what was previewed
  or nothing: bump `IMPORT_READER` when you change how a file is read, so that
  older previews are refused.
- **An import asks when a file could mean two things.** The answer is saved with
  the vendor's mapping. Never pick a date order for somebody, never read an
  unknown or empty status as Active, and never read an empty last login as never
  used unless they have said that is what this vendor means.
- **A cell that says nothing never erases something**, and an account marked
  Removed never comes back as live without somebody saying so. Nor is an account
  linked back to a person somebody unlinked it from.
- **One address is one person.** No bulk button in an import gives an address to
  two people, or makes two new people for it.
- **A staff list asks, it does not decide.** Being missing from one is a flag and a
  question, never a leaver. People are recognised by address or employee number; a
  name only suggests. Nothing is kept about anybody who is not in the register,
  except somebody a list suggests might be a person who is, for two days at most.
- **Having left means marked as Left, or a leave date that has passed.** Use `hasLeft`
  or `peopleWhoLeft` from `lib/flags.ts`, so that every screen counts the same people,
  and call `flagNewLeavers` before going by leaver flags, because a date passes without
  anybody saving anything.
- **Flags give way.** `refreshFlagsForRecords` runs after a change, never inside its
  transaction, and never makes a page wait for an import that is being saved.
- **A page that is out of date cannot be saved.** Saving a form writes every box
  on it, so each edit form, and each answer in a review or a leaver case, sends
  back a fingerprint of what it was drawn from (`lib/edits.ts`). Its action refuses
  if that has changed, and the form is keyed by it so that it is drawn again.
- **A list and its export are one query**, and a paged list ends its sort with
  `id`. Otherwise a download is not what was on screen, and rows go missing
  between pages.
- **The server is small.** The live one has 512 MB and a tenth of a processor for
  everything. Write long lists with `inParts` from `lib/db.ts` and read them with
  `partsOf`, page anything that can grow, and measure under the same limits before
  raising one. A loop that only computes has to pause with `takeTurns`
  (`lib/take-turns.ts`): Render restarts a server that is too busy to answer its
  health check.
- **A password reset always clears the login lockout in the same write** —
  from the Admin screen, or via `BOOTSTRAP_ADMIN_FORCE_RESET`. Otherwise the
  new password is refused until the old lockout runs out on its own.
- **The email digest notifies once per condition, not once a day it holds.**
  Every alert kind checks `NotificationLog` before sending and deletes its row
  once the condition clears, so it can fire again if the same thing recurs.
- **Snapshots are measurements, not estimates.** A day the daily job missed has
  no `RegisterSnapshot` row. Never fill a gap by interpolating or by
  reconstructing it from the audit trail — plot the days that exist.
