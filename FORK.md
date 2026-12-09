# This fork

A copy of [marclou/mailcheap](https://github.com/marclou/mailcheap) that one self-hosted server runs. It is public because the licence (AGPL-3.0-only) asks for the source of the code a server actually runs; the "Source code" link in the app's footer points here. Code only: no data, no settings, no secrets.

Everything is MailCheap as upstream wrote it, except what this page lists. The differences are kept to few files so that upstream's updates merge.

## What differs from upstream

| What | Where | Why |
|---|---|---|
| SES tenant on an account's first domain | upstream pull request [#16](https://github.com/marclou/mailcheap/pull/16): `lib/email-provider/ses.js`, its tests | Without it the first domain on a self-hosted SES server fails. |
| Single sign-on from the owner's other app | new `lib/sso.js`, `lib/sso-rules.js`, `tests/sso.test.mjs`; three lines in `lib/auth.js`; one block in `proxy.js`; `.env.example` | The owner signs in once, in the app this one sits beside. Off unless `SSO_SECRET` is set. |
| Scheduled jobs and region | new `vercel.json` | The README's three cron routes (`/api/cron/hourly`, `/api/cron/postmaster`, `/api/cron/list-hygiene`), which Vercel only calls when a `vercel.json` lists them. It also names the framework, so a Vercel project made from the command line (preset "Other") still builds the app instead of serving `public/`. |
| Source link | `SOURCE_URL` in `lib/site.js` | Points at this fork. |
| A nightly copy of the database | new `lib/db-backup.js`, `lib/db-backup-rules.js`, `app/api/cron/backup/route.js`, `tests/db-backup.test.mjs`; a list command in `tests/stubs/s3.mjs`; one line in `vercel.json`; `.env.example` | A free MongoDB Atlas cluster keeps no backups. Every night each collection is written, gzipped, to a private S3-compatible bucket with its indexes and a manifest, and copies older than `BACKUP_KEEP_DAYS` (7) are removed; the newest whole copy always stays. Off unless `BACKUP_S3_BUCKET` is set. |
| The postal address is never a map link | `footerHtml` and one `<meta>` in `lib/render-email.js`; `tests/editor-footer.test.mjs` | Gmail links a street address in an email to a map. The footer writes the address as the text of an anchor with no `href`, which mail apps leave alone and which opens nothing, and the head asks Apple's mail apps not to detect addresses. |
| EMStudio's logo and name | new `components/LogoEmstudio.jsx`; `components/LogoWordmark.jsx`; `components/NavMobile.jsx`; one assertion in `tests/sidebar.test.mjs` | This server is EMStudio's mail app, so the wordmark (the sidebar's top left, the sign-in page, the help center's header) and the phone's top bar show EMStudio's logo and name as EMStudio's own app does: a 28px mark, the name at 18px in Garet Extra Bold. The name is drawn as outlines, so no font file ships here. The header's plane no longer flies, as there is no plane. |
| Larger type on a phone | `phoneStyles` and `PHONE_QUERY` in `lib/render-email.js`, one line in `wrapMarkdownBody`; new `tests/phone-sizes.test.mjs` | An email's sizes are written inline for a computer (16px text and button, a 12px footer), and in a phone's mail app the text, the button and the footer read small. On a screen 480px wide or less they are larger: 18px text, an 18px button padded 14px by 28px, a 14px footer and "Read online". The rules are a `<style>` of their own with nothing else in it, because Gmail drops a whole block it can't read, as it drops the dark colors' block, and keeps only the classes a block it kept names. A computer's mail app never matches the query, and a whole HTML email keeps its own design. |
| Sending from the domain the server lives under | `isReservedDomain` and `getDomainProblem` in `lib/sender-rules.js` (an `ownerRoot` option), `getOwnerRoot` in `lib/domains.js`; one test in `tests/sender.test.mjs` | Upstream refuses any domain the app's own host is under, which on the cloud keeps mailcheap.ai MailCheap's. A server its owner runs at mail.example.com lives on the owner's domain, so `example.com` (down to its registrable domain, never `co.uk`) can be added and send. The app's host and what's under it are still refused, and the cloud keeps upstream's rule. |
| Opens and clicks of people, not machines | `classifyFetch` and `isMachineClick` in `lib/tracking.js`; `recordEngagement`, new `recordScan` in `lib/email-events.js`; a `HEAD` in `app/o/[token]/route.js`, a line in the `HEAD` of `app/c/[token]/route.js`; `openedBy` and `scannedAt` in `models/Message.js`; the help's sending and automations pages; tests in `tests/tracking.test.mjs`, `tests/link-stats.test.mjs`, `tests/account-blocks.test.mjs` | Upstream counts every load of the pixel as an open. Most of them are machines: Gmail loads the images of every email as it arrives, Spam included, and the security scanners of schools and companies load them, then open the links minutes later from an up-to-date browser, where upstream's two-minute rule for clicks no longer sees them. Each fetch is classed by its user agent: a reader's inbox or Gmail's image proxy counts, Apple Mail's privacy loading (a bare `Mozilla/5.0`) counts as the read it hides, and Gmail's prefetch, empty and script agents, and Windows 10 Chrome 109 in the first two minutes don't. A scanner, or a `HEAD` (which Next answered with `GET`, so a link checker's counted), marks the email (`scannedAt`), and a click in its first ten minutes is then a machine's too. A machine counts in no number and starts no click automation, but still moves the contact's last open and click, so the series' readers, list cleanup and the sending order see what they saw. |
| Links that read as their address go out untracked | new `findAddressLinks` in `lib/tracking.js`, used by `addTracking` and by `withLinkKeys` in `lib/link-stats.js`; tests in `tests/tracking.test.mjs`, `tests/click-map.test.mjs`, `tests/link-stats.test.mjs`, `tests/slow-inputs.test.mjs` | A link whose words are a web address (`www.example.com`, on a domain ending that exists) but whose href goes through the tracking host reads as one site and leads to another, which is what phishing looks like to the inboxes. Those links go out as written, with their UTM parameters, and the report's click map gives them no key. A picture, a button and a link left open stay tracked. Each link's words are read once, so it stays linear. |
| Automation wake-ups in 10-minute slots | `RUN_SLOT_MS` and `scheduleRun` in `lib/automations.js`; one test in `tests/automations.test.mjs` | Upstream wakes an automation's job at each person's exact time: a QStash message for every person at every stop. A job now wakes at the end of the 10-minute slot its time falls in, and everyone due in that slot shares it, so a day of signups costs an automation 144 messages at most and stays inside QStash's free 1,000 a day. An email goes at most 10 minutes after its time. |

