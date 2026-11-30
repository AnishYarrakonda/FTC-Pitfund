# Repo audit — 2026-11-29

Branch `audit/repo-audit-2026-11-29`, cut from `main` at `26d6dda`. Phase 1 only: read-only, nothing patched.
Data-layer review was done partly by the `rls-auditor` agent. Its claims were spot-checked: F07 was confirmed against
`node_modules/drizzle-orm/pg-core/dialect.js:150-158`, and F10 and F11 against the source.

**Environment limit:** Docker was not running, so the local Supabase stack (Postgres `127.0.0.1:54322`, Auth, Storage,
Mailpit) was down. DB-backed Vitest, `security:scan`, `e2e`, `qa` and `perf` could not produce real results. See *Gate results*.

## Severity counts

| Critical | High | Medium | Low | Nit | Needs-decision |
| --- | --- | --- | --- | --- | --- |
| 1 | 1 | 5 | 13 | 8 | 4 |

## Top 10 risks

1. **F01 (critical):** `next@16.3.8` falls inside a critical advisory range (≤16.4.4). The range includes unauthenticated RCE in
   `'use cache'` functions, which this app uses, and cross-user `use cache` disclosure. Fixed in 16.4.6.
2. **F02 (high):** `zod@4.6.5` can exhaust memory while validating oversized collections. Unauthenticated actions
   (`requestLoginCode`, `reportTeamPage`) parse input with zod before BotID runs.
3. **F03 (medium):** A sign-in code row can be sent by the regular drain instead of the hook. The drain has no
   "never defer" flag, so a code can be deferred up to 24 h or retried for 15 min. That breaks "auth codes fail instead of deferring".
4. **F04 (medium):** Anonymous "Report this page" emails every admin, once per report, with no rate limit or dedupe. Anyone who
   gets past BotID can use up the shared 90/day budget, and match and invite emails then slip to tomorrow.
5. **F05 (medium):** One person can end up on both a team and a company. Every path that adds a member checks the request-start
   snapshot only, and the database has no cross-table constraint.
6. **F07 (low):** The `getTeamSetup` "pending invites" subquery binds to `invites.id`, so it is always 0 and the co-coach
   checklist item never ticks off.
7. **F08 / F09 / F10 (low):** Proof screenshot lifecycle. An approved team can still upload a proof, and it is never deleted.
   Approving a team races a new upload. Proofs are stored with a one-year `Cache-Control`.
8. **F12 (low):** Lookups and reports reveal draft, pending and rejected teams to signed-in company members and to anonymous visitors.
9. **F06 (low):** The `CRON_SECRET` Bearer check is a plain `!==`, not a constant-time comparison.
10. **D2 (needs-decision):** After approval, profile, deck and logo edits go live on public pages without another review.

## Findings

