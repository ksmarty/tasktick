<div align="center">

# TaskTick

**A self-hosted task manager, calendar and habit tracker with real two-way CalDAV sync.**
Installable as an iOS PWA. One container. Your data, your server.

[Quick start](#quick-start) · [Features](#features) · [Calendar sync](#calendar-sync) · [Configuration](#configuration) · [Deployment](#deployment) · [Development](#development)

</div>

---

## Why this exists

TickTick is good, and it is also somebody else's server. TaskTick is the same
shape of app — tasks, lists, tags, a real calendar, habits, a focus timer — with
two things that matter:

1. **Calendar sync that actually goes both ways.** Not an `.ics` export. A proper
   CalDAV client with ETag optimistic locking, RFC 6578 delta sync, soft-delete
   tombstones, and a deterministic, audited conflict policy.
2. **One container.** `docker compose up -d` and you are done. SQLite by default,
   Postgres if you want it, no external services, no message queue, no Redis.

And a third thing that is harder to quantify: the UI is built to feel like a
native iOS app when it is added to the Home Screen. Dynamic Island safe areas,
rubber-band scrolling, spring animations, the real system colour palette in both
appearances, sheets with grabbers, swipe actions, haptic-feeling press states.

---

## Quick start

```bash
git clone https://github.com/ksmarty/tasktick.git
cd tasktick
docker compose up -d
```

That is the entire setup. There is no `.env` to create, no secret to generate
ahead of time, and no database to provision — the container generates its own
signing secret on first boot and stores it in the data volume.

Open `http://localhost:3000`. **The first account you register becomes the
administrator** — there is no CLI step and no default password.

> **Reaching it from another machine?** Just browse to it. A private network
> address is accepted automatically, so `http://192.168.1.50:3000`,
> `http://nas:3000` and a Tailscale name all work without configuration. Setting
> `APP_URL` is still worth doing so subscription links point somewhere your phone
> can reach — see [Configuration](#configuration).

> **iOS install:** open the instance in Safari, tap Share → *Add to Home Screen*.
> This is not cosmetic — iOS only grants Web Push, standalone display and the
> full safe-area behaviour to installed PWAs.

Then head to **Settings → Calendars** to connect iCloud, Google, Fastmail or
Nextcloud. See [Calendar sync](#calendar-sync).

---

## Features

### Tasks

- Lists (projects) with colours and emoji, plus a permanent Inbox
- Nested subtasks with progress on the task row and a toggle in the popup or
  editor; add, rename, check off, undo and remove them inline, with the parent
  kept open when the last subtask is checked
- Priorities, tags, time estimates, spent-time tracking, pinning
- **Natural-language quick add** — `Submit report tomorrow at 5pm #work !high @Office ~2h every week`
  becomes a task with a due date, time, tag, list, priority, estimate and repeat rule
- Recurrence with two modes: `due` (fixed cadence — "every Monday" stays Monday)
  and `completion` (cadence restarts when you tick it off)
- **Advanced repeat mode** that takes a five-field cron expression
  (`0 9 * * 1-5`) for the schedules the presets cannot say. The expression is read
  as you type and again on the server: the day part becomes the repeat rule, the
  time part the due time, and a reminder is set at it. `@daily`, `@weekly` and
  friends work too; a range, list or step is accepted and `*/0` is refused with a
  sentence naming the field
- Per-task reminders at any offset before the due time
- Multi-select bulk actions, drag-to-reorder, swipe-to-complete/delete
- Search covers calendar events as well as tasks, with no time window — an event
  from three years ago is still findable, and a hit opens the same detail sheet a
  calendar tap does

### Calendar

- Month, week, day and agenda views with a mini-month
- **Tasks and events on the same grid**, visually distinguishable
- Drag-to-reschedule with 15-minute snapping, on touch and mouse
- Multi-day all-day events render as one continuous bar
- **An all-day event's end is exclusive**, as RFC 5545 defines it: one day runs
  from its start to the next day. A caller that sends the same day twice (the
  Home Assistant service and the assist intent both used to) gets one day, and
  rows written before this was enforced are read back as one day
- Recurring series edited once, expanded per view
- Read-only `webcal://` subscription feed for any calendar client

### Habits

- Boolean, counted (`8 glasses`) and duration (`30 minutes`) goals
- Daily, weekly, monthly or specific-weekday schedules
- **Streaks that skip non-scheduled days** — a Mon/Wed/Fri habit keeps its streak
  over the weekend, and the current period never breaks it until it is genuinely over
- 12-month GitHub-style heatmap, longest streak, completion rate
- **Changes made elsewhere show up on their own** — an automation or a second
  device writing through the API is reflected within a few seconds, without a
  reload

### Focus and insight

- Pomodoro timer wired to your real task list; completed sessions roll into
  each task's spent time
- Eisenhower priority matrix, derived from due date and priority
- Productivity stats: completions per day, focus minutes, current streak

### Settings

- Grouped navigation (Personal, Scheduling, Advanced) with a **search field** over
  the sections themselves: type "push", "timezone" or "backup" and the navigation
  becomes a short list of the settings that answer to that word, each captioned
  with the group it lives in
- Tags are managed from Settings as well as from a task, so they can be created,
  renamed, recoloured and deleted on a phone without opening a task first

### Platform

- **PWA** with a hand-written service worker: instant app-shell paint, offline
  fallback, update-on-reload prompt
- **Web Push** reminders (iOS 16.4+ once installed)
- Full dark mode using Apple's separately-tuned dark palette, not an inversion
- Configurable accent colour, week start and 12/24-hour clock; the timezone follows the device automatically
- Global search, keyboard shortcuts, CSV-free JSON export and ICS export
- **File attachments** on tasks and events (25 MB each, stored on the data
  volume) with an in-place preview for images, PDFs and text. A PDF is rendered
  by [pdf.js](https://mozilla.github.io/pdf.js/) onto a canvas, page after page,
  and the sheet scrolls through them the way a document is read — with pinch to
  zoom anchored under your fingers, a page that can be dragged in every
  direction once zoomed, zoom buttons and a page readout, on every browser. A phone's built-in
  viewer shows one page and nothing else
- **Maps links** — paste a Google Maps link and the detail sheet shows the place
  name and the map itself, no tap needed. Short `maps.app.goo.gl` links are
  resolved server-side behind the same SSRF guard as calendar subscriptions, and
  the answer is cached on the device so reopening an item paints instantly; no
  Maps API key is needed
- Multi-user with per-user data isolation, invite-gated registration, and
  **optional OIDC single sign-on** for any standards-compliant provider
- Admin panel: invites, user management, last-admin protection

---

## Calendar sync

TaskTick speaks **CalDAV**, which means one integration covers iCloud, Google,
Fastmail, Nextcloud, Radicale, Baikal, Synology and anything else RFC-compliant.

| Provider | Server URL | Auth |
|---|---|---|
| iCloud | `https://caldav.icloud.com` | **App-specific password** (see below) |
| Google | `https://apidata.googleusercontent.com/caldav/v2` | App password |
| Fastmail | `https://caldav.fastmail.com` | App password |
| Nextcloud | `https://cloud.example.com/remote.php/dav` | Login password |
| Radicale | `https://radicale.example.com` | Login password |
| Baikal | `https://baikal.example.com/dav.php` | Login password |

> **iCloud requires an app-specific password.** Your Apple ID password will be
> rejected and, worse, may lock the account. Generate one at
> [appleid.apple.com](https://appleid.apple.com) → Sign-In and Security →
> App-Specific Passwords. Two-factor authentication must already be enabled.

### How the sync actually works

Most "sync" features are a copy in one direction with a hope. This one is a
replica protocol:

**Pulling.** Each collection keeps its RFC 6578 `sync-token`, so a routine sync
is a single `REPORT` that returns only what changed — not a full enumeration.
Servers that do not advertise `sync-collection` fall back to a `PROPFIND` +
`calendar-query` diff by ETag. A truncated result set is detected and re-run as
a full enumeration rather than silently losing items.

**Pushing.** Locally edited rows are flagged `dirty`; deletes become
`pending_delete` tombstones. The engine issues `PUT` with `If-Match: <etag>`, so
a write that raced another client fails with `412` instead of clobbering it.
Tombstones are purged after the delete has propagated.

**Conflicts** are only declared when both sides genuinely moved: the row is dirty
*and* the remote ETag differs from the one we last stored. Resolution is
deterministic and auditable:

- The newer side (local `updatedAt` against the remote `LAST-MODIFIED`) wins.
- Within 2 seconds it is treated as a concurrent edit and merged field-wise:
  the local value wins for fields the local side actually touched, the remote
  value fills in what the local side left empty.
- **Every resolution is recorded** in `sync_conflicts` with both snapshots, so
  you can always see exactly what the merge heuristic did on your behalf.

**Safety properties**

- One run per account at a time, enforced by a lock — two runs racing would
  duplicate objects.
- Failures are isolated per calendar: one broken collection cannot abort the run.
- Repeated auth failures back off exponentially (capped at 12 hours) rather than
  hammering the provider. iCloud in particular will lock you out.
- Discovery **never** deletes a local calendar the server stopped advertising.
- Passwords are encrypted at rest with AES-256-GCM, keyed by `BETTER_AUTH_SECRET`
  via HKDF, and are never returned by any API route or written to a log.
- An event delete that finds the row already gone answers as deleted rather than
  "does not exist": a pull can tombstone a row between the moment a list was
  drawn and the moment the tap arrived.

### Subscribing from another client

Settings → Subscriptions issues a revocable token URL:

```
https://your-host/api/ical/<token>          # subscribe in any calendar app
webcal://your-host/api/ical/<token>         # tap to add to Apple Calendar
```

Read-only by design, which is the correct model for a subscription.

---

## Configuration

Everything is environment-driven. See [`.env.example`](.env.example) for the
annotated list.

### Required

Nothing. `BETTER_AUTH_SECRET` is generated by the container on first boot and
persisted to the data volume, so it survives restarts and upgrades.

Set it yourself only when migrating an existing deployment, or when running from
source in production. It signs session cookies **and** derives the AES key that
encrypts stored CalDAV passwords, so it must stay stable: losing it signs
everyone out and makes saved calendar credentials unreadable. Back up `/data`
and you have backed up the secret.

```bash
# only if you need to set it explicitly
openssl rand -base64 32
```

The server warns loudly at boot if the secret is one of the placeholder values
published in this repository, or is shorter than 32 characters.

### Common

| Variable | Default | Notes |
|---|---|---|
| `APP_URL` | `http://localhost:3000` | Public origin. Used for OIDC redirect URIs and the `webcal://` links shown in Settings. Optional for reaching the app — a private-network origin is always accepted — but set it so subscription links point at an address your phone can reach. Setting it to your public origin also authorises that origin for auth requests. |
| `DATABASE_URL` | `file:/data/tasktick.db` | Or `postgres://user:pass@db:5432/tasktick` |
| `ATTACHMENTS_DIR` | `./data/attachments` | Where attached files are written. Defaults beside the SQLite file, in the same data volume. With Postgres the bytes stay on this host, so point it at a directory shared by every replica — otherwise a download that lands on another instance is a 404. |
| `REGISTRATION_MODE` | `invite` | `open` · `invite` · `closed` |
| `SYNC_ENABLED` | `true` | Background CalDAV sync |
| `SYNC_TICK_SECONDS` | `60` | Scheduler resolution; per-account intervals are set in the UI |
| `DEFAULT_TIMEZONE` | `UTC` | Fallback when the browser cannot tell us |
| `CALDAV_ALLOW_INSECURE_TLS` | `false` | Only for self-signed certs on a LAN you control |
| `BETTER_AUTH_TRUSTED_ORIGINS` | *(unset)* | Extra origins allowed to make auth requests, on top of `APP_URL` and automatic LAN access. Needed only when you browse from an origin that is **not** `APP_URL` (a second public hostname, say). Comma separated, wildcards supported. |
| `TRUST_PROXY` | `false` | Set `true` behind a reverse proxy you control |

### Live updates (no configuration)

An open page polls `/api/sync/version` every five seconds while it is visible.
The answer is a cheap token built from row counts and `max(updated_at)` over the
synced tables, so it costs six indexed aggregates rather than a page of records;
when it differs from the last one the app refetches everything. Nothing to
configure, no sockets to keep open through the service worker, and a page that
was in the background catches up the moment it comes back.

### Single sign-on (optional)

Any OIDC provider — Authentik, Keycloak, Pocket ID, Authelia, Zitadel, Entra ID,
Okta, Google Workspace. Register this redirect URI with your provider:

```
${APP_URL}/api/auth/callback/oidc
```

```bash
OIDC_ISSUER=https://auth.example.com/application/o/tasktick/
OIDC_CLIENT_ID=...
OIDC_CLIENT_SECRET=...
OIDC_PROVIDER_NAME=Single sign-on
OIDC_ALLOWED_DOMAINS=example.com     # optional allowlist
```

`OIDC_ISSUER` must be an address **the server** can reach, which is not always
the one your browser uses — `https://authentik.notato.xyz` from a phone and
`http://authentik:9000` from inside the container are both common. The app
resolves the provider's discovery document once at startup and again whenever
the sign-in page renders, so a provider it cannot reach is reported in two
places: a `[startup] OIDC is configured but unusable: …` warning in the
container log, and a line under the single sign-on button explaining what
failed. Neither needs a restart to clear: the next sign-in attempt re-resolves
the provider and succeeds once it answers.

A failure *after* the provider redirects back — its keys could not be fetched,
the code had already expired, the email it returned did not match — no longer
disappears. The sign-in request asks better-auth to return failed round trips to
`/login`, so the reason is shown in the sign-in form with the provider's own
error code, and the signing keys are checked by the same pre-flight probe as
discovery.

### Calendar subscriptions (iCal)

Pull a remote `.ics` feed into a read-only calendar, next to the CalDAV
integration. **Settings → Integrations → Subscribed calendars → Add feed.** Any
`https://…/calendar.ics` or `webcal://…` link works; a subscription named
without a name takes the feed's own.

The mirror is one-way. Nothing is ever written back, the calendar is read-only,
and events the feed drops are removed here too. Feeds are refreshed hourly, and
the refresh rides the same scheduler as CalDAV — so it also runs for an instance
whose only integration is a feed.

A feed that cannot be used says so while you are still looking at the form —
the URL is wrong, it is not a calendar, or it is unreachable.

> **Server-side fetching.** Subscriptions make the server fetch a URL you type,
> which is worth being deliberate about: it is why `http://` and `https://` are
> the only accepted schemes, why credentials in the URL are refused, and why the
> host is **resolved** and every address checked against loopback, private,
> link-local (including `169.254.169.254`), CGNAT and IPv6 equivalents — with
> each redirect hop re-checked. If you expose this instance to the internet and
> do not want it reaching anything on your LAN, this is the feature to think
> about; the guard is in `src/server/services/ical-fetch.ts` and its behaviour is
> pinned by `tests/ical-fetch.test.ts`.

### Birthdays from contacts

Birthdays are read from two kinds of contact source:

- **CalDAV accounts** — CardDAV shares the sign-in already stored, so iCloud
  works through `caldav.icloud.com`'s sibling `contacts.icloud.com` without a
  second login.
- **Google Contacts** (optional, OAuth) — connect once from **Settings →
  Integrations → Birthdays** with the **Connect** button; TaskTick requests
  read-only access to your Google contacts, stores only an encrypted refresh
  token, and syncs through the People API. Disconnect there removes the stored
  token and birthdays and asks Google to revoke the grant. Requires a Google
  OAuth *web application* client: set `GOOGLE_CLIENT_ID` and
  `GOOGLE_CLIENT_SECRET`, enable the People API, and register the exact
  redirect URI `<APP_URL>/api/birthdays/google/callback` (details in
  `.env.example`). Leaving both unset hides nothing else — the card simply says
  Google Contacts is not configured.

**Settings → Integrations → Birthdays** shows each connected source with its
birthday count, last sync and any error, the Google connect/disconnect
controls, and a **Show birthdays on the task list** toggle (off by default). It
does not list individual birthdays. `BDAY` values in `YYYY-MM-DD`, `YYYYMMDD`,
`--MM-DD` and Apple's `X-APPLE-OMIT-YEAR`/1604 form are all understood; a card
without a birth year still shows the month and day.

Synced birthdays appear as all-day yearly events in a derived, **read-only**
local calendar named **Birthdays**, visible on the calendar view. Turning the
task-list toggle on sets that calendar's `showInTasks` flag so upcoming
birthdays are also listed on the task list alongside tasks; turning it off
hides them there again without removing the calendar.
A 29 February birthday recurs on the last day of February (`BYMONTHDAY=-1`), so
non-leap years show 28 February. Contacts without a birthday are skipped, and a
contact removed from the address book removes its event. Contact sync rides the
same scheduler tick as CalDAV with its own `contacts_last_sync_at_ms` and
failure backoff. Failures are recorded per account and shown in the card.

### Web Push (optional)

Notifications need a **VAPID key pair**: a public key the
browser uses to subscribe, and a private key the server uses to sign the pushes
it sends. They are a pair — generating one without the other, or mixing keys
from two generations, produces a subscription the server cannot deliver to.

#### 1. Generate a key pair

```bash
npx web-push generate-vapid-keys
```

It prints a public and a private key. Both are URL-safe base64; copy them
exactly, including any trailing `=`.

#### 2. Configure

```bash
VAPID_PUBLIC_KEY=BNc...your_public_key...
VAPID_PRIVATE_KEY=...your_private_key...
VAPID_SUBJECT=mailto:you@example.com
```

- **`VAPID_PUBLIC_KEY`** and **`VAPID_PRIVATE_KEY`** — both are required. With
  only one set, push stays disabled.
- **`VAPID_SUBJECT`** — a `mailto:` or `https:` contact the push service can use
  to reach you about your traffic. It defaults to `mailto:admin@localhost`, which
  some push services reject, so **set it to a real address** if notifications
  silently fail to arrive.

With Docker Compose, put them in `.env` beside the other variables — the compose
file already reads that file.

#### 3. Restart, then enable per device

The keys are read at boot, so restart the container after setting them. Then open
**Settings → Notifications** and enable push **on each device you want to receive
them on** — a subscription belongs to a browser, not to your account.

#### Why the public key is not `NEXT_PUBLIC_*`

It is handed to the browser through `/api/settings` at request time.
`NEXT_PUBLIC_*` variables are inlined at **build** time, so a container configured
at runtime would send the browser an empty key and push would silently stay
disabled — which is the failure this avoids.

#### If it does not work

- **The controls are disabled and explain why** — the server has no usable key
  pair. Check both variables are set, then that the container was restarted.
- **On iOS, push only works in an installed PWA.** Safari in a tab cannot receive
  it; add the app to the Home Screen first.
- **A denied permission cannot be re-requested from the page** — the browser will
  not prompt again. Re-enable it in the browser's own site settings, or reset the
  site data.
- **The toggle is on but nothing arrives** — check `VAPID_SUBJECT` is a real
  contact address, then look at the server logs for the push service's response.

#### Apprise and Home Assistant are additive

A reminder goes to every destination the account has configured. When Home
Assistant accepts a reminder it owns the phone notification, so TaskTick's own
Web Push stays out of that one to avoid a duplicate — but a separately configured
Apprise endpoint still sends. That is what carries the reminder to Matrix and the
other gateway targets. An account whose only destination is Home Assistant is
still included in the sweep.

Each configured method has its own switch under **Settings → Notifications →
Where reminders go**, so a reminder can stay out of Matrix while still reaching
Home Assistant, or the reverse. A switched-off method is left out of scheduled
sweeps without deleting its configuration; the **Send test notification**
buttons still send on demand.

#### A reminder tapped on an iPhone opens a browser

iOS has no way to hand a link to an installed web app, so a reminder delivered
through Home Assistant opens Safari (or the Home Assistant app's browser) rather
than TaskTick on the Home Screen. That cannot be changed from the app's side.

What the app does instead is make that browser arrive signed in:

- **The tap target is signed.** A reminder sent through Home Assistant carries a
  URL like `/api/auth/reminder-link?next=%2Ftasks%3Ftask%3Dabc&token=…`. The token
  is an HMAC under a key derived from `BETTER_AUTH_SECRET`, names one user, and
  **expires after 15 minutes**. Following it creates that user's session and
  redirects to the reminder's own screen (`/tasks?task=…`, `/habits?habit=…`,
  `/calendar?date=…&event=…`), so the tap lands on the item rather than the list.
- **Nothing is stored to mint one.** The token is self-contained, and the
  destination is not part of it: `next` is validated as a path of this app both
  when the link is minted and when it is followed, so editing it can move you
  around TaskTick but never off it.
- **An expired link is not a dead end.** Tapping a two-hour-old notification
  falls back to the sign-in page, which carries the same `next`: sign in and you
  still land on the reminder.
- **The app's own Web Push is not signed.** That notification is opened by a
  service worker inside an app that is already signed in, so no credential is
  sent to the push service for it.

If a link is forwarded or posted somewhere it should not have been, it is worth
at most a 15-minute window to one account's session — treat one as you would a
reminder itself.

#### A habit reminder goes away once the habit is done

Marking a habit done — from the app, or with the **Check in** button on the
reminder itself — takes its reminder out of the shade, because a nudge to do
something you have already done is only noise.

- **It waits for the goal, not the first tick.** A habit that asks for four a
  day keeps its reminder after the first one and loses it when the fourth
  lands, which is the same "the goal is met" rule that stops the reminder from
  being sent again.
- **The button answers back.** Pressing **Check in** replaces the reminder with
  a short confirmation ("Checked in. Nice work.") instead of leaving a
  notification that vanishes with no explanation. Ticking the habit in the app
  is quiet: you can already see what changed.
- **Both delivery paths clear.** TaskTick's own notifications are closed by the
  service worker, which is the only place that can reach a notification it
  displayed. A notification delivered through Home Assistant carries the same
  tag — `habit-<id>-<date>`, one per day — and the integration clears it with
  the companion app's `clear_notification` message on the service the reminder
  went through.
  Clearing needs Home Assistant Reminders 1.8.0 or newer, which lets a caller
  name its own tag and adds `ha_reminders.clear`; on an older one the reminder
  stays and can be swiped away.

---

## Deployment

### Docker Compose (recommended)

```bash
docker compose up -d          # SQLite, one container, one volume
docker compose logs -f
```

Upgrades apply themselves: the entrypoint runs pending migrations before the
server starts, and Drizzle records what it has applied, so starting the container
is always safe.

**With Postgres:**

```bash
docker compose -f docker-compose.yml -f docker-compose.postgres.yml up -d
```

**Backups.** Everything lives in the `tasktick-data` volume.

```bash
# SQLite — safe while running, because WAL mode is enabled.
docker compose exec tasktick sh -c 'sqlite3 /data/tasktick.db ".backup /data/backup.db"'
docker compose cp tasktick:/data/backup.db ./tasktick-$(date +%F).db

# Postgres
docker compose exec db pg_dump -U tasktick tasktick | gzip > tasktick-$(date +%F).sql.gz
```

Also available: **Settings → Data → Export** for a complete JSON dump (tasks,
habits, completion history — everything) or an ICS export.

### HTTPS is required

Not optional, and not just for security:

- **Web Push** does not work on iOS without HTTPS.
- **PWA installation** and the service worker require a secure context.
- OIDC redirect URIs must be HTTPS in practice.
- **The session cookie.** It is marked `Secure` whenever the request arrived over
  https, and a `Secure` cookie that arrives over http is discarded by the browser
  without an error — sign-in appears to work and the next page is signed out. The
  decision is made per request (proxy `X-Forwarded-Proto` first, request scheme
  second, `APP_URL` only as a fallback), so reaching the same instance at
  `http://192.168.1.5:3000` does not try to store a cookie it cannot keep. If the
  sign-in screen says your saved session is no longer valid every time you open
  the installed app, that is the flag being refused: use the https address.

Put TaskTick behind the reverse proxy you already run. With Caddy it is two lines:

```caddy
tasks.example.com {
    reverse_proxy localhost:3000
}
```

Then set `APP_URL=https://tasks.example.com` and `TRUST_PROXY=true`.

### Image

Published to GHCR for `linux/amd64` and `linux/arm64` on every push to `main`,
on every `v*` tag, and on manual dispatch:

```
ghcr.io/ksmarty/tasktick:latest
ghcr.io/ksmarty/tasktick:1.2.3
ghcr.io/ksmarty/tasktick:sha-abc1234
```

The image runs as a non-root user, carries no build toolchain, exposes
`/healthz`, and writes only to `/data` and `/tmp`.

Every build is labelled with the Open Container Initiative metadata, so the
release a running container came from is readable without trusting a mutable
tag:

```bash
docker inspect ghcr.io/ksmarty/tasktick:latest \
  --format '{{ index .Config.Labels "org.opencontainers.image.version" }}'
```

`version` and `revision` come from the published release and the commit it was
built from; `created`, `source`, `url` and `licenses` are set alongside them. A
local `docker build .` reports `dev`/`local` rather than an invented number —
pass `--build-arg VERSION=…` if you need your own.

---

## Development

```bash
npm install
cp .env.example .env            # a dev secret is generated automatically
npm run db:migrate              # create data/tasktick.db
npm run db:seed                 # optional: demo account and realistic data
npm run dev
```

The seed prints the credentials it creates. Default: `demo@tasktick.local` /
`tasktick-demo-1234`.

| Command | What it does |
|---|---|
| `npm run dev` | Dev server with hot reload |
| `npm run build` | Production build (turbopack, optimised for iteration speed) |
| `npm run build:standalone` | Build the artefact the Docker image ships (webpack + standalone output) |
| `npm run typecheck` | `tsc --noEmit` across the whole repo |
| `npm test` | Vitest |
| `npm run db:generate` | Generate SQLite migrations from the schema |
| `npm run db:migrate` | Apply pending migrations |
| `npm run db:seed` | Seed a demo instance |
| `npm run icons` | Regenerate PWA icons and iOS splash screens |
| `npm run pdf:worker` | Refresh `public/pdf.min.mjs` and `public/pdf.worker.min.mjs` from `pdfjs-dist` after an upgrade |

The PDF reader runs [pdf.js](https://mozilla.github.io/pdf.js/), and both halves
of it — the library and its worker — are served as plain static files beside
`sw.js` rather than imported through the bundler. The worker has to be a URL
either way; the library is loaded the same way because letting the build wrap it
produced a module that threw `Object.defineProperty called on non-object` in the
dev server before a single page was drawn. It also means both files have to be
copied out of `node_modules` when the package version moves: `npm run pdf:worker`
does the copy, and the test suite compares them against the installed package, so
a forgotten refresh fails CI instead of quietly going stale.

### Screenshots and review builds

Every screen is behind a session, so a screenshot tool or a design review stops at
the login form — and the tools that look at a page cannot type a password. One
environment variable changes that for the machine the app is running on:

```bash
# .env.local — gitignored, never shipped
TASKTICK_PREVIEW_AUTH=1                    # signs in as demo@tasktick.local
TASKTICK_PREVIEW_AUTH=qa@example.com       # or the account you name
```

A browser that asks for a page from **this machine** is handed that account's
session instead of a login form, and the app runs completely normally afterwards:
it is better-auth's own session, written by better-auth's own cookie code, so
every layer sees a signed-in user rather than a bypassed check.

Two conditions, both required:

- the variable must be set — there is no default and no build flag that turns
  this on;
- the request must arrive over loopback (`localhost`, `127.0.0.1`, `::1`,
  `*.localhost`). Behind a proxy, or from another machine on the network, the
  `Host` header is not a loopback name and the ordinary login page is served, so
  a stale `.env` in a container is not a hole.

While it is responsible for the session the app shows a standing banner naming the
account, so a screenshot taken this way can never be read as "this app has no
authentication". Leave it unset on anything shared: the session it creates is a
real one and can read and write that account's data.

From a script, the same thing is one request — the endpoint is a redirect target,
so `curl -L` lands on the page with a cookie jar:

```bash
curl -sL -c jar -b jar 'http://127.0.0.1:3000/api/auth/preview-session?next=/tasks'
```

### Architecture

```
src/
  app/
    (auth)/            login, register
    (app)/             today, tasks, calendar, habits, matrix, pomodoro, settings, search
    api/               39 route handlers, one file per resource
  components/
    ui/                the iOS component kit — no business logic
    app/               shell: sidebar, tab bar, safe-area frame
    tasks/ calendar/ habits/ settings/ pwa/ auth/
  lib/                 framework-free: types, dates, nlp, rrule, fractional, store, api-client
  server/
    db/                schema (SQLite + Postgres mirror), connection
    repos/             the only code that touches tables
    caldav/            transport: HTTP, WebDAV XML, iCalendar codec
    sync/              policy: pull, push, conflict resolution, scheduler
    services/          calendar aggregation, ICS feed, instance state
```

Three boundaries are load-bearing:

**Contracts are frozen and tested, not assumed.** `src/server/caldav/types.ts`
is the seam between the CalDAV transport and the sync policy, so the merge
heuristics can be tested against an in-memory fake with no network. The Postgres
schema is a mechanical mirror of the SQLite one, and
`tests/schema-parity.test.ts` fails the build if any table, column or JS type
drifts between them.

**Recurrence expands in exactly one place.** `src/server/caldav/ical.ts` is the
only implementation of RRULE, EXDATE, DST and timezone maths; the calendar API
returns already-expanded occurrences and already-computed overlap columns. The
client never ships a calendar engine, so there is no second answer to "when is
the next occurrence".

**The database is not the API.** Repositories return domain types from
`src/lib/types.ts`, and components consume wire types from `src/lib/view-types.ts`.
A column rename cannot silently change a component's props.

### Build and runtime performance

Measured on this codebase, and the numbers drove three deliberate choices:

| | Before | After |
|---|---|---|
| `npm run build` (iteration) | 61.7s | **22–25s** |
| `npm run build:standalone` (shipped) | 61.7s | **33–45s** |
| `npm ci` in the image | ~30s + an arm64 native compile under QEMU | **~8s, no compiler** |

Where the time actually went, and what changed:

- **File tracing (18s).** `output: 'standalone'` makes the tracer resolve and emit
  the whole runtime file set. Only the container consumes it, so it is gated
  behind `BUILD_STANDALONE=1` and local builds skip it. Excluding build-only
  trees (sharp/libvips, typescript, the bundlers) shrank the emitted bundle from
  86 MB to 64 MB as well.
- **Type checking (13.5s).** `next build` was running a full `tsc` pass on top of
  the explicit `npm run typecheck` step that CI already runs. Same files, twice.
- **Turbopack** compiles ~5s faster, but its production server settles ~10 MB
  higher in resident memory. Local iteration uses Turbopack; the shipped image
  uses webpack.
- **`npm ci --ignore-scripts`** removes the C++ toolchain entirely.
  `better-sqlite3` has a `binding.gyp` and no `install` script, so plain `npm ci`
  ran `node-gyp rebuild` — and the arm64 leg compiled it under emulation. The
  shipped prebuild is what actually gets used at runtime.

**The image build.** Multi-arch publishes went from timing out past the
workflow cap to **4.7 minutes**. Two separate things were wrong, and both are
worth knowing about before touching the tracing config:

- `outputFileTracingRoot` must NOT be set. Rooting the trace at the project
  directory looks like it would bound the work; in the container that directory
  contains `.next/cache` — hundreds of megabytes of webpack cache — so the tracer
  walks all of it, and on the emulated arm64 leg that is ruinous. Next's
  auto-detected root already excludes build output.
- Never exclude `./.next/**` from tracing. The tracer is what *emits* the Next
  server build into `standalone/`, so excluding it prunes
  `.next/server/chunks` and produces a bundle that compiles cleanly, is 20 MB
  smaller, and returns 500 on every route. Check `find .next/standalone/.next/server/chunks -name '*.js' | wc -l`
  is non-zero, and run the server, before trusting a build.

The compile also no longer runs under QEMU: the deps and builder stages are
pinned to `$BUILDPLATFORM` so the work happens once, natively, and only the
runtime assembly is per-architecture. That is safe because the output is
architecture-independent — better-sqlite3 is the only native dependency and its
tarball ships prebuilds for every platform, selecting one at `require()` time.

**Memory.** The CalDAV transport (iCalendar codec, Luxon, WebDAV parser, merge
engine) is ~15 MB resident, and the instrumentation hook used to import it on
every boot — including on instances that have never connected a calendar. It is
now loaded only when an enabled CalDAV account exists; adding the first account
starts the scheduler without a restart.

Two things worth knowing if you measure this yourself: a reading taken right
after boot is the pre-GC high-water mark and can be 15–35 MB above the settled
value, and absolute numbers drift ~15 MB between sessions on a busy machine. Only
within-batch comparisons are trustworthy. Capping the V8 heap with
`--max-old-space-size` was also measured and made things *worse* (145 MB vs
126 MB), so it is not set.

### Testing

542 tests across 32 files, with no network and no external services:

```bash
npm test
```

The CalDAV client is tested against an injected fake `fetch` — including an
iCloud-style discovery redirect, a delta sync with tombstones, and a `412`
precondition failure. The sync engine runs against a real temporary SQLite file
and a fake CalDAV server, covering conflict resolution and tombstone propagation.
The iCalendar codec round-trips timed, all-day, recurring and VTODO objects.

Beyond unit tests there are two end-to-end harnesses that run against a live
instance. They are what actually prove the pieces fit together:

```bash
npm run build && npm start          # in one shell
npm run smoke                       # in another
```

`scripts/smoke/api.mjs` walks 94 checks over the real HTTP surface with a real
session cookie: registration and the admin bootstrap, the first-run redirect,
task CRUD, **recurring-task roll-forward**, subtask parenting, filtering and
text search, reordering, bulk actions, habit check-ins and clearing, event
creation, server-side recurrence expansion of the calendar feed, overlap layout,
focus sessions, stats, settings validation, the ICS subscription lifecycle
including revocation, CalDAV account create/discover/sync/delete against an
unreachable host, export, invites, last-admin protection, tenant isolation,
signed-out refusals, and sign-out invalidation.

`scripts/smoke/pages.mjs` asserts all 13 routes server-render and that signed-out
access redirects.

`scripts/smoke/origins.mjs` is the regression guard for the auth origin policy:
23 cases covering LAN IPs, RFC1918 boundaries, CGNAT (Tailscale), IPv6 ULA and
link-local, `.local`, bare hostnames, and the two that matter most — a public
attacker origin that must still be refused, and `192.168.1.50.evil.com`, a public
hostname shaped like a private one. A fix that broke CSRF protection would fail
this suite just as loudly as one that broke LAN access.

```bash
npm run smoke:origins
```

> It creates accounts, so point it at a throwaway instance, or at one running
> with `REGISTRATION_MODE=open`.

Run them after any release. Several real bugs were caught this way and not by the
unit suite — including a recurring task that silently refused to advance.

A few tests encode non-obvious invariants and are worth reading before changing
the modules they cover:

- `tests/lib-core.test.ts` — ordering keys must compare identically under
  JavaScript, SQLite's BINARY collation and Postgres's locale collation. This is
  why the key alphabet is lowercase base-36 and `compareKeys` does not use
  `localeCompare`.
- `tests/lib-nlp.test.ts` — quick-add must never silently drop text it did not
  understand, and `\b` does not fire between a space and `!`.
- `tests/sync-merge.test.ts` — the exact conflict window and merge precedence.
- `tests/schema-parity.test.ts` — the SQLite/Postgres mirror invariant.

---

## Troubleshooting

**"Invalid origin" when signing in or registering.**

Fixed in 0.1.1 — a private-network origin is now accepted automatically, so
browsing to a LAN IP, a NAS hostname or a Tailscale name just works. If you are
behind a reverse proxy on a **public** hostname, that origin is not private, so
name it explicitly:

```bash
BETTER_AUTH_TRUSTED_ORIGINS=https://tasks.example.com
```

**Subscription links point at `localhost`.** Set `APP_URL` to the address you
actually browse to. This is the one thing `APP_URL` is genuinely needed for when
you are on a LAN.

**Forgot the generated signing secret.** It lives in the data volume:

```bash
docker compose exec tasktick cat /data/.better-auth-secret
```

**Notifications never arrive.** Web Push needs HTTPS and, on iOS, the app must be
installed to the Home Screen first. The settings screen states which precondition
is unmet rather than failing silently.

---

## Security

- Passwords hashed by **better-auth** (scrypt). No hand-rolled crypto anywhere.
- The signing secret is **generated per instance** on first boot, never shipped as
  a default. Container logs deliberately do not print it.
- CalDAV credentials sealed with **AES-256-GCM**, key derived via HKDF from
  `BETTER_AUTH_SECRET` with a distinct info string, so the encryption key and the
  session-signing key are independent.
- Session cookie is httpOnly, SameSite=Lax, `Secure` whenever `APP_URL` is HTTPS.
- Every repository query is scoped by `user_id`; cross-tenant reads are not
  reachable through the API surface.
- API responses are `Cache-Control: no-store, private` and are explicitly never
  cached by the service worker.
- ICS feed tokens are compared in constant time, are revocable, and carry
  `X-Robots-Tag: noindex`.
- Server internals are never returned to a client; unexpected errors are logged
  and replaced with a generic message.

Found a vulnerability? Please open a private security advisory rather than a
public issue.

---

## License

AGPL-3.0-or-later. Self-host it, modify it, share it — just keep it open.