## Single sign-on, in short

1. A signed-out visitor to a page of the app is sent to `SSO_LOGIN_URL`, a page of the owner's other app (`proxy.js`).
2. That app, once it knows the visitor is its owner, sends the browser to `/api/auth/sso/callback?token=<pass>`. The pass is a JWT it signs with `SSO_SECRET`: HS256, `aud` "mailcheap", `iss` "mailcheap-sso", `sub` "owner", a random `jti`, and a minute to live.
3. `lib/sso.js` checks all of it, keeps the pass's id so it never works twice (collection `ssoPasses`, removed by a TTL index), and opens an ordinary Better Auth session for the first `ADMIN_EMAILS` address. The same hooks run as for an emailed code, so the allowlist still decides.
4. Anything wrong lands on `/signin` with one message, where the emailed code still signs in. `/signin` is public, so a refused pass is never sent round again.

The pass names no email address, so it can't sign in anyone but that admin. `SSO_SECRET` is its own secret: it is never `BETTER_AUTH_SECRET`, and the other app keeps it apart from its own session secret. No cookie is shared between the two apps.

## Keeping up with upstream

```bash
git fetch upstream
git merge upstream/main
MONGOD_PATH=<path to mongod> npm test
```

When upstream merges #16, take theirs and drop the cherry-pick here.

Upstream's tests are written on macOS and Linux. On Windows nine of them fail on file paths with backslashes, line endings and one timer, with or without this fork's changes; the rest pass.