| ID | Sev | Category | Location | Evidence | Impact | Suggested fix |
| --- | --- | --- | --- | --- | --- | --- |
| F01 | critical | deps | `package.json:50` | `"next": "16.3.8"` (exact pin). `npm audit`: next 16.0.0–16.4.4 has GHSA-673q-mjm6-r5xr (RCE, `use cache` returning typed arrays), GHSA-rhh4-g77r-r9qj (cross-user `use cache` disclosure/poisoning), GHSA-2464-fhr4-w9xw (image optimizer SVG RCE) and GHSA-p3m5-59mp-jv5r (server-action DoS) | The app uses `'use cache'` (`lib/server/data/public-team.ts:32`, `directory.ts:83`, `og.tsx:206`), `next/image` and server actions on a live production deploy | Bump to `next@16.4.6` or later (and `eslint-config-next` to match), then run the full gate. The pin means `npm audit fix` won't do it |
| F02 | high | deps | `package.json:64` | `zod ^4.6.4`, installed 4.6.5. GHSA-mrhx-c7xc-m3w5: memory exhaustion validating oversized constrained collections | `defineAction` runs `schema.safeParse` before the handler (`lib/server/result.ts:118`), so `requestLoginCode` and `reportTeamPage` parse attacker input before `checkBotId` | `npm i zod@^4.6.6` |
| F03 | medium | email | `lib/server/email/outbox.ts:234`, `:203-209`; `app/api/auth/send-email/route.ts:51-60` | The hook commits the `login-code` row as `queued` (`sendAfter = now`), then calls `sendNow`. A concurrent `drainOutbox` (any action's `scheduleDrain`, or the cron) can claim it first. `drainOutbox` calls `deliver(row, { now, transport, usage })` without `noRetry`. A crashed `sendNow` leaves the row `sending`, and the drain reclaims it after 10 min | The code is deferred until the quota window resets, or retried 1, 2, 4 and 8 min later: a stale code arrives. In the race, `sendNow` returns `failed` and the person is told the email failed even though the drain sends it. The payload keeps the code while it waits | In `drainOutbox`, pass `noRetry: row.priority === PRIORITY.auth`, and fail auth rows older than the OTP TTL instead of sending them. Better: insert auth rows directly as `sending`, so the drain never sees them. Add an outbox unit test for both paths |
| F04 | medium | email / abuse | `lib/server/data/reports.ts:61-75`; `app/actions/reports.ts:14` | One `admin-report` email per admin per report (`dedupeKey: report:${report.id}:…`), priority 2, budget 90 shared with transactional email. Anonymous, gated only by BotID | About 90 reports in a day push match, invite and pitch emails to "delayed until tomorrow". Admins also get flooded | Dedupe the instant email per team per day (`report:${teamId}:${yyyy-mm-dd}:${adminId}`), or cap instant report emails per day and leave the rest to the digest |
| F05 | medium | authz / data | `lib/server/data/teams.ts:75`, `company.ts:31`, `invites.ts:210`, `teams.ts:349-351` | Every path checks `viewer.team \|\| viewer.sponsor` from the guard snapshot. `decideJoinRequest` counts `sponsor_members`, then inserts, with no lock. `team_members_user_key` and `sponsor_members_user_key` are separate indexes | Two concurrent requests (create a team and a company, or accept a company invite while a join is approved) put one user on both orgs. `loadViewer` returns both, and every guard passes on both sides. `requireNoOrg` (`lib/server/authz.ts:131`) exists but no app code uses it | In each member-adding path, `select … from users where id = $1 for update`, then re-check both tables inside the transaction. Or add a trigger that refuses the second membership |
| F06 | low | security | `app/api/cron/daily/route.ts:13`, `app/api/revalidate/route.ts:13` | `request.headers.get('authorization') !== \`Bearer ${secret}\`` | Timing side channel on the cron/revalidate secret. Remote exploitation on Vercel is impractical | Hash both sides and use `crypto.timingSafeEqual` in a small `lib/server` helper, and update the `CRON_BEARER` pattern in `tests/unit/authz-coverage.test.ts:42` |
| F07 | low | correctness | `lib/server/data/teams.ts:183` (also `:182`) | `${invites.teamId} = ${teams.id}` inside a single-table select renders as `"team_id" = "id"`, and `"id"` binds to `invites.id`. `memberCount` works only because `team_members` has no `id` column | `pendingInvites` is always 0, so the "Invite a co-coach" setup item never completes for a pending invite | Write `= "teams"."id"` literally in both subqueries, as `.claude/rules/architecture.md` requires. Add a unit test that creates an open invite |
| F08 | low | storage / privacy | `app/actions/team.ts:154-156`; `lib/server/data/teams.ts:444-458` | `saveProof` uses `requireTeamMember`, and `finalizeTeamProof` has no status condition | An approved team can upload a new proof. It stays in `verification` until the team is deleted, which breaks the upload page's "deleted once approved" promise | Refuse unless `status in ('draft','pending','rejected')` |
| F09 | low | storage / race | `lib/server/data/admin-orgs.ts:260-265` | `before.proofPath` is read without `FOR UPDATE`, then cleared unconditionally | A proof committed between the read and the clear loses its path, and the object is orphaned in the private bucket | Clear with `update … where proof_path = $old returning`, or lock the row on read |
| F10 | low | storage / privacy | `lib/server/storage.ts:42` | `cacheControl: '31536000'` for every bucket, including `verification` | Browsers or the CDN can keep the screenshot long after the 15-min signed URL expires | Use `private, no-store` (or a short max-age) for `verification` |
| F11 | low | database | `drizzle/0004_coach_feedback_a.sql:61` | `CREATE EXTENSION IF NOT EXISTS pg_trgm;` with no schema, so its functions land in `public`. `0001` revokes default privileges from anon/authenticated only, and functions keep `EXECUTE` for PUBLIC | `similarity()`, `set_limit()` and the like are probably callable through `/rest/v1/rpc/*`. They expose no data | New custom migration: `ALTER EXTENSION pg_trgm SET SCHEMA extensions`, or revoke `EXECUTE` on its functions from PUBLIC. Don't edit 0004 |
| F12 | low | authz / leak | `lib/server/data/teams.ts:46-57`; `lib/server/data/reports.ts:25-30` | `lookupTeamNumber` returns any team's name, location and logo to any signed-in viewer, including company members. `createReport` accepts any non-suspended team and answers differently when the team doesn't exist | Breaks "nothing about an unapproved org is reachable". The report form doubles as an existence oracle | Return only what the join flow needs from the lookup, and make `createReport` require `status = 'approved'` (same message either way) |
| F13 | low | storage config | `supabase/config.toml:59`; `scripts/setup.ts:167`; `scripts/provision/supabase.ts:180` | `staging` allows `image/*`, which includes `image/svg+xml` | Staging is private and bytes are re-verified, so the risk is small, but it contradicts the "raster only" intent | List `image/webp`, `image/png`, `image/jpeg`, then run `npm run provision:supabase` (it compares mime lists) |
| F14 | low | security | `next.config.ts:38` | `script-src 'self' 'unsafe-inline'` | The CSP doesn't stop injected inline script. Nothing injects any today: no `dangerouslySetInnerHTML` outside the email templates, and React escapes all user text | Document the trade-off. Nonces would make every page dynamic under `cacheComponents` |
| F15 | low | deps | `npm audit` | Moderate: `nodemailer ^10.0.9` (address-parser / DoS advisories; used only by the dev SMTP transport in `lib/server/email/send.ts:3`), `fast-uri`, `glob`/`minimatch` through `react-email` | Low exposure. Production sends through Resend | `npm audit fix` (no `--force`). Consider moving nodemailer to devDependencies if production never loads it |
| F16 | low | tests | `tests/e2e/keyboard-journeys.spec.ts:179` | `await page.waitForTimeout(500)` before `toBeFocused()` | A fixed sleep that waits for the lookalike-to-real swap. It flakes under CI load | Wait for the real component (`[data-loaded]` or similar), then assert. The other sleeps are documented: `auth.spec.ts:71` (OTP `max_frequency`), `public-team.spec.ts:14` (tag-expiry resolution); `coach-journey.spec.ts:83` and `feedback.spec.ts:76` are deliberate route delays |
| F17 | nit | caching | `lib/server/data/public-team.ts:43-50` | `listPublicTeamPages` is tagged only `TAGS.teams`, which only `/api/revalidate` expires. Approve, suspend and delete call `invalidateTeam` (`app/actions/admin.ts:53`), which doesn't touch it | The sitemap can lag by `cacheLife('hours')` | Add `updateTag(TAGS.teams)` to `invalidateTeam` (it also expires every team page; probably fine at this scale), or add a separate sitemap tag |
| F18 | nit | ux-contract | `app/admin/system/page.tsx:99`; `lib/shared/schemas/pitch.ts:35`; `lib/shared/schemas/company.ts:66` | `toLocaleString()` with no locale | Message text depends on the runtime locale (shared schemas run in the browser) | `toLocaleString('en-US')` |
| F19 | nit | ux-contract | `components/app/notification-popover.tsx:123` | `formatRelative(item.createdAt)` in a client component | Rendered client-only after a fetch, so no hydration risk, but it goes against the TimeText rule | Use `<TimeText>` |
| F20 | nit | ux-contract | `app/(public)/login`, `t/[number]`, `invite/[token]`, `legal/*`, `app/dev` | No `loading.tsx` in these segments. `/invite/[token]` has inline Suspense, `/login` is static by design, and `/t/[number]` is cached | Literal breach of "every route segment has a loading.tsx". The architecture rules partly contradict it | Add `loading.tsx` to `t/[number]` and `invite/[token]`, or narrow the rule to segments that suspend |
| F21 | nit | security | `lib/server/uploads.ts:110` | The upload receipt HMAC is keyed with `SUPABASE_SECRET_KEY` | One key serves two purposes; rotating Supabase's key also voids receipts | A dedicated `RECEIPT_SECRET`. The security scan already lists that name |
| F22 | nit | tests | `tests/unit/season-and-schema.test.ts:86-101`; `drizzle/0001_rls_lockdown.sql:6` | The RLS test checks only `relkind = 'r'` and table grants. The migration comment names a nonexistent `tests/unit/rls.test.ts` | A future view, partitioned table or function grant would pass | Check `relkind in ('r','p','v','m')` and `routine_privileges`. This also covers F11 |
| F23 | nit | dead code | `lib/server/authz.ts:131` | `requireNoOrg` is used only by tests. The doc says it checks "no pending join request", but it doesn't | Misleading guard | Use it in the org-creation actions as part of F05, or delete it |
| F24 | nit | email | `lib/server/email/outbox.ts:280-287` | `markBounced` doesn't set `updatedAt` | The System page sorts and ages by `updatedAt` | Set `updatedAt: new Date()` |
| F25 | medium | scripts | `scripts/db-migrate.ts`; `scripts/provision/{supabase,resend,vercel}.ts` | Found 2026-11-30. The entry check `import.meta.url === \`file://${process.argv[1]}\`` never matches when the checkout path has a space (it is percent-encoded in the URL), so these scripts exited 0 without doing anything | `npm run db:migrate` and `npm run provision*` silently did nothing from this checkout (`Exodius FTC`) | `scripts/lib/is-main.ts` compares `pathToFileURL(resolve(argv[1]))` |
| F26 | low | storage config | `scripts/provision/supabase.ts:180`; `scripts/setup.ts:180` | Found 2026-11-30. Buckets were created with `fileSizeLimit: '10MB'`, which Storage reads as 10,000,000 bytes; the app accepts decks up to `MAX_PDF_BYTES` = 10 MiB (10,485,760). Provision compared against 10 MiB, so it never converged | A deck of 10,000,001–10,485,760 bytes passed the app's check and failed at upload | Pass `MAX_PDF_BYTES` in provision and setup |
| F27 | medium | tooling | `next.config.ts` (`experimental`) | Found 2026-11-30, caused by F01's upgrade. A `next dev` started over the Turbopack cache an earlier dev server left in `.next/dev/cache/turbopack` bumps its HMR version on every render; Next 16.4 added a check that reloads any page subscribing with a stale version ("HMR hash mismatch") | The first dev-server pages reload in a loop (279 reloads of `/login` in 12 s). QA's `/dev` and `/dev/ui` failed on CI after E2E had warmed the cache, and the first ~15 local E2E tests failed the same way | `experimental.turbopackFileSystemCacheForDev: false` until Next fixes the restore |
| F28 | low | a11y | `lib/client/lazy.ts` `refocus` | Found 2026-11-30 once F27 made every dev server cold. `refocus` tried for three frames and counted the still-mounted lookalike as "focus moved on", so a real trigger committed later than that left focus on `<body>` | A keyboard user who Tabs to the bell, account menu or mobile nav before its chunk arrives loses focus, and Enter does nothing (on a slow load) | Wait for the lookalike to leave the document, then focus its replacement |

### Phase 2 outcomes

| ID | Outcome | Commit | Note |
| --- | --- | --- | --- |
| F01 | fixed | `d568189` | `next` and `eslint-config-next` 16.4.6 (exact pin kept) |
| F02 | fixed | `1c21ff4` | `zod ^4.6.7` |
| F03 | fixed | `6815aaa` | Drain passes `noRetry` for auth rows, fails codes older than 10 min, `sendNow` reports a drain-sent code as sent. Four new outbox tests |
| F04 | fixed | `0745ca3` | One instant report email per team per 24 h, at most 5 reports emailed per 24 h. Bell is always written, digest counts open reports |
| F05 | fixed | `8032325` | `lockPersonWithNoOrg` (`lib/server/data/membership.ts`) locks the users row and re-reads both membership tables in createTeam, createCompany, acceptInvite, decideJoinRequest. The test covers the stale-viewer case; true concurrency relies on the row lock |
| F06 | fixed | `767b136` | `hasBearerSecret` (SHA-256 + `timingSafeEqual`). Allowlist entry updated |
| F07 | fixed | `4f00315` | Both subqueries name `"teams"."id"` |
| F08 | fixed | `1f52263` | Refused before storage and in the conditional update; a lost race discards the object |
| F09 | fixed | `1f52263` | `approveTeam` reads `proof_path` after its locking status update |
| F10 | fixed | `1f52263` | Verification objects stored with `max-age=0` (checked on local storage: public `max-age=31536000`, verification `max-age=0`) |
| F11 | skipped | — | Moving `pg_trgm` out of `public` changes the live database's search index and extension, for no reachable data (anon and authenticated hold no grants). Not worth the risk to directory search; revisit with F22 if the schema ever exposes functions |
| F12 | fixed | `50e1a9f`, `bab74e9` | `createReport` requires `approved`. The team lookup shows only number and name for a team that isn't approved |
| F13 | fixed | `f603c5d` | Local bucket updated and verified (SVG refused, WebP accepted). Production `staging` updated on 2026-11-30 with a targeted bucket update (not the full provision, which would also push the auth hook secret) and read back: `application/pdf, image/webp, image/png, image/jpeg` |
| F14 | skipped | — | Nonces would make every page dynamic under `cacheComponents`. No injection sink exists |
| F15 | fixed | `cfb62de` | `npm audit --omit=dev`: 0 vulnerabilities. The 4 moderate left are dev-only (drizzle-kit → esbuild) |
| F16 | fixed | `f2e2c52` | Waits for the real Radix trigger (`data-state`), which the lookalike lacks |
| F17 | fixed | `c926ddb` | New `team-pages` tag on the sitemap list, expired by every admin team decision |
| F18 | fixed | `207f33f` | |
| F19 | fixed | `207f33f` | |
| F20 | fixed (rule) | `0f615de` | Rule narrowed. `/t/[number]` must not get a `loading.tsx` (it would turn the dev 404 into a streamed 200), and `/invite/[token]` already has inline Suspense |
| F21 | skipped | — | A new `RECEIPT_SECRET` would void every upload receipt issued before the deploy, mid-upload. Low value: the current key never leaves the server |
| F22 | skipped | — | Widening the RLS test to `routine_privileges` fails while `pg_trgm` sits in `public` (F11) |
| F23 | fixed | `0f615de` | Doc comment corrected; the guard is kept (the authz matrix tests it) |
| F24 | fixed | `86bb6de` | |
| F25 | fixed | `41f2029` | `npm run db:migrate` now prints "Migrations applied to 127.0.0.1"; provision dry runs plan real work. Unit test covers a path with a space |
| F26 | fixed | `3976e3f` | Production buckets set to 10,485,760 bytes on 2026-11-30 (targeted update, read back); `provision:supabase --dry-run` now reports all three buckets as configured |
| F27 | fixed | `8af8771` | On PR 17's branch. Over a stale cache, three dev restarts with the fix kept `hmrVersion` at 0 with one load per page. A CI diagnostic (E2E, then the QA demo project, with `hmrVersion` logged every 10 s) showed it at 0 until `/dev` first rendered, then rising ~3/s |
| F28 | fixed | `cfc4fd1` | `keyboard-journeys` focus test on a cold dev server: 2 of 3 runs failed before, 3 of 3 passed after (with `mobile.spec.ts`, 8/8 each run). First-load JS budgets still met |

### Needs decision

Decided 2026-11-30: build the suggestions below. D1 `4c3dc93` (rejected-pitch banner says when the slot frees up), D2 `acedc0a` (renames and new decks from approved orgs in the daily summary), D3 `4c3dc93` (copy states the midnight-UTC boundary; Terms unchanged), D4 `bab74e9` (rejected teams take no join requests).

| ID | Location | Question | What I'd choose |
| --- | --- | --- | --- |
| D1 | `lib/server/schema.ts:327`; `lib/server/data/admin-review.ts:461` | An **admin-rejected** pitch keeps the team × company × season slot, because the index excludes only `withdrawn`. Is that intended? Today a team whose pitch was rejected can't pitch that company again until Sept 1 | Keep it: rejection is final and "send back" exists for fixable pitches. Say so on the rejected-pitch page |
| D2 | `app/actions/team.ts:111`, `:134`, `:145`; `app/actions/company.ts:57`, `:81` | After approval, a team's summary, deck, logo and name (and a company's profile) change without another review, and the changes go straight to `/t/[n]` and the directory | Keep editing open, but put material changes (name, deck) in the admin digest. A full re-review would stall live orgs |
| D3 | `lib/shared/season.ts:9-12` | `pitchSeason` uses UTC, so 8 pm ET on Aug 31 already counts as the new season | Keep UTC (one global rule; FTC is international). State it in the help copy |
| D4 | `lib/server/data/teams.ts:293-314` | Join requests are accepted for draft, pending and rejected teams. That is probably intended (a co-coach joins during setup), but it conflicts with "nothing about an unapproved org is reachable" | Allow draft and pending, refuse rejected, and limit what the requester sees (as in F12) |

