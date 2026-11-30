# DUA Admin

A container Progressive Web App (PWA) for administering the institution. It hosts several
sub-apps ("sections") behind one sign-in, with roles, per-user section access and a full
audit trail. It is built on the same structure as Ifta Admin.

**Sub-apps included:** Enrollment Applications, Notice Board, Staff Directory, plus the built-in
**Administration** section (users, roles & permissions, audit log).

---

## Quick start

Requirements: **Node.js 22.13 or newer** (uses Node's built-in SQLite, so nothing needs compiling).

```bash
npm install
npm run build:css
npm start
```

Open http://localhost:3100 and sign in. (Port 3100, so DUA Admin can run next to Ifta Admin on 3000.)

| Account | Email | Password | Role |
|---|---|---|---|
| Administrator | `admin@institution.local` | `ChangeMe!2026` (you must change it at first sign-in) | Institution Administrator |
| Demo | `enrollmentadmin@institution.local` | `Password123` | Enrollment Administrator |
| Demo | `enrollmentofficer@institution.local` | `Password123` | Enrollment Officer |

Demo users and sample data are only created on the very first run. To start clean, stop the server and
delete the `data/` folder. Set `SEED_DEMO=false` to skip demo data.

| Command | What it does |
|---|---|
| `npm run dev` | Start with auto-restart when server files change |
| `npm run build:css` | Rebuild `public/css/app.css` with Tailwind (run after changing classes) |
| `npm run watch:css` | Rebuild CSS on every change while developing |
| `npm test` | Run the end-to-end API tests on a throwaway database |

## Configuration

Copy `.env.example` to `.env` and adjust. Key settings:

- `PORT`, `APP_URL`: where the app runs (`APP_URL` is used in reset/invite emails).
- `ADMIN_EMAIL`, `ADMIN_PASSWORD`: first administrator account (first run only).
- `SMTP_*`: to send real emails. **Without SMTP**, password-reset and invitation emails are written to
  `data/outbox/` and printed in the server console so you can copy the link.
- `COOKIE_SECURE=true`: set when serving over HTTPS (required for PWA install on anything other than `localhost`).
- `TIMEZONE`, `BACKUP_AT`, `BACKUP_KEEP`: the nightly database backup into `data/backups`.
- `VAPID_*`: optional keys for push notifications. If left out, a key pair is generated once and stored in the database.

## How access works

**Users** have zero or more **roles**. A role grants:

1. **Section access**: which sub-apps appear for the user.
2. **Permissions**: what the user can do inside each section (e.g. *Log new applications*, *Delete users*).

On top of roles, an administrator can **Grant** or **Revoke** a section for an individual user
(User → Section access). Effective access is:

```
sections    = (sections from roles + per-user grants) − per-user revokes
permissions = permissions from roles, but only for sections the user can reach
```

Rules that always hold:

- The **Institution Administrator** role has every section and permission and can't be edited or deleted.
  Institution Administrators can't be locked out by overrides.
- Only Institution Administrators can assign the Institution Administrator role, manage Institution Administrator
  accounts, or change access to the Administration section (prevents privilege escalation).
- The last active Institution Administrator can't be deactivated, deleted or demoted; you can't deactivate or delete yourself.
- **Inactive users can't use any part of the app.** Every request re-checks the account, so deactivation takes
  effect on the user's very next click.

### Default roles

| Role | Sections | Permissions |
|---|---|---|
| Institution Administrator | All | All |
| Enrollment Administrator | Enrollment Applications | Log, edit and delete applications |
| Enrollment Officer | Enrollment Applications | Log and edit applications |

No default role includes the **Notice Board** or **Staff Directory**: grant them per person
(Administration → user → Section access), or create a role for them under Administration → Roles.

Starter roles of a sub-app added later are created once, on the next start. If an administrator deletes one,
it stays deleted.

## Enrollment Applications

**This is a first version.** The enrollment workflow (stages, documents, who does what, notifications) is still to
be described, so the app currently only does the basics:

- Log an application: applicant name, email, phone, date received, status and notes. Each gets a reference per
  year it was received, e.g. `ENR-2026-0001`.
- List, filter by status and search (name, email, phone or reference).
- Edit in place; every change is logged field by field and shown in the application's **History**.
- Delete (Enrollment Administrators only); the audit log keeps a record.
- Status counts on the dashboard.

The statuses (*New*, *In progress*, *Closed*) are placeholders in `server/apps/enrollment.js` (`STATUSES`) and will
be replaced by the real workflow.

## Notifications

The bell in the top bar, email (once SMTP is configured) and push (per device; needs `localhost` or an https address).
Each person chooses channels per notification type under **My profile → Notifications**. The core has one type
(*Messages from the app*); sub-apps add their own with `notificationTypes` and send with `notify()` from `server/notify.js`.

## Audit log

Every change to users and access is recorded with who did it, when, from which IP, and what changed (before/after):
users created, edited, activated, deactivated, deleted; roles assigned/removed; section access granted, revoked or
reset; roles created, changed and deleted; failed and blocked sign-ins, password changes and resets; enrollment
applications logged, edited and deleted. Successful sign-ins and sign-outs are not logged.

Entries keep a snapshot of names/emails, so they survive user deletion. View, filter and export (CSV) in
**Administration → Audit log**.

## Authentication & security

- Passwords hashed with scrypt; minimum 8 characters with a letter and a number.
- Server-side sessions in an HttpOnly, SameSite=Strict cookie (`dua_sid`); 8 h idle timeout, 7-day maximum.
- Forgot-password flow with single-use, time-limited links (60 min; invitations 72 h).
- Administrators can email a reset link or set a temporary password (forces a change at next sign-in).
- Failed sign-in rate limiting, CSRF protection (custom header + SameSite), Content Security Policy.
- All access checks are enforced on the server; the UI just hides what you can't use.

## Project layout

```
server/
  index.js            Express app, security headers, mounts everything
  config.js           Settings (reads .env)
  db.js               SQLite connection + core schema
  catalog.js          Sections, permissions, starter roles
  access.js           Effective access calculation
  audit.js            Audit logger
  middleware.js       Sessions, auth/section/permission guards, validation
  seed.js             First-run data and one-time upgrades
  notify.js           Notifications: in-app, email, push
  jobs.js, backup.js  Scheduled jobs; nightly database backup
  routes/             auth, me (profile, dashboard), admin, notifications
  apps/               Sub-apps (server side) + registry (apps/index.js)
public/
  index.html, sw.js, manifest.webmanifest, icons/
  js/main.js          Router + app shell
  js/lib/             html templating, API client, UI helpers, icons
  js/views/           Sign-in screens, dashboard, profile
  js/apps/            Sub-apps (client side) + registry (apps/index.js)
src/styles.css        Tailwind source (brand colours live in @theme)
test/api.test.js      End-to-end tests
data/                 Database, backups and email outbox (created at runtime, git-ignored)
```

## Adding a new sub-app

1. **Server:** create `server/apps/<key>.js` (see `enrollment.js` for a full example, `notices.js` for a compact one):

   ```js
   export default {
     key: 'bookings',
     name: 'Room Bookings',
     description: 'Reserve meeting rooms.',
     order: 50,                                   // position in the menu
     permissions: [{ key: 'bookings.manage', label: 'Manage all bookings' }],
     roles: [{ key: 'bookings_admin', name: 'Bookings Administrator', description: '…',
               sections: ['bookings'], permissions: ['bookings.manage'] }],   // optional starter roles
     notificationTypes: { booking_reminder: 'Booking reminders' },            // optional
     schema: `CREATE TABLE IF NOT EXISTS bookings (...);`,
     router() { /* Express router, mounted at /api/apps/bookings; section access already checked */ },
     summary(req) { return { /* optional dashboard data */ }; },
     seed({ users }) { /* optional demo data */ },
     registerJobs() { /* optional scheduled jobs via registerJob() */ },
   };
   ```

   and add it to the list in `server/apps/index.js`.

2. **Client:** create `public/js/apps/<key>.js` exporting `{ icon, render(el, ctx) }` (use `ctx.can('perm')` to
   show/hide buttons), add it to `public/js/apps/index.js`, list the file in `public/sw.js` (and bump `VERSION`).

3. Run `npm run build:css`, restart, then give roles access in **Administration → Roles & permissions**.

## Running in WSL

Double-click **`Run in WSL.bat`**. It copies the project to `~/dua-admin` in WSL (keeping your `data/` folder and
`.env` there), installs Node.js 22 with nvm if needed, installs packages, builds the CSS and starts the app at
http://localhost:3100. Keep the window open while you use the app. It only stops an older copy of DUA Admin, never Ifta Admin.

## Sharing on Tailscale

1. Install Tailscale on this PC and sign in; in the Tailscale admin console → **DNS**, enable **MagicDNS** and
   **HTTPS Certificates**.
2. Double-click **`Share on Tailscale.bat`**. It runs `tailscale serve --bg --https=8443 3100`, publishing the app at
   `https://<this-pc>.<your-tailnet>.ts.net:8443` (port 8443 so it doesn't replace Ifta Admin's share on 443), and
   saves matching settings in `tailscale.env`.
3. Start or restart the app with **`Run in WSL.bat`**.

To stop sharing: `tailscale serve --https=8443 off`.

## Deploying

Run behind HTTPS (e.g. a reverse proxy) so browsers allow installation as an app. Set `APP_URL` to the public
address, `COOKIE_SECURE=true`, and `TRUST_PROXY=true` if the proxy sets `X-Forwarded-For`. Back up the `data/` folder.
