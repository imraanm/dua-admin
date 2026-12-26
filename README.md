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
| Demo | `coordinator@institution.local` | `Password123` | Application Coordinator |
| Demo | `approver@institution.local` | `Password123` | Approver |
| Demo | `letters@institution.local` | `Password123` | ATII Coordinator |

Can't sign in? Stop the app, run `npm run reset-accounts`, and start it again: it resets these four accounts to the
passwords above and keeps all other data.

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
| Application Coordinator | Enrollment Applications | Log, edit and verify applications; record visa status and arrival |
| Approver | Enrollment Applications | Approve or reject verified applications |
| ATII Coordinator | Enrollment Applications | Approve after the Approver with the duration of study and ATII reference (generates the ATII Letter), or reject back; record visa status and arrival |

No default role includes the **Notice Board** or **Staff Directory**: grant them per person
(Administration → user → Section access), or create a role for them under Administration → Roles.

Starter roles of a sub-app added later are created once, on the next start. If an administrator deletes one,
it stays deleted.

## Enrollment Applications

Tracks each application from the moment it arrives until the student arrives.

**Applicant pages are protected by an emailed code.** The private links in emails (correction, visa and arrival)
open only after the applicant asks for a 6-digit code, which goes to the email address on the application, and enters
it. A code works once, for 10 minutes, and is void after 5 wrong tries. At most one code a minute and five an hour can
be sent. Once a code is entered, that browser stays unlocked for 30 minutes. The correction page shows only the marked
answers, with ID and passport numbers partly hidden and earlier uploads by name only. Staff see in the history when
the page was opened, and the applicant is emailed when their corrections arrive.

**Every conversation with the applicant happens in the app.** Each application has a *Messages* card with the
whole conversation: the app's emails, messages staff write there (emailed from the app and signed with the staff
member's name), the applicant's replies, and notes of phone calls. Every email to an applicant has the same subject
and answers the one before it, so the applicant sees one conversation, and asks them to reply to the feedback mailbox
(`ENROLLMENT_REPLY_TO`). Only the app reads that mailbox (`ENROLLMENT_REPLIES_IMAP_USER` / `_PASS`): it files each
reply under its application by the email it answers, then the `ENR-` reference in the subject, then the sender's
address (when only one application has it). Replies it can't match are listed under *Replies to file*, where a
coordinator files them by reference or number, or dismisses them. New replies are marked on the list and notified.

1. **Awaiting processing.** Application emails are read from the applications mailbox (see below) and logged
   automatically; coordinators can also log one by hand. Each gets an intake reference such as `ENR-2026-0001`.
2. **Verification.** The coordinator examines every answer and upload, and marks any that is invalid (with an
   optional reason). If anything is marked, the status becomes *Awaiting correction* and the applicant is emailed a
   private link (`/p/enrollment/correct/<token>`) to correct only those answers: retype them, or upload a new file.
   The link works for 14 days and a reminder goes out after 7 (both are settings). Once they send their
   corrections, the application returns to *Awaiting processing* with the corrected answers highlighted (the old
   answers stay in the history) and the ID and passport copies are checked again. If the link expires first, or the
   coordinator chooses *Fail and ask to re-apply* (for an application that is clearly not genuine), the status
   becomes *Failed verification* and the applicant is emailed to re-apply. If nothing is marked, an
   application number is generated (if it doesn't have one yet): the year and a number that restarts each year, e.g. `2026-0001`, and the Approvers are notified. An application sent back for corrections gets its number then too, and keeps it whatever happens next (so there can be gaps); only one failed with *Fail and ask to re-apply* as the first decision gets none. Every email to the applicant has the number in its subject (the ENR reference when there is none).
3. **Approval.** The Approver approves (comment optional) or rejects (reason required; the applicant is emailed).
4. **ATII Coordinator.** Approved applications go to the ATII Coordinator, who approves them with the duration of
   study they think appropriate (it can differ from the one the Application Coordinator entered at verification, which
   is required there) and the ATII reference number. The ATII Letter is then generated in the app
   (`server/apps/enrollment-letter.js`, a placeholder template until the real one is in); they can preview it first.
   Or they reject with a reason, and the application goes back to the coordinators, keeping its number; nothing is
   emailed to the applicant.
5. **Application pack.** The Application Coordinator sees the ATII Letter and sends the application pack (the pack
   documents from Settings plus the letter, as email attachments).
6. **Visa follow-up.** Every 14 days (setting) the applicant gets an email with a private link
   (`/p/enrollment/visa/<token>`, no sign-in, expires automatically). There they say whether they have applied, were
   granted or refused, or stop the emails. Once granted, the page asks for the arrival date and a copy of the visa.
   The emails stop when both are in, when the visa is refused, or when the applicant or staff stop them. Staff can
   record all of this themselves too.
7. **Arrived.** Staff mark the student as arrived, with the date.

Coordinators are reminded about applications waiting in *Awaiting processing* longer than the set time (48 hours,
then every 24). Every email to the applicant is logged on the application, and every step is in its **History**
and the audit log.

**Applications mailbox.** Every 2 minutes the app reads the mailbox over IMAP (same pattern as Ifta Admin's question
intake). The applicant's name, email and phone are read from the form's labels; every other labelled field is kept on
the application as written, and attachments are saved on it. Read mails move to a `Processed` folder. Emails that
can't be read are listed under **Applications mailbox → Needs attention**, where a coordinator logs or dismisses them.
Settings in `.env`: `ENROLLMENT_IMAP_HOST`, `_PORT` (993), `_SECURE` (true), `_USER`, `_PASS`, `_MAILBOX` (INBOX),
`_PROCESSED` (Processed; empty = leave mails in place), `_INTERVAL_SECONDS` (120). It reads the website's "Student Enrollment on Website" form
(Drupal Webform): First Name + Surname, Email Address and Contact Number fill the application, and every other answer
(Nationality, ID Number, Course Selection, the uploaded documents' links and so on) is shown on it as written. The labels
are in `server/apps/enrollment-mail.js` (`LABELS`). Emails under Needs attention are read again on every check, so one
an older version couldn't read becomes an application once it can.

**Reading an application.** What came from the website form can't be changed (only the staff notes can). The answers
are grouped into Biographic details, Parent/Guardian details, Academic details, Liability for payment of fees and All
attachments (`cardOf` in `server/apps/enrollment-print.js` and `public/js/apps/enrollment.js`); medical and other
personal answers go under Biographic details. **PDF for printing** makes one PDF of the details followed by every
attachment (PDF pages as they are, photos one per page; a file that can't be added gets a page naming it).

**ID and passport copies.** When an application comes in, its ID and passport copies (a form answer such as
"ID Copy" or "Passport", or a file named like one) are checked for blur (variance of the Laplacian), size, and readable
text (OCR with Tesseract: a passport's two code lines at the bottom of the photo page, or readable text or a valid SA ID
number on an ID). Other documents are not checked. JPG, PNG, HEIC and PDF (first page) are read. An unclear copy is
flagged on the application with what is wrong, and the coordinators get an in-app notification. **The applicant is
never emailed about it**: the coordinator decides what to do. Coordinators can **Check again** from the application.
When the form only links to the file on the website,
the file is downloaded from the hosts in `ENROLLMENT_DOCUMENT_HOSTS` (default `dua.org.za`). The thresholds are
settings. Code: `server/apps/enrollment-docquality.js`.

**Settings** (Institution Administrators): the verification checks, ID and passport copy checks, the pack documents, reminder and follow-up
timing, the institution name, and the wording of every email to applicants.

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