## Ruled out (checked, fine)

- **Action shape:** every server action is `defineAction` (zod first) with a guard first. `tests/unit/authz-coverage.test.ts` enforces this, and its allowlist has a stale-entry test (`:412`). The public entries (BotID, webhooks, cron Bearer, dev-only, sign-out) each name and assert the check they do instead.
- **Rest of the action shape:** mutations use `inTransaction`, audit, in-app notification, `enqueueEmail` and `scheduleDrain`. They return `Result`, and nothing throws to the client (`lib/server/result.ts:107-133`, with `unstable_rethrow` for Next signals). A grep found no `onClick` that calls an action directly (a pattern search, not a full component review). Authed pages are dynamic, so not calling `revalidateTag` there is correct.
- **Public cache invalidation:** every team and company profile, logo, deck, approve, reject, suspend and delete action calls `updateTag` for the team or company tags (`app/actions/admin.ts:53-61`, `team.ts`, `company.ts:38`).
- **RLS:** all 14 tables call `.enableRLS()`. `0001` revokes grants and default privileges from anon/authenticated. Migrations 0002–0006 add no tables, views, policies, grants or SECURITY DEFINER functions. Storage buckets have no policies.
- **IDOR:** every team-side and company-side data function scopes by `viewer.team.id` / `viewer.sponsor.id`, and admin functions sit behind `requireAdmin`.
- **Contacts:** snapshots are returned only for `matched`, only to the owning org (`lib/server/data/pitches.ts:460`, `inbox.ts:165`). `InboxPitch.teamEmail` is a delivery state (`failed`/`delayed`), not an address.
- **Proof screenshot:** `signedProofUrl` (15 min) is its only reader, behind `requireAdmin` (`admin-orgs.ts:209`). Team profiles expose only `hasProof`. Approving or deleting a team deletes the object (apart from F08–F10).
- **One owner:** owners can't be removed (`teams.ts:237`, `company.ts:208`) and can't leave. Transfers demote before promoting under a row lock. Admin removal promotes the longest-standing member. A partial unique index backs all of it.
- **Suspension:** `loadViewer` maps `teams.suspended_at` to `suspended`. `requireViewer`, `requireTeamMember` and `requireSponsorMember` block suspended users, teams and companies. Membership mismatches return `NOT_FOUND`.
- **State machines:** org, pitch, report, invite and join-request transitions are `UPDATE … WHERE status IN (…) RETURNING`, and zero rows maps to `CONFLICT` (`admin-orgs.ts:109`, `:240`; `admin-review.ts:443`; `pitches.ts` submit, withdraw and delete; `inbox.ts:258`, `:274`; `account.ts:96`). The season rule is in the DB, and withdrawing frees the slot (the index excludes `withdrawn`; `WITHDRAWABLE_STATUSES = in_review, changes_requested, sent`).
- **Outbox (apart from F03):** budgets are 100/90/90/90 (`outbox.ts:34`). Backoff is 1, 2, 4, 8 min with 5 attempts (`:39`). Rows are claimed with `FOR UPDATE SKIP LOCKED`, sensitive payloads are scrubbed on sent or failed, and the Resend idempotency key is the outbox id (`lib/server/email/send.ts:79`). No code sends email outside the outbox. Each cron job writes its own `cron_runs` row (`jobs.ts:42-54`) and is safe to run twice.
- **Uploads:** bytes are re-verified by magic number and pdf-lib page count, with ≤5 pages and ≤10 MB checked on the server (`uploads.ts:39-52`). The server picks the content type and a fresh name. Staging paths must match `{prefix}/upload-{uuid}.{ext}`. Deck receipts are HMAC-signed and compared in constant time. The DB also enforces `pdf_pages` 1–5 and `pdf_bytes` ≤10 MB. `staging` refuses `text/html`. `download()` is used only on private buckets.
- **Auth:** code-only sessions (`amr` must include `otp`/`magiclink`, `viewer.ts:104`), so Supabase's open password signup can't mint a usable session. The security scan's non-goal grep covers the absence of OAuth, MFA and password paths. `/api/dev/sign-in` and the dev actions 404 unless `devToolsEnabled()` plus `assertDevTools()`. `safeNext` refuses `//`, `/\`, control characters, `/login`, `/auth/`, `/api/`.
- **Webhooks:** the Supabase hook and Resend use Standard Webhooks signature verification (`lib/server/webhooks.ts`).
- **SSRF:** FIRST and FTCScout hosts are fixed constants with numeric input and 4 s timeouts.
- **Headers:** CSP (`frame-ancestors 'none'`, `object-src 'none'`), HSTS preload, nosniff, Referrer-Policy, Permissions-Policy and `X-Frame-Options: DENY` are set, and `poweredByHeader` is off. Proxy only refreshes the session and sets `x-pathname`.
- **URLs:** website and LinkedIn normalizers allow only http/https and refuse credentials (`lib/shared/url.ts:9`, `lib/shared/company.ts:44`), so there are no `javascript:` hrefs.
- **Copy:** no hardcoded support email (all `SUPPORT_EMAIL`). The banned words appear only on the admin System page (ops notes) and in the privacy policy's subprocessor list, which must name Supabase. `FIRST_DISCLAIMER` renders in `components/app/public-chrome.tsx` and `components/home/lower.tsx`.
- **QA routes:** every route in `app/**/page.tsx` appears in `tests/qa/routes.ts`. Every workspace page exports `instant = false`. DB route handlers call `await connection()` (the webhook routes call it after signature verification, before the DB).

