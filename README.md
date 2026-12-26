# Third-Party Access Register

A centralised, auditable register of every user account across all WOSG third-party systems.
It answers, at any moment: **who has access to what, at what level, since when, when they last
used it, and whether they should still have it.**

The register is **manually owned**. Data arrives by per-vendor CSV or Excel export and manual
entry, not live sync. The app's job is to make that manual process fast, consistent and evidenced.

### Where things are written down

| Document | What it is for |
|---|---|
| **This README** | The spec of record: what was asked for, what got built, the decisions behind it, and how to run and deploy it. |
| [`docs/requirements.md`](./docs/requirements.md) | The **original brief, verbatim and frozen**. Never edited to match the build — it is what the build is checked against. |
| [`CONTRIBUTING.md`](./CONTRIBUTING.md) | How to work on it, and the invariants not to break. |
| [`CLAUDE.md`](./CLAUDE.md) | The same invariants, aimed at an AI agent working in this repo. |
| **User guide** (in the app, `/guide`) | End-user documentation, served from `src/content/user-guide.ts`. Kept in step with the app by tests. |

**Jump to:** [Running it](#running-it) · [Requirements traceability](#requirements-traceability) ·
[What is pending](#what-is-pending) · [Decisions](#the-decisions-that-matter) ·
[Architecture](#how-it-is-put-together) · [Deploying](#deploying-to-render)

---

## Running it

Requires Node 20+ and PostgreSQL 14+.

```bash
npm install
cp .env.example .env          # then set DATABASE_URL and AUTH_SECRET
npx prisma migrate deploy
npm run db:seed               # demo vendors, people and users
npm run dev                   # http://localhost:3000
```

Seeded sign-ins (password `Password123!` for all three):

| Email | Role |
|---|---|
| `admin@wosg.example` | Admin |
| `owner@wosg.example` | Vendor owner (owns Adyen and Jira) |
| `auditor@wosg.example` | Auditor — read-only |

Sample vendor exports to import, and a staff list to check them against, are in
[`sample-data/`](./sample-data).

### Tests

```bash
createdb access_register_test
DATABASE_URL="postgresql://…/access_register_test" npx prisma migrate deploy
npm test
```

Run the second line again whenever a migration has been added: `npm test` does not do it for you.

The suite runs against a real PostgreSQL database — the append-only trigger and the transactional
import cannot be meaningfully tested against a mock. It points at `access_register_test` by
default (override with `TEST_DATABASE_URL`) and truncates every table between tests, so it will
never touch your working data.

---

## Requirements traceability

Every clause of [the brief](./docs/requirements.md), what happened to it, and where to look.
✅ built · 🟡 partial · ⬜ not built — see [What is pending](#what-is-pending) for each gap.

### Functional requirements

| § | Requirement | Status | Where |
|---|---|---|---|
| 1 | Admin / Vendor owner / Auditor roles, RBAC throughout | ✅ | `lib/auth/policy.ts` (pure, unit-tested), enforced by `lib/auth/guards.ts` in every action and route. `tests/permissions.test.ts` sends every action for real as somebody who may not use it, and checks that nothing in the database changed |
| 1 | Vendor owner restricted to their own vendors, except read-only aggregates *(configurable)* | 🟡 | `vendorScope()` vs `aggregateScope()`; the toggle is the `vendorOwnerAggregateAccess` setting on Admin. Register, vendors, imports, reviews and the dashboard's worklist are restricted. **People, leaver cases and the audit trail are not**: a vendor owner can read accounts at every vendor there, and can mark any account in a leaver case Removed. See [What is pending](#what-is-pending) |
| 1 | SSO via Microsoft Entra (OIDC) | ⬜ | Local login is the fallback the brief permits for MVP. Session layer is already provider-agnostic |
| 2 | Data model — Vendor, VendorInstance, Person, AccessRecord, ImportBatch, ColumnMapping, ReviewCycle/Item, AuditEvent | ✅ | `prisma/schema.prisma` — every field in the brief is present, plus the additions noted below |
| 3.1 | Vendor & instance CRUD, capture method, exposed-field flags, owner | ✅ | `/vendors`, `actions/vendors.ts` |
| 3.2 | AccessRecord CRUD + manual single entry | ✅ | `/register`, `/register/new`, `actions/records.ts` |
| 3.2 | Filter and sort on **every** field; saved views | ✅ | `lib/register-query.ts`, shared verbatim with the exports so a download always matches the screen |
| 3.2 | "N/A – not exposed" as a state distinct from blank, visible and filterable | ✅ | `FieldState` column beside each optional date; see [the decision](#blank-and-na--not-exposed-are-different-things) |
| 3.3 | One Person per human; cross-vendor view of their whole footprint | ✅ | `/people/[id]` — queries by `personId` with no vendor filter |
| 3.3 | Manual merge and split of Persons | ✅ | `mergePeople()` in `actions/people.ts`, which tombstones rather than deletes, and refuses while the two records disagree about whether somebody has left, or have different HR references; an account is split off with Unlink on its own page, `linkRecordToPerson()` in `actions/records.ts` |
| 3.4 | Import: upload → saved mapping → staging → **diff preview** (new / changed / disappeared) → commit | ✅ | `lib/import/`, `/import`. Tested against awkward files in `tests/import-reading.test.ts`, `import-files.test.ts` and `import-safety.test.ts`, and against months of random ones in `import-outcome.test.ts` |
| 3.4 | Imports idempotent — re-importing the same file changes nothing | ✅ | Acceptance test AC1, and again with the rows in a different order |
| 3.5 | Match by email first, fuzzy name as fallback; never silently guess | ✅ | `lib/matching.ts`. Fuzzy hits are suggestions with a score that a human accepts. An account already linked to somebody is never moved by an import unless a person says so |
| 3.6 | HR reconciliation: import an active-employee list | ✅ | Later-phase in the brief, now built. `lib/staff/`, `/people/staff-list`. Takes any list with a work email or employee number, from HR or Microsoft 365. Tested in `tests/staff-list*.test.ts` |
| 3.6 | "Leavers with access" report: every active account whose holder has left or is not on the HR list | ✅ | The dashboard's headline figure and a register filter. Counts anybody marked Left or whose leave date has passed. One deviation: somebody who is only missing from the list is reported separately, as "Not on staff list" — see [the decision](#being-missing-from-a-staff-list-is-a-question-not-an-answer) |
| 3.7 | `dormant` after N months (configurable, default 12) | ✅ | `lib/flags.ts`; N is the `dormantMonths` setting |
| 3.7 | Vendors not exposing last login → `unverifiable`, never `dormant` | ✅ | Acceptance test AC4 |
| 3.7 | Upcoming account/password expiry within a configurable window | ✅ | `expiringSoon` / `expired` flags; window is `expiryWindowDays` |
| 3.8 | Leaver workflow: every account as a checklist, evidence + timestamp, one report | ✅ | `lib/leaver.ts`, `/leavers`; acceptance test AC7. A case cannot close while an account linked to them since it was opened is unanswered. Changing a Removed answer puts the account back, here and in a review, unless another answer still says it is gone: `lib/removal.ts` |
| 3.9 | Review cycles: open, assign per vendor owner, keep/downgrade/remove + notes, progress, exportable close | ✅ | `actions/reviews.ts`, `/reviews`. The record of a review is `/api/export/review`: every account, including those nobody reviewed, with what each answer was about kept as the reviewer saw it (`ReviewItem.asReviewed`). Tested in `tests/reviews.test.tsx` |
| 3.9 | Challenge prompts — dormant, no justification, permission above role, never reviewed | ✅ | `lib/review-challenges.ts`, all four plus unverifiable, leaver and not on the latest staff list |
| 3.10 | Append-only audit of every change; history per record and per person | ✅ | `lib/audit.ts`; immutability is [a database trigger](#the-audit-log-cannot-be-edited-even-from-psql), not a convention |
| 3.11 | Dashboard: per-vendor active/removed, dormant, unmatched, leavers, overdue review, upcoming expiries | ✅ | `/` — and now split into worklist vs assurance, with trends |
| 3.11 | Export any view to CSV/Excel | ✅ | `lib/export.ts`; every role including auditors. Each list and its export share one query, in `lib/register-query.ts` or `lib/list-queries.ts`, so a download holds what is on screen |
| 3.12 | Notifications — review due, expiry approaching, new dormant accounts | ✅ | Later-phase in the brief, now built. See [Email notifications](#email-notifications). One deviation: the brief says dormant accounts are detected *on import*; detection is on the daily run instead, so an alert can lag an import by up to a day. Flags themselves update immediately |

### Non-functional requirements (§4)

| Requirement | Status | Notes |
|---|---|---|
| RBAC enforced **server-side** | ✅ | Every action and route handler starts at a guard. The UI only hides what the server would refuse anyway |
| SSO via Entra/OIDC, least privilege | 🟡 | Least privilege yes; Entra not built |
| Encrypted at rest and in transit | 🟡 | A deployment concern, met by the database and TLS termination rather than by application code |
| **Defined retention policy** | ⬜ | Not implemented and not currently defined. The audit trail and removed accounts grow without bound by design. See [What is pending](#what-is-pending) |
| Hosted in line with WOSG data policy | 🟡 | The database is an external EU-region Postgres; confirming that satisfies policy is a decision for WOSG, not code |
| Append-only audit log; no hard deletes | ✅ | Enforced by a Postgres trigger and by `accountStatus = REMOVED` respectively |
| Imports transactional (all-or-nothing per batch) | ✅ | One transaction per commit |
| Backups | ⬜ | A deployment setting on the database provider; not yet configured |
| Import diff-preview and cross-vendor view are the two screens that must be excellent | ✅ | Both got the most design attention |

### Acceptance criteria (§7)

Each has a test named after it in [`tests/acceptance.test.ts`](./tests/acceptance.test.ts).

| # | Criterion | Status | Where it is enforced |
|---|---|---|---|
| 1 | Importing a vendor CSV twice produces **zero** changes the second time | ✅ | `lib/import/commit.ts` — unchanged rows touch only `lastSeenInSource`, which is bookkeeping and is deliberately not audited |
| 2 | A disappeared account is surfaced and **never** auto-removed | ✅ | `DisappearedCandidate.confirmRemove` defaults to `false` and is never pre-ticked |
| 3 | Opening any Person shows **100%** of their accounts | ✅ | `/people/[id]` queries by `personId` with no vendor filter, and includes removed accounts |
| 4 | A vendor that doesn't expose `last_login` is `unverifiable`, never `dormant` | ✅ | `lib/flags.ts` — `NOT_EXPOSED` short-circuits the dormancy branch entirely |
| 5 | Every field change is retrievable with who/when/source | ✅ | `lib/audit.ts` writes one `AuditEvent` per changed field |
| 6 | An auditor can view and export everything and change nothing | ✅ | `lib/auth/policy.ts` `canWrite()`, enforced server-side by `requireWriter()` |
| 7 | A leaver produces one report of every account with action and evidence | ✅ | `lib/leaver.ts` `buildLeaverReport()` |

### Built beyond the brief

Added because the work called for it, not because it was asked for:

| Addition | Why |
|---|---|
| **Login lockout + per-IP rate limiting** | §4 asks for security but does not say how. Two different attacks needed two different controls — see [the decision](#login-is-rate-limited-two-ways-because-the-two-attacks-are-different) |
| **Strict per-request CSP + security headers** | Same clause. `src/middleware.ts` |
| **Bulk register actions** | Confirming or removing twenty rows one at a time is the difference between a review getting done and not |
| **Daily snapshots + trend chart** | §3.11 asks for a dashboard; without stored history it could only ever show *now*, never whether things were improving |
| **Per-vendor data freshness** | A register is only as current as its last upload, and nothing surfaced a vendor nobody had exported in six months |
| **Excel uploads** | Most vendor screens export `.xlsx`, and converting by hand is where dates get silently rewritten |
| **Questions about what a file means** | A US export read day first, or "Deactivated" read as Active, is a wrong fact in an audit record. See [the decision](#what-a-file-leaves-unclear-is-asked-never-assumed) |
| **Refusing to save an out-of-date page** | Saving a form writes every box on it. A page left open while an import ran put the old details back, and could make a removed account live again. The same goes for the settings, starting a leaver case, and an answer in a review or a leaver case. `lib/edits.ts` |
| **Leave dates that act by themselves** | Somebody whose leave date has passed counts as having left from the next day, on every screen, instead of when somebody remembers to change their status |
| **A prompt when the staff list is old** | The leaver figure is only as good as the last list. After 35 days the dashboard asks for another, and it always says how many people the last one did not cover |
| **"Removed but still listed" flag** | An account everybody believes is gone, and is not, is the one thing a register must not stay quiet about |
| **In-app user guide** (`/guide`) | A standing request from the repo owner; kept in step with the app by `tests/user-guide.test.ts` |
| **Schema additions** | `VendorGrant` (a vendor can have more than one owner), `SavedView`, `LeaverCase`/`LeaverAction`/`EvidenceFile`, `DisappearedCandidate`, `StagedRow`, `AppSetting`, `LoginAttempt`, `NotificationLog`, `RegisterSnapshot`, `StaffListCheck`/`StaffListPerson`, and a `FieldState` column beside each optional date to make §3.2's N/A rule representable |

---

## What is pending

Everything not built, why, and what it would take. Nothing here is blocked by a decision
already made — each is simply not done yet.

| Item | Brief | Why not, and what it needs |
|---|---|---|
| **Microsoft Entra SSO** | §1, Phase 2 | Needs WOSG's own Azure tenant and an app registration, which only the customer can create. `createSession()` already takes a user and issues the cookie, so this is the OIDC code exchange and a callback route. Env scaffolding is in `.env.example` |
| **Vendor owner limits on people, leavers and the audit trail** | §1 | The other screens check which vendors somebody owns; these three do not. A vendor owner can read every account there, and can mark any account in a leaver case Removed. Needs the same check added. It matters as soon as a vendor owner signs in to a register holding real data |
| **Opening evidence files** | §3.8 | Files attached to a leaver case are stored and listed by name, but there is no way to open one. Needs a download route, and somewhere permanent to keep the files — see [Before you put real data in](#before-you-put-real-data-in) |
| **Defined retention policy** | §4 | Not defined, so not implemented. The audit trail and removed accounts grow without bound, which is currently the *safe* direction for an audit tool. Needs a policy decision from WOSG first, then a documented, audited expiry job |
| **Backup schedule** | §4 | A setting on the database provider rather than code. Not yet configured |
| **Vendor API pulls** | §3, Phase 3 | Explicitly a spot-check against the manual truth, not a live feed |
| **Alerting on repeated login lockouts** | — | The daily digest covers register conditions, not security events. Small to add now the email path exists |
| **Advanced dashboards** | Phase 3 | The trend chart and assurance split are a first cut; per-vendor trends and longer-range reporting would follow |

Phase status against §6: **MVP complete.** **Phase 2** is review cycles ✅, notifications ✅ and HR
reconciliation ✅, with Entra SSO ⬜ outstanding. **Phase 3** not started.

---

## Deploying to Render

The app runs on Render's free tier; the database is a free Postgres from Neon
or Supabase. One value to set by hand, once.

### 1. Create a free Postgres

At [neon.tech](https://neon.tech): sign up, create a project, pick an **EU
region** (the register holds UK staff names and email addresses). Copy the
connection string it shows you.

### 2. Point the app at it

In Render → the **access-register** service → **Environment** → add
`DATABASE_URL` and paste the string **exactly as given**. Then **Manual Deploy →
Deploy latest commit**.

Nothing to append. The app adds its own schema, connection limit and, when the
string is a pooled one, the pooler flag Prisma needs.

### 3. Sign in

`BOOTSTRAP_ADMIN_PASSWORD` must be **12 characters or more**, or the deploy
fails rather than coming up with no way in. Let Render generate it.

Open the service's **Environment** tab and copy:

- `BOOTSTRAP_ADMIN_PASSWORD` — for the admin account, whose address is
  `BOOTSTRAP_ADMIN_EMAIL`.
- `SEED_PASSWORD` — for the three demo accounts, if the demo data is on.

Render generates both and shows them nowhere else, so nothing sensitive is
committed here. Sign in at `https://<your-service>.onrender.com/login`.

### If you cannot sign in

The bootstrap creates the account named by `BOOTSTRAP_ADMIN_EMAIL` when it does
not exist, and otherwise **leaves it completely alone** — so a redeploy never
undoes a password changed inside the app. The consequence is that changing
`BOOTSTRAP_ADMIN_PASSWORD` after the account exists has no effect. The deploy log
says which happened:

```
[bootstrap] admin account created: someone@example.com
[bootstrap] admin account already present, password left alone: someone@example.com
```

Two ways back in, neither needing database access:

1. **From inside the app.** Sign in as any other admin and reset the password on
   the **Admin** page. With demo data loaded, `admin@wosg.example` and the
   `SEED_PASSWORD` value is a full admin.
2. **From the platform.** Set `BOOTSTRAP_ADMIN_FORCE_RESET` to `true`, set
   `BOOTSTRAP_ADMIN_PASSWORD` to what you want, deploy, sign in, then set it back
   to `false`. The log confirms with
   `admin password RESET from BOOTSTRAP_ADMIN_PASSWORD`.

### What happens on each deploy

`npm run start:render` runs [`scripts/bootstrap.mjs`](./scripts/bootstrap.mjs)
before the server accepts traffic. It composes the connection string, applies
pending migrations, ensures the named admin exists and is active, and loads the
demo data **only while the register is completely empty**.

It checks for that *named* account rather than "any admin at all", because once
demo data has created one, the person the deployment is actually for would never
get an account.

All of it is idempotent. Missing or unusable configuration fails the deploy with
a plain block naming the fix, rather than a stack trace or a green deploy nobody
can sign in to.

`/api/health` is the health check. It runs a query, because a web process that
cannot reach Postgres is not healthy in any useful sense.

### Why the database is not on Render

Render permits **one free-tier Postgres per account**, and on this account that
slot is taken. Three ways round it were tried:

| Attempt | Result |
|---|---|
| Declare a second database with `plan: free` | `cannot have more than one active free tier database` — failed the whole sync |
| `fromDatabase` pointing at the existing database | Does not resolve across Blueprints — `DATABASE_URL` stayed empty |
| Paste that database's Internal URL by hand | `P1001: Can't reach database server` — it is in a different region from the service, and internal hostnames only resolve within one region |

A service's region **cannot be changed after creation**, so the third is not
fixable by editing `render.yaml`. An external database sidesteps all of it: the
host is public, so region is a latency choice rather than a hard constraint.

To move the database onto Render later, add a `databases:` block on a paid plan
and point `DATABASE_URL` at it with `fromDatabase`. Nothing else changes.

### Connection string handling

[`src/lib/database-url.mjs`](./src/lib/database-url.mjs) composes the effective
URL, because a platform hands over a bare string with no room for parameters:

- **schema** — defaults to `access_register`, so every table this app owns,
  including Prisma's migration history, sits in its own namespace. Correct
  whether the database is dedicated or shared, and a shared one is cleaned up by
  dropping that single schema.
- **connection_limit** — defaults to 5, so the app cannot exhaust a small
  instance's connections.
- **pgbouncer** — added when the host carries a `-pooler` suffix, so Prisma stops
  caching prepared statements a transaction-mode pooler will not honour.

Migrations are separately routed to the **direct** endpoint, because Prisma
Migrate needs session state for advisory locks and DDL and cannot run through a
pooler. The running app keeps using whichever endpoint it was given.

Both parameters are applied only when the URL does not already specify them, so
a fully-qualified `DATABASE_URL` always wins. Composition is string-based rather
than by re-serialising a parsed URL, which would alter percent-encoding in the
password and break authentication.

### Before you put real data in

- **Start with an empty register.** The demo vendors cannot be deleted from the
  app, because nothing in it deletes accounts. Instead, in `render.yaml` set
  `SEED_DEMO_DATA` to `"false"`, add `DATABASE_SCHEMA` with a new name such as
  `register_live`, and push. That deploy builds an empty register in the new
  schema, with its own audit trail, and leaves the demo one where it was. Sign in
  with the `BOOTSTRAP_ADMIN_PASSWORD` value: users, passwords, vendors and
  settings do not carry over.
- **Leaver evidence uploads are lost on every deploy on the free web plan** —
  Render's free instances have ephemeral storage. Uncomment the `disk:` block in
  `render.yaml`, move to a paid instance type, and set `EVIDENCE_STORAGE_DIR`
  to `/var/data/evidence`.
- Free web services sleep when idle, so the first request after a quiet spell
  takes around 50 seconds. Neon's free tier also suspends when idle and takes a
  second or two to wake.
- Confirm the database's region is consistent with WOSG's data policy, and set a
  backup schedule.
- **Decide a retention policy.** §4 of the brief asks for one and there isn't
  one. The register holds staff names and email addresses, and the audit trail
  and removed accounts currently grow without bound — the safe direction for an
  audit tool, but a decision somebody has to actually take before real personal
  data goes in. See [What is pending](#what-is-pending).
- **Load a staff list as soon as the vendors are in**, and then once a month. Until the first one,
  the register only knows that somebody has left if a person has said so.
- Run the daily job once (Admin → **Run daily job now**) so trend history starts
  accumulating. It cannot be backfilled, so every day it is not running is a day
  missing from the chart permanently.
- There is still no automated alert on repeated lockouts. An admin currently
  finds out by looking at the Admin screen's Sign-in column, not by being told.

---

## Email notifications

A daily digest emails each vendor owner about newly dormant accounts, leavers
who still have access, accounts expiring soon, and review cycles that are due
soon or overdue. Every condition is emailed once, the day it becomes true, not
every day it stays true — see `src/lib/notifications/digest.ts`.

This needs three things, all optional — without them the app runs exactly as
before and the Admin screen just shows the digest as not configured:

### 1. An email provider (Resend)

Sign up at [resend.com](https://resend.com) (free tier: 3,000 emails/month) and
create an API key. For real use, verify your own sending domain there too —
without a verified domain Resend's sandbox only delivers to the address you
signed up with.

Set on the Render service:

- `RESEND_API_KEY` — the API key
- `NOTIFICATIONS_FROM_EMAIL` — the address digests are sent from, e.g.
  `"Access Register <register@wosg.example>"`

### 2. Something to trigger it daily

The app is just a web service with no scheduler of its own, so
`.github/workflows/daily-digest.yml` calls `POST /api/cron/notifications` once
a day via a GitHub Actions schedule. It needs two **repository secrets**
(Settings → Secrets and variables → Actions on this repo):

- `APP_URL` — the deployed app's URL, e.g. `https://access-register.onrender.com`
- `CRON_SECRET` — any random string; the route only runs when the request's
  `Authorization: Bearer <value>` matches. `render.yaml` generates one on the
  service automatically — copy that value in from the Render dashboard's
  Environment tab.

### 3. Checking it actually works

Admin → **Daily job** has a **Run daily job now** button that does the identical
thing on demand — no need to wait for the schedule, or set up the GitHub Actions
secrets first. It records the snapshot whether or not email is configured, since
trend history cannot be caught up later.

---

## The decisions that matter

### The audit log cannot be edited, even from psql

`AuditEvent` immutability is not an application convention. The migration
`audit_event_append_only` installs a PostgreSQL trigger that raises on `UPDATE` and `DELETE`
against the table, for every connection:

```
ERROR:  AuditEvent is append-only: UPDATE is not permitted on this table
```

Application code therefore never needs to offer an edit path, and a mistake in application code
cannot quietly cost you the trail.

### Blank and "N/A – not exposed" are different things

A blank last-login means *nobody has captured it yet* — outstanding work. "N/A – not exposed"
means *this vendor will never give us this* — the work is impossible, not undone. Conflating them
is how a register quietly rots.

Each optional date field carries a companion `FieldState` column (`CAPTURED` / `BLANK` /
`NOT_EXPOSED`). The distinction is visible in the UI, filterable in the register, and carried
through to exports as literal text. It is also load-bearing for the dormancy rule: an account can
only be called dormant if we can actually see its last login.

### Nothing is guessed about who an account belongs to

On import, an exact match on primary or alternate email links the account to a person
automatically, provided nobody is linked to it yet. A fuzzy name match is only ever a
**suggestion**, shown with its similarity score, that a human accepts. Anything else stays
`unmatched` and is surfaced for follow-up. There is a bulk "create people for N unmatched" action
for the first import into an empty register, but it is never the default, and it leaves out
anybody who might already be there.

An account that already belongs to somebody stays with them. If the file gives an address that
belongs to someone else, the preview says so and offers the move; it does not make it.

One address is only ever one person, so what is known about any account with it counts for all of
them (`lib/import/whose.ts`). If another account with the same address is somebody's, at any vendor,
they are suggested, with that as the reason. If such accounts point to two people, nobody is. If
the names on them could not be one person's, each row says so and is left for somebody to look at by
itself. No bulk button gives one address to two people, or makes two new people for it.

### Imports are staged, previewed, then committed atomically

Uploading writes nothing to the register. Rows are normalised into `StagedRow` and diffed against
the live data into three buckets — **new**, **changed** (with exact field-level before/after) and
**disappeared**. Only a commit applies anything, and the commit runs inside one transaction: it
either all lands or none of it does.

An unmapped source column is not read as "cleared to blank". This is what makes a re-import of an
unchanged export a genuine no-op rather than a wave of spurious edits. Neither is an empty or
unreadable last login: the recorded one stays, so one bad export cannot make a whole vendor look
dormant.

What was previewed is what happens. The commit compares every row with the register again, and if
anything has moved since the preview it writes nothing and asks for the file to be loaded again.

### What a file leaves unclear is asked, never assumed

Vendor files are ambiguous in ways that produce wrong facts rather than errors. `05/08/2026` is a
different day in a US export. "Deactivated", "Lapsed" and "Revoked" all mean something, and an
importer that treats words it does not know as Active turns closed accounts into live ones. An
empty last login can mean "never" or "we do not say", and only the first makes an account dormant.

So the import uses whatever the file can prove by itself — one `28/07/2026` settles the order for
its whole column — and asks about the rest. The answers are kept per source column in
`ColumnMapping.options`, so a question is asked once per vendor. Nothing can be staged until every
date order and status word is settled, and the server checks that as well as the screen. An empty
last login is recorded as not captured unless somebody says this vendor means never, and an empty
expiry unless they say it means no expiry. No status word is ever suggested as Removed.

### An account marked Removed never quietly comes back

If a vendor's file still lists an account the register has as Removed, somebody has to answer
before the import can be committed. Either it is put back as live, or it stays Removed and is
flagged `removed_still_listed` until an import no longer lists it. The preview shows who marked it
Removed and when, and says so in red if it has been signed in to since.

### Being missing from a staff list is a question, not an answer

The brief asks for one report of accounts whose holder has left or is not on the HR list. The two are
kept apart here. Somebody the list says has left is marked as Left once a person applies it, and joins
the leavers with access. Somebody it does not mention is flagged `not_on_staff_list` instead, because
a list leaves people out for reasons that have nothing to do with leaving: they are a contractor, they
are on another payroll, or HR has them under a different address. Calling them all leavers would bury
the real ones. Both are on the dashboard, and the second needs an answer: they have left, they are not
staff, or they still work here, with a reason.

People are recognised by work address or employee number, never by name. A name can only suggest
somebody (`lib/staff/match.ts`), and one row on the list is only ever one person. Applying a list works
as an import does: what was on the screen is what happens, all of it or none of it.

The list itself is not kept, and neither is anything about people who are not in the register. The one
exception is somebody on the list who might be a person who is. Their name, address and employee number
are kept so that the page can ask "is this them?", and go when the list is applied, replaced or
discarded. If none of that happens, the daily job deletes them on its first run after a full day, unless
somebody has said yes. So they are kept for two days at most, but only while that job is running.

### Accounts are never hard-deleted

Removal is `accountStatus = REMOVED`. History is retained. Person merges tombstone the losing
record and point it at the survivor, so old links and audit rows still resolve.

### Login is rate-limited two ways, because the two attacks are different

Five wrong passwords locks an account for fifteen minutes — including against the *correct*
password, because a stolen-but-since-changed password must not walk straight past a lockout
that is already running. That stops someone brute-forcing one known email (typically an
admin's). Separately, sign-ins are rate-limited per client IP regardless of which account is
being tried, which is what stops someone spraying guesses across many emails from one machine —
per-account lockout alone would never trip if no single account gets more than a couple of
guesses. See `src/lib/auth/rate-limit.ts`.

An admin can see a lock (and how many failed attempts led to it) on the Admin screen, and clear
it with Unlock without touching the password. Resetting the password clears a lock at the same
time — a reset that left the old lockout standing would refuse the new password too. The same
rule applies to the platform-level recovery path in `scripts/bootstrap.mjs`
(`BOOTSTRAP_ADMIN_FORCE_RESET`): it clears the lock as part of resetting the password, since it
exists specifically to get the sole admin back in when there is nobody else to press Unlock.

### Every response carries a strict, per-request Content-Security-Policy

`src/middleware.ts` generates a fresh nonce on every request and forwards it to Next's own
inline bootstrap scripts, so `script-src` needs no `'unsafe-inline'` — anything an attacker
injects without the nonce is refused outright. `style-src` keeps `'unsafe-inline'` for two
`style={{ width }}` progress bars, which is a far smaller risk than a script and not worth
plumbing a nonce through client components for. The remaining security headers
(`X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Permissions-Policy`,
`Strict-Transport-Security`) don't vary per request, so they live as static config in
`next.config.ts` instead.

### Trends are measured daily, because derived state has no past

Flags are recomputed from scratch every time and never versioned, so "how many accounts were
dormant last month" is a question the register genuinely cannot answer from its own tables. The
daily job writes a `RegisterSnapshot` row of the headline counts, and the dashboard charts those.

The consequence is deliberate and stated on the chart itself: **history starts at the first run
and cannot be backfilled.** A day the job did not run has no row, and inventing one — by
interpolating, or by reconstructing it from the audit trail — would be fabricating a measurement
nobody took. The chart plots the days that exist and says so when there are fewer than two.

Snapshots are estate-wide, so the chart is only rendered for viewers whose aggregate scope is
unrestricted; a vendor owner limited to their own vendors gets the rest of the dashboard without
a trend covering vendors they cannot see.

### The email digest notifies once per condition, never once a day

Recalculating flags is idempotent by design — safe to run constantly — but a naive "email
everyone with an active flag" job would resend the same alert every single day for as long as the
condition holds, which trains vendor owners to ignore it. `NotificationLog` records `(entity,
condition)` pairs already alerted on; the digest only emails a pair with no row yet, and deletes
the row once the underlying flag or review state clears, so the same condition can fire again if
it recurs later. See `src/lib/notifications/digest.ts`.

---

## How it is put together

```
prisma/schema.prisma          the relational model
prisma/migrations/            includes the append-only trigger
src/lib/
  audit.ts                    the audit backbone — every mutation writes through here
  flags.ts                    dormant / unverifiable / expiry / review rule engine
  matching.ts                 email and fuzzy-name identity matching
  leaver.ts                   leaver cases and the leaver report
  canonical-fields.ts         the field vocabulary imports map onto
  register-query.ts           filter/sort for the register, shared with exports
  list-queries.ts             the same for people, reviews and the audit trail
  section-pages.ts            page numbers for a screen with several lists on it
  edits.ts                    refuses to save a page that is out of date
  removal.ts                  keeps an account in step with a review or leaver answer
  take-turns.ts               lets other requests in while something long is worked out
  export.ts                   CSV and Excel, written as they are sent
  auth/policy.ts              pure RBAC decisions (unit-tested)
  auth/guards.ts              server-side enforcement
  notifications/digest.ts     the daily email digest, and its notify-once logic
  notifications/email.ts      Resend API wrapper
  snapshots.ts                daily history of the headline counts, for trends
  freshness.ts                how stale a vendor's upload is, vs its review cycle
  staff/
    columns.ts, status.ts     suggests what a staff list's columns are, and what has to be asked
    read.ts                   one row: who it is about, and whether they work here
    match.ts                  who in the register each row is, or might be
    settle.ts                 what that means for each person, once questions are answered
    check.ts                  loading, answering, applying and discarding a list
    choices.ts                the answers kept for next month's list
    preview.ts                what a list will do, and what it did, in words
    standing.ts               where somebody stands with the latest list
  import/
    upload.ts, upload-size.ts the file or paste somebody sent, and how big it may be
    read-file.ts              CSV, Excel and text files, whatever their encoding
    workbook-size.ts          refuses a workbook that would use up the server's memory
    parse.ts                  finds the headings and the rows in them
    columns.ts                suggests a mapping, and works out what has to be asked
    dates.ts, status.ts       what one date or one status word means
    normalise.ts              several rows for one account into one, against the register
    choices.ts                the answers saved with a vendor's mapping
    accounts.ts               which account in the register a row is about
    whose.ts                  who it belongs to, or might
    stage.ts                  staging and the diff
    preview.ts                how the preview is divided up
    still-listed.ts           accounts marked Removed that a vendor still lists
    outcome.ts                what a commit will do, and what it did, in words
    commit.ts                 the transactional commit
src/app/                      Next.js App Router pages and server actions
```

Stack: Next.js 15 (App Router, server components and server actions), TypeScript, Prisma,
PostgreSQL, Tailwind. RBAC is enforced server-side in every action and route handler — the UI only
hides what the server would refuse anyway.

---

## Known limitations

Distinct from [What is pending](#what-is-pending): these are properties of what *is* built.

- Evidence files are written to the local filesystem under `EVIDENCE_STORAGE_DIR`. For a real
  deployment point this at durable, encrypted, backed-up storage.
- Encryption at rest is a deployment concern, met by the database and disk configuration rather
  than by application code. Transport security likewise expects TLS termination in front of the app.
- `npm audit` reports advisories in build-time transitive dependencies (postcss, esbuild, sharp)
  pulled in by Next.js and Vitest. None are in the runtime path; they clear as those upstream
  packages update.
- Fuzzy name matching loads all people into memory to score a batch. That is fine for a register
  of this size and would need an index-backed approach at hundreds of thousands of people.
- An import maps one column to Account status. A vendor that keeps "frozen" or "locked" in a second
  column can have an account recorded as Active that nobody can sign in to. The mapping screen points
  out a second column that looks like a status.
- An import takes up to 5,000 rows, a staff list up to 20,000, and either up to 10 MB. Those are
  measured limits, for a register of 20,000 accounts on the hosting plan's 512 MB and tenth of a
  processor. A 10 MB import that changed 5,000 accounts used 430 MB, and a 10 MB staff list 370 MB.
  No step of either took as long as two minutes. Without the limit, an import of 20,000 rows stopped
  the server. Moving to a bigger plan is the time to raise `MAX_ROWS` in `import/parse.ts` and
  `MAX_STAFF_ROWS` in `staff/read.ts`.
- An Excel file can have about 200,000 filled cells. A bigger one is refused, with a request to save
  it as CSV, because opening it takes many times the memory (`import/workbook-size.ts`).
- One long step makes everything else slow while it runs, because there is only the one small
  server. It still answers Render's health check, within 10 seconds at worst in the same
  measurements. Without the pauses (`lib/take-turns.ts`) it could go 58 seconds without, and Render
  restarts a server after 60.
- Once a staff list has been applied, the app cannot be taken back to a version from before staff
  lists: that version's audit trail fails on entries it does not know. Until then it can.
- A date with a two-digit year is read with the year last, so 26-12-24 is 26 December 2024. A vendor
  that writes the year first has to give all four digits.
- Old `.xls` workbooks are refused rather than read. Save them as `.xlsx` or CSV first.
- Trend snapshots are estate-wide. There is no per-vendor trend, and adding one means a row per
  vendor per day for a breakdown nobody has yet asked to slice.
- Bulk register actions apply to the rows ticked on the page you are looking at, not to
  "everything matching the current filter" — which is the safer default, but means filtering
  down first on a large result set.
- On the free hosting tier the app sleeps when idle, so the first request after a quiet spell
  takes around 50 seconds. Fine for occasional use; visibly broken-looking to a first-time
  auditor. `~$7/month` removes it.