## Gate results

### Follow-ups (2026-11-30, branch `audit/followups-2026-11-30`)

PR 17 (phases 1–3 plus F27) merged to `main` as `6f561a0` once CI was green, and production deployed. Live checks after the deploy:
`/api/health` 200 with the database up, `/`, `/login`, `/sitemap.xml` 200, `/dev` 404, and `/t/99999` the soft 404 (200 + not-found
page + `noindex`) the production build is meant to serve.

Local gate on the follow-up branch (DB host `127.0.0.1` confirmed first):

| Gate | Result | Output summary |
| --- | --- | --- |
| `npm run check` | **pass** | Vitest 194 passed |
| `npm run build`, `security:scan`, `email:preview`, `knip` | **pass** | |
| `npm run e2e` | **pass after fix** | 87/88 in 3.1 min (the reload loop had pushed earlier runs past 9 min). The one failure was F28, fixed in `cfc4fd1` and rerun on cold dev servers: keyboard and mobile specs 8/8, three runs |
| `npm run qa` | **pass** | 603 passed, 0 of 600 with failures, `/dev` and `/dev/ui` included |
| `npm run perf` | **pass** | Every budget met, rechecked (bundles) after `cfc4fd1` |

### Phase 3 (after patching, `86bb6de`)

Run on 2026-11-29 against the local stack (`npm run setup`; DB host confirmed `127.0.0.1` before each DB-touching command).

| Gate | Result | Output summary |
| --- | --- | --- |
| `npm run check` | **pass** | typecheck, lint (0 warnings), Vitest 188 passed |
| `npm run build` | **pass** | Warns that `cacheComponents` is on without a `partialPrefetching` option (Next 16.4 deprecation; follow-up) |
| `npm run security:scan` | **pass** | No secrets in build output; anon REST reads nothing from 14 tables, insert refused (401); `/dev`, `/dev/ui`, `/api/dev/sign-in` 404; no non-goal leftovers in 292 files |
| `npm run knip` | **pass** | nothing reported |
| `npm run email:preview` | **pass** | every template and long variant |
| `npm run e2e` | **pass** | 88 passed. The dev server logged one `[auth] signInWithOtp failed 500` during the run; no test failed |
| `npm run qa` | **pass** | 603 passed (8.6 min). The first full run had 6 failures on `/dev` and `/dev/ui` (anonymous: `page.addStyleTag … appendChild` on null, "Execution context was destroyed"); a targeted rerun passed 7/7 and the full rerun passed. Not flaky: the Next 16.4 upgrade caused it (F27), and it failed QA on CI for PR 17 twice. Screenshots checked: pitches setup checklist, admin System, team setup with proof upload |
| `npm run perf` | **pass** | Lighthouse `/`, `/t/31579`, `/login`: perf 95/98/98, a11y 100. Queries ≤5, render p95 ≤16 ms, `saveDraftAction` p95 23 ms. "Every performance budget is met." |
| `npm audit --omit=dev` | **pass** | 0 vulnerabilities |

Not run: `npm run qa:clicks` (not in the brief's gate list).

### Phase 1 (before patching; Docker down)

Run on 2026-11-29 on this branch. Local DB host was confirmed as `127.0.0.1` in `.env.local` before running anything.

| Gate | Result | Output summary |
| --- | --- | --- |
| `npm run typecheck` | **pass** | `✓ Types generated successfully`, tsc exit 0 |
| `npm run lint` | **pass** | eslint `--max-warnings 0`, exit 0 |
| `npm run test` (Vitest) | **fail (environment)** | `Test Files 15 failed \| 9 passed (24)`, `Tests 98 failed \| 79 passed (177)`. Every failure is `connect ECONNREFUSED 127.0.0.1:54322` (Docker down); no assertion failures. Not a valid result until the stack is up |
| `npm run knip` | **pass** | exit 0, nothing reported |
| `npm audit --omit=dev` | **fail** | 7 vulnerabilities: 1 critical (next), 1 high (zod), 5 moderate (nodemailer, fast-uri, glob, minimatch, react-email via glob). See F01, F02, F15 |
| `npm run security:scan` | **blocked** | Started the production server on :3100 (`Build is up to date`, `Ready in 104ms`), then hung: `waitForServer` polls `/api/health`, which returns 503 with the DB down. Stopped after ~5 min. No result |
| `npm run e2e` | **not run** | Needs the local Supabase stack and Mailpit |
| `npm run qa` | **not run** | Same |
| `npm run perf` | **not run** | Same, and the query-count server needs the DB |

To get real results: start Docker, run `npm run setup` (local only), then rerun the full gate.
