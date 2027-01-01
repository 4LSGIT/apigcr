# YisraCase — AI Context Document
# Last updated: 2026-09-14 — compressed to skeleton form (~900 lines from ~3,100); §0 deltas folded into body; per-column facts moved to schema COMMENTs in ref/database.sql

<!-- ================= CURRENCY ================= -->
<!-- Reviewed-through: ffe3101 (docs review #5, 2026-12-27). This doc is a   -->
<!-- SKELETON: what each subsystem is + the non-guessable invariants +       -->
<!-- pointers. Depth lives in manual/, schema truth in ref/database.sql      -->
<!-- (read its COMMENTs), route truth in ref/routes.md, working rules in     -->
<!-- CLAUDE.md, deferred work in ref/plans.md.                               -->
<!-- KNOWN MISSING SECTIONS (no debt key holds these; this is the list): e-sign, -->
<!-- portal, YisraForms/templates, reports, pipeline engine, document sync,  -->
<!-- booking landings. manual/ is authoritative for those meanwhile.        -->
<!-- CONSCIOUS DEFERRALS (review #5, fold 2026-12-28): §0 holds 46 entries  -->
<!-- (~1,050 lines). Folded, entries verbatim: Casey v2 (§33), hosts /       -->
<!-- addresses / front door (§41), Brands (§42), AUTO_UI (§6), the create    -->
<!-- idempotency rule (§4). The mailbox (S2/S3/S5/S-PH) and comms entries    -->
<!-- stay while migadu-native is open; the court, forms/sync-bus (11-11..14) -->
<!-- and Sept (G2/G4/W1/DBKQ/FIL1/Manage/SYNC-1) entries wait for the        -->
<!-- sections above.                                                         -->
<!-- Doc-debt queue: scratch ns=docs. File doc≠code divergences there at    -->
<!-- discovery; each arc fixes its own before it closes (CLAUDE.md,         -->
<!-- Living documentation). A DOCS_REVIEW.md run, on request, updates this. -->
<!-- ============================================ -->

## 0. RECENT DELTAS AWAITING A SECTION HOME

*Entries live here only until their subsystem section exists (see coverage
gaps above); everything else from the September delta pass is folded into the
body. Governing migrations in `ref/migrations/`.*

- **A booking that creates a case; share images (12-28; leads L1b — manual 06 chapter 4 "A
  booking that creates a case" and "How a booking link looks when it is shared"):**
  `booking_views.create_case_type` (NULL = off) makes every booking on the view belong to a
  case. `routes/booking.js` `bookingCase` runs inside `bookUnderLock`, AFTER the slot
  re-check and BEFORE `createAppt` — `createAppt` freezes `trigger_data.case_id` for the
  reminder sequences from its argument, so a case added afterwards is never seen by them.
  Invariants: (1) reuse is `intakeService.findIntakeCase` with `{ caseType }` only (latest
  stage a non-terminal stage of the intake template; live: every intake stage but
  `dead_lead`; AND `cases.case_type` the view's, since leads L1c — a lead of another type
  or of none is not joined; the same function with no `caseType`, as `intake_case` calls
  it, stays cross-type), else a NEW case
  via `intakeCase` `duplicate:'duplicate'` — never the same-type find, because booking
  identity can be a phone number alone; (2) a case that cannot be had REFUSES the booking
  (no appointment, alert `booking_case_failed`, severity error) — never a case-less
  appointment on a view that asks for one; a type the firm has removed is that path;
  (3) nothing is created on a lost slot or a fake-success answer (honeypot, too fast, rate
  limit) — the call sits below all of them; (4) the type is checked against `fe-case_types`
  on the server at save (`lib/caseTypeVocab.js`; an unchanged stored value is kept) and
  again at booking; (5) a case the booking CREATES is stamped with the view's brand
  (`cases.brand_id`, via `intakeCase`'s option `brandId` — never its `body`, which is a
  request body on `POST /api/intake/case`); a joined lead keeps its own; a brand
  `brandService.stampable` refuses (status 400) gives an unbranded case and a
  `booking_case_brand` warning, never a refused booking (leads L1c). `share_image_url` on
  `booking_views` and `brands` (`lib/shareImageUrl.js`: https, never an SVG) feeds
  `lib/shellMeta.js` `previewImage`: view's share image, brand's, then a logo that is not
  an SVG — an SVG logo alone means NO `og:image`. Migration `scripts/leadsL1bMigrate.js`
  (three nullable columns) runs BEFORE the backend: `brandService` and the views API write
  the columns by name, so a save 500s without them; reads tolerate their absence.
- **Questions on a booking view (12-28; leads L2a — manual 06 chapter 4 "Questions on a
  booking page" / "Questions and answers"):** `booking_views.questions` (json, NULL = none)
  holds up to five questions; `lib/bookingQuestions.js` is the ONE judge of their shape
  (views API on save, `routes/booking.js` `loadView` on read → `view._questions`, the POST).
  Invariants: (1) a visitor's value is proven `typeof 'string'` before any length, trim or
  compare, the `answers` object's key count is capped before it is read, an unknown id is
  refused, text past its limit is refused and never cut; (2) answers are judged AFTER the
  fake-success drops and BEFORE `resolveBookingContact` — a refused answer creates no
  contact; the refusal is `400 invalid_answers` / `missing_answer`, a code only, nothing
  typed is echoed; (3) `/config` sends the keys `forPage` NAMES (`id, label, type,
  required, options`), never the stored object — a key added to a stored question later
  (L2c's `field_entity` / `field_key`) does not reach the public page by itself; (4) `createAppt`'s `intake`
  argument is the snapshot `{v, view_id, view_slug, questions:[{…, answer}], typed_phone?, consent?}`:
  stored in `appts.appt_intake` by its OWN `UPDATE` on the transaction connection right
  after the `INSERT` (the INSERT's binds are read by position in tests and do not move),
  its lines added to the creation log entry (`Intake N: <label>`), its answers handed to
  the view hook as `answers` (`created` only, only when something was asked); never
  appended to `appt_note`; `appt.created`'s `data` is the re-read row, so it carries
  `appt_intake`; (5) `snapshot` is NULL when there is nothing to record (the view asks
  nothing, shows no consent wording and no typed number is kept), so an ordinary booking never names `appt_intake`;
  a view that asks questions stores one even when every answer is blank; every other
  caller of `createAppt` — staff, a reschedule or rebook successor — stores NULL; (6) it is a visitor's TEXT: `book.html`, `apptform2.html`'s
  "Intake answers" block and the log table write it with `textContent` / `escText` — a
  new reader does the same; (7) a stored list that fails the rules is ignored (the page
  books without asking) with a `booking_view_questions_invalid` alert, never a dead page;
  (8) `resolveBookingContact` returns `matchedBy` (`token | phone | email | created`); on
  `email` the typed number goes into the snapshot as `typed_phone` and the contact's phone
  is NOT changed. Migration `scripts/leadsL2aMigrate.js` (two nullable json columns,
  `ALGORITHM=INSTANT`) runs BEFORE the backend: a booking on a view that asks questions
  (or with a typed number to keep) writes `appt_intake` and would 500 without it, as would
  any save of a view. Neither column is in `lib/reportSchema/manifest.js`.
- **An answer saved to a custom field (12-28; leads L2c — manual 06 chapter 4 "Questions on
  a booking page" / "An answer saved to a custom field"; the writer side is §36):** a
  stored question may carry `field_entity` (`contact | case`) + `field_key` (a `cf_` key), both or neither, inside `booking_views.questions` — no
  migration. `lib/bookingQuestions.js` judges the shape; `services/bookingFieldService.js`
  holds the registry and writer side and `FIT`, the whole type table (`yes_no → boolean`,
  `choice → select | text`, `short_text → text`, `long_text →` nothing). Invariants: (1)
  the mapping is the view's configuration: `forPage` does not name it, the POST never
  reads one, and no config, refusal or success body differs with a mapping, a fill or a
  value on file; (2) on save `checkMappings` reads `field_defs` FRESH: exists, active,
  fits, has no `default_value`, a case field needs `create_case_type`; a stored mapping on
  a question unchanged in id, type and options is kept without asking (a retired field must
  not make the view unsaveable); (3) FILL-EMPTY ONLY, decided by the writers under the
  row lock (`{ customFillOnly: true }`, user 0, `source: 'booking_page'` for a case) — a
  value on file is never replaced, by a booking or by a race with a staff save; (4) `fill`
  runs in `bookUnderLock` after the case and BEFORE `createAppt`, outside the
  appointment's transaction, and never throws: a booking cannot fail or roll back on it,
  and the outcome rides the snapshot (`questions[].field {entity, key, label, outcome,
  reason?}`) and the creation log entry (`Intake N field`) in the appointment's one
  transaction — no second write; (5) outcomes `filled | same | differs | no_answer |
  not_written` (`matched_by_email | invalid | stale | failed`); a visitor matched by EMAIL
  only writes nothing to the contact or to a lead that already existed (a case this
  booking opened is written); (6) alerts: `booking_field_review` (warning, ONE per booking,
  fields named, never an answer), `booking_view_field_stale` (error; the page still
  books), `booking_field_write_failed` (error); (7) no code path creates a field. Left:
  `ref/plans.md` "From the leads arc — L2".
- **Text message consent on a booking view (12-28; leads L2b — manual 06 chapter 4 "Text
  message consent"; the ledger side is §38):** `booking_views.sms_consent_mode` (NULL |
  `notice` | `required`) + `sms_consent_text` (plain text, 600, required with a mode);
  `lib/bookingConsent.js` is the ONE judge (views API on save, `loadView` → `view._consent`,
  the POST's tick); no wording ships in code. Invariants: (1) **a public form never undoes
  an opt-out** — the booking's opt-in is written only when neither the state (SMS `all`)
  nor the row flag says opted out, read under the row lock; (2) **no opt-out oracle** —
  `texts_off` / `texts_off_line` exist only in the response to a booking that was really
  made; `/config`, slots, every 400 and `successBody` (the fake-success drops) read no
  consent state; (3) **the ledger write is for the contact's OWN number only** —
  `matchedBy` phone / created → the typed number, token → `contacts.contact_phone`, email
  → NONE; and its ACTIVE `contact_phones` row must belong to that contact; (4) the tick is
  proven a boolean before it is read (`400 invalid_consent`), `required` needs the literal
  `true` (`400 consent_required`), both before any contact is looked up; (5) the evidence
  is the snapshot's `consent` block, written in the appointment's transaction, so a mode
  always stores a snapshot; the ledger write (`services/bookingConsentService.js`
  `afterBooking`) is AFTER the commit in its own transaction, awaited, never throws — a
  failure leaves the appointment and raises `booking_consent_ledger_failed`; (6) `/config`
  sends `sms_consent: {mode, text}` or null, nothing else; the wording is TEXT on
  `book.html`, the editor and `apptform2.html`; (7) a stored pair that fails the rule shows
  nothing with a `booking_view_consent_invalid` alert. An opted-out booker: the appointment
  is made, the booked screen and the confirmation email say START turns reminders back on
  (a full page with a redirect shows a Continue link in place of leaving), one
  `booking_texts_off` warning per contact (`group_key`). Migration
  `scripts/leadsL2bMigrate.js` (two nullable varchar columns + the `appt_intake` comment,
  `ALGORITHM=INSTANT`) runs BEFORE the backend: any save of a view names both columns.
- **Visits to a booking page are counted (12-28; leads L3a — manual 06 chapter 4 "Counting
  visits to a booking page" / "Visits"):** `book.html` reports one visit per page load,
  after `/config`, to `POST /api/book/:slug/visit` (`routes/booking.js` →
  `services/pageVisitService.js` → table `page_visits`); `lib/pageVisit.js` is the ONE
  judge of what a page may say. Invariants: (1) **the privacy contract is the schema** —
  `page_visits` has no column for an IP, a user agent, a URL, a click id or a contact, the
  page reads a FIXED list of names from its own address (`src`, three `utm_`, `gclid` /
  `fbclid` as a flag or the word in `ad`, the referrer's HOST) and never `c`; a new stored value is a column, a
  comment and a line in `cleanVisit`, in one slice; (2) **one answer** — `200 { v }` for a
  counted visit, an unknown / inactive view, an oversize body, the limiter (30 / min / IP,
  its own bucket) and a failed write; only the first stores, and no caller can tell;
  (3) every body value is proven a string and capped before any use, a bad one is dropped,
  never a 400; kind, view, host and time are the server's; (4) `visitor_day_hash` is
  `visitorDayHash()` and nothing else — HMAC of address + user agent under a random key per
  UTC day (`page_visit_salts`, made by `INSERT IGNORE` then read, kept two days, sensitive
  tier), 16 hex; swap the rule there; (5) the page never waits for the report and a failed
  one changes nothing; the token stays in a JS variable; (6) the path is under `/api/book/`
  because a brand's host on someone else's site routes that prefix already
  (`PUBLIC_ROUTE_PATHS`) — a visit route for another kind of page needs a prefix that is
  routed there too; (7) a failed write is ONE `page_visit_write_failed` warning a day
  (`dedup_key`). Not counted: link previews and robots that run no script, the dead-link
  state; the shell GET counts nothing. `appt_id` is unwritten. Migration
  `scripts/leadsL3aMigrate.js` (two CREATE TABLEs, `--database` per
  tenant schema) runs BEFORE the backend; deployed first, the page books and visits go
  uncounted. Left: `ref/plans.md` "From the leads arc — L3".
- **The counts of a booking page, for staff (12-28; leads L3b — manual 06 chapter 4
  "Reading the numbers" / "The counts"):** `GET /api/booking-views/stats?days=7|30|90`
  (`routes/api.bookingViews.js`, the list's gate, declared before `/:id`) →
  `services/bookingStatsService.js`, read-only, no migration; Booking Manager shows
  visits → booked per view and a Sources dialog. Invariants: (1) **visits and bookings are
  two counts, not a funnel** — nothing links a row of `page_visits` to an appointment until
  L3c, so the share can pass 100% and the page says so; never present it as a conversion
  rate; (2) a booking is `appt_view_id` + `rescheduled_from_appt_id IS NULL` +
  `appt_create_date` in the window, EVERY status — a canceled booking happened, a
  reschedule successor is not a new one; (3) `visitor_days` = `COUNT(DISTINCT
  visitor_day_hash)` + one per NULL hash — per UTC day, never people; (4) the window starts
  at the firm's midnight, worked out ONCE by the database (`CONVERT_TZ` with the zone bound
  from `firmTz()`, named zones required) and handed on as a UTC instant — both compared
  columns are UTC (`visited_at`, and `appt_create_date` = `NOW()` on a UTC session); a NULL
  boundary is refused (`BOOKING_STATS_NO_WINDOW`), never read as "no rows"; (5) **every
  visitor-typed value is cut by the engine** (`ROW_NUMBER()` per view: 50 tags, 10 of each
  utm value / referring host / ad / served host), with `none` and `other` so each list sums to the view's
  total — a new breakdown follows that shape; (6) a booking's tag comes from
  `lib/bookingSrc.js` `apptSourceTag` (the inverse of `composeApptSource`, which lives there
  too now), never from string functions in SQL; (7) the page reads the counts APART from
  the list (a failure is a dash in each cell) and writes every value with `textContent` —
  `src`, utm values, `ref_host` and `host` are a visitor's own text. The answer's `host`
  list (the host a visit was served on) is the dialog's "By host". A landing page's visits
  are read by the same statements under another kind (the entry after L3d-1 below). Left:
  `ref/plans.md` "From the leads arc — L3".
- **An appointment keeps the visit it was booked on (12-29; leads L3c — manual 06 chapter 4
  "Where one appointment came from" / "The visit a booking was made on"):** `book.html`
  sends the visit's token as `visit`; `pageVisitService.findBookingVisit` (text + shape
  proven before the bind, same view, `kind` booking, `appt_id IS NULL`, 24 h) → the
  attribution object → `apptService.createAppt({ attribution })`, which under a SAVEPOINT in
  the appointment's transaction claims the row (`UPDATE page_visits SET appt_id = ? WHERE
  id = ? AND appt_id IS NULL`) and, only on one changed row, writes `appts.appt_attribution`
  (`{v, visit_id, visited_at, host, src, utm_source, utm_medium, utm_campaign, ref_host,
  ad}`). Invariants: (1) **`visit` never fails a booking and never changes its answer** —
  every kind of unusable value reads as none, so the key is no oracle for tokens; (2) the
  copy is of the STORED visit, never of the request; never the token or
  `visitor_day_hash`; (3) **one visit ↔ one appointment** — the conditional UPDATE is the
  rule, a second booking waits on the row lock and books with NULL (or takes the visit if
  the first rolled back); (4) both statements are fail-soft: a throw rolls back to the
  savepoint, the appointment is made, one `booking_attribution_failed` warning per UTC day
  — so the code is safe on a tenant schema still owed the migration, but nothing is
  stored there; (5) only `routes/booking.js` passes `attribution` — `POST /api/appts` pins
  it null AFTER the body spread, and a new caller of `createAppt` joins the sweep in
  `tests/leadsL3c.appt.test.js`; (6) a reschedule successor / manage rebook has none;
  `appt_source` is unchanged; (7) shown as text only (`apptform2.html` "Came from",
  `textContent`). `appt.created` data carries `appt_attribution`; the view hook's `created`
  payload carries `attribution`. Not in the report manifest (L3e). Migration:
  `scripts/leadsL3cMigrate.js` (one INSTANT `ADD COLUMN`, `--database` per tenant schema)
  runs BEFORE the backend deploys.
- **A landing page counts its visits and carries its source into a booking (01-01; leads
  L3d-1 — manual 06 chapter 6 "Every live page counts its visits"):** `servePage`
  (`routes/pageLanding.js`, the ONE sender of a page's HTML: `/p/:slug`, a root slug, an
  address) sends the stored HTML through `lib/pageBeacon.js` `inject`, which adds one inline
  `<script data-yc-visit="<slug>">`; the script posts to `POST /p/:slug/visit` (same file →
  `pageVisitService.recordVisit`, `kind` `page`, `target_id` = `pages.id`). No migration.
  Invariants: (1) **the tag goes at the document's opening and nowhere else** — after the
  doctype / `<html>` / `<head>` when they lead the document, found by a one-pass reader of
  that opening only; an opening it cannot read exactly (unterminated comment or tag, odd
  attribute syntax) means the page is served AS STORED, uncounted — never search the
  document for `</body>` (a script's string holds one) and never guess; (2) inline, not a
  file: a file is a new line of the landing allowlist AND a route on every path-routed
  brand host before the deploy; the script text must never contain a closing script tag or
  a comment opening (checked at load); (3) the script names its page by the slug the
  server wrote (an address does not say which page it serves; a live slug is public) and
  posts to `location.origin` — never a host name from the server, so it works on every
  public host and under a `<base>`; (4) the route is the booking visit route's twin — ONE
  answer `200 { v }` for a counted visit, an unknown / draft slug, an oversize body, the
  limiter (30 / min / IP, its own bucket) and a failed write (the same
  `page_visit_write_failed` row a day) — and reads no key; (5) its line in `landingAllowed`
  (`PAGE_VISIT_RE`, POST only) stands BEFORE the `/p/` prefix line, is pinned with its
  route in `tests/frontDoorScript.test.js`, and is copied into the front-door stand-in
  (`scripts/front-door/stubCloudflareApi.js` `landingHostAnswer`); a portal host answers
  it 404; (6) **the carry**: the page's own `src` / three `utm_` / the ad flag (as
  `ad=google|facebook`, never a click id) are added to SAME-ORIGIN `<a href>` /
  `<iframe src>` whose path is `/book/<slug>` or `/b/<slug>`, or that the author marked
  `data-yc-carry`; a value the link has is kept, `c` is never read or written, the result
  is written root-relative; `book.html` `visitValues` reads `ad` for this; (7) one report
  per load whatever the page holds (`window.__ycVisit`): a copy pasted in from another
  page's served source is inert. A booking view's counts are still `kind` `booking` only —
  a page and a view can share an id. Left: `ref/plans.md` "From the leads arc — L3".
- **The counts of a landing page, for staff (01-01; leads L3d-2 — manual 06 chapter 6
  "Reading a page's visits"):** `GET /api/pages/stats?days=7|30|90`
  (`routes/api.pages.js`, the page list's gate, declared before `/:id`) →
  `bookingStatsService.pageStats`, read-only, no migration; Landing Pages shows visits ·
  visitor-days per page and a Sources dialog, and both Sources dialogs have "By host".
  Invariants: (1) **one set of statements for both kinds** — `WINDOW_SQL`, `VISITS_SQL`
  and `BREAKDOWN_SQL` are the booking page's own, with the kind a bound value (`booking` →
  `booking_views.id`, `page` → `pages.id`); `readWindow` / `visitReads` / `fold` /
  `valueList` are shared, so a definition (visits, visitor-days, the window, the cut)
  changes in one place; a third kind of page is a third caller, never a copy; (2) a visit
  is never read under the other kind — a page and a view share ids; (3) `counting_since`
  is the first visit **of the bound kind** (landing pages were counted later than booking
  pages); its `?` stands BEFORE the zone's in the statement — a scripted database does not
  notice the two binds swapped, `tests/leadsL3d2.mysql.test.js` does; (4) a page has no
  bookings: its answer is `pages: [{ id, slug, visits, visitor_days, src, utm_source,
  utm_medium, utm_campaign, ref_host, ad, host }]`, each list `{ none, top ≤ 10, other }`
  summing to the page's visits, one entry per row of `pages` (drafts too; a visit to a
  deleted page is nowhere); (5) the route's 500 is a fixed sentence (the pages API's
  style), not the error's message; (6) the pane reads the counts APART from the list, and
  the list re-renders from `state.stats`: every outcome of the read (an answer, a failure,
  a new request) replaces it before the repaint, so a failed read is a dash in every
  cell, never a zero and never the last window's count; every value is written with
  `textContent`. Left: `ref/plans.md` "From the leads arc — L3".
- **Legacy routes deleted (12-24):** the `api.temp.dropbox` and `api.temp.zohosign` provider
  proxies (`temp.dropbox` / `temp.zohosign` retired from `KEY_SCOPES` — inert in a stored row,
  like `temp.ringcentral`; no key held one since 2026-12-03; `api.temp.clio.js` and `temp.clio`
  STAY, Fred 2026-12-24), `routes/ringcentral.js` (the legacy
  SMS/MMS shims — `legacy_route_log` never recorded a hit) and the never-mounted
  `routes/renaReminder.jsx`. `lib/legacyTrap.js` and `legacy_route_log` STAY: `routes/cal.js`
  `/isWorkday` still wears the trap and an outside curl hits it daily.
- **Court document filing (12-25; court-docs arc S1–S3b — manual 05-Subsystems/10
  "Filing downloaded court documents" is the operator view):** `services/courtDocFilingService.js`
  `sweep()` (internal function `court_docs_sweep`, CTA-denied) reads the PDFs directly in
  `court_docs_inbox_path`, identifies each by `lib/courtDocName.js` and moves it to its case
  folder's Docket subfolder, logging to `court_docket_entries` / `court_doc_files`
  (`ref/migrations/2026-12-24_court_docs_tables.sql`). Invariants: (1) live only when the
  caller passes `dryRun:false` AND `court_docs_filing_enabled` is exactly `'1'` — a dry run
  moves nothing and writes no row; (2) nothing is deleted, a filing move never autorenames
  (a taken name is `name_taken`, a person's call), and the sweep never creates a CASE
  folder — an unbound case is `no_case_folder` (adversary proceedings live in a subfolder
  no record names); (3) the file row is `moving` with `to_path` BEFORE the move and the
  next run settles it from the provider's `stat` (the handle is move-stable) — a move that
  THROWS is settled by `stat` too, since a lost answer is not a failed move (on storage that
  hands out keys both read the file's `documents` row instead: §27, D5c-2e-3); (4) identity
  is the docket key `case#doc[-att]`, taken from the footer stamp whose "Page 1 of N"
  equals the file's page count — extracted text does not keep a re-filed document's stamps
  in order, so "last stamp on page one" is only the fallback, and another entry stamped
  later than the winner, or district-court `PageID.` text, makes it `mixed`; the same key comes from a
  notice email (`parseNef`) and `court_docket_entries.docket_key` is UNIQUE, which is the
  dedup between the email pipeline and the files; (5) one run at a time, `lib/dbLock`
  base `court_docs_sweep` on one pinned connection; (6) a docket number or a claim number comes
  from the court's stamp and nowhere else — no AI answer supplies one, or decides which
  document a file is or where it goes; the one thing an AI answer completes is a stamped
  claim's NAME (its creditor), and that claim is then filed.
  Titles are rule-made from the notice's
  docket text (no AI); no notice or no title = `no_notice`, retried, never a made-up name. The
  notice lookup reads all of `email_log` (no usable index, ~0.1 s at 55k rows), once per case
  and window per sweep. PROOFS OF CLAIM carry the claims register's stamp (`currentClaimStamp`;
  `pickStamp` settles a file with both kinds): key `case#Cl<claim>[-<part>]` in the same
  `docket_key` columns (never equal to a docket key), entry row `doc_no` 0 / `att_no` = Part,
  same Docket folder, name `claimFileName`; a claim stamp is believed only when `whole`
  (its "Page 1 of N" = the file's page count), else `mixed` — a claim attached to another
  paper reads the same; the creditor is the form's own line
  (`form410Creditor`), else the same claim's creditor from THIS sweep (a form-read name
  replaces an AI-read one), else the AI read —
  none = `no_creditor`, retryable. No stored-creditor lookup exists: a Part swept after its
  claim was filed in an earlier sweep does not inherit. THE AI READ
  (`services/courtDocNamingService.js`, prompt `court_doc_name`, `logContent:false`) runs only
  when `court_docs_ai_naming` is exactly `'1'`, once per file per sweep, for a file with no
  stamp and for a claim's missing creditor; its answer is validated strictly and fields
  outside its eight are dropped. A state paper read with confidence becomes
  `named_unfiled` — a name already in the state pattern (`parseStateFileName`) is kept and not read; else `proposedName` (`stateFileName` on `normalizeStateCaseNumber` /
  `unifyStateCaseNumbers`, one spelling per case WITHIN a sweep) recorded in
  `court_doc_files.filed_name`, the file neither renamed nor moved, dry or live; everything
  else stays `no_stamp` with a `detail`. Neither reason is retryable, so live a file is read
  once (a failed read too); a dry run records nothing and reads again every time.
  A thin-text scan is attached only up to 15 MB and 30 pages; longer = no call.
  `unifyStateCaseNumbers` never changes a printed two-letter suffix (only an OCR slip takes
  its case's). `sweep()` takes `skip` (external ids) and `deadlineMs` (no file started at or
  after it; the digest passes its 8 min budget) and returns `more: true` when either left files.
  `cleanTitle` drops a trailing clerk-initials tail (`(qrs)`, `(ADI xyz)` — capitals then
  lower-case only); `cleanName` (creditors, case numbers) does not; both remove zero-width
  and bidi characters and never cut a surrogate pair. Tests: `tests/courtDocName.test.js`, `tests/courtDocFilingService.test.js`,
  `tests/courtDocNamingService.test.js`
  (fakes), `tests/courtDocFiling.mysql.test.js` (the SQL on a real engine, gated).
  The daily review email (S3a) is `services/courtDocDigestService.js` (internal function
  `court_docs_digest`, CTA-denied, no job seeded), to the one user in `court_docs_reviewer`:
  REPORT mode (switch not `'1'`) renders `dryRun:true` sweeps' results — up to 5 pages (none started after 8 min), each
  skipping what the earlier ones reported, saying so when files remain — and never reads
  `court_doc_files`; LIVE mode reads `court_doc_files` (filings with `filed_at` in the 24 h
  before `now`, plus every `review` / `moving` row) and never runs a sweep. Every value is
  escaped once (`esc`) before the HTML; nothing to show = nothing sent. Tests:
  `tests/courtDocDigestService.test.js`, `tests/courtDocDigest.mysql.test.js` (gated).

- **Alerting — the last-resort webhook (12-20; no alerting section yet — manual
  08-Admin-Tools/04 is authoritative):** when a CRITICAL `alert()`'s immediate email
  AND its SMS fallback both fail (an SMS skipped for no number / no line counts as
  failed), or its delivery path throws before both have answered, `alert()` AWAITS
  `lib/alertLastResort.js` `fire({reason})` — reasons `email_and_sms_failed` |
  `delivery_path_threw` | `test`, a closed set. Invariants: (1) NO database read on that
  path — the dead database is the case it exists for (both channels read app_settings),
  pinned by a db whose every method throws; (2) the body is fixed and content-free,
  exactly `{source, event:'critical_alert_undelivered', reason, at, revision, commit,
  test}` — alerts quote client data and the receiver is a third party; (3) target is env
  `ALERT_LAST_RESORT_URL` (platform-level, never per tenant, not a settings key), https
  only, unset = inert; never logged or returned, in any part; (4) at most one real request
  per 15 min per PROCESS for the platform's slot, and one per other tenant (§40, T8d-3:
  `fire({reason, tenantId})` — a tenant's undelivered critical never spends the platform's)
  (the window starts when a request is made, answered or not; a
  test fire bypasses it and does not start it); POST, `redirect:'error'`, 5 s bound,
  never throws; (5) never for the digest (it has its own SMS fallback), nor for a critical
  the once/hour throttle or its dedup_key held back — nothing was attempted. `tests/jest.setup.js`
  blanks the var so no suite reaches the real receiver (dotenv never overwrites a present
  key). Operator test fire: `scripts/alertLastResortTest.js [--dry-run]`. Not wired to
  `POST /api/alert/it` (synchronous — a failed send is already its caller's 502). Tests:
  `tests/alertLastResort.test.js`, `tests/alertingLastResort.test.js`.
- **A key revokes itself (12-01):** `POST /api/keys/self/revoke {reason?}`
  (`routes/api.keySelfRevoke.js`) — `x-api-key` (an `api_keys` row) or
  `X-Readonly-Api-Key` (a session key). Possession is the whole proof; revoking only
  removes authority. OWN AUTH (`selfKeyAuth`, authMeta kind `key`), never `jwtOrApiKey`:
  route scopes and session scopes do NOT gate it (a key asking about itself reaches no
  surface). The ONLY self-management a key has — no self-renew / rescope. 409 for the
  internal key (rotated, not revoked); 401 unknown / revoked / expired; 400 two keys.
  Conditional UPDATE (`revoked_at IS NULL`) → a repeat under another instance's ≤60 s
  cache answers `already:true` with no second audit row or email. A session key's
  children die with it (lib/auth.readonly). One `admin_audit_log` row `self_revoked`
  (tool `api_keys` / `readonlyKeys`, user_id NULL) + one email to `created_by` — never
  decides the revoke (`notified:false`). Tests: `tests/keySelfRevoke.test.js`,
  `tests/keySelfRevoke.mysql.test.js`. Manual: 08-Admin-Tools 02 + 05.
- **Leads page (12-01):** `public/leads.html` (`#tabLeads`, registry item `leads`) over
  `GET /api/leads?days=N` / `POST /api/leads/reenter` (`routes/api.leads.js`,
  `services/leadsService.js`; all staff). One row per person from TWO sources, neither a
  firm constant: runs of the workflows in `lead_workflow_ids` (Config → Firm → Routing,
  csv), classified by `leadSummary`'s own `classifyRuns` — the page and the email cannot
  disagree — and cases whose FIRST `case_stage_log` row on the active `role='intake'`
  template falls in the window (HAVING on the MIN: a case moved again inside the window
  is not a new lead). A lead run and its case are one row keyed by case id; a dropped run
  already re-entered is not listed. THE LEAD-WORKFLOW CONTRACT is the variable set
  `classifyRun` reads: `lead_name` / `lead_email` / `lead_phone`, `lead_case_id`,
  `spam_final` (else `ai_spam`), `spam_override` (init_data or variables) on a re-entry.
  Status: dropped · needs_look (a run with no case) · closed > converted
  (`pipeline_phase='case'`) > offramp > booked (a Scheduled appt ahead) > open. CHANNEL:
  the case custom field named by `lead_channel_field` (an ACTIVE `field_defs` case key,
  read through its virtual column; its options are the labels) wins when the case holds a
  value; else DERIVED (web_form = came through a lead workflow; booking = an appt on the
  case carries `appt_source`; else staff_entered — opened in the app, channel still to set). A def whose column has not materialized
  (ER 1054), a retired def or a non-`cf_` key → derived, never a 500. Writers are the
  workflows, fill-only: `intake_case`'s `stamp` param (update_case with every key in
  `only_if_empty`; never fails the step — `stamp_error` in the output) and `update_case`'s
  `only_if_empty`; staff pick it in the New Client / New Case dialogs (`ycLeadChannel` in
  scripts.js: the row shows only when `GET /api/leads/channel-field` returns a field; saved
  after the case exists through `POST /api/leads/channel`, FILL-ONLY and attributed to the
  user; a failed save never fails the dialog) or on the case's Overview. `reenterLead`: an ACTIVE
  workflow-minted CTA is claimed through `ctaService.respond` (`via:'app'`, so the emailed
  button dies with it); expired / never minted → `start_workflow` with the run's own
  init_data + `spam_override: 1`; used / disabled / cancelled → 409, never overridden.
  Stage moves use `POST /api/cases/:id/pipeline/advance` — no second stage writer.
  Operator chapter: `manual/01-YisraCase-overview/18-leads.md`. Tests:
  `tests/leadsService.test.js`, `tests/leadsService.mysql.test.js`, `tests/leadsUi.test.js`,
  `tests/intakeCaseStamp.test.js`, `tests/leadChannelDialogs.test.js`.
- **Website-lead summary (`lead_summary`, 11-30):** `lib/internal_functions/leadSummary.js`
  `{workflow_id, days, to?, from?, skip_if_empty?, dry_run?}` — the scheduled digest of
  the website-lead workflow (wf 27): the leads it created with each case's live
  `case_status`, the submissions its AI screen dropped as spam (each with its still-active
  "Not spam - re-run intake" CTA button — the run's OWN mint only,
  `cta_links.mint_source = 'workflow'`; a re-entered, used, expired or missing button says
  why instead), and runs that stopped short (contact unresolved, still running, failed).
  Everything else is read from the run's own variables / init_data. The verdict is
  `spam_final` when the run set one (the wf 27 final-verdict step) else the model's
  `ai_spam`; a `spam_override` re-entry is always a lead. Recipients: the job's `to`, else
  `lead_summary_to` (Config → Firm → Routing, csv); none → throws so the failed-job sweep
  sees it; one send per address. Code rather than a workflow because `cta_links` is never
  query_db-readable. CTA-eligible (court_activity_summary's disposition). Born of three
  real website leads dropped as spam in Oct–Nov 2026 whose re-entry buttons, mailed to one
  inbox, were never clicked. Tests: `tests/leadSummary.test.js`, `tests/leadSummary.mysql.test.js`.
- **wf 27 spam gate v10 (11-30, definition — `ref/migrations/2026-11-30_wf27_v10_spam_gate.json`):**
  the model proposes, step 45 decides. Step 1 classes the remote IP server-side
  (`lead_ip_kind`: relay = Apple iCloud Private Relay blocks, abuse = the fake-client
  campaign's ranges) and the raw IP no longer reaches the model; step 44 (Sonnet 4.6)
  returns `category` with its verdict; step 45 sets `spam_final` — yes only for a
  non-client category or a known abuse range, no only for a clean client inquiry,
  suspicious otherwise — and the gate (step 3) reads it. Replayed over all 104 stored
  submissions before publish (0/48 real dropped, 41/41 spam dropped).
- **wf 27 web acknowledgement v13 (12-09, Follow-ups F0, definition —
  `ref/migrations/2026-12-09_wf27_v13_web_ack.json`, built by
  `scripts/followupsF0Wf27V13.js`; ref/FOLLOWUPS_DESIGN.md §13):** step 7's
  created / updated branches go to 51 (were 8); 51 acks only `spam_final == 'no'`
  without `spam_override`; 52 is a SAFE-mode compose step that reads the nine
  `web_ack_*` settings (Config → Firm → Automated acknowledgements, registry section
  `acks`) and fills `{{first_name}}`, `{{firm.name}}`, `{{firm.phone}}`,
  `{{response_time}}` in ONE pass — the engine's resolution is single-pass
  (`lib/settingRefs.js`), so a token inside a setting's text would otherwise reach
  the lead literally. Its code holds no double braces (the engine resolves `code` too;
  tokens are concatenated). 54 `send_email` / 56 `send_sms`; 52/54/56 ignore, no
  retries; 57 → 8, so intake always continues. A missing `web_ack_*` row fails 52 →
  nothing sent; seed with `scripts/followupsF0AckSettings.js --apply` before publish.
  An empty value a text uses turns its channel off (`ack_note` names it); `first_name`
  is used only when it is 1–30 letters / apostrophes / hyphens (lead-controlled, sent to
  a lead-chosen address), else "Hello,". One per RUN, not per person (F5 adds the guard).
  The registry refuses an ack text with any other token (`ackTemplateCheck`,
  `ACK_TOKENS` — pinned equal to the guest's list). No `contact_id` on the send: the
  Log tab gets the message through ingest, by address. Tests:
  `tests/followupsF0.test.js`, `tests/followupsF0.mysql.test.js`.
- **Booking embed — `?src=<tag>` attribution + auto-resize (11-25; booking
  landings have no section yet — manual 06-Client-Facing/04 is authoritative):**
  `GET /b/<slug>?src=<tag>` (a QUERY parameter — `book.html` takes the slug as
  the last path segment) → the widget sends `src` in the `POST /api/book/:slug`
  body → `lib/bookingSrc.js` `normalizeSrcTag` (trim, lower-case,
  `^[a-z0-9][a-z0-9_-]{0,29}$`, anything else IGNORED — never a 400) +
  `composeApptSource`: untagged → exactly `view.source_tag || null`; tagged →
  `"<view.source_tag || view.slug>:<tag>"`, the BASE cut to fit
  `appts.appt_source varchar(60)` (relaxed sql_mode truncates silently;
  `SLUG_RE` allows 100). The tag changes `appt_source` alone — not
  `successBody`, redirect, branding or `fakeSuccess`. The view hook payload's
  `source` is now the ROW's `appt_source` when the caller has it, the view's
  `source_tag` when not (`fireViewHook`, all three callers) — no new field.
  A reschedule / manage rebook successor carries the original's `appt_source`
  beside `appt_view_id` (`rescheduleAppt`, `routes/manage.js` rebook; Fred
  2026-11-25 — successors created before that are NULL); sequence template 20's Clio Grow step
  posts `{{appts.appt_source|default:YisraCase}}` as `from_source`, so a tagged
  booking's lead reads `bk-consult:ditchurdebt` there. Two messages from the
  framed widget to its host, both `{ type:'yc-booking', slug, … }`, `'*'`:
  `event:'booked', redirect_url` (unchanged) and `event:'resize', height, step`
  — `height` the CONTENT's height (`.wrap` bottom + scrollY, never
  `scrollHeight`), `step` `1|2|3|'done'`, posted on boot, every step change,
  the thank-you and `ResizeObserver` changes (rAF-coalesced, < 2 px skipped);
  the embed script (`embedListenerScript`) keeps the two guards, clamps
  300–4000, ignores non-finite / ≤ 0, `scrollIntoView` on a step change (not
  the first) when the frame's top is above the viewport. Tests:
  `bookingSrcTag`, `bookingSrcTag.hook`, `bookingSrcTag.mysql`,
  `bookingRedirect`.

- **A13X — mail unlink (native route) + Casey unlink / bulk read (11-16;
  plan doc A13 "Released 2026-11-16"; design §4.3 / §4.4 "Case UNLINK"; manual
  08 "Reading mail — Comms", manual 05/17 "Email: read state and case
  links"):** `DELETE /api/mail/messages/:id/case-link` →
  `mailReadService.caseUnlink` (same guard; `loadVisible` 404; one
  `withTransaction` `retries: 1`, the row `FOR UPDATE`; the log row resolved as
  `caseLink` resolves it through the shared `existingLogId` — stamp → copy's
  stamp → `priorLogId`; `setLogAbout(about_type null)`; the log row AND the
  stamp are kept, nothing created / deleted / stamped; 409 in three texts —
  not on the log / on the firm log only (attribution said) / dead stamp;
  answers `{id, log_id, case}` = the case it came OFF). yc-sync matches the
  DELETE (`mail:<id>` {log_id, case_id: null} + the OLD case's
  `comms:case:<id>`); comms.html repaints the card's line to "On the firm log,
  not on a case" and re-reads the list when a row showed a case; the Comms tab
  needed no change (its 'case_id' subscriber fires on the key, whatever the
  value — pinned). Hub UI: **Unlink** beside Change, a two-step confirm in the
  log line. (Casey v1's `mail.case_unlink.v1` and `mail.read.bulk.v1` cards over
  these routes went with v1 at S6, 2026-11-24; the paragraph below describes
  the ROUTE behaviour they relied on.) Casey v1: `mail.case_unlink.v1` {mail_message_id, evidence} (family
  `mail_unlink`, receipt `log_id`; predicts with the shared `mailResolvedLog`;
  refuses the three 409s first; the case it leaves is read from the log row;
  danger line LEAVES CASE …; the click re-reads GET `/api/mail/messages/:id`)
  and `mail.read.bulk.v1` → POST `/api/mail/read` (family `mail_read_bulk`,
  receipt `marked`): (a) `{mail_message_ids}` ≤ 50 cited rows, each read as
  the user, readable copies added, already-read skipped and said, the
  still-unread ids FROZEN in `expected.ids` and sent exactly (the single read
  card's COPIES refusal now names this card); (b) `{all, mailbox_ids?,
  filters?}` only for a whole mailbox / view the user asked for — the count
  from the NEW `countMarkRead`, markRead {all}'s read-only twin (both built by
  `bulkAllScope`: one validation, one scope, one per-branch statement body
  shared byte for byte), mailboxes by address, filters in words, refusals
  (unreadable box by number, unknown filter in the hub's words, count 0,
  count > 500 `MAIL_BULK_ALL_MAX`), danger > 100; the click re-counts from
  GET `/api/mail/mailboxes` (no filters: Σ `inbox_unread`, an alias whose
  parent is in scope dropped) or by walking GET `/api/mail/messages` with
  `unread_only` (raw rows = Σ copies per row, ≤ 6 pages). The route's `{ids}`
  form now answers `ids`; yc-sync matches POST `/api/mail/read`: ≤ 50 ids →
  per-id `mail:<id>` {unread:false}, else `mail:bulk` (the hub re-reads list +
  counts, skips its own via `state.bulkSelf`; open cards untouched); silent at
  `marked` 0. Refusal texts name the four cards and what stays unavailable
  (drafts, flags, archive, delete, move-by-key, SMS / call triage). Prompts
  42 / 21 / 45 / 31; permissions 102 kinds / 86 mounts; ledger +2. Tests:
  `tests/mailboxS2.routes.test.js`, `tests/caseyMailTriage.panes.test.js`,
  `tests/ycSync.test.js`.
- **Comms hub send extras — attachments + scheduled sends (11-16; design
  §4.2 "Attachments" / "Scheduled sends"; manual 08 "Sending mail"):**
  `POST /api/mail/send` takes `attachments: [{document_id}]` — REGISTERED
  documents only, any staff who can send may attach any registered file
  (`documents` has no per-case grant, like `/api/documents/:id/raw`); checked
  before the budget and any Dropbox call (`mailboxSendService.loadAttachments`:
  active, size KNOWN — NULL refused — ≤ 10 files, ≤ 15 MiB each and together:
  24 MiB of Gmail base64 budget × 3/4 = 18 MiB raw ceiling, 15 leaves room for
  the bodies), bytes fetched after the budget and before dispatch
  (`fetchAttachments` → 502 `ATTACHMENT_FETCH_FAILED`, nothing sent; the route
  RELEASES an Idempotency-Key claim on it), filename = `documents.name`, type
  inferred by MailComposer (never `documents.mime`), the same files in the
  Sent APPEND copy. Scheduled sends: `services/mailbox/mailboxScheduledSendService.js`
  — `POST /api/mail/send/schedule` (the send body + `send_at` WITH a zone, ≥ 2
  min ≤ 30 d; every pre-dispatch check of the send in its order, NOT the
  budget; the opt-out answer stored with the job; `Idempotency-Key` scope
  `mail.schedule`) → ONE `scheduled_jobs` row (`one_time`, `max_attempts 1`,
  `data.type mail_scheduled_send`, the VALIDATED body); `GET
  /api/mail/send/scheduled` own rows only (SU too; the user bound as a NUMBER
  in `JSON_EXTRACT(data,'$.user') = ?` — a string matches nothing; a scan,
  accepted); `DELETE …/:id` ONE conditional UPDATE (pending only; 404 / 409
  saying which state). Executor `mail_scheduled_send` → `runScheduledSend`:
  `sendFromMailbox` AS the sender inside `withIdempotency` (pool, scope
  `mail.send`, key `scheduled:<job id>`, `releaseOnRefusalOnly`) — the
  15-minute stuck-job sweep replays or stops, never sends twice; outcome
  JSON_SET on the row; failed / unknown THROW (no retry) and tell the sender
  (their `users.email`) + ONE `error` alert `mail_scheduled_send_failed`.
  Pane: Files row + Attach picker (`GET /api/documents`, the composer's case
  as the default filter), Send later (firm-time pick → instant,
  `firmLocalToIso`), Scheduled (n) in the rail + composer footer with a
  two-step Cancel; the list never loads at boot. Tests:
  `mailboxSendExtras.send` / `.mysql` / `.pane`.
- **Comms polish bundle A (comms-polish-2, 11-16):** Email tab: the card's
  ⋯ menu anchors to its button's LEFT edge (`.mmenu { left: 0 }`, `.flip`
  to the right only when it would overrun `.thread-body` — the right-anchored
  menu hung off the column's left edge and its overflow clipped it); File
  attachments shows progress (a spinner on the row being filed, the button
  counts "Filing N of M…"); the task dialog's Assign-to offers active staff
  only (D3b, user 0 never); the related strip's contacts carry an
  **All communications** chip → the contact's Communications tab
  (`openContact(c, 'send')` → `addFile(name, 'client', '<id>&tab=send')`).
  Phone tab: thread items carry `log_id` + `case` (one `caseTagsFor` probe
  per page; design §4.4 "Case link + task"), logged bubbles get **Link to
  case** (`PUT /api/log/:id/about`; picker = the Email tab's, suggestions the
  contact's cases), the head gets **All communications** and **Task…**
  (`openTaskModal(m, opts)`).
- **Comms polish bundle B — phone read state (comms-polish-2, 11-16):** table
  `phone_read_state` (migration `2026-11-16_phone_read_state.sql`), SHARED
  like mail's: the rows with `user` = -1 (`SHARED_READER`) decide per (line,
  outside number) for everyone who reads the line; a person's own rows are
  history. Unread = the newest INCOMING text or
  missed/unanswered incoming call id > the shared read-through: the
  conversation's row (0 =
  marked unread by hand, beats baselines) else max(line baseline '*', global
  '*'/'*'). Lists carry `unread` (per-line only with `{ withUnread }` —
  automation gets null and never touches the table), a thread's newest page
  `unread` + `read_by` (`threadState`); `GET
  /api/phone-lines/readable` carries per-line `unread` + `unread_total`, and lists
  apart, in `managed_lines`, the lines the caller manages but does not read;
  writes `POST/DELETE …/conversations/:party/read`, `POST …/:id/read`, and
  `all/` forms (humans only), each writing the person's own row then the shared
  one in one transaction, one write at a time (they lock the shared global
  row); a read never lowers a shared value. Pane: lines read at boot for the Phone tab
  badge, open → POST read, Mark unread, Mark all read, counts re-read after
  every write; Mark all read confirms (it is everyone's); the shell's Comms badge = mail + phone (both the pane's
  `commsBadgePush` and index.html's `commsBadgeRefresh`). Design §4.4 "Read
  state"; manual 08 "Phone lines — Comms". The badge total counts NUMBERS
  (`unreadCounts` → `{ byLine, distinct }`); a read write touches only the
  lines the number used and reads through the pane's `through_id` (never
  past the newest).
- **Comms polish bundle C — body search + the task's email link
  (comms-polish-2, 11-16):** FULLTEXT `ft_mail_messages_text (subject,
  body_text)` (migration `2026-11-16_mail_fulltext_search.sql`; no INSTANT
  ALTER on `mail_messages` from now on — INPLACE rebuilds, seconds); the
  list's `?q=` adds `MATCH … AGAINST ('+w1* +w2*' IN BOOLEAN MODE)` from
  `mailReadService.ftQueryOf` (3+ chars, no stopwords, ≤ 8 words, every one a
  required prefix) beside the From / Subject LIKEs. `tasks.task_link_type`
  gains `email` (`2026-11-16_tasks_link_type_email.sql`; `task_link_id` =
  `mail_messages.id`; `taskService.TASK_LINK_TYPES` validates on create and
  update — relaxed sql_mode stores '' for an unknown enum value; an email link
  is written only by a signed-in reader of that message — routes/api.tasks.js
  `assertEmailLinkReadable` → `mailReadService.loadVisible`, 404 / 403 for an
  API key — because the task shows the subject to everyone who sees the task;
  key tasks and workflow steps keep the five older types); the task dialog's
  **This email** chip (default when the message is on no case); the Tasks page opens
  it via `openCommsMessage(id)` (index.html) → `ycOpenMessage` (comms.html)
  or the workspace rest `email~m<id>`. Design §4.4 "Body search + the task's
  email link"; manual 08. Every event of a task linked to an email (create,
  update, complete, delete, reopen, transfer, the one-click `/t/` complete and
  delete: all `taskService.logTaskEvent`) is logged with no link (a log row's
  `email` link is an address, a task's a message id).
- **The tasks made from a message (migadu-native T1, 12-30):**
  `tasks.task_origin_type` + `task_origin_id` (`email` = `mail_messages.id`,
  `phone` = `phone_event_log.id`; index `idx_tasks_origin`; migration
  `2026-12-30_task_origin.sql`), apart from the task's link and written once,
  by `POST /api/tasks` alone (`createTask`'s `internal.origin`), after the
  email link's read check or the line's (`services/taskOriginService.js`
  `resolveOrigin`). Who: a signed-in person, and through the same route a
  sealed code run and an AI connection holding the write level, each limited
  to what its person can read (no superuser bypass for a connection); no read
  404; 403 for the internal API key, a connection with the read level only and
  a read-only View-as (a live one is judged as the person viewed). The mail
  and phone routes
  attach `tasks` (open message / conversation) and `task_counts` (lists), best
  effort; an email link counts as an origin, and every stored copy of an email
  counts. A new way to make a task from a message passes the origin through
  `resolveOrigin`. Not in the report manifest. Design §4.4 "Task from email";
  manual 08.
- **Tags on a mail or phone conversation (migadu-native T2 + T3, 12-31):**
  `services/commTagService.js`, `routes/api.commTags.js` (the firm's one
  list: GET / POST `/api/comm-tags`), GET / POST / DELETE
  `/api/mail/messages/:id/tags[/:tagId]` and
  `/api/phone-lines/:id/conversations/:party/tags[/:tagId]`, tables `comm_tags`,
  `comm_tag_links`, `comm_tag_events` (migration `2026-12-31_comm_tags.sql`).
  Public to whoever can read the conversation, never per person; not Gmail
  labels. The key: kind `email` + `thread_key`; a message with none is kind
  `message` + its id; kind `phone` + `line_number|other_party` (`phoneKey`).
  A new kind needs no table. The gate, before any tag SQL, is `loadVisible` on
  one message of the conversation (one 404); on the phone `resolveRead` on the
  line, then an unsuppressed event of the pair. All numbers shows the union
  over the caller's readable lines (`line_ids` on each tag) and has no tag
  route: a write names its line. Every write takes the
  tag's row `FOR UPDATE` first, and writes an event only when the link
  changed; a create runs under the named lock `comm_tags_create` (the 300 cap).
  The list and the reader attach `tags` best effort; `tag_id` is a
  list filter on both (`FILTER_KEYS`; `convoTag` in `phoneCommsService`), inside the caller's scope. An AI connection
  with the write level may put a tag on, not take one off or add to the list.
  The colours are `lib/commTagPalette.js` keys, a class each in `comms.html`.
  Not in the report manifest. Design §4.4 "Tags"; manual 08.
- **Trigger + ingest code bodies open to all staff (11-15, Fred's ruling):**
  `lib/triggerCodeGate.js` (trigger rule POST/PUT, `test-draft`) and
  `lib/ingestCodeGate.js` (email/phone ingest rule + suppression writes,
  `test-match` / `test-transform`) take a code body from ANY staff JWT,
  roleless included — the body runs in the QuickJS guest (§26 "The shared
  engine"), the boundary that already opened SAFE `custom_code` steps. An API
  key carrying one still needs `automations.manage` (NULL scopes hold it; a
  scoped key only when its scopes name it) — the gates' fail-closed detection
  now decides only that, 403 `missingCapability`. UNCHANGED: hooks (B5,
  whole-route `automations.manage` — a data-flow decision, `ref/plans.md`)
  and STANDARD `custom_code` (`lib/codeStepGate.js` + the scheduled-jobs
  writers). Casey's ingest cards drop `requires_capability`: a code card is
  flagged by `draft.code` (its card line + danger styling) and applies for
  any staff user. Prompts: assistant_answer 39, assistant_plan 36.
- **The public form's draft precondition (11-14):** POST
  `/api/ext/forms/:form_key/draft` takes `expected_updated_at` — the server
  draft's stamp the page last saw (the D1 GET's `draft.updated_at`, then each
  save's answer), `null` when it loaded with none; absent → replaced whole
  (a page loaded before this). `formService.extDraftExpectation` →
  `{ draftId: null, updatedAt }` and `upsertDraft`'s record-keyed conditional
  UPDATE (the row named by form + case + the stamp; no ids cross that
  surface), else the plain INSERT idx_draft_unique refuses → 409
  `{ status:'conflict', updated_at }` (the stamp now or null — no id, no
  author). yc-forms.js external autosave: `_extDraftSeen` / `_extDraftConflict`
  — on 409 the status says the form was updated since it was opened (by the
  office or another device) and asks for a reload; the typing stays, NOTHING
  is written to the device (a local copy would out-rank the newer server draft
  under pick-newer), autosave holds until a reload or a discard. The external
  `_api` now throws with `err.status` / `err.body`. Twins:
  `formsDraftPrecondition.mysql` (service, concurrency ×5), stub route +
  jsdom in `extforms.d1drafts`.

- **YCForm re-poll after a mid-run bus message (11-14):** a `form:` message
  arriving while the form's own re-read (`_syncing`) or its save (`_saving`)
  was in flight was parked by `_syncBusy()` and nothing woke it (visibility-
  change / focusout fire only on the user's next act), so the form sat stale
  with no banner. `YCForm._syncResume()` runs the park out on the next
  macrotask from `_syncPoll`'s finally and from save()'s — the stock one in
  yc-forms.js AND contact-form.html's override (it replaces `save` whole; a
  change to the stock save is re-ported there). A park the caret still holds
  waits for focusout as before. `tests/formsPages.sync.test.js` MID-RE-READ /
  MID-SAVE (the stub holds the in-flight request).

- **The draft POST's precondition (11-11):** POST `/api/forms/draft` takes an
  optional `expected_draft_id` + `expected_updated_at` (both set: the row the
  caller saw; both null: none held; anything else → 400). With it the route
  never replaces a draft row the caller has not seen: the row must still be
  that id with that updated_at to the MILLISECOND, or be gone (a new draft is
  saved); otherwise 409 `{status:'conflict', message, draft}` (the row now
  there, `/latest`'s draft shape), nothing written, nothing announced. Atomic
  by construction (`formService.upsertDraft`: conditional UPDATE, then an
  INSERT `idx_draft_unique` refuses) — never a SELECT-then-write. Needs
  `form_submissions.updated_at` DATETIME(3) (`scripts/formDraftUpdatedAtMs.js`,
  `ref/migrations/2026-11-11_form_submissions_updated_at_ms.sql`) and the
  draft writes' NOW(3): at whole seconds two saves in one second tied and the
  stale one passed. No precondition → the old wholesale replace (the external
  draft route sends none; a client's autosave still replaces a staff draft —
  plans.md). YCForm holds `_draftSeen` ({id, updated_at}: from GET latest at
  init, each POST's answer, `syncLatest`, Restore; null after any draft
  DELETE through `_api`) and sends it from `autosaveTick`; a 409 with a draft
  raises the same banner + `_draftConflict` hold the bus raises (status "Draft
  not saved — X saved a newer draft at T: Restore or Discard it first"), never
  retried. This is what reaches a copy open in another BROWSER, which the bus
  cannot. The A12 draft card sends its `expected` pair;
  `formDraftKnownOutcome` reads the 409 as a refusal; its RECENT DRAFT warning
  says a staff copy is refused (the public form's still replaces). Tests:
  `tests/formsDraftPrecondition.mysql.test.js` (real engine, the migration,
  the race, the same-second case), `tests/formsDraftPrecondition.test.js`,
  `tests/caseyForms*.test.js`, `tests/assistantUi.test.js`.
- **The stock form submit on the sync bus (11-11):** POST `/api/forms/submit`
  answers its `{id, version, updated_at}` PLUS an additive `{form_key,
  link_type, link_id}` echo of the request (as the draft routes do), and
  `public/js/yc-sync.js` announces it as `form:<link_type>:<link_id>`
  (`formGetter`, a marker; fails closed on an unlinked `''` row). A form
  submitted before it ever saved a draft (its cleanup DELETE deletes no row and
  stays silent) now reaches the record's Forms tab, the Form Inbox and an open
  copy of the form. A submit with a draft behind it announces twice (submit,
  then the DELETE); the list readers coalesce, and the submitting YCForm fences
  both — `_api` stamps `_lastDraftWrite` at the submission POST too (contact-form's
  custom save calls the same `_api`), not leaning on the cleanup DELETE's stamp,
  which happens to land first. External submits (`/api/ext/forms/…`) are not
  announced: the external page loads no bus. Tests: `tests/ycSync.test.js`,
  `tests/formsubmissions.x4.test.js`, `tests/formsPages.sync.test.js`,
  `tests/formsSurfaces.sync.test.js`.
- **No off-screen park for form readers (11-11):** `YCForm._syncShown()` and
  contact-form.html's `rolesShowing()` no longer park a bus message when the
  frame is off screen (`frameElement.getClientRects()` empty); their `resize`
  wakes are gone. Chromium fires no `resize` in an already-laid-out iframe
  whose host flips `display`, and nothing pings nested form frames
  (`pingBecameVisible` reaches only the shell's direct frames; case.html's /
  contact.html's inner tabs ping nothing), so a parked message stayed stale
  until the user typed into the stale form. Still parked: a hidden browser tab
  (visibilitychange flushes), mid-save / the caret in a field (focusout), and
  for Roles a busy card or the section not yet painted by its boot
  `loadRoles()` (which now flushes when it paints). The dirty fences are
  unchanged: an off-screen dirty form is never repopulated. Tests:
  `tests/formsPages.sync.test.js`, `tests/contactFormRoles.sync.test.js`.
- **The Forms tab and the Form Inbox on the sync bus (11-11):**
  `forms/submissionsWidget.html` (case.html's Forms tab) subscribes to
  `form:*` and acts on its own record's address (lowercase compare);
  `formInbox.html` acts on every record. Both answer with `load()`. A draft
  SAVE (origin `auto:POST /api/forms/draft` — the message's only draft
  discriminator, read from the origin trace, failing open) is skipped; a draft
  DELETE is not (a stock submit announces POST `/api/forms/submit`, then the
  DELETE; the burst window folds the pair into one re-read when they land
  within it). Fences: the inbox's link PATCH echo (`linkApi`, stamped at the
  PATCH and when it settles, 1.5 s); a 250 ms burst window; a load in flight is
  not doubled; parked under an open view / adopt dialog (`busHoldWhile`), a
  focused inbox filter select, or a hidden page. Not parked off-screen: no
  event reaches an iframe whose host flips `display`, so a parked reload would
  stay stale. Test: `tests/formsSurfaces.sync.test.js`.
- **Hand-built form pages on the sync bus (11-11):** `forms/casedetails-bk.html`,
  `casedetails.html`, `issn.html` and `contact-form.html` load
  `<script src="/js/yc-sync.js">` before yc-forms.js, so init step 13d
  (`_setupSync`) subscribes each to `form:<link_type>:<link_id>` on the
  IFRAME's own bus — a second yc-sync instance, receive-only (the sniff runs
  only in the shell's apiSend; the form's draft writes go out through
  `window.parent.apiSend`, are sniffed there and come back over the shared
  `yc-sync` BroadcastChannel, fenced by `_lastDraftWrite`). contact-form.html's
  own `save()` mirrors stock step 4b (DELETE the superseded draft, null
  `_draftData`, clear `_draftConflict`, hide the banner); its Roles reader stays
  on `P.YC`. A clean form's bus refresh re-runs onLoad from the cached row:
  custom fields refetch nothing (defs cached) and repaint only when clean and
  unfocused; contact-form re-reads its phone/email lists for the consent
  badges, as on every refresh.
  `341notes.html` is retired (11-11; the 341 tab is render.html
  `form_key=341_notes`). Test: `tests/formsPages.sync.test.js` (flat and
  nested-iframe boots).
- **Sync bus: relations, roles, checklist edits, draft discard (11-11):**
  `public/js/yc-sync.js` matches POST / PATCH / DELETE `/api/contact-relations`
  → `relations:contact:<a>` AND `<b>` (markers; the DELETE route reads the row
  first and answers `contact_a_id` / `contact_b_id`); POST / PATCH / DELETE
  `/api/contacts/:id/roles[/:rowId]` → `roles:contact:<id>` from the URL
  (`{removed:0}` silent); PATCH / DELETE `/checklists/:id` and DELETE
  `/checkitems/:id` → `checklist:<link_type>:<link>` (the DELETEs echo the
  record; a re-homing PATCH adds `moved_from`, announced too); DELETE
  `/api/forms/draft` → `form:<type>:<id>` only when `deleted === true` (the
  route echoes its query). Readers: contact.html's Relationships tab (only
  while showing; off screen parked for `ycRefreshIfStale`; echo stamp at the
  start of `loadContactRelations`); contact-form.html's Roles section,
  subscribed through the HOST's bus (`P.YC`; the page's own yc-sync.js serves
  YCForm's `form:` listener) — parked while hidden
  or while a card is typed in / a "+ Role" card is open (`roleApi` stamps every
  write); YCForm stamps `_lastDraftWrite` on its draft DELETE too. POST
  `/checklists/upsert-items` joined the bus in A10X (below); checklistsView.html's Browse view subscribes to
  `checklist:*` itself (first page re-read, parked while a row is open or the
  page hidden). Tests: `tests/ycSync.test.js`,
  `tests/contactUi.sync.test.js`, `tests/contactFormRoles.sync.test.js`,
  `tests/formRender.sync.test.js`, `tests/contactRelations.routeEcho.test.js`.
- **Server-side form submit (11-11):** `POST /api/forms/submissions/submit-draft`
  {submission_id, expected_updated_at?} (`services/formSubmitService.js`, staff
  JWT only — 403 for a key) runs the form page's Save chain for a STORED draft
  in the page's order through the page's writers: `validateValues` (the external
  route's validator) → the `onSubmit.patch` apiColumn diff (computed as yc-forms
  getDiff + render.html `_buildPatchPayload` would, against the record read via
  the `endpoints.load` GET's service and JSON round-tripped; snapshot forms
  against the latest submission) through docketWriteRefusal + updateCase /
  updateContact → `submitForm` → `deleteDraft` → `start_workflow` per entry (the
  page's initData) → the `form_submit` log entry. Invariants: no transaction
  (domain events never ride one); a refusal before `submitForm` writes nothing;
  steps after it are reported, never fatal; an empty diff still submits; a draft
  on another schema_version is 409, never re-shaped; only `/api/cases/{linkId}`
  and `/api/contacts/{linkId}` load/patch targets (else 422). yc-sync announces
  `form:<type>:<id>` plus the record's `changes`. Manual: 02-YisraForms Parts 8,
  11. Tests: `formsSubmitDraft.test.js`, gated `formsSubmitDraft.mysql.test.js`.
- **aiService caches a registered prompt on request (cspeed, 10-28):**
  `aiService.call({cacheSystemPrefix:true})` — Casey v1's five stages were its
  callers (retired at S6, 2026-11-24; v2 caches through `converse`), so no live
  caller today (S6d-2 decides: drop it or find it one); `tests/aiService.promptCache.test.js` pins it on the registry's
  own prompts. The registered prompt goes out as
  a cached system block (5-min TTL), the volatile remainder (currentContext
  timestamp, guards) after it. Landmines: any per-request text prepended or
  substituted INTO a registered prompt silently kills the cache (verify via
  the `[prompt_cache: read=…]` first line of `ai_calls.request_excerpt`);
  on caching rows `ai_calls.input_tokens` is the WHOLE prompt (uncached +
  cache read + cache write) and `cost_cents` is priced at cache rates; a new
  model needs its cache multipliers added in `computeCostCents` before opting
  in. Deeper caching (conversation/evidence prefix) needs prompt-content
  changes — ruled on separately, see scratch cspeed_2026_10_28.
  (v1's streamed answer went at S6; the lesson stays: a streaming response
  needs `Cache-Control: no-transform` or compression() buffers it — v2's
  NDJSON turn sets it.)

- **Opt-out follow-up (10-27): CTA send warns; the contact-level pair is
  dropped.** `POST /api/cta/:id/send` (SU manual send) takes the staff rule
  via `optoutGate`: a real SMS send to an opted-out number (an email opt-out
  never gates it since YisraMail D18) → 409
  `opted_out` (nothing sent or logged; refusal audited, tool `cta`) until
  `acknowledge_optout:true` (a boolean — anything else is 400; the override's
  contact ids land in the send audit); `dry_run` is never gated.
  `ctaManager.html`'s Send rides `optoutAck.js`. The two retired contact-level
  opt-out columns are dropped by `scripts/optoutContactColumnsDrop.js`
  (Fred-run AFTER the code that stopped naming them is deployed — a DROP
  inverts SQL → backend; record:
  `ref/migrations/2026-10-27_optout_contact_columns_drop.sql`), which also
  sets the schema COMMENTs naming `contact_phones.sms_optout` /
  `contact_emails.email_optout` THE consent flag. Column grants (proved on
  8.4.11): a DROP does not fail on `yc_report`'s per-column grant — the grant
  stays ORPHANED in `mysql.columns_priv` (inert; it re-attaches to a later
  column of the same name) until a re-provision or targeted REVOKE clears it.
- **Publish precondition + Casey publish card (A17.6, 10-25):**
  `POST /workflows/:id/publish` takes an optional `expected_base`
  `{draft_version, step_count, draft_fingerprint}` — the fingerprint is
  `lib/versionDiff.draftFingerprint` (ordered per-step fingerprints hashed
  together) — checked inside the publish transaction; a mismatch is the same
  structured 409 as the step routes, so a draft edited after the publisher
  read `draft-diff` cannot publish blind. Optional for native callers (the
  editor does not send it yet — ref/plans.md); Casey v1's publish card sent
  it with `migrate_in_flight` pinned false (the card went at S6; Fred's 10-25
  ruling — a STANDARD-mode custom_code step blocks an AI-driven publish,
  safe-mode steps allowed — stands for any future card). Tests:
  `tests/workflows.expectedBase.test.js`.
- **Sequence publish precondition + Casey publish card (A18.3, 10-28):**
  `POST /sequences/templates/:id/publish` takes the same optional
  `expected_base` `{draft_version, step_count, draft_fingerprint}`, checked
  inside the publish transaction under the parent-row `FOR UPDATE`, same
  structured 409; absent, no extra query. The fingerprint is
  `lib/versionDiff.sequenceDraftFingerprint` — ordered
  `sequenceStepFingerprint`s PLUS the draft version row's
  `template_condition` (the PUT route writes that onto the draft without
  moving `draft_version` or any step). (Casey v1's `sequence.publish.v1` card
  over it went at S6.) The native sequence editor sends no token
  (ref/plans.md). Tests: gated `tests/sequences.expectedBase.mysql.test.js`.
- **Workflow start idempotency + Casey start card (A17.7, 10-28; reviewed
  input A17.7b, 11-03):**
  `POST /workflows/:id/start` takes an optional `Idempotency-Key` (scope
  `workflows.start`) under the SEND rule (`releaseOnRefusalOnly`): only a
  pre-INSERT 4xx refusal (404 / inactive / never published / no draft / bad
  contact_id) releases the claim; a 5xx or lost commit ack keeps it, so a key
  can never start a second run. A replay answers the FIRST run's body with
  `replayed: true` and advances nothing. No key = unchanged, zero extra
  queries. (Casey v1's `workflow.start.v1` card — the closed `init_data` key
  set, scalar values, the cited contact — went at S6, 2026-11-24.) No yc-sync
  matcher (no workflow route has one; the run's own writes are server-side).
  Tests: `tests/workflowsStart.idempotency.test.js` (the route's key cases,
  ported from the v1 suite at S6).
- **Atomic item reorder + its Casey card (A10X, 11-15):** NATIVE route PUT
  `/checklists/:id/items/order` {item_ids} (routes/api.checklists.js, bare
  `jwtOrApiKey` — the item routes' gate): `item_ids` = EVERY item once, in the
  new order; one `withTransaction` (retries 1) reads the list FOR UPDATE, its
  items FOR UPDATE, compares the set and writes `position` 1..N in one CASE
  UPDATE. 400 bad ids / repeat / > 1000 / a note; 404; 409 (set not exactly the
  list's, answer carries the current `item_ids`) — all before any write.
  Invariant: an item insert takes the FK's shared lock on its list, so it and a
  reorder serialize (a reorder that meets an uncommitted add waits, then 409s).
  Answers the list in its new order; no event; status untouched; on yc-sync
  (`checklist:<link_type>:<link>`). The Notes & Lists page has no reorder
  control: Casey v1's `checklist.items.reorder.v1` card was the UI (went at
  S6); Casey v2 proposes the route as a card. Tests:
  `tests/checklistsItemsOrder.mysql.test.js`.
- **Workspace context names the open automation (P13, 10-24):** the
  workflows/sequences sub-pages report their open record through the
  Automations manager (`ycSubRecordChanged`) into the workspace URL
  (`open=firm:more~moreAutomations~workflows~27`; every record-bearing
  sub-page and the open RUN since AUTO_UI S1, §6); Casey v1 derived and
  verified `workspace.automation {kind, id, label}` from it (went at S6; v2
  carries the shell's context snapshot on the turn as data). Keyed on the REST under any drill head —
  a firm page `firm:<slug>` (More Features and Admin are `firm:more` /
  `firm:admin` since launcher-nits C4), tabPanel, or the old hub heads
  tabMore / tabAdmin an old link still carries — never under another tab's head. The segment also restores the open record
  on reload via the existing deep-link boot path.
- **Court NEF dedupe + quiet empty-pool cancel (10-13):** `court_extract`
  claims sha256(normWs(subject)+'\n'+normWs(body)) in `court_email_hashes`
  BEFORE the AI call; a different message_id with an owned hash = duplicate
  delivery → no AI call, `court_ai_log` outcome 'none' /
  `duplicate_of:<owner>` on the copy's id; the same id = Re-extract, proceeds.
  `-test-` ids bypass; errors fail open; no time window. Covers
  `court_extract` ONLY — under the §27 cross-source double-fire it skips the
  second copy when the texts normalize equal; every other Layer-3 rule still
  fires twice. Executor `cancel_event` with no match and NO Scheduled event
  on the case (empty pool or only dead rows) skips `cancel_nothing_tracked`
  (+ dead-pool `event_ids`), no review; no match with a Scheduled event
  present still queues `cancel_no_match`. Manual:
  `manual/05-Subsystems/10-court-pipeline.md`.
- **Court stated filing deadlines (12-25):** `court_extract` v11 classifies a
  notice whose only content is a stated due date (deficiency notice, response
  notice, Order Directing Official Forms, Requirement to File Designation) as
  `filing_deadline` → `create_event`, `event_type` exactly `Deadline`,
  all-day, one per distinct date. Missing Documents, fee installments and the
  Trustee's Final Report stay `none` (tracked elsewhere). Executor: a
  `Deadline` gets a reminder task for `deadline_tasks_to` (read by code here,
  not only by automations), due 2 days before, none when the date has passed;
  unset → the event stands and `event_reminder_no_assignee` is raised. A
  `Deadline` dedupes on the exact natural key ONLY — `slot_type` /
  `slot_title` would fold two different things due the same day — plus one
  lookup: a live Deadline the SAME message already created on that date
  (`ai_change_log`, a Re-extract) is a repeat. Manual:
  `manual/05-Subsystems/10-court-pipeline.md`.

- **Comms S2P (10-13):** `mail_sends` is the hub-send ATTRIBUTION source (one
  row per send, best-effort post-dispatch; thread reads join it by
  `message_id` / `provider_id`, latest `sent_at` wins) and carries the
  composer Case field's state (`case_link_state`: pending/linked/failed).
  `log_status` resolution (mailReadService.logStatusFor) is READ-ONLY — it
  reuses priorLogId's bridge keys for display; only `caseLink` writes stamps
  or log rows. New one-time job type **`mail_sent_case_link`**
  (lib/job_executor → mailboxSendService.linkSentCase): find-copy-first (the
  read-seed's probe), then `caseLink` AS THE SENDER; 409/not-stored retry,
  403/404 and the final attempt are terminal (ONE `error` alert). The list
  merges copies per email AFTER the raw page cut — the keyset cursor stays
  the last RAW row's `(date, id)`. Design: `ref/MAILBOX_SYSTEM_DESIGN.md`
  §4.4 "As built (S2P)"; operators: `manual/08-Admin-Tools/08-mailboxes.md`.

- **Comms hub read side is live (mailbox S2, 10-09):** `routes/api.mail.js`
  → `services/mailbox/mailReadService.js`; pane `public/comms.html` (the
  shell's Comms tab `tabComms` + sidebar badge — `commsBadgeSet`/`Refresh` in
  index.html, fed by the pane; Settings moved to More Features 10-11); design `ref/MAILBOX_SYSTEM_DESIGN.md` §4.3/§4.4 "As built";
  operators `manual/08-Admin-Tools/08-mailboxes.md`. What a session touching
  unrelated code needs to know:
  - **Mail HTML has ONE sink:** `public/js/mailRender.js` → the `srcdoc` of an
    iframe whose sandbox has no `allow-scripts`/`allow-same-origin`, after the
    vendored DOMPurify (`public/js/vendor/purify-3.4.16.min.js`, hash-pinned in
    `tests/mailboxS2.render.test.js`), with a CSP `<meta>` first. Never render
    `body_html` any other way; `body_html`/`body_text` leave the API only from
    the thread / single-message routes, never the list.
  - **Mail read state is SHARED**: the `mail_read_state` row with `user` = -1
    (`SHARED_READER`, `lib/mailReadState.js`; present = read) decides for everyone;
    a person's own row is only history ("Read by"). Bind the constant wherever a
    query decides unread, never the caller; write through `mailReadService`
    (`setRead` / `markRead`), never the table. A grant to mark mail read is
    therefore a grant to clear it for everyone. Phone is the same
    (`phone_read_state`, `phoneCommsService` "READ STATE"; bundle B above). Design §4.3, §4.4.
  - **`users.roles` 'attorney' = READ on every mailbox** (`mailboxService.roleBypass`,
    DB-sourced). READ only: `getAccess` keeps `su:false` and send/manage from
    the grants — routes that test `access.su` still mean SU.
  - **A mailbox or phone line can be open to Everyone (all staff)**: a
    `channel_grants` row with the reserved `user` **-1**
    (`mailboxService.EVERYONE`, its one definition). A person's read / send is
    their own row OR that one; manage is by name only; automations still bypass
    grants (D6). Resolve access through `mailboxService` — a query on
    `channel_grants.user = ?` of your own misses it, and a join from it to
    `users` finds no such user. Design: `ref/MAILBOX_SYSTEM_DESIGN.md` §4.2.
  - **One Access screen for both channels: `public/js/channelAccess.js`**
    (`YCChannelAccess.mount(host, opts)`; options in its header), mounted by
    `mailboxAdmin.html` (both kinds) and `settings.html`
    (one per Manage access card). It owns the grant routes, their words and its
    own styles (`yc-acc-`); a page gives it `apiSend`, the channel, the people
    Add may offer, who is looking, and what to read again after a change
    (`onChanged`). Kept by it: a change is sent once, even after leaving the
    channel and coming back; a refused one is followed by a fresh read under the
    server's words, and so is one answered after a later change was sent (its
    answer does not know what that one stored); a late answer never draws on another channel's screen;
    giving up your own Manage asks first unless you are a superuser. A rule about
    grants on screen goes there, never into a page
    (`tests/channelAccess.pane.test.js`).
  - **Admin → Channels is `mailboxAdmin.html`** (registry key `adminMailboxes`,
    panel `mailboxesDiv`: users' stored layouts name the key), superusers only,
    three tabs. Its lists ask for no step-up: the phone lines come from
    `GET /api/phone-lines/readable` (a superuser's are all in `lines`, with
    `grant_count` / `grant_everyone`; `managed_lines` is then empty), and
    `/api/phone-lines/admin` is read only when the editor opens. A cancelled
    prompt (`err.body.code` `elevation_required`) is not an error to show
    (`tests/channelsPhone.pane.test.js`). The senders come from
    `GET /api/email-credentials`, grouped by the server's `kind`; one the page
    cannot place is shown under Other senders, never left out. The same answer
    fills the mailbox editor's send-credential picker (`readSenders`), and a
    sender saved or deleted reads the mailbox list again too. The editor reads
    `/:id` and `/api/admin/users` first, both behind the step-up. A mailbox's row says what
    it sends through (`mailboxSender`): the link from `sender` on `GET /api/mailboxes`, and
    that the linked sender is a marketing one only from the senders' list, so with that list
    unread the row claims the link and no more; "cannot send from Comms" repeats
    `mailboxSendService.whyNot`, so a new reason there needs its words here. "Link it" is the
    PATCH of `send_credential_id` alone, offered only for a candidate known to be one Comms
    sends through (`candidate_id` and the PATCH itself also take a Pabbly sender); "Edit sender" is the Senders tab's `openSender`
    (`tests/channelsMailboxSender.pane.test.js`). The Phone Lines and Email Senders
    tabs of `connections.html` only open this page.
  - **A stored signature is HTML somebody else typed** (`email_credentials.signature_html`:
    its owner in Settings, a superuser in Senders), and firm-data takes it into every
    staff page. `lib/signatureHtml.js` (`checkSignatureHtml`) is an allowlist of tags,
    attributes, URL schemes and CSS over the source's TOKENS, refusing, never
    stripping. Three layers, each enough alone. **Save:** every writer calls it (400
    `signature_rejected`, a sentence naming the tag or attribute). **Read:** a stored row that fails is
    served `signature_html: ''` + `signature_blocked: true` (`guardSignatureRow`), its
    text as `signature_html_raw` on the two editor reads only, never on firm-data;
    `emailService` and the hub leave it off, both halves, and still send. **Page:**
    Communicate and Campaigns fill their block through `YCSignature.paint`
    (`public/js/signatureBlock.js`, DOMPurify with the same lists), the editors preview
    in a frame with `sandbox=""`. That block's `innerHTML` IS what is sent, so nothing may
    be added to an allowed signature, a link `target` included. The live and the generated
    ones come out of it identical; some other allowed input is tidied (space around an
    attribute's value, the empty `<p>` of a stray `</p>`). A link in the block must stay
    dead: `target` other than `_blank`, `rel=opener` and the CSS that switches editing off
    (`user-modify`, `interactivity`, `all`) are refused, and the block stops the click itself. A signature
    may make 2,000 elements, the parser's own copies included (`parseGuarded`'s
    `maxElements`): 3,300 characters can make 60,000. A blocked one is
    said where a person sends: the hub's identities carry `signature_blocked`, the sending
    forms and the two pages name it. `sendEmail` returns `signature_blocked: true` for a
    message it sent; not for one the send gate holds, and a campaign does not record it
    (`ref/plans.md`). `id` and `class` are refused because they would answer to our
    pages' own fields and CSS. A new writer or reader of the column calls the module; a
    new place that shows a signature uses `paint` or a sandboxed frame
    (`tests/signatureSinks.sweep.test.js` fails otherwise).
  - **A staff login needs Send on the mailbox behind a From, outside Comms too**
    (`mailboxService.staffEmailSendGate`): `POST /internal/email/send`, an
    operational email campaign (create and resume), a live
    `/workflows/test-step`, `/internal/email-test/send` (its `from_id`; its
    address, provider and login overrides are a superuser's only); and the
    default email on My profile. A sender belongs to the mailboxes linked to it or with its
    address (Send on the one with its address is what counts); a sender no
    mailbox has is OPEN to all staff. Asked in the ROUTES, of staff JWTs only:
    API keys, engines, jobs and `emailService` never ask (D6). Not a wall — a
    staff login can still author an automation that sends later. The From lists
    of those pages go through `public/js/emailSendable.js`; `firmData.emailFrom`
    stays whole, because automation, brand and settings editors need every
    sender. A new route that sends email as the person asking calls the gate.
  - **Which sender belongs to which mailbox is one rule, said once**
    (`linkedTo` / `sameAddress` / `SENDER_BOXES` in `mailboxService`): the gate, the
    `sender` on mailbox rows, the owners on `GET /api/email-credentials` and the
    delete refusal are all built from it. Addresses are compared in SQL, by the
    columns' collation, never in JS. `mailboxes.send_credential_id` is a foreign key
    (`fk_mailboxes_send_credential`, RESTRICT), so no writer can delete a linked sender or
    link a missing one; `deleteSender` refuses first (409, naming the mailboxes), and a
    write of the link re-reads the sender `FOR SHARE` before it commits. Lock order: the
    MAILBOX row, then the SENDER row; the key itself takes the sender before the index
    entry, so the two can deadlock, and each is run again once. Design §4.2 "Senders and
    their mailboxes".
  - **Retire a mailbox / bring it back** (`services/mailboxRetireService.js`;
    `GET` / `POST /api/mailboxes/:id/retire`, `POST …/bring-back` `{alias_ids?}`; SU, the
    two POSTs step-up; audit actions `mailbox_retire`, `mailbox_bring_back`). Retired is
    `mailboxes.active` = 0 and nothing else; neither act asks the provider anything (what arrives
    there is an act of its own, "What arrives at the provider" below; the read adds `provider`). A retire takes
    the ACTIVE aliases with it in one transaction, because an alias's own row is all the
    hub looks at when it sends. Which went together is not recorded: a bring back names the
    aliases, each an inactive one of this mailbox or nothing is written, and an alias
    does not come back before its mailbox. A retired mailbox takes no new alias (a create or a
    re-point is a 409); one it has already may keep it. `PATCH {active}` still does one row
    only; no page sends it. The chain of the read is `staff`, so `NEVER_AUTO_GET` keeps Casey
    and connected AI apps off it.
  - **What names a sender by its address** is `services/senderUsageService.js` (read-only,
    asked by the Retire dialog for the mailbox's senders, marketing ones too): one source per
    place that stores a From, listing only what can still send, not an address written in our own code
    (`lib/tenantDefaults`). A new internal-function parameter or `type: 'email'` setting that holds a From
    is put on a side in `tests/senderUsage.test.js`; a new TABLE that stores one needs a source
    there, and nothing fails without it.
  - **`logService.createLogEntry` takes an optional `date`** (UTC instant →
    the firm's zone, like NOW()); omitted = NOW(), unchanged for every other caller.
    The case-link route uses it for store-only mail logged after the fact.
  - **Case-link is the ONE cross-source log match** (`mailReadService.priorLogId`):
    before creating a log row for stored mail it reuses any live log row an
    `email_ingest_executions` row carries under the RFC Message-ID or a
    provider id (`gmail-firm` keyed Workspace mail by Gmail id = `provider_id`
    until dedup-A, 2026-11-20).
    The pipeline itself still dedupes per source only (§27).
  - **A Content-ID does not make an attachment inline** — Gmail gives every
    attachment one. Inline = an image the HTML body references as `cid:`
    (`mailReadService.markInline`; the API's `inline` flag). Anything listing
    or forwarding attachments (S3 compose) uses that flag, never `cid`.
  - **`mail_image_senders` is read on EVERY Comms thread / message open**
    (`markTrust`) — per-user "always show images from" addresses. Migration
    `2026-10-09_mail_image_senders.sql` goes BEFORE that backend.
  - **Viewing a mail attachment in-page means a `blob:` URL on the APP
    origin** — comms.html re-types the blob itself (PDF / raster images only,
    `viewKind`); never widen that list to SVG/HTML or trust the part route's
    type. Saving one to a case reuses `/api/documents/upload-link` →
    Dropbox → `/upload-commit` (no new server path).
  - **`mailboxes.color`** (migration `2026-10-09_mailbox_s2.sql`): stored
    `#rrggbb` per box, cosmetic, manager-editable like `display_name`; random
    unused `PALETTE` default on create. Every mailbox projection selects it —
    so the S2 backend needs the column (SQL first). Palette, validation and
    the per-theme drawing rule live in ONE module shared by server and panes:
    `public/js/mailboxColor.js` (its SURFACES mirror `theme.css`, test-pinned —
    retune the surfaces there and that test tells you to follow).
  - **Per-row subquery filters on the list are SCALAR, never `EXISTS`**
    (`client_only`, `has_files`: `0 < (SELECT COUNT(*) …)`). MySQL flattens
    an EXISTS into a semi-join: measured, that lost the per-branch backward
    index walk AND made mark-all's `INSERT … SELECT` mark nothing while the
    list was right. Per-row address lookups go through a `JSON_TABLE`
    JOINed to `contact_emails` (an index probe); `col IN (<per-row exprs>)`
    scans the table per row. `JSON_TABLE` string columns take the
    CONNECTION collation unless declared — declare `utf8mb4_general_ci`.
  - **"Inbox" is `mail_messages.in_inbox`** (mailbox S2-L, 10-11): a
    generated VIRTUAL column — folder `INBOX` OR the row's Gmail label snapshot
    (`gmail_labels`, X-GM-LABELS stored at ingest) holds `\Inbox` — indexed
    `(mailbox_id, in_inbox, date)`. Every Inbox-scoped read (list, summary /
    sidebar badge, view counts, mark-all) goes through it; never re-derive it
    from `folder`. Labels are a snapshot (archiving in Gmail later is not
    seen); the SU route `POST /api/mailboxes/:id/labels/snapshot` re-fetches
    them under the ingest lock. The label's backslash comes from
    `CONVERT(CHAR(92) USING utf8mb4)`: the shorter `CHAR(92 USING …)` is
    printed back WITHOUT the USING, and the stored column then matches
    nothing (measured 8.0 + 8.4). Migration `2026-10-11_mailbox_s2l_labels.sql` goes BEFORE
    that backend (the worker INSERTs `gmail_labels`).
  - **A Gmail draft is the `\Draft` LABEL, not the flag** (10-11, live):
    seen through All Mail, Gmail sets no `\Draft` flag on drafts, so the
    flag-only DRAFT GUARD stored one (mailbox 2, FLAGS `\Seen`, labels
    `["\Draft"]`). The guard is now flag OR label — one definition,
    `imapTransport.hasDraftLabel`, read by the transport (no body download)
    and by `mailboxIngestService.isDraft`. The S1-G guard's real-server
    proof ran on Dovecot; the Gmail runbook's step-3c `draft_labelled` gate
    caught it. Gmail IMAP semantics need a check on Gmail itself.
  - **`OrphanAdoptDialog(value, type, onDone, opts)`** (scripts.js) takes
    `opts.earliest` (another first sighting; the start date defaults to the
    earlier of it and the log's) and `opts.name` (search + Create-new
    prefill). Comms' "add to client" is its second caller; the log tab
    passes no opts.
- **Comms hub send side is live (mailbox S3, 10-11):** `GET /api/mail/identities`,
  `GET /api/mail/messages/:id/reply`, `POST /api/mail/send` in `routes/api.mail.js`
  → `services/mailbox/mailboxSendService.js`; design `ref/MAILBOX_SYSTEM_DESIGN.md`
  §4.2 "As built (S3)"; operators `manual/08-Admin-Tools/08-mailboxes.md`
  "Sending mail". What a session touching unrelated code needs to know:
  - **`emailService.sendEmailDirect` takes HUB-ONLY options** (`cc`, `bcc`,
    `in_reply_to`, `references`, `message_id`, `thread_id`); the public
    `sendEmail` strips them (`HUB_ONLY_OPTIONS`) and the smtp / gmail adapters
    set each header only when its option is present — every automation caller
    builds the message it always did (`tests/mailboxS3.adapters.test.js` pins
    the baseline). The grant check stays OUT of emailService (D6: on the
    interactive route only; automation sends are grant-blind by design).
  - **`imapTransport.appendSent` is the transport's one writer** (APPEND to
    the Sent folder) and refuses any X-GM-EXT-1 server — Gmail files its own
    sends; a copy would double-store and double-emit. The send service also
    never calls it for a `gmail` credential.
  - **`scheduled_jobs` `data.type` `mail_sent_read_seed`** (`one_time`,
    dispatched in `lib/job_executor`): marks a hub send's stored SENT copy read (never
    the copy that arrived in a mailbox) once ingest has stored it; throws to retry, completes quietly
    on its last attempt.
  - **List filter `sent_only`** (`mailReadService.SENT_WHERE`): the Gmail
    `\Sent` label is a BOUND parameter — written into SQL text as `'\Sent'`
    MySQL eats the backslash and it matches nothing.
  - Knobs: `app_settings.mail_send_daily_budget` (`{"gmail":n,"smtp":n}`;
    defaults 1500 / 300 per sending account, counted from `email_log`); alert
    kinds `mailbox_send_budget` (error) / `mailbox_send_append_failed`
    (warning); `admin_audit_log` tool `mail_send`.
  - **Alias (send-only) boxes** (S3.1 + S3-R, 10-12): a mailbox row with
    `alias_of` is a send-as ALIAS of that parent box — THE send-only
    definition (`mailReadService.SEND_ONLY_SQL`; the old Ingest-off+no-secret
    inference is dead). Created in the pane's "send-as address" mode:
    connection copied from the parent, ingest forced off, `alias_of`
    SU-re-pointable (connection re-copied; never cleared, never on a full
    box), `alias_label` (the Gmail filter label, user labels only)
    SU-editable; connection/ingest/emit fields refused on alias rows.
    `mailboxService.assertSinglePoller` still refuses a second active,
    ingest-enabled box on one IMAP host + login. A `can_read` grant on an
    alias reads its SLICE of the parent (`mailReadService` ALIAS SLICE:
    labelled `alias_label` OR the address pinned in From/To/Cc; From = the
    alias = the slice's Sent, everything else its Inbox — `in_inbox` never
    applies, and neither does `\Sent`: internal mail TO the alias is \Sent
    to Gmail); slice rows PRESENT as the alias box (list binds the alias
    id, thread re-tags, part route accepts the alias id and streams through
    the PARENT's connection), the summary row carries the slice's Inbox
    counts (the sidebar badge counts them — except next to a readable
    parent: the totals skip an alias whose parent is in the set, as the
    list does), and the sent-copy read seed probes the alias's parent.
    A send AS an alias whose sender is not the Gmail API APPENDs its copy
    to the PARENT's Sent folder through the parent's connection row (the
    alias row holds no secret), and the seed / case-link "will a copy be
    stored" test reads the parent's polled folders.
    Engine twin `tests/mailboxS3R.mysql.test.js` holds `sliceMatchJs` (the
    JS twin loadVisible + the part route apply) to the SQL. Reply identity = the address the mail came from / was sent to,
    before its box — over an SU's explicit grant rows first (S3.2); "own"
    mail is judged against that identity. Identities list real boxes first
    (`send_only` flag; `mailReadService.sendOnlyIds` is the one rule).
    Design §4.2 "Per-address READING"; migration
    `ref/migrations/2026-10-12_mailbox_s3r_alias.sql`.
  - **`/mailbox-ingest` is also the comms hub's Refresh** (10-12): staff-JWT
    runs throttled to one per 30 s for all staff, non-SU callers get counts
    only (`routes/mailboxIngest.js`); the scheduler's x-api-key tick is
    never throttled.
- **YisraCase's own login per mailbox (mailbox S5, in part):** the driver seam
  `services/mailProvider/` (Migadu; contract in its `index.js`, a box finds
  its driver by `imap_host`) and `services/mailboxLoginService.js` behind
  `POST /api/mailboxes/:id/provider-login` (SU + step-up; `admin_audit_log`
  tool `mailboxes`, action `mailbox_provider_login`). Operators:
  `manual/08-Admin-Tools/08-mailboxes.md` "YisraCase's own login". Invariants:
  - **Never set the password of a login that exists.** Each press makes a NEW
    login (`yc-<box>`, or `yc-<box>-<tail>` like `-a1b2` when that name is
    taken), so the stored one works until the commit. Order: provider → IMAP
    (and SMTP) sign-in as the new login → ONE transaction for the mailbox and
    its sender (`writeLogin`) → audit row → 15 s pause → retire.
  - **Removes only logins it generated** (`isGeneratedLogin`, by name) that no
    row signs in with: the one before and leftovers of failed presses. A login
    made by hand is left and named in the answer — YisraCase cannot see a
    phone or a send-as address using it. Before the commit a failure removes
    only the login that call made; when a lost commit
    cannot be looked up, nothing is touched at the provider. Alerts: kind
    `mailbox_login`, `error` only for that unknown outcome, else `warning`.
  - **Never reachable from automations:** no internal function, CTA link or
    Casey tool may load a driver, the login service, the view service or the
    watch (`tests/mailProvider.reach.test.js`); the route is `NEVER_PROPOSABLE`.
    `run_error_sweep` can set off the watch: reads only, at most one look per 6
    hours whoever starts it, no input reaches the provider.
    That covers this code; the key is covered by its mark: the provider
    credential is system only (a superuser ticks it on Connections; "System-only
    credentials" below), so an automation's webhook step that names it is
    refused, and the driver gets it by passing `{ system: true }`.
  - **The mailbox's own password** (`changeProviderPassword`, `POST
    /api/mailboxes/:id/provider-password` `{password}`, SU + step-up or
    `can_manage`; audit action `mailbox_provider_password`): refused while any
    row here signs in with it (this box, another, a sender, an extra login the
    provider lets in on it, or does not say otherwise; only an SU is told that
    row's address and login). Refused under View-as, like the login. One PUT, never retried, then a sign-in as proof;
    an outcome that cannot be told is a 502 + `warning` alert (kind
    `mailbox_password`). Stored nowhere. Shares the per-mailbox lock with
    the login. One dialog + rule for both pages and the server:
    `public/js/mailboxPassword.js`. `provider_password` on `GET
    /api/mailboxes` (SU, and managers) only says whether to offer it; host and
    login name never reach a non-SU.
  - **What arrives at the provider** (`setReceiving`, `POST
    /api/mailboxes/:id/provider-stop-receiving` | `provider-receive`, empty body, SU + step-up, not
    under View-as, 10 per 5 min together; `NEVER_PROPOSABLE`, never in a code run; audit actions
    `mailbox_provider_stop_receiving`, `mailbox_provider_receive`, outcome success / failed / unknown). Off only for a
    RETIRED mailbox, on for any; never an alias. One PUT of `may_receive` alone, then a read back: anything
    but the asked value is a failure, or unknown (`unknown: true` in the 502). Safe to repeat. **The provider's flag is the only
    record**, so no words say who switched it. `GET …/retire` of a retired mailbox carries `provider` = `{label,
    receiving, forwards, catch_all, why}`, null = no driver holds it; a null inside = not known (6 s limit), never "receiving" or
    "none", and `why` names a cause that trying again does not change. Under View-as it is null, with `provider_withheld`; past 30
    reads per 5 min per person it reads as not known, never a 429 of the whole read. Bring back sends
    its own request, then this one when its tick is on: two requests, so the provider call is in no
    transaction and each half's outcome is known apart. The row shows "not receiving" only once a domain
    was shown, a dialog read it or a press set it: the list never asks the provider. A sender gets an immediate permanent bounce,
    `550 5.1.1 mailbox unavailable` (seen on the first real stop, 2026-12-29; the provider's documentation does not say it), and the
    dialog says so. What a catch-all, an alias or the mailbox's forwards then do is not established: the dialog promises none of it. An
    active mailbox YisraCase reads that does not receive is the watch's to report (`not_receiving`).
  - **Adding a mailbox that exists there** (`addProviderMailbox`, `POST
    /api/mail-provider/domains/:domain/mailboxes/:local/add`, empty body, SU +
    step-up, not under View-as, 10 per 5 min; `NEVER_PROPOSABLE`; audit action
    `mailbox_provider_add` for every press that reaches the service, refusals
    included; a malformed address, View-as, a non-superuser, a body and the limiter write
    no such row, a missing step-up the usual `rejected_no_elevation`). The same login code (`makeLogin`,
    `saveLogin`), locked on the address. One INSERT: active, `ingest_enabled` 0
    (the poller's predicate is asked inside the transaction), no grants, and in that
    transaction **its sender, by the one rule Create has too** (`newMailboxSender` in
    `insertMailbox`; deadlock re-run once): none has the address → an
    `email_credentials` row signing in as that login, linked; one that a mailbox can send
    through (`mailboxSendService.senderWhyNot`, the hub's own rule) → linked, left as it is, not tested; a
    marketing or Pabbly one → not linked, and none made (`email` is UNIQUE). `from_name` is NOT
    NULL: a mailbox with no name at the provider gives its sender the part before the @. The
    mailbox having the address, staff need Send on it to use the sender
    (`staffEmailSendGate`). `sender_id` in the audit row, null = none linked. An answer
    of the provider with a part missing refuses. **A `mailboxes` row of any state
    changes what counts as the firm's own, for good** (rows are never deleted): its
    DOMAIN is inside for `lib/resetAddress.js landsInside` (recovery addresses, a
    superuser's reset address, the AI-app consent), and its ADDRESS is a firm sender
    (`isFirmSender`, `followupSweepService.readFirm`, `mailReadService`'s client filter and
    `related()`), so a contact who has it stops matching their cases by sender address — an email that names a case id or number still matches (the ingest log
    still files it by address), and an allowed recipient for connected AI email
    (`recipientsFor`). The domain view says so before the press (`first_on_domain`,
    `firm_domain`, per mailbox `is_contact_email` and `sender_id`); the server refuses on
    none of them. A failure answers `{message, done,
    not_done}`; an empty `not_done` = the outcome is unknown.
  - **Creating a mailbox there** (`createProviderMailbox`, `POST
    /api/mail-provider/mailboxes` `{domain, local, name?, password?}`; the gates of
    Add, a limiter of its own, `NEVER_PROPOSABLE`; audit action
    `mailbox_provider_create`: `at_provider` on a failure (`created`, `not_created`,
    `not_seen` = no clear answer and not listed, `unknown`), `create_confirmed` false, `password` = `typed` or
    `generated`, never the value). The page is "Create a mailbox" beside Add. Under Add's per-address lock:
    no row here; domain active, address in neither the mailboxes, their extra logins nor the aliases, an
    entry that names no address = unread, not absent; ONE create; then Add's own steps
    (`bringIn`), its sender included. **A create is never sent twice, and
    nothing takes a mailbox back:** a failure after it says the mailbox is at the
    provider and Add brings it in. **The sending servers can refuse a new mailbox's login
    at first**, not always (2026-12-28: 535 twice, 3 s apart, let in some minutes later; 2026-12-29: let in on the first try, `send_tries` 1), so here, and only here, a
    refused send sign-in is tried again for about a minute (`SEND_WAITS_MS`,
    `patiently`); any other failure, the read sign-in, Add and the renewal keep two tries.
    `send_tries` in the success audit row counts them. The per-address lock's one pooled
    connection is held meanwhile, with no transaction open. No clear answer = the list is looked at twice; found
    there, it is taken as ours, and the answer says that nobody confirmed it.
    The driver's body is three fields built from named arguments. Names starting
    `yc-` are refused (YisraCase's own logins). The dialog reads an outcome from the two
    lists: `done` empty with `not_done` filled = nothing is at the provider; `not_done` empty = unknown, whatever `done` holds. Before the
    press both dialogs say what becomes of a sender from the page's own list of senders (`senderFate`); this one the first mailbox
    on a domain from its list of mailboxes, `firm_domain` only once the domain was shown, and
    never whether the address is a contact's (no read answers that for an address the
    provider does not list): it says what follows if it is.
    After a success of either dialog `nextSteps()` puts what is left in it: reading on or off
    (`PATCH /api/mailboxes/:id {ingest_enabled}`) and Access, which closes the dialog first. "Finish adding it", after
    created-but-not-added, sends Add and never the create; the page then cuts the server's message after
    "… exists at <provider> now, but was not brought into YisraCase." (`untilExists`), so the
    way to Add by hand is not shown beside the button.
  - **One INSERT of a sender** (`insertSender`, `services/emailCredentialRules.js`),
    for the sender editor and for this.
  - **What exists at the provider** (`services/mailProviderViewService.js` behind
    `GET /api/mail-provider` and `…/domains/:domain`): the driver's three lists,
    lined up with the `mailboxes` rows, and its DNS checks (`checks`, null when that
    one read failed); `provider: null` when no credential is
    chosen, and the page then shows nothing. Reads only, nothing kept between
    calls. SU by the users row, no step-up, refused under View-as; the chain is
    `staff`, so `NEVER_AUTO_GET` is what keeps Casey and connected AI apps off
    it. A field the provider left out reads as the cautious value (null for `mayReceive`
    and `catchAll`, where "no" would be a claim), and either
    list failing fails the view (half of it would call boxes missing).
  - **The provider, watched** (`services/mailProviderWatchService.js`, a state check of
    the error sweep, per tenant on the sweep's own handle): `system_alerts` rows of source
    `mail_provider`, one open per group key: `mailprov:dns:<domain>`,
    `mailprov:fwd:<mailbox>:<forward>` (blocked, or waiting > 3 days),
    `mailprov:read:<mailboxes.id>` (read here, unreadable there), `mailprov:recv:<mailboxes.id>`
    (read here, takes no mail there; the provider not saying opens and closes nothing), `mailprov:unread:<domain>`
    (not read on 4 looks in a row; a warning, never raised), `mailprov:auth`
    (a key over 200 characters ends in a hash). **Unknown is not fixed, nor broken:** a domain
    not read whole (a failed read, a mailbox entry with a field left out, no DNS
    checks in the answer) opens and closes nothing, like one no longer listed; an empty
    list of domains is no answer. "Not a mailbox there" (in no list, or only an alias)
    is confirmed per box with `getMailbox`; one that is there after all makes its domain
    unread (one whose name the driver refuses is skipped alone). A waiting forward's row
    never closes while the forward still waits, dated or not. A `read` or `recv` row also closes when YisraCase itself no longer reads the box.
    `mailprov:auth` = the list of domains refused, or a 401 anywhere (a 403 on one
    domain = that domain unread); it touches no other row. DNS and waiting open as
    `warning` and are raised to `error` in place by the next look. `digested_at` is cleared
    then and when a row got worse (waiting → blocked, a DNS check that did not fail
    before), or the digest would never mail it. Runs last in the sweep, after digest and
    heartbeat. At most one look per 6 hours, taken before the first call by one
    conditional UPDATE on the watch's own row, `mail_provider_watch_state` (`at`,
    where anything but a time in the last 6 hours means due; `waiting` = first sight of a
    waiting forward with no date; `unread` = looks in a row per unread domain): never keep
    another writer's state inside `error_sweep_state`, which each sweep writes back whole. Off: `mail_provider_watch` = `'0'`, or no credential.
  - The driver **never calls an `…/activate` address** (a GET there changes a
    domain's state) and **never deletes a mailbox**; path parts are checked
    for shape because `identities/..` would fold into the mailbox's address.
  - Credential: `app_settings.mail_provider_credential_id`, refused when unset.
  - The SMTP sender rules (`SMTP_REQUIRED`, the bulk-login rule,
    the `smtp_pass` length) live in
    `services/emailCredentialRules.js`, shared with the sender editor.
- **Comms Phone tab + phone-line grants are live (mailbox S-PH, 10-12):**
  `routes/api.phoneComms.js` → `services/phoneCommsService.js`, access via
  `mailboxService` (one chokepoint, both channels); design
  `ref/MAILBOX_SYSTEM_DESIGN.md` §4.4 "As built (S-PH)"; operators
  `manual/08-Admin-Tools/08-mailboxes.md` "Phone lines — Comms". What a
  session touching unrelated code needs to know:
  - **`/internal/sms/send` and `/internal/mms/send` are grant-checked for
    STAFF JWTs** (`can_send` on the `from` line, `staffSendGate`); API-key
    callers stay grant-blind (D6). They are the live staff send path
    (communicate.html, sendingform*.html — whose From lists go through
    `public/js/phoneSendable.js`). A new staff SMS surface goes through the
    same gate; a new automation path does not. Staff email has the same kind
    of check, `staffEmailSendGate`.
  - **`phone_event_log.line_number`** (generated, `(line_number,
    processed_at)` index) is THE line attribution (incoming → `to_number`,
    else `from_number`). Name the COLUMN, not the IF() — generated-column
    substitution is collation-fragile; per-line walks FORCE the index.
    `phoneIngest*` never writes it (its INSERT names columns).
  - **A phone conversation is texts AND calls** — the list
    (`GET …/conversations`, `last.kind`) and the thread
    (`GET …/conversations/:party`, items `kind: 'sms'|'call'`); a number that
    only called has one. Calls are ingested when they END, so the pane
    orders a thread by `at` (the call's start), not the server's
    `processed_at` order. **All numbers** (`GET /api/phone-lines/all/…`,
    every READABLE line at once, items tagged `line_id`) is routed BEFORE
    the `/:id` routes — keep it first; sending from it posts to the picked
    line's own `/:id/sms`.
  - **The attorney READ bypass covers phone lines**; send/manage never
    bypass. **Grant routes pin their channel** — a mailbox route refuses a
    `phone_line` body and vice versa (the ids overlap).
  - **`jwt_api_audit_log` stores no request VALUES** (SEC-2): `body` and
    `query_params` are per-key SHAPES — `{"to":"[str 11]","ids":"[arr 3]",
    "password":"[secret]"}`, one level, keys kept, values never
    (`lib/auditShape.js` `shapeTop`; history rewritten by
    `scripts/sec2ScrubAuditShapes.js`). The two URL strings — route and
    Referer — keep their diagnostic shape with credential-named params
    (SEC-1, `redactUrlParams`) and the search term `q` (B2,
    `redactSearchParams`) redacted. The table is in `SENSITIVE_TABLES`
    (SEC-3: readable only by a `sql.ro.sensitive` session key).
  - `routes/internal/phoneTest.js` is gone. Migration
    `2026-10-12_phone_sph.sql` goes BEFORE the backend (it seeds the
    default-line grants the gate needs).
- **G2 document generation (09-01):** `contract_templates.purpose`
  ('esign'|'generate'|'both') + `file_subfolder`;
  `services/documentGenerateService.js`; internal fn
  `document_generate_from_template` (workflow-only, needs `template_id` +
  `linkable_id`, `on_missing:'task'`). Non-esign twin of send-from-template.
- **G4/G4.2 Notice of Filing (09-01..02):** workflow 47 v2 fires on stage →
  `filed`; pre-checks raw columns in `query_db` + `custom_code` BEFORE
  rendering (chromium renders serialize on the 1GiB container). v1 not
  retired (3 executions reference it).
- **BK Worksheet W1 (09-01):** SS's sheet as a YisraView + per-row
  `open_form` (form `bk_worksheet`) → normal `PATCH /api/cases/:id`. First
  write affordance from a view; the view stays read-only. 10-06: view gained
  `notes` (⚠ alert + case_notes; no alerts column — ~1 live row) before Lead
  Source, and Primary `phone` (formatted) / `dob` around Email; form v2 a
  Notes & Alerts section (`ref/migrations/2026-10-06_bk_worksheet_notes.console.js`).
  Same day, customView cells went one-line + row-click expand (log tri-state at
  row grain, `Expand rows` switch per view); the >60-char auto-wrap is retired.
- **DBKQ (09-04..06):** legacy debtor questionnaire is now a YisraForm
  (definition v1.2, pinned at ref/ root). Treat as an ordinary form.
- **FIL1 trustee validation (09-06):** internal fn `validate_case_trustee`
  (`lib/internal_functions/trustee.js`) on 341-notice ingest, gated by
  app_setting `trustee_validation_live` ('0' = dry-run, writes nothing).
  10-04: `courtExecutor.landTrusteeColumn` lands `create_appointment.trustee`
  on `cases.case_trustee` + its `_contact_id` twin, on create AND on
  `appt_exists` replay; ingest rule 17's match is broadened to
  OR(`meeting_*` classification, applied_types contains `create_appointment`,
  applied_fields contains `case_trustee`); sequence template 19 v2 runs a
  `validate_case_trustee` self-heal step before the missing-link alert.
- **Manage self-service policy (09-06):** `/m/<token>` links reach clients;
  `manage_allow_reschedule` / `manage_allow_rebook` / `manage_allow_cancel`
  app_settings read by `loadManageSettings` (routes/manage.js). Reschedule +
  rebook seeded closed; rebook must track reschedule.
- **SYNC-1 delete grace (09-08):** `documents.pending_delete_at` — provider
  delete stamps instead of flipping status; re-add clears; sweeper finalizes
  after grace. Fixes the 09-07 vanish-and-refill incident.

## 1. SYSTEM OVERVIEW

Node.js/Express + MySQL case management, built by and for 4LSG (small
general-practice firm), Google Cloud Run, ~8 staff accounts.

### Framing invariants — read before asserting anything
1. **Not BK software.** `cases.case_type`/`case_subtype` drive behavior; the
   pipeline/trigger/form/workflow/document/event subsystems are type-neutral.
   Bankruptcy is the dominant vertical (~92%), so ~20 BK columns still sit on
   `cases` — legacy shape, not architecture. Every prior AI session got this
   wrong.
2. 4LSG runs 42 practice areas in Clio; YisraCase covers one well.
3. Clio = billing + litigation-calendar system of record. YisraCase = source
   of truth for cases, contacts, automation; stores Clio ids for linkage.
4. Documents live in Dropbox (153k indexed). Doc storage is not moving.
5. Human usage is low by design constraint (2–3 active staff, intake fell
   ~90% Apr 2026). Don't diagnose "nobody uses it" without that context.

### The engines (the old "Three Engines" framing is outdated)
- **Workflow** (`lib/workflow_engine.js`) — multi-step, branching, variables,
  audited executions.
- **Sequence** (`lib/sequenceEngine.js`) — contact-tied drip series that
  cancel themselves when the reason no longer applies.
- **Scheduled jobs** (`routes/scheduled_jobs.js`) — one-time/cron actions, no
  contact context. A request, whoever sends it, sets `data.type` to `webhook`,
  `internal_function` or `custom_code` only (`JOB_DATA_TYPES`, POST and PATCH).
  `lib/job_executor.js` runs more (campaign, held, reminder, `mail_*` types) and
  trusts the row, so a job holding any other type, and every `sequence_step` /
  `workflow_resume` / `hook_retry`, keeps its `data`: 409 for everyone. Its
  name, time and limits stay editable.
  `tests/scheduledJobs.engineData.test.js` reads the executor's types from its
  source: a new one joins that table.
- **Trigger system** (§26) — rules on internal domain events.
- Plus the rule layers that share the same primitives
  (`hookFilter`/`hookMapper`/`lib/actionDispatchers`): YisraHook (§16) and
  email/phone ingest (§27–28).

Shared: `scheduled_jobs` unified queue; `lib/internal_functions/` registry;
`resolverService` ({{table.column}}); `calendarService` (the firm's closed
and quiet days); `phoneService`/`emailService` (routed via `phone_lines` /
`email_credentials`); `settingsService`; `timezoneService`; `pabblyService`
(retiring bridge). All job types drain through `/process-jobs` (Cloud
Scheduler, every minute; near-due jobs also get a Cloud Tasks push — §10) →
per-type handlers in `job_executor.js` / engine modules.

## 2. DATABASE — CONCEPTUAL MODEL

Schema truth: `ref/database.sql` (auto-generated; **read the COMMENTs** — 
landmines are annotated in-schema). Style: `ref/SCHEMA_CONVENTIONS.md`.
Connection: mysql2 pool as `req.db`; `req.db.query(sql, params)` directly.
Server: Cloud SQL for MySQL 8.4; production connects over the `/cloudsql`
socket (`lib/dbTarget.js`), a developer machine through the Auth Proxy.
Instance facts, the load-bearing flags (`sql_mode` is an explicit flag, not a
default) and local setup: `ref/INFRA_GCP.md` §2, §7, §10.

**Timezone:** human-entered times firm-local (America/Detroit), machine times
UTC. `appt_date` firm-local naive + `appt_date_utc` computed;
`scheduled_jobs.scheduled_time` UTC.

**Identifiers:** `cases.case_id` = 8-char alphanumeric varchar. `users.user`
is the PK (tinyint; NOT user_id); user 0 = automation actor (`task_from`,
`log_by`); `req.auth.userId` in routes. Role columns on users are additive
booleans (`does_appts`, …) — add with DEFAULT 1. `user_type` is the KIND of
row: 0 the Automations pseudo-user, 1 a person, 2 an AI user (a row that
stands for an AI job; no password, address, phone or admin role; never signs
in; left out of staff pickers unless `ai_as_staff` = 1; made on the Users
page, `POST /api/admin/users { kind: 'ai', user_name, as_staff }`, at most
10 not disabled). `lib/userKind.js` is
the only place that knows the number — use its functions and SQL fragments,
never a literal. A connected AI app can act as one when a superuser approves it
so (`mcp_grants.approved_by`; `read` / `write` only; it works only while its
approver is an active superuser): `ref/MCP_OAUTH_DESIGN.md` §14.11. Code such
a connection files opens for that approver and the people the approver named,
never for the AI user, resolved from the grant at every read
(`services/mcpSnippets.js` `openFor`): §14.12. Contract
and what is not built: `ref/MCP_OAUTH_DESIGN.md` §14.

**Contacts:** `contact_kind` ('person'|'org') is the entity axis; orgs live
in the same table (no org table); org name triggers copy `contact_org_name`
into all three derived name columns; EIN in `contact_ssn` by design.
`contact_name`/`contact_lfm_name`/`contact_rname` are trigger-computed —
never write. Scalar `contact_phone`/`contact_email`/address fields are
server-maintained MIRRORS of the primary-active row in `contact_phones` /
`contact_emails` / `contact_addresses` (`lib/contactMirror.js`); children
carry lifecycle (`start_date` NULL = since forever, `end_date`,
`end_reason`) + generated-column uniqueness: one active primary per contact,
one active row per phone/email VALUE globally (addresses exempt — households
share; address edits are UPDATE-in-place, phones/emails end-and-replace).
Relationships: `contact_relations` + `contact_relation_types` catalog
(directional flag + reverse_label). Roles: `contact_roles` +
`contact_role_types` (open vocab, app-validated).

**SSN:** `contacts.contact_ssn` is an ORDINARY column to staff and automation
(ruling 2026-09-24 — the firm files Form 121): `getContact` (`SELECT *`) and
`getCase`'s clients (`co.*`) return it, case.html shows it,
`{{contacts.contact_ssn}}` resolves, reports may select it (the manifest note
carries its format traps). Modifiers `ssn_mask` (`xxx-xx-6789`) and
`ssn_last4` exist in BOTH resolver chains (`services/resolverService.js`,
`lib/unplacehold.js`; esign's `ssnMasked` matches). Still refused, for
reasons that are NOT secrecy from staff — do not "fix" these:
`lib/portalCardEngine.js` (its own deny-by-default whitelist; values reach a
CLIENT browser), `lib/domainEvents.js` envelopes (persist apart from the
contact row, §26), the external-forms prefill ceiling
(`services/extFormService.js`, a public unauthenticated endpoint) and
Casey's `sql_read` (§33; `lib/caseySqlRules.js`). Casey's `api_get` is not on
this list: `GET /api/contacts/:id` returns `contact_ssn` and `contact_dob` to
her as to any staff caller, and `lib/caseyRedact.js` does not key on them
(`ref/plans.md`). `listContacts` omits it — payload size, not secrecy.

**Captions:** `case_caption` is the court's name for a case, so it is blank
until a docket exists. Rules: `lib/caseCaption.js`; staff table: manual
`01-YisraCase-overview/03-matters.md`. `courtExecutor` and the court-review
adopt fill an EMPTY caption from the first court name; nothing overwrites one.
A set caption no longer marks a special case: to ask "does this say more than
the client's name", read `caption_adds_info` from `listCases` / `searchCases`.

**Cases:** `case_number`/`case_number_full` opaque free text (docket parsing
client-only). `case_judge`/`case_trustee` free text AUTHORITATIVE with
`*_contact_id` twins (fill on match, NULL on miss, never block a write).
Judge resolution keys on docket suffix → the judge role's `judge_3` attr (court
NEFs never NAME the judge, so `courtExecutor` fills a BLANK `case_judge` + twin
from the suffix before dispatch — `caseRoleResolver.judgeFromDocket`,
change-logged/revertable; the Pabbly 341 UPDATE did this until 2026-10-12.
`updateCase` does the same on any write carrying `case_number_full` onto a case
with no judge — `caseService.judgeFillFromDocket` (exported for
`tests/caseJudgeFill.test.js`; Casey v1's cards called it to predict the fill
until S6) — and `intakeCase` sets both
on create; a set judge is never changed. A REASSIGNMENT — a court email whose
full docket differs from the stored one only in the suffix — moves
`case_number_full` (guarded, change-logged and revertable; refused on a
collision or a flip-back within 3 days of the reverse move) and the judge text
follows when it named the OLD suffix's judge, retired judges included —
`courtExecutor` `judgeTextNamesSuffix`); trustee
vocab = the contact roster (`contact_roles` role rows via `lib/trusteeRoster`;
`fe-trustees` setting and `judges`/`trustees` tables removed 2026-09-24). `bk_*` columns deliberately
loose (sheet parity) — don't tighten. `case_relate` links contacts
(Primary/Secondary/Other/Bystander); portal visibility requires
Primary|Secondary. `PATCH /api/cases/:id` (the Case Details forms', Casey's
and every API caller's writer) and the automation `update_case` function
refuse a `case_number` / `case_number_full` over 20 code points (400) or held
by another case in either column (409 `{conflict}`;
`caseService.checkCaseNumberCollision` — whole-text, general_ci + PAD SPACE;
`docketWriteRefusal`, `err.code` `DOCKET_COLLISION` / `DOCKET_WIDTH`) before
any write; a null / '' clear is checked by neither; `/docket` keeps the
adopt-only no-replace guard (11-09; `tests/caseDocketGuard.test.js`).

**Linkable pattern:** `*_link_type` + `*_link_id` on tasks/log/checklists/
events; bare `*_link` columns are legacy. For log `link_type` 'phone'/'email',
`link_id` carries the normalized VALUE — contact attribution happens at read
time via date-windowed join on the child tables. Court emails: `log_link`
carries the SHORT docket (writer truncates via
`logService._truncateDocketLink`).

**Checklists:** one table, two shapes via `kind` ('checklist'|'note') — see
§19. Tag-identifying queries MUST also constrain `kind`
(`uq_link_kind_tag`).

**Credentials:** shared outbound-auth store, 5 types
(internal/bearer/api_key/basic/oauth2), `ENCv1:`-prefixed encrypted fields —
see §21.

**sql_mode is relaxed** (no STRICT_TRANS_TABLES / ONLY_FULL_GROUP_BY /
NO_BACKSLASH_ESCAPES): over-length writes truncate silently, unknown enum
values coerce to '', NOT-NULL columns take implicit defaults. Never enable
strict mode (case creation + listCases depend on relaxed). Widen enums BEFORE
deploying code that writes new values.

## 3. AUTH & CODE PATTERNS

`jwtOrApiKey` (lib/auth.jwtOrApiKey.js): `x-api-key` vs the internal key
(yci_, two slots), then the external `api_keys` (yck_), then Bearer JWT (every
app-minted token carries a tenant claim, checked against `req.tenant` — §40,
"Tokens belong to a tenant"; a new `jwt.sign` / `jwt.verify` / secret-keyed
MAC goes through `lib/tokenTenant.js` in the same slice). A
yck_ key with `scopes` reaches only its `route:/` paths (403
`forbidden_scope` otherwise); capability gates judge it by the capability
names it carries; NULL scopes = everything (access-control B2,
lib/capabilities routeAllowed / can). Everything requires it except the public surface:
`GET /isWorkday`, `GET /api/public/docs/:caseId` (10/min),
`POST /api/public/get-upload-link` (30/min),
`POST /api/public/upload-landed` (60/min; docs intake S3 — one call per file
as it lands in Dropbox, appended to the run's `client_upload_batches` row;
answers AFTER the upsert; 404 for an unknown case; on storage that hands out a
key it takes the link's `ticket` and registers the file by that key first —
a ticket of another case, door or tenant is a 400 and the storage is not asked),
`POST /api/public/upload-complete` (10/min; trusts only the body's
`case_id` — nothing ties it to an issued link; `files[]`/`comment` capped and
HTML-escaped; answers first, then the shared post-upload phase
services/clientUploadCompletionService — the reviewer's notice, the case's
`docs` log row (source 'docreq'), documents registered from the SERVER-derived
upload folder, never the reported names — routes/api.checklists.js), `POST /hooks/:slug` (120/min per
slug+IP), `GET /r/:slug` (60/min), `GET /auth/oauth/callback`, external
forms, portal routes. Login limiter still 100/15min (tighten to 10 —
ref/plans.md).

**Respond-first:** external actions (SMS, email, GCal, sequences) run AFTER
`res.json()` — never block the response. Consequence: the UI can report
success while a post-commit side effect fails; verify via DB, not UI.

**Signature quirks:** `phoneService.sendSms(db, from, to, message, { sentBy })`
and `sendMms(db, from, to, text, attachmentUrl, { sentBy })` positional plus a
trailing options object; `emailService.sendEmail(db,
{from,to,subject,text?,html?,attachments?,sent_by?})` object (`sendEmailDirect`
takes `sent_by` too). `/internal/mms/send` takes singular `attachment_url`.

**Lists made in Rich Text (LIST1):** Quill 2 (`campaign.html`, `communicate.html`)
stores every list as `<ol><li data-list="bullet|ordered|checked|unchecked"
class="ql-indent-N">`, which only its own stylesheet turns into bullets.
`lib/quillListHtml.js` rewrites those lists, and no other byte, into real nested
`<ul>` / `<ol>` when mail LEAVES: in `emailService.normalizeBodies`, which every
send passes (before the signature goes on), in `renderMarketing` (so
`footerHoles` judges the mailed html), and in the hub's `sendFromMailbox` (so
the copy filed in Sent matches). `previewCampaign` shows the result. What an
editor reopens — `campaigns.body`, a held message, a design — stays Quill's;
`send_snapshot.html`, which nothing reopens, is the converted body: the record of
what a marketing campaign mailed. **A conversion is judged before it is used:** the
stored and the converted body are both parsed (parse5, through
`emailDesignRules.parseGuarded`) and must be the same tree but for the lists, or
the body is mailed as stored. So is a body over the caps — 1 MB, 40,000 `<`, 20,000
elements made, 20 million siblings read for content misplaced in a table (parse5 is
quadratic there, and this runs once per recipient) — one the guard refuses (a `<script>`,
`<svg>`, `<math>`, `<select>` or `<frameset>` anywhere, inside a comment included; more
than 128 deep; more than 256 attributes on a tag), and a list the scan is not sure of,
which is every list after a `<noscript>`. Never drop the parse because the scan looks right: a scan that
misread where an attribute ended once made its text live markup. A text part DERIVED from html marks each item
(`- `, `2. `, `☑ `) through `quillListsForText`; a new html → text converter for outgoing mail calls it first.

**Who sent it (Follow-ups F1b, 2026-12):** `rc_messages_log.sent_by` /
`email_log.sent_by` (signed tinyint, = `users.user`): a staff id when a
signed-in person typed it (`lib/sentBy.sentByOf(req)` — the ACTOR under live
View-as), `0` for an automation or an API-key caller, NULL = before F1b or a
path that states nothing (the legacy `/ringcentral` shims). Omitted → NULL,
never defaulted inside a service; a value that is not a users.user throws
before dispatch. The email ADAPTERS write it (emailService hands them
`sentBy`). Ingest rows (gmail-firm, mailbox-imap) are always NULL — even mail
staff sent from Gmail itself — and a text sent from the provider's own app
reaches only `phone_event_log`. A new call of the four send functions adds its
row to the INVENTORY in `tests/followupsF1bSentByCallers.test.js`, whose sweep
fails otherwise — and in the form it can see: a `name(` call with the sender in
the LAST argument and no spread after it (bracket access, aliases, renamed
destructures and `.call/.apply/.bind` of these names fail a second sweep).
The follow-ups sweep reads it: a staff send (`sent_by >= 1`) is a reply, 0 and NULL are not (§39).
ORDER: the migration (`scripts/followupsF1bSentBy.js --apply`) runs BEFORE the
backend. Without the column every log INSERT is refused — the sends still go
out, with no `rc_messages_log` / `email_log` row, and the comms hub's daily send
cap (`checkBudget` counts `email_log`) fails open. Any `ER_BAD_FIELD_ERROR` on
those log writes raises ONE error alert per table per UTC day
(`lib/logWriteAlert.js`, never throws into the send); it is a backstop, not
the order.

**Pabbly** is being retired flow by flow. The one call left in this code is
`routes/internal/sequence.js` → `pabblyService.send('sequence_enroll')`
(fire-and-forget); mail, calendar and storage are native. What still runs on
Pabbly's side is in scratch `fred/pabbly_exit_state`. Never build new
dependencies on it.

**Client token discipline (2026-10-05):** exactly two sanctioned ways to put
the JWT on the wire — the shell's `apiSend` (JSON + `responseType`
blob/text/response) and `uploadWithProgress` (multipart XHR, for progress
events). Both live in `public/index.html`, attach the token themselves,
enforce a root-relative endpoint (absolute/protocol-relative throws — the
Bearer never leaves origin), set `redirect:'error'` (no authed route
redirects; the 302s are all public: /r, /d, /f, pageLanding), and are
frozen non-writable on `window` so late-loading code can't swap in a MITM
wrapper. Panes never read `AUTH_STATE.jwt` or localStorage `jwt`; role-gated
panes read `firmData.currentUser.roles` (a csv string from the MySQL SET;
cosmetic — the server enforces; `user_auth` is authn status only since
access-control A2b, 2026-10-14).
ONE exception: `public/forms/liveHost.html` is a standalone tab outside the
shell with its own apiSend clone (same guards) reading localStorage — it pins
the token to localStorage until the token-storage decision (ref/plans.md).
New raw `fetch` with a lifted token is a regression, not a pattern.

**The Code dialog (`public/js/ycCodeBox.js`, launcher item `code`):** runs
staff-typed JavaScript in the shell as an async function: the browser console
made reachable, open to all staff because it grants nothing the console
doesn't. Three invariants keep it no worse than the console: a fresh draft is
EMPTY (no parameter, link, launcher action or frame may fill it, or a link becomes
a one-click attack on every user); Run is the user's own click or Ctrl/⌘+Enter;
and the code is posted to `POST /api/code-box/runs` (`admin_audit_log`, tool
`code_box`, `details.code`) BEFORE it runs, with no run unless that answers
success. The route allows read-only View-as (`markViewAsControl`: it records a
run, it writes no data); a View-as row names the real actor, the target in
`details`. A row proves the dialog recorded the code before running it, not
the reverse: a bare POST leaves a row with no run, and the real console
leaves none. The initial response returns `run_id`; `POST …/runs/:id/finish`
updates that row once from `run` to browser-reported `success`/`error` and
`duration_ms`, restricted to the same real actor AND effective user. It stores
no result or console output; a missing/failed finish leaves `run` (outcome
unknown), never triggers a rerun. Close/Esc hides the dialog; the local draft,
logs, result and execution lock survive reopening until explicit Clear or reload.
Each snippet gets a scoped console wrapper (levels, dir/table/trace/assert/clear),
never a window.console tee: app logs and explicit window.console calls stay in
DevTools. Captured messages are snapshots, bounded to 200k chars; stale callbacks
cannot repaint a later run. Execution remains in the top shell. Operator view: manual/01-YisraCase-overview/15-your-launcher.md.

**Sealed code runs (snippet box S1; the Code dialog's Sealed switch, superusers only):**
the same text runs in a locked frame + worker (`public/js/ycSealedBox.js`, frame
`GET /code-box/frame` from `lib/codeBoxFrame.js`) whose only doors are
`apiSend(path, method, body)` / `ask` / `console`; the page's `apiSend` sends each call with the
header `X-YC-Code-Run: <run id>`. Server side that header is judged on EVERY
request (`lib/codeRunGate.js`, mounted in `server.js` before the routes, and
called by both staff gates with the token they verified): a never-allowed list
(`lib/codeRunRules.js`), staff routes only, no API key beside it, and the id must
be a live sealed run of the caller (`admin_audit_log` row, `details.mode`
`'sealed'`, status `run`, 30 minutes). The box has no network of its own and
cannot read the login; what it asks for through `apiSend` is done as the user (a
send is confirmed first: next paragraph). The SU step-up is per run: a tagged call's `x-su-elevation` is taken
off the request unless the token was issued in a later second than the run row
was written (`dropStaleElevation`), so the shell prompts once per run, with a
line naming the sealed code. Invariants: a tagged request is never
MORE than the same request untagged; a new route that mints, reveals or resets a
credential or a session, or that fetches an address its request names, joins
`RULES` in the same slice (its test table is
`tests/codeRunRules.test.js`); a new staff gate that verifies a token calls
`codeRunGate.judge` AND sets `judgesCodeRun = true` on itself — a staff route
whose chain holds no gate with that mark is refused to tagged requests
(`route-class`), and a marked gate that does not call `judge` passes them
unjudged (the middleware logs that case, it does not stop it); a new reader of
`x-su-elevation` reads `req.headers`, where the stale token is already gone.
Each call's record is its `jwt_api_audit_log`
row (the header is in `headers`; a refusal's `auth_status` is
`code_run_refused`). Design, residuals and the log query:
`ref/MCP_OAUTH_DESIGN.md` §13.

**Confirmation per outside call (snippet box S2c):** for a sealed run every
staff route that is not a GET is `never`, `confirm` or `ordinary`
(`lib/codeRunRules.js` `classify`). **Only "an outside call to an endpoint
that the script determines" asks** (Fred, 2026-12-27): a request that itself
sends or delivers to an address, a number or a web address the REQUEST names,
or starts at once a job that does. Every route has a KIND (`kindOf`): from a `CONFIRM`
rule (the labelled rules), from `DEFINITIONS` in `lib/codeRunOrdinary.js`
(the routes that save a workflow, sequence, rule, hook, template or report:
kind `definition`), or kind `unlisted` for a write route on no list; a line
of `ORDINARY` in that file (one route per line; its header says what a line
records) has none. The kind does not decide who is asked: `classify` answers
`confirm` exactly when the first matching `CONFIRM` rule carries `ask: true`,
and `ordinary` otherwise, carrying the kind. 23 rules carry it, 28 routes. Fifteen meet the test:
mailbox send and scheduled send, the sending-account test, an action link
sent, the three SMS sends, e-sign send / send-from-template / resend, the
Google Calendar event create and change (`attendees`), a scheduled job
created or changed (its `data`; a one-time job due now is handed to the
runner by the request), and a new bulk send (`attachmentUrl`, fetched by its
jobs). Thirteen more are asked by the owner's ruling as THREE STATED
EXCEPTIONS, although the request names no destination (rare, and the damage
is large): every rule of kind `campaign` (a bulk send started, paused,
resumed or released), `sql` (the database console) and `sender` (a stored
login, sending account, mailbox or phone line created or re-pointed). NOT asked: anything sent to a destination the firm
stored, made public without being sent, or saved for a later request to use.
So a run, with no question, cancels or moves a client's appointment, starts
an automation, makes a public link or page, gives
portal access, changes or deletes files at Dropbox or Google, changes a firm
setting or a contact's address, and saves an automation or a rule (which
can act within seconds, inside the same run). The settings route refuses a
run the settings that guard AI connections, Casey and code or decide where
IT is told (`lib/codeRunSettings.js`: five prefixes and six keys; 403 on
PUT, restore and the body-key POST, the key judged as MySQL compares it),
and the credential-use gate judges a run as a caller without
`automations.manage` ("Who may choose a credential", below). What bounds a run is its
user's own permissions and step-ups, the never list, the run's limits, the
audit row and Casey's read (§13.4). The unlisted write routes are a literal list in
`tests/codeRunConfirm.inventory.test.js`: a new write route fails there
until its handler has been read and it has a rule, a line of a list, or its
line in that one. `CONFIRM` wins over the lists, and
`ORDINARY` is never read for a path sent with a percent-escape (Express
matches the raw path, the list the decoded one): that request is `unlisted`.
A tagged request to a confirm route is a 428 with a
plain-words `label` unless it carries `X-YC-Code-Confirm`: a token minted for
that run, user, method, exact address and SHA-256 of the body's JSON text (no
body and `{}` are one value — `boundBodyText`), spent by one conditional
UPDATE, good for two minutes (`lib/codeRunConfirm.js`, table
`code_run_confirms`, sensitive tier; `lib/codeRunGate.js` step 9). The shell
shows the request in its own dialog (`public/js/ycSealedBox.js`, text only,
hidden characters via `public/js/ycHiddenText.js`), holds every other message
of the box while it is open and, on a yes, until the confirmed request has
been answered, and mints with an UNTAGGED
`POST /api/code-box/runs/:id/confirm` — a tagged request cannot reach it.
Invariants: **a new staff write route is NOT asked about until it is
classified** — a route whose request itself sends or delivers to a
destination the request names joins `CONFIRM` with `ask: true` and its own
label (120 characters at most), in the slice that
adds it; any other gets a line in `lib/codeRunOrdinary.js` from someone who
has read its handler against the six questions in that file's header, or a
`CONFIRM` rule without the flag
(`tests/codeRunConfirm.inventory.test.js` pins every listed route's kind and
the asked routes as a literal list, pins the unlisted routes, and fails on a list entry that
matches no live route or is classified twice); a route starts or stops being
asked about only with that test's literal list; the header is deleted from the request before
any handler or log row; no fallback when the table is missing; the host,
never the box, builds every header. **A token is given back** (`unspend`)
only when the route answered `401 elevation_required` or `409 FIRM_CLOSED`,
the two questions after which the shell's `apiSend` sends the same request
again: a NEW site that answers either one must do so before it sends or
writes anything, and changes its file's count in `tests/codeRunConfirm.test.js`
(which pins, per file, the written mentions of the two codes and of the three
helpers that answer them; it cannot see a computed answer or a line that
moved below a write — that is the reader's to catch). The host asks for a
second token without a second dialog only when the first one's whole life has
passed; "not good" inside it means spent, and nothing is sent again. The server cannot know a person clicked — the
token proves an untagged request of their session asked. What is not asked
about, and the limit in full: `ref/MCP_OAUTH_DESIGN.md` §13.4.

**A connection's own writes (MCP OAuth P3):** `api_write`
(`services/mcp/grantTools.js`) sends ONE POST, PUT or PATCH as the person, on
the routes of `WRITE_ALLOW` (`lib/mcpGrantRule.js` — a literal list; a route
is opened only by adding its line, and `tests/mcpWriteAllow.test.js`
recomputes it from `lib/codeRunOrdinary.js`, the catalog and its table of
lines ruled out by name). Invariants: the
DELETE method is never open, and no listed route deletes by another method
(the task and document deletes are off the list; under a connection
`PATCH /api/tasks/:id` takes no `task_status`, `task_to` or `task_from`); no listed route takes `firm.settings`,
`automations.manage` or `system.settings`, reads or previews by POST, or
tests, runs or stops an automation; under a connection the task routes take
only active staff and the connecting person as sender, and — as for a sealed
run — change, complete or reopen a task only when its current sender and
holder are active staff (`routes/api.tasks.js`);
the level `write` is in a grant's levels only while
`mcp_write_enabled` is exactly `1`, read by the `/mcp` gate on every request
(`mcpOauthTokens.resolveAccess`) — nothing else decides it, and unreadable is
off; the level is ticked on the consent pane with the person's password and
with `read`; the log row is written before the request and holds the names
of the body's fields, never a value; the budget (60 an hour, 300 a day, a
person) is counted in `mcp_call_log`. A new non-GET route is closed to a
connection until its line is written. `ref/MCP_OAUTH_DESIGN.md` §12 P3.

**Filed snippets (snippet box S2a):** a connected AI app files code for its
person with `snippet_save` / `snippet_list` / `snippet_withdraw`
(`services/mcp/snippetTools.js` over `services/mcpSnippets.js`, table
`mcp_snippets`, sensitive tier), offered only while `mcp_snippets_enabled` is
`1`. The setting stays off (§13.3 lists what comes first). Invariants: the server never compiles or
executes the code; what was filed never changes (after the INSERT only
`withdrawn_at` and the `review_*` columns are written); the owner is
the connection's person, never an argument; a snippet whose filing
connection is not live reads as withdrawn (`isRunnable`, over
`mcpOauthTokens.grantIsLive` — the connections page's one test; missing
inputs are not runnable), never deleted; `replaces` is looked up after every
limit; the call log holds the SHA-256, not the code.
`ref/MCP_OAUTH_DESIGN.md` §13.2.

**Message drafts (D1, D2):** a connected AI app files ONE email or ONE text for
its person with `draft_message` (`services/mcp/draftTools.js` over
`services/mcpDrafts.js`, table `mcp_drafts`, sensitive tier), offered only
while `mcp_drafts_enabled` is `1` (off until a superuser sets it; no list,
status tool or cleanup is built). The link (`/?draft=<id>`) opens ONE view
for the owner (`public/js/ycDraftView.js` over `routes/api.mcpDrafts.js`;
one door, as the snippet view's) where the person reads, changes and sends
it. Invariants of the view: one byte-identical 404 for every "no", the
setting off included; everything from the draft is text; the send is the
person's own request to `POST /api/mail/send` / `POST
/api/phone-lines/:id/sms` through `apiSend` (`body_text`, never HTML; a
reply is not quoted) with an Idempotency-Key of the draft id and a hash of
what is sent; `POST …/sent` only records; discard and the send record are
conditional UPDATEs, exactly one wins; the routes are closed to Casey, to a
connection's `api_get` / `api_write` and to a sealed run. Before a send the
view MARKS the draft (`POST …/sending`: `mcp_drafts.send_started_at` set
once, `send_starts` raised by one on every call and answered as that call's
OWN count through `LAST_INSERT_ID(expr)`, refused at 200; neither is ever
cleared; `scripts/mcpDraftsD2Migrate.js`, run before the code) and calls the
send route only when the mark succeeded and its count is the count just
read plus one. The page remembers the count of its own latest start: any
other non-zero count is a start it does not account for. Such a draft, and
an attempt whose answer is unknown, are shown as "may or may not have gone
out" — never as "not sent" — and need the person's tick, after which the
send carries its own key (`…:r<n>.<page>`), because the send routes keep the
first key's claim. Every read of a person's own draft names the two columns:
without the migration, with the setting on, the five routes answer 500 and
nothing can be sent.
Invariants of filing: filing sends nothing and no code sends a draft; the owner is
the connection's person, never an argument; the body is plain text; the
person must hold Send on the mailbox or line at filing, asked as the send
routes ask, and no access reads exactly as no such mailbox or line — a
superuser without a grant row files too (`superuserSender`: the grant's own
`users` row, and the mailbox or line must exist and be able to send), which
changes nothing about what a superuser is inside a connection; an AI
user's connection files none; 20 an hour per connection and 50 waiting per
person, both counted in the table under the person's named lock, with the
transaction on the connection that holds it (one pooled connection per
filing); the call log holds no text or recipient, in `args` or in `error`.
`ref/MCP_OAUTH_DESIGN.md` §15 (§15.2 is the view).
"From your AI" — one list of the filed snippets and drafts waiting for a person, with a once-only notice and a flag that alerts IT: the routes (`routes/api.aiInbox.js`, `services/aiInbox.js`, table `mcp_item_notices`) and one shell module (`public/js/ycAiInbox.js`: the launcher item `aiInbox`, the list, the notice in the version guard's corner stack). Open is a link to the item's own address in a new tab, never a call into a view; `start()` / `stop()` are the shell's (`loadUserContext`, `logout`, `ycLeaveHeldPage`), and every answer is checked against `window.ycSessionWho()` before it is used — `ref/MCP_OAUTH_DESIGN.md` §16 (§16.2 is the shell half).

**The snippet link and view (snippet box S2b):** `/?snippet=<digits>` opens
ONE view for the snippet's owner or a person the owner named (`public/js/ycSnippetView.js`, called from
`public/index.html` after sign-in; the id lives in the module's memory, never
in storage, and sign-out forgets it), over `GET /api/code-box/snippets/:id`,
`POST …/:id/withdraw` and `POST /api/code-box/runs {snippet_id, mode:'sealed'}`
(`routes/api.codeBox.js`). Invariants: the owner, by the token's own user id,
or a person the owner named, with ONE identical 404 for every other case (the setting off, View as and a
connection's token included); opening never runs — one click on Run, or one
Enter / Space on the focused Run button, starts one run, and the view moves
the focus off Run as a run starts; the code that runs comes from the row,
checked against its SHA-256 (a mismatch: 500, an error alert, nothing runs),
and a posted `code` beside `snippet_id` is refused; what the snippet carries
is drawn as text with hidden characters and unusual spaces shown by number
(an aid, not a check); sealed only, and for the owner superusers
only, decided by the server; the view is the only door for filed code — the
Code window takes none, no launcher action, pane or message opens the view;
nothing about an open, a run or its result reaches the AI app; `/api/code-box`
is closed to sealed runs (`lib/codeRunRules.js`), Casey's cards and a
connection's `api_get` (`lib/caseySensitivity.js`). A new way to open the
view, or a new caller of these routes, breaks one of these.
`ref/MCP_OAUTH_DESIGN.md` §13.3, which also lists what is owed before the
setting may be turned on.
People the owner named (S4, table `mcp_snippet_openers`, `GET|PUT
/api/code-box/snippet-openers` — the caller's own list; naming is superuser +
step-up + audited): a named person, active staff at that request, opens and
reads, and runs AS THEMSELVES without being a superuser only while the OWNER
is a superuser; Casey's read asks of them what it asks of the owner (their own
`review_ack` on `danger` or no review), so it bars nothing and being named is
the only real check; they never discard. A run refusal to a non-superuser is one
identical 403 whatever the id. §13.6. For code an AI user's connection filed,
the "owner" of all of this is the superuser who approved that connection
(§14.12).

**Casey's read of a filed snippet (snippet box S3):** when the owner opens a
snippet, a second model reads the code in a side call (`lib/snippetReview.js`:
`aiService.converse`, no tools, the title and the code between markers that
carry a per-call random boundary, `logContent:false`, `consumer_ref`
`assistant_v2:u<user>:c0:snippet:<id>` so it counts toward Casey's monthly
limit, and no call at the limit) and the view shows its verdict, summary,
calls and concerns above the code. Setting `casey_snippet_review`, on unless
exactly `0`, read per request; the `review_*` columns of `mcp_snippets`
(`scripts/mcpSnippetsS3Migrate.js`) missing reads as off.
`POST /api/code-box/snippets/:id/review` (owner's staff session; one claim by
a conditional UPDATE, stored by a second one only while still `pending`;
20 a person an hour). Invariants: it is ADVICE — it removes, relaxes and
skips no check, and the only thing it adds is a refusal (a run of a snippet
whose review is not `ok` / `caution` needs `review_ack`, the person's tick);
the reviewer's answer is untrusted — validated strictly on the way in AND on
the way out, drawn as text only, never markup, never acted on; a final
review is never re-made; neither alert (`snippet_review_danger`,
`snippet_danger_run`) carries code or review text; no string shown to the
person says the code is safe. A new consumer of `review_json` validates it
again and treats it as hostile text. `ref/MCP_OAUTH_DESIGN.md` §13.5.

**Serving invariants (2026-10-05, verified):**
- *No Authorization persistence:* the login token's one durable place is
  localStorage `jwt`; the shell also holds two tab-scoped sessionStorage
  tokens — `su_elev` (SU step-up) and `yc_view_as_jwt` (View-as, below) —
  and no pane ever receives either. Auth headers are stripped before anything
  persists them: the hook receiver drops every credential header
  `lib/hookCredentialHeaders` names (the static set, the hook's own
  `auth_config.header`, every hook's configured header) before persisting
  anything (11-02; history scrubbed by `scripts/hookExecutionsHeaderScrub.js`,
  0 rows hold one as of 2026-11-15), the
  apiTester audit log redacts the same set, the client diag ring records
  method/url/status only. `jwt_api_audit_log` (`lib/auth.jwtOrApiKey`
  logJwtApiAttempt) drops by NAME — every header matching
  `CREDENTIAL_HEADER_RE` (key / token / secret / auth / elevation / password /
  session, plus exact names like `x-streak-admin`), pinned per header the app
  accepts by `tests/auditHeaderRedaction.test.js`. A fixed three-name list
  there stored `x-su-elevation` in 8,926 rows (2026-08-16 → 10-27), scrubbed by
  `scripts/auditLogCredHeaderScrub.js`. Keep new logging/capture sites on this
  side of the line; a new credential header whose name doesn't say so joins the
  regex's exact names and the test's list.
- *Public bearer-link surfaces are ENUMERATED on the landing origin:* `/t/`,
  `/d/`, `/c/` and `/u/` (unsubscribe) — like `/m/`, `/f/`, `/book/` — sit in
  all three sets of `routes/pageLanding.js`: `landingAllowed` (method-aware;
  a POST missing from it meets `deadPage`'s 303), `isCredentialedPath`
  (noindex) and `isMigratedPath` (their HTML GETs only — a POST never meets a
  302; `/u/`'s RFC 8058 one-click must not). A new public route joins all
  three with a `tests/pageLanding.originsep.test.js` block in the same slice. The
  document-request page (`/docReq` and its four `/api/public/…` routes) is
  in the first two only: it is NOT migrated, because links already sent
  point at the app host, and a redirect goes to the FIRM's public host —
  the wrong address for a brand's case.
- *No authored-executable MIME on the app origin:* operator-authored bytes
  never execute on app.4lsg.com. Authored page HTML serves only on
  registered landing hosts — enforced in code: hostRouteService refuses any
  `host_routes.host` that is not an active public row of `hosts`, and the `app_url` host, and the
  pageLanding host gate looks addresses up on landing hosts only;
  asset/video uploads serve from the GCS origin; the one
  app-origin route serving variable-mime bytes (documents raw) allowlists
  pdf/images by OUR extension map + nosniff, attachment otherwise — copy that
  pattern (api.documents.js RAW_INLINE_MIME) for any new byte-serving route.

**View-as (IT diagnostic sessions):** `routes/api.impersonation.js` +
`lib/auth.impersonation.js`. A 30-min staff JWT for the TARGET (its roles,
entitlements, UI) plus `view_as: true`, `view_as_mode` and an RFC 8693 `act`
claim naming the real IT/SU. Invariants: any `view_as` token is read-only
(both auth stacks refuse non-GET, `code: view_as_read_only`) unless it holds
`view_as_mode: 'live'` AND a well-formed `act` — fail closed. Start
(`users.impersonate` = it+su) returns only the read-only token; Live is minted
on demand by `POST /api/impersonation/mode`, SU-only by the ACTOR's DB row
(Fred's ruling 2026-10-21), never extending `exp`; the two control routes
(`/mode`, `/exit`) opt out of the read-only block via `markViewAsControl`.
Targets: never user 0, disabled, self, or `it`/`su`/`automation` holders; no
nesting. App attribution stays on the target by design — the actor is in
`admin_audit_log` (`tool='view_as'`) and every `jwt_api_audit_log` row
(`auth_type` `jwt_view_as[_live]`, username `target [by actor#id]`). The
shell makes the start call itself so the token never reaches the Users pane.
Operator view: `manual/01-YisraCase-overview/09-users-and-staff.md`.

## 4. REST API — CONVENTIONS

Full inventory: `ref/routes.md` (auto-generated — middleware + handler per
route). Conventions:
- `GET /api/firm-data` → `{currentUser, phoneLines, emailFrom, users,
  settings, denied, ui, firmTimezone, publicUrl}` (field notes: the route's
  header; `firmTimezone` is null for a firm with none set — §40, the browser
  is told). `publicUrl` is the landing origin: a pane that copies a public link
  builds on it, never on its own `location.origin` (the staff host). The shell's
  `loadFirmData` copies fields one by one — a new field must be added there too.
  `users` includes user 0 — filtering is the CONSUMER's job (§12 pattern).
- List endpoints: `?q, limit, offset, sort_by, sort_dir` → `{data, total}`.
  Detail endpoints take `?include=` and return only what's requested.
- **Contacts aggregate PATCH:** body may carry `phones`/`emails`/`addresses`
  arrays — each array is AUTHORITATIVE for its kind (omitting a current row
  ENDS it). Primary rules: 0 incoming primaries = keep current; 1 = switch;
  2+ = 400. 409 returns structured `conflicts` (cross-contact ownership);
  `?force=true` transfers silently. Response embeds the fresh contact.
  Dedicated child CRUD routes exist too; phone/email VALUE change is
  aggregate-only.
- **Log reader semantics:** contact scope = contact rows + legacy NULL-typed
  + phone/email-typed rows the contact owned at log_date (date-windowed);
  case scope = case rows + that expansion over `case_relate` contacts
  (`case_relate_filter=default|all|none`). Exported
  `_buildContactLogWhere`/`_buildCaseLogWhere` are the single source — all
  readers must produce identical results.
- **Checklist API kind rules:** rejects `items` on a note / `body` on a
  checklist by KEY PRESENCE (`items: []` is a 400 — pass null for "not
  supplied"); PATCH rejects `kind`; `status` writable on notes only.
- Date filters `from`/`to` = YYYY-MM-DD; `to` is inclusive via
  `< DATE_ADD(?, INTERVAL 1 DAY)`.
- **`Idempotency-Key` header** (optional, user-scoped;
  `lib/requestIdempotency.withIdempotency`, wired per create route with a
  server-chosen scope): a repeat replays the stored result (`replayed: true`)
  instead of writing twice; 409 `in_flight` = retry shortly, 409 `unknown` =
  verify the record, then use a NEW key (a stale claim is never taken over).
  Never read from the body; no key = zero extra queries. The claim is an
  autocommitted INSERT BEFORE the route's own transaction — never inside
  `withTransaction`.

- **A create's idempotency claim survives a lost commit acknowledgement
  (Casey v2 S6d-3, 11-30; lib/requestIdempotency.js's header is the
  authority):** `withIdempotency`'s default release rule is
  `releaseUnlessAmbiguous` — a throwing create releases UNLESS the error is a
  connection-loss code on an OPEN connection (`lib/dbTransientRetry.js`
  `isAmbiguousWriteError`: PROTOCOL_CONNECTION_LOST / ECONNRESET / EPIPE /
  ETIMEDOUT / PROTOCOL_SEQUENCE_TIMEOUT — never a statement that was never
  sent: a closed connection, a connect-phase failure), when the row may exist
  and the claim is KEPT: the same key reads 409 `in_flight` → `unknown`, a new
  key creates. And `startup/db.js`'s pool re-runs a dead-socket statement once
  ONLY when it was never sent or the statement is a read (`retryDecision`) — a
  write that may have been applied is handed back. Found
  by `tests/createRoutes.idempotency.test.js` at S6d-2 (a Casey card's retry
  could double a hook / job / workflow / rule).

## 5. INTERNAL FUNCTIONS

Registry: `lib/internal_functions/` — `index.js` auto-loads sibling files, so
new function files need no consumer edits. Contract:
`async (params, db) => { success, output? }`; workflow steps consume output
via `{{this.output.*}}` and `set_vars`. Catalog: `GET /workflows/functions`
(workflow + sequence-filtered lists) or `manual/03-YisraFlow/05`.
`query_db` is the guarded generic read: JSON descriptor, allowlisted tables,
parameterized ops only, sensitive tables/columns blocked, limit clamps at
1000 silently. `update_db`/`insert_db` (db.js) carry per-table
allow/block maps (e.g. checklists blocks `kind`). app_settings (§32):
`set_setting` / `update_db` write a REGISTERED key only when
lib/settingsRegistry.js marks it `automation: true` (today `clio_login_code`
only), an unregistered non-secret row (an automation variable) freely; a
secret — registry kind or row flag — is never read or written by
get_setting / get_settings / set_setting / update_db.

## 6. WORKFLOW ENGINE

Executions: `active → processing → delayed → completed |
completed_with_errors | failed | cancelled`. Start:
`POST /workflows/:id/start` → 202 `{executionId}`. Every automated start
(hook / trigger / ingest targets, `start_workflow`) INSERTs and queues step 1
as a `workflow_resume` job (`scheduleResume`, awaited) so the run happens
request-bound at full CPU; this route, `POST /executions/:id/resume`
(`mode:'resume'`) and the decision-answer resume (`routes/decisionActions.js`)
still detach `advanceWorkflow` after the answer (ref/plans.md, Operational).
Variables: `{{name}}` (init_data/set_vars), `{{this.output.field}}`,
`{{this.[0]}}`, `{{env.now}}` / `env.executionId` / `env.stepNumber`. No
modifiers and no DB lookups (that is `resolverService`): any `{{…|…}}` token
would blank to `''`, so every step write refuses one (manual 03/06).
Steps: `{type, config:{function_name, params, set_vars}, error_policy}`;
policies `ignore` (default) | `abort` | `retry_then_ignore` |
`retry_then_abort`.
A message step while the firm is closed parks the run at that step (§9).
**isControlStep rule:** a function's next_step is honored only when its
`__meta.controlFlow` is true (evaluate_condition, set_next, foreach,
request_decision, schedule_resume, wait_for) — pinned with
`BRANCH_TARGET_PARAMS` by tests/control.flow.test.js. Max 20 steps per
invocation, then self-schedules continuation. Deferred steps become
`workflow_resume` jobs. In-loop status writes are guarded on
`status='processing'` — a cancel halts a running invocation at the next step
boundary. **Loops:** every pass must pause (wait ≥1 min / request_decision)
or loop back onto a foreach. Publish rejects other cycles (versionDiff
`findPauseFreeCycles`); at runtime the 21st back-jump without a pause, or
foreach pass 1,001, fails the run + critical alert (manual/03-YisraFlow/02
§ Loop protection). Versioning (draft/publish) per
`manual/03-YisraFlow/16` — workflows + sequences only, NOT trigger rules.

**Step-route preconditions (A17.4 / P11, 10-24):** the five step-mutating
routes in `routes/workflows.js` (insert, PUT, PATCH, DELETE, reorder) take an
optional `expected_base` `{draft_version, step_count, step_fingerprint?}`
checked inside the write transaction under the parent-row `FOR UPDATE`; a
mismatch is a structured 409 `{conflict:{changed, expected, actual}}` and
nothing is written. `draft_version` is `workflows.draft_version` as the
proposer saw it (null = the published steps); the fingerprint is
`lib/versionDiff.stepFingerprint` — sha256 over `canonical()` of {type,
config, error_policy, label, note}, key-order-insensitive (MySQL re-orders
JSON keys on write). Optional for native callers (the editor sends none —
ref/plans.md); every Casey step card sends it. `POST /workflows/:id/publish`
takes the same shape with `draft_fingerprint` (`lib/versionDiff.
draftFingerprint`, the ordered per-step fingerprints hashed together) inside
the publish transaction. `POST /workflows/:id/steps` honours `Idempotency-Key`
(scope `workflows.step_insert`); `POST /workflows/:id/start` takes one too
(scope `workflows.start`, SEND rule `releaseOnRefusalOnly`: only a pre-INSERT
4xx releases the claim, a 5xx or lost ack keeps it; a replay answers the FIRST
run's body with `replayed: true`). Save-time: an unknown `function_name`,
undeclared param keys and `params:null` are refused by
`validateInternalFunctionParams` (shared with the scheduled-jobs routes);
`error_policy` must be an object whose `strategy` is one of the four.
`BRANCH_TARGET_PARAMS` + the terminal sentinels live in `lib/versionDiff.js`.
Tests: `tests/workflows.expectedBase.test.js`, `tests/caseyWorkflowPublish.test.js`,
`tests/caseyWorkflowStart.test.js`.

### Step editor, transforms and run links (AUTO_UI, Nov 2026)

- **`transform` internal function (AUTO_UI T1, 11-30):** `lib/internal_functions/
  variables.js` — runs `services/hookMapper.js` `executeMapper(rules, input)`
  (the engine behind hook / ingest-rule mapper transforms) inside a workflow
  step and returns the output as `set_vars` (one variable per top-level `to`,
  or all under `output_var`); `output` carries it for `{{this.output.x}}`.
  Any rule error FAILS the step with the rule named (no partial result —
  hooks' partial-delivery posture does not apply). `input` is an object param
  with `placeholderAllowed` (a whole `{{body}}` survives the engine's
  single-placeholder fast path). A `template` rule is WORKFLOW text: the
  engine fills its `{{…}}` (variables, this, env) before the function, which
  then hands it to the mapper as a `value` LITERAL — never re-read as a mapper
  template, or a sender-controlled variable value could carry
  `{{x|regex:…}}` into `new RegExp` in-process (review r1); `{{x|t}}` written
  in a step config is refused at save (`findModifierPlaceholders`), so
  transforms go on a `from` rule's chain.
  `services/hookTransforms.js` gained `date_add:N[:unit]` (date-only in →
  `yyyy-LL-dd` out, shifted as a UTC calendar day; datetime in → ISO out),
  `eq:X`, `ne:X`, `empty`, `not_empty`, `length` (T1), `add:N`, `in:A:B`,
  `lines`, `lookup:K=V:K2=V2` (T3 — what the remaining replaceable code steps
  needed: a counter, a fixed-list validator, a text-to-list split, a table),
  and ONE parser widening
  shared by `date:` / `tz:` / `date_add:` — the US `M/d/yyyy` shape (no live
  mapper rule used a date transform; checked), and `executeRule` gained the
  rule-level `default:` the hooks manual had documented since the mapper
  shipped and no code honoured (null / undefined only; no live rule carried
  the key). Denied to CTA plans
  (`CTA_FN_DENYLIST` — plumbing). Not a fourth `workflow_steps.type`: no
  migration, no dispatch change, no code gate; the Test tab previews it. T2 (next entry) mounts the shared rule builder over `rules` in the editor.
  Tests: `tests/transformFn.test.js`.
- **Mapper rule builder, one module (AUTO_UI T2, 11-30):**
  `public/automation/mapperRules.js` (`ycMapperRules.create({ container,
  transforms, templateHint, textarea?, onChange? })`, instances addressed by
  container id from inline handlers as `ycMapperRules.at(id).remove(i)`)
  replaces hooks.html's own renderMapperRules / collectMapperRules /
  syncMapperRulesFromDom / add / remove / ruleTypeChanged (thin wrappers keep
  hooks' `mapperRules` buffer semantics and window exports) and mounts under
  the `rules` param of a `transform` step in workflows.html (`#e-rules-panel`,
  two-way sync with the `e-pf-rules` JSON textarea — the textarea stays the
  gathered source of truth, the esignTplPanel contract). Carries `default`
  (hooks' collect dropped it on every save — why the manual's documented
  fallback never reached a saved rule), a transform picker fed by
  `GET /api/hooks/meta` (manageHooks; a 403 degrades to free text), and the
  rule-shape notes (missing `to`, empty source, duplicate `to`, unknown
  transform) the server only reports at run time. emailIngest / phoneIngest
  still carry their own `.mr-*` copy — plans.md. Tests:
  `tests/mapperRules.test.js`.
- **Plain-English skin on the workflow step editor (AUTO_UI U1, 11-30):**
  WORDS ONLY — every stored value, option value, element id and the gather are
  unchanged. `public/automation/fnPicker.js` `ycHumanize(name)` (shared; the
  firm's acronyms upper-cased: SMS, MMS, ID, URL, PDF, AI, DB, CTA, …) and in
  workflows.html the tables `WF_STEP_TYPE_LABELS` ("Call a URL (webhook)",
  "Built-in action", "Code (JavaScript)"), `WF_STRATEGY_LABELS` (the "If this
  step fails" select: ignore / stop / retry-then-continue / retry-then-stop) and
  `WF_STRATEGY_BADGES` (the card badge; the raw strategy in its title);
  `wfStepHeadline(step)` = the label, else the action in words — the card
  headline (raw function name on the sub line), the tester's "Testing:" line
  and the `names` map `renderWfCanvas` hands the "goes to" chips so a chip
  reads "then 4 Send email", never a bare number. Param labels are the
  humanized name + `<code class="pname">` with the raw name. sequences.html
  still speaks the registry's dialect — `ref/plans.md`. Tests:
  `tests/workflows.plainEnglish.test.js`; the flowgraph / editorPane /
  reorder harnesses lift the tables and the helper with the functions.
- **Automation runs have a link (AUTO_UI S1, 11-30; the authority on the
  record grammar is `public/automationManager.html` RECORD_KINDS):** one vocabulary per sub-page — a primary kind (workflow,
  sequence, job, hook, rule) and the secondary kinds (execution, enrollment) —
  drives a URL rest (`parseRecordRest`: `<sub>` | `<sub>~<id>` |
  `<sub>~<id>~<kind>`, closed, fails closed) and the panes' reports (the
  assistant bridge that also parsed it went with Casey v1's shell navigation at
  Casey v2 S6d-1, the same day) (`ycSubRecordChanged(frame, id,
  record)` → `<id>` / `<id>~<kind>`; an unknown kind reports NONE). Pane side:
  `public/automation/recordLink.js` — `report(id, record)` and a **Copy link**
  button that copies the ADDRESS BAR minus `files` (the shell owns the grammar
  and the head; a pane never builds the URL). Every run viewer reports on open
  and un-reports on close — only the LAST-opened run does (sweetalert2 resolves
  a replaced popup; per-viewer open tokens); workflows' modal first selects
  the owning workflow — after waiting, bounded, for the list on a cold boot,
  and never while a step editor is open — so its own report cannot land after
  the run's; hooks / sequences open the run where the pane stands; triggers'
  `rule` focus waits for the rules the same way; the ingest / trigger panes'
  `onFocusRecord` take record `rule` to open the rule itself; the bare `{id}`
  an Activity row sends keeps its T4 meaning (that pane's run viewer).
  `…~hooks~41384~execution` is 4 segments — exactly the rest's cap
  (`ycSubTab` MAX_DEPTH), so no fifth segment can ever join. Server-minted
  (S1b, 11-30): `lib/deepLinks.js` `automationLink(kind, id)` — a closed
  table mirroring RECORD_KINDS (pinned against it by `tests/deepLinks.test.js`),
  base `cfg('app_url')` (the staff shell, never `publicUrl()`), head `tabMore`
  — the hub ALIAS, which falls back to the panel tab for a reader without the
  firm's More page where `firm:more` lands on Home; null for a bad id, and
  the caller omits the line. Readers: the failure digest's group blocks and
  the critical immediate email ("Open the run in YisraCase", from the row's
  `context` ids / its ref), and `request_decision` — the `[[execution_url]]`
  token ('' for a `contact` recipient, whatever the template says), plus a
  staff-only line in the default email and the paired task (`recipient_kind`
  'user').
  Tests: `tests/automationRecordLinks.test.js`, the round trip in
  `tests/wsurlS5ca.test.js`, the bridge in `tests/assistantSidebar.test.js`.

## 7. SEQUENCE ENGINE

Enroll: `POST /sequences/enroll {contact_id, template_type, trigger_data}`.
**Cascade match:** `sequence_template_types.priority_fields` (ordered,
most-specific first) scores template `filters` against trigger_data —
position i contributes 2^(N-1-i); wildcard never disqualifies; specific
mismatch or missing demanded field disqualifies; best score wins (id ASC
tiebreak). Manage Types UI edits `priority_fields`.
**Check chain per step:** enrollment active? → template condition (fail =
CANCEL enrollment) → fire guard → step condition (fail = skip step) →
resolve → firm closed? (put off, or skip `firm_closed`; §9) → act → log →
schedule next.
Timing types: immediate / delay / next_business_day / business_days /
before_appt_fixed / before_appt (all calendar-aware, firm-TZ timeOfDay).
Conditions: parameterized SELECT + `assert` map against the row.
Cancellation is UPDATE (status trail), never DELETE.
**Config resolution** is `JSON.stringify(action_config)` → `resolve(…,
escape:'json')` → `JSON.parse` (both serialized-config sites): each
substituted value is JSON-escaped, so a resolved quote cannot break the parse
— which used to run the step with its config entirely unresolved (literal
`{{…}}` in a client SMS). Campaign EMAIL bodies pass `escape:'html'` (preview
and send — `campaignService.bodyEscapeFor`; subjects and SMS bodies never): a
substituted value can't become markup. Other resolver callers pass no escape.

**Step-route preconditions (P11 sequence half, 10-26):** the five step-mutating
routes in `routes/sequences.js` take the same optional `expected_base` as the
workflow routes (§6), checked under the `sequence_templates` parent-row
`FOR UPDATE` before `ensureDraft`; the fingerprint is
`lib/versionDiff.sequenceStepFingerprint` over {action_type, action_config,
timing, condition, fire_guard, error_policy} (every input is in
`GET /sequences/templates/:id`). `POST /sequences/templates/:id/publish` takes
`{draft_version, step_count, draft_fingerprint}` — `sequenceDraftFingerprint`
= the ordered step fingerprints PLUS the draft version row's
`template_condition` (the PUT writes that without moving `draft_version` or
any step). Save-time (POST / PUT, and PATCH writing action_type or
action_config): `lib/internal_functions` `__validateSequenceFunctionStep`
refuses, for sms/email/task/internal_function, a missing / unknown /
`__`-helper / workflow-only `function_name` and runs
`validateInternalFunctionParams`; publish and draft-diff still run only
`validateStepConfig` (re-checking params at publish is open, ref/plans.md).
Tests: `tests/sequences.stepValidation.test.js`, gated
`tests/sequences.expectedBase.mysql.test.js`, `tests/caseySequencePublish.test.js`.

## 8. UNIVERSAL RESOLVER

`resolverService.resolve({db, text, refs, strict})` →
`{status, text, unresolved, errors}`.
- `strict:true` does NOT throw on unresolved — returns `status:'failed'`;
  callers must check.
- DB infrastructure errors DO throw (so job retries work). `throw` =
  transient infra; `status:'failed'` = permanent semantic.
- `POST /resolve` always HTTP 200 — check body.
Filters: `|date:fmt`, `|phone`, `|upper`, chained `|default:`.
Pseudo-tables (`PSEUDO_TABLES`, no SQL, dot-paths): `trigger_data.*` and
`send.*` from `refs.<name>` only. `firm.*` from `refs.firm` when given (a
campaign's send-start snapshot of `lib/complianceFooter.firmValues()` — it wins
UNTOUCHED: no brand, no lookup, and `firmValues()` itself is not to grow, it is
the snapshot's shape); else MERGED — the send's brand over the firm
(`brandService.mergeTemplateIdentity`): name, postal_address, phone, email,
logo_url, site_url, public_url, sms_from, email_from, plus attorney_name,
debt_relief_statement, ad_label which are always the firm's. A brand with no
`public_url` of its own gets its primary public host
(`firmConfig.publicUrlFor(brand.id)`), else the firm's. Firm values come
from firmConfig in memory; `firm.sms_from` / `firm.email_from` are one fresh
`getSettings` read (`brandService.sendersOf`, the read the send sites make), made
only when the text names one the brand does not supply. `brand.*` is RAW — the
brand's own stored values, unresolved with no brand; never from `refs.brand`.
The send's brand: `refs.brand_id` when the key is present (null = the firm, no
lookup); else, only when the text holds a `firm.*` / `brand.*` placeholder and
`refs.appts` is anchored on `appt_id`, one `SELECT brand_id FROM appts`; with no
appointment and `refs.cases` anchored on `case_id`, one `SELECT brand_id FROM
cases` (BR5b — an appointment in the send decides alone, even an unbranded one).
`buildRefsForStep` gives sequence steps `refs.appts`, so a step's `from` may be
`{{brand.sms_from|default:{{users.default_phone}}}}`. Workflow steps reach the
resolver for the bare `firm.` / `brand.` / `staff.` tokens only (BR6d, refs from
the run's own appointment and case), plus a `send_email` design's merge tags
(contacts-only refs). Unset → unresolved, `|default:` fills. `scanExpressionRefs` still reports
`send` / `firm` / `brand` as table refs, so its two whitelist validators (esign
expressions, portal cards) refuse them.
`setting.*` (fourth pseudo-table, 2026-11-30) — see App settings below.

**App settings — `{{setting.KEY[.id|.email|.phone|.name]}}`** (`lib/settingRefs.js`,
RG→SB routing arc). ONE syntax everywhere: workflow steps
(`workflow_engine.attachSettingRefs` — a bad ref fails the step before it runs,
policy decides abort/continue, no retries), sequences (this resolver — unknown
key soft/unresolved, secret = `errorType:'security'`), rule/hook
`params_mapping` (`actionDispatchers.resolveParamsMappingWithSettings` — since
2026-12-01 any value containing `{{` (not a 'quoted literal') is a hookMapper
template: event fields + settings + |transforms, single token keeps type; bad
ref fails the action), http targets (body template as above; url + header
values settings-only), standalone scheduled jobs (`settingRefs.resolveJobData`
in routes/process_jobs, per-type fields, custom_code CODE never rewritten).
All single-pass (substituted data is never re-scanned). Not: CTA links.
`hookService.resolveParamsMapping` now delegates to actionDispatchers' (the
hand-kept copy drifted twice). Template-mode setting tokens are found with
hookMapper's own token grammar (a narrower regex left brace-holding transforms
unvalidated → silently empty).
**`{{user(PATH).FIELD}}`** (`lib/userRefs.js`): staff lookup by an id in the
data — workflow steps (`attachSettingRefs` loads them; PATH = variable / env /
`setting.KEY`, never `this.*`) and rule/hook params_mapping templates (PATH =
event path / `setting.KEY`). Same active-user rule and fields as user settings;
non-id PATH value / bad field / malformed → step or action fails; empty PATH →
empty. Sequences use `{{users.*}}` instead. Gate = `get_setting`'s:
exact key spelling, never a secret. User fields only on registry type
`user`/`user_csv`: `.id` = first ACTIVE user (`user_auth LIKE 'authorized%'`),
others joined `, `. Staff routing in automations goes through these settings,
never a hardcoded user id / address: `deadline_tasks_to`, `lead_followup_assignee`,
`appt_report_to`, `default_task_assignee`, `office_alerts_to`, `it_tasks_to`
(automation-only: the technical owner's tasks), `feedback_notify_to`
(user_csv; the Client Feedback Survey notify workflow), `court_summary_to` (csv; also
`court_activity_summary`'s default before `email_default_to`).
Staff-facing rules: `manual/03-YisraFlow/17-settings-and-staff-in-automations.md`
(each automation chapter opens with a pointer to it; `lib/caseyPrompt.js` names
both placeholders and the chapter).
`taskService.createTask` refuses a `to` that is not a user id (task_to is INT
under non-strict sql_mode — an unresolved token used to insert as 0).

## 9. CALENDAR SERVICE

The days are the FIRM's: `app_settings.firm_closed_days`, a JSON list of rules
(`lib/closedDays.js` — shape, validation, expansion to dates); no day is named
in the scheduling code. Effects: `closed` (nothing automated is placed there)
and `quiet` (the office works; only `nextBusinessDay` / `business_deadline`
step over it — a staff date passes `quiet:false` / `quietDays:false`, and
`prevBusinessDay` appointment reminders and `nextOpenTime` ignore it). `[]` =
open every day. An ABSENT, blank or unreadable value falls back to the last list
that could be read (`firm_closed_days_last_good`, written by the code) with a
critical alert; with no copy everything here throws `CLOSED_DAYS_UNKNOWN`, so
nothing is ever scheduled or sent as if the firm were open.
**Hours:** a closed rule with an `eve` / `end` follows the sun unless it is
`fixed`: `shabbos_lead_min` before the sunset of the day before, `shabbos_end_min`
after its own (blank = 40 / 72); its written hours serve only where no sunset is
stored, which raises a critical alert. **Stored ahead:** `firm_calendar_data` holds
about two years of sunset times (one per day, by the ZIP code in `firm_address`)
and holiday dates, read by `services/closedHours.js`; Hebcal is asked at run time
only past them, and no answer → `CLOSED_DAYS_UNKNOWN`.
**The editor** (Availability Manager → The firm; `/api/closed-days`,
`services/closedDaysService.js`): `save()` writes the rules, `firm_hours`,
`firm_calendars`, the minutes, `firm_calendar_data` AND the booking closures
(`firm_blocks`, source `rule`) in one transaction, so scheduling, sending and
booking cannot disagree. These keys have registry posture `edit:'page'`: the
App Settings API refuses them, because a write that skips `save()` leaves old
closures. Never write `firm_blocks` or the keys by SQL for the same reason; if
you must, run `generate_firm_blocks` (monthly job: later dates, same rebuild).
`firm_hours` limits no booking: it is the time a message held at night goes out.
`firm_night` is when automated messages to clients wait for it: `["21:00","08:00"]`,
the default when unset or unreadable; `[]` = never (`calendarService.nightHours`). A holiday calendar is an entry of `CALENDARS` (`lib/closedDays.js`) plus
one of `SOURCES` (the service). Rolling back past this code: see the header of
`scripts/closedDaysEditorMigrate.js` (old code reads `rule` closures as no Yom Tov). Routes: `GET /isWorkday` (no auth),
`POST /nextBusinessDay`, `POST /prevBusinessDay` (attempts ladder).

**The block at sending** (`services/sendGate.js`; its header has the table of
purposes). `phoneService.sendSms` / `sendMms` and `emailService.sendEmail` ask on
EVERY call, and a caller that names no `purpose` is `automated`: held on closed
and quiet days, and at night (state `night`) unless every recipient is staff
(`isStaff`: `users.email` / `phone`, `email_credentials`). So a new sender is held until someone decides otherwise; one that
answers what a person just did passes `purpose:'reply'`, a notice to staff
`'staff'`. `tests/followupsF1bSentByCallers.test.js` pins which calls name one.
- A held message becomes a `scheduled_jobs` row (`data.type` `held_message`), the
  sender returns `{held:true, reason, until, job_id}` instead of a provider id,
  and `release()` sends it once (idempotency key `held-job-<id>`) after asking
  again and re-checking the opt-out. A caller that stores the provider id must
  expect none.
- A send FUNCTION run outside an engine stores its whole call instead (`holdCall`,
  `data.type` `held_call`, run by `releaseCall` behind the same kind of claim; an
  e-sign call gets one attempt). Never store it as `internal_function`: that type has
  its `{{setting.…}}` filled again, in text an outsider may have typed.
- Both engines ask BEFORE the step (`beforeStep`): it is put off whole, nothing is
  recorded, and its conditions are judged when it runs. Sequence: the same job goes
  back to pending (`deferred`). Workflow: a new resume at the start of the unbroken
  run of checks before the step (`onlyAsks` in `lib/workflow_engine.js`: a fixed list
  of functions that only read, and GET webhooks), else at the step. A new function
  that only reads joins that list; one that writes must never.
- A sequence step of a `pre_appt` template goes at night only when its timing is
  `before_appt*`; at another timing it passes `nightToo`.
- A reopening is spread over ten minutes by recipient (`placeOf`), never the very
  second a stretch ends: a job due then could find the firm still closed, and its
  new resume would have the running job's own key and be dropped as a duplicate.
- `emailService.sendEmailDirect` does NOT ask (comms hub = a person; campaigns ask
  per recipient before the reservation).
- A person: the four staff send routes carry `confirmClosed` → 409 `FIRM_CLOSED`,
  which the shell's `apiSend` turns into a question and resends with
  `X-Send-While-Closed: 1`. A person's `sentBy > 0` is never held.
- Mail set to go later: `POST /api/mail/send/schedule` asks about the chosen time
  (409 with `scheduled:true`, answered by `X-Send-While-Closed: scheduled`, stored
  as `while_closed`); the job asks again (`later`) unless that is set.
- A critical alert never waits (Fred, 2026-12-23). The digest does (`later`; rows
  stay undigested, first sweep after), unless it carries a critical group or the
  days are unknown — except that a tenant other than the implicit one whose
  time zone is not known has its digest held, not sent (§40, T8d-3).
- A sequence whose next time cannot be chosen (`CLOSED_DAYS_UNKNOWN`) keeps its
  enrollment: a `sequence_step` job with `place_from` runs `placeStep` every 10 min.
- A failed send whose outcome is unclear (`mayHaveGone`) keeps its claim: never resent.
- Not seen by the block: Zoho sends by a person, webhooks / hook targets / custom
  code calling out, Google's own attendee emails (`ref/plans.md`).

## 10. SCHEDULED JOBS

Unified `scheduled_jobs` queue, index (status, scheduled_time), drained by
`/process-jobs` (Cloud Scheduler, every minute; claims ≤ 10 per pass, ≤ 5 of
them `campaign_send` rows — other jobs first, §17). A
near-due (≤ 90 s) `workflow_resume` / `sequence_step` row also gets a Cloud
Tasks doorbell → `POST /process-job/:id`, which claims that one row at once
(lib/taskQueue; the tick is the fallback). The engine-internal types and
`hook_retry` run awaited inside the claiming request (`deferredWork`), never
detached. Scheduling types: `one_time`, `recurring` (cron,
`max_executions`/`expires_at`); execution flavors in `data.type`: `webhook`,
`internal_function`, `custom_code` (vm, or QuickJS/WASM guest when config has
`code_mode:'safe'`; 60s default timeout — lib/job_executor; a standard step's
vm runs in the scrubbed child unless the operator's `custom_code_child_process`
(the wired tenant's row, `firmConfig.platformCfg` — never the step's own
tenant's) is explicitly `'0'` AND the step is the wired tenant's: any other
tenant's standard step runs in the child whatever the switch says — absent fails closed to the child). Engine-internal:
`workflow_resume`, `sequence_step` (hidden from list unless
`?internal=true`). App-managed: `task_due_reminder`, `task_start_reminder`,
`held_message` / `held_call` (§9), `hook_retry` (ONE retry at +60 s — the row's `max_attempts`/`backoff_seconds`
are never consulted, §16), `campaign_send`, `mail_sent_read_seed` /
`mail_sent_case_link` (mailbox, §0). `task_daily_digest` is retired (the
digest is `internal_function` `run_task_digest`). Cadence: Cloud Scheduler
ticks `/process-jobs` every minute; the doorbell above also covers near-due
one-time creates; the row stays the authority and the tick the backstop.
Retries are not pushed, so the effective retry backoff floor = the tick
(~1 min). Each tick drains `domain_event_queue` and queued `hook_executions`
(`lib/hookDrain`, the fallback for missed doorbells) BEFORE claiming jobs.
Recurring `internal_function` jobs are the house pattern for daily services
(oauth refresh, event digest, the comms-archive sweeps).
**custom_code invariants:** a STANDARD step (absent/`'standard'` mode) needs
`automations.manage` at every writer — workflow step routes + `test-step`
(`lib/codeStepGate.js`) and `POST`/`PATCH /scheduled-jobs`; only the literal
`'safe'` passes ungated; an unknown mode throws at dispatch, no fallback. The
result crosses from the child as `__cc`-tagged JSON (Date / `undefined` /
non-finite numbers survive); a cycle, function or symbol final value is a step
error — never a throw in the parent's IPC listener, which is uncaught and exits
the instance. **Dispatch selector:**
`executeJob` reads `data.type`, and every payload builder (workflow_engine,
sequenceEngine, `POST /workflows/test-step`) spreads the step config FIRST and
pins `type` LAST; step writers refuse a config `type` key — a step's config
can never redirect a step to `custom_code` or `webhook`.

## 11. APPOINTMENT LIFECYCLE

All through `apptService`; every mutation follows the same shape — status
UPDATE → cancel reminder workflow → sequence effects → optional
comms/task → log → non-blocking GCal:
- `createAppt`: insert (+utc) → log → 341 Meeting updates
  `cases.case_341_current` → cancel no_show sequences → confirm SMS/email →
  GCal (fire-and-forget) → start reminder workflow (execution id stored on
  the appt).
- `markNoShow`: enroll no_show sequence unless already enrolled.
- `markAttended` / `cancelAppt` / `rescheduleAppt` (old → 'Rescheduled',
  new appt runs full createAppt chain) / `rescheduleLater`.
- Follow-up task (`cancelAppt` / `rescheduleLater`, `create_task`):
  `createFollowUpTask` assigns to the acting user, else app_setting
  `default_task_assignee` (API-key callers such as wf50 carry no userId);
  neither → no task + `appt_followup_no_assignee` alert. task_from stays the
  acting user (0 for automations). Never throws.
- Provider cancel notice (`notifyProviderOfUnattendedCancel`): a `cancelAppt`
  with no acting user and source ≠ 'client' texts appt_with (users.phone;
  not allow_sms-gated). Staff clicks silent; client cancels ride
  `notifyStaffOfClientAction` (roster ∪ provider) — never both. Both send from
  sms_staff_from → sms_default_from: sms_default_from alone is the provider's
  own line in prod (self-text).
Status values are Title Case with spaces ('No Show', 'Canceled' one L).
`appt_end` is GENERATED.

## 12. FRONTEND ARCHITECTURE

**Shell:** `public/index.html` is the ONLY top-level shell (the other
top-level HTML files are panes it loads in iframes; some, like `case.html` /
`contact.html`, nest their own). It owns JWT auth + `apiSend()` — apiSend
MUST stay in the shell; iframes use `const P = window.parent; P.apiSend(...)`.
`apiSend(endpoint, method='GET', payload=null, extraHeaders={})` → parsed
JSON (204 → null); re-login + one retry on 401; **non-2xx throws `ApiError`**
(`.message .status .statusText .body .url .method`) — structured 4xx callers
read `.body` directly. (`contact-form.html` still uses the pre-ApiError
direct-fetch bypass — refactor pending, plans.md.)

**firmData:** loaded once from `/api/firm-data`, relayed to iframes
(`window.firmData = P.firmData`). Includes user 0 by design. Role filtering
is declarative: `<select class="userslist" data-userlist-filter="does_appts">`
— the populate loop filters by that boolean column; no attribute = all users
(intentional for task_from/log_by filters). Swal-built dropdowns inline the
same `.filter(u => u.user_type)`. MySQL booleans arrive as 1/0 — truthy
checks fine, never `=== true`.

**entityData (parent-as-data-source):** `case.html`/`contact.html` load
the entity once into `window.entityData`; child form iframes read it (a
form's `endpoints.load.path` doubles as the lookup key) instead of
fetching. contact.html flattens phones/emails/addresses INTO
`entityData.contact` for the repeaters.

**Save → refresh → push:** ONLY `yc-forms.js` sends the `form-saved`
postMessage (forms sending their own = double refresh). Parent
`refreshEntityData`: re-fetch from API (never trust form-sent data) →
update header/tables → scan iframes for `ycForm` (try/catch — cross-origin
iframes throw SecurityError) → push fresh data into non-dirty forms
(`populate()` + re-run `onLoad`); dirty forms untouched. `_original`
re-snapshots after `onLoad` so computed fields don't look dirty.

**Boot:** iframes sourced during parent init use the `waitForParent` poll
(`if (P.apiSend) return init()`); lazy-loaded admin iframes skip it.
Content-height iframes post `{type:'iframe-resize'}`; parent sets height
(ResizeObserver + last-height dedupe on the form side).

**Repeaters (yc-forms.js)** are minimal — per-form glue that's always
needed: masks don't bind on cloned rows (`_setupMasks` runs once at init —
use a delegated capture-phase blur handler); `collect()` does NOT strip
masks on repeater inputs (server normalizes); primary-checkbox exclusivity
+ auto-promote logic is form-side; save-time "no primary" guard is the UI's
job (server aggregate path never auto-promotes).

**Key pages:** case/contact (tabs of iframes: forms/*, sendingform,
communicate), `automationManager.html` (Workflows/Sequences/Jobs/Hooks
tabs), `campaign.html`, `checklistView(s).html` (§19), `eventform.html`,
`connections.html` (§21). Swal popups render in the PARENT DOM — inline
`onclick=` in Swal html resolves against parent scope and breaks for
iframe-defined functions; bind in `didOpen` instead.

**List tabs (Cases / Contacts / Appointments / Calendar; custom_table_view
arc, Nov 2026):** each tab renders from a column model and a ROW CACHE
(`appts`, `events`, …): every fetch outcome — success, empty, error —
reassigns the cache and re-renders, and the colsRender functions render rows
unconditionally (CLAUDE.md invariant: a skipped assignment resurrects dead
rows under live action buttons). The Columns modal (`ycColsDialog` in
scripts.js) sets visibility AND order, saved per browser and per user
(`yc.<tab>.cols_off|cols_on|cols_order.<uid>`; Calendar `CALX_COLUMNS`,
defaults = the original seven, Date / Time / Contact / Case / Status off by
default); export offers All columns / As shown on screen. Custom fields
flagged `list_column` ride the Cases and Contacts pickers (`fieldDefService`
`composeListCf` / `queryListWithCf` / `parseCfParam` — one home for both
lists; `cf_court` seeded ON, `scripts/customTableS4ListColumnFlag.js`).
Filters take multiple values (Case Type incl. (type, subtype) pairs and
Other (unlisted), Stage, Role, Appt Status). The shell's Events tab is
RETIRED (U9b-P4, 11-12: markup, `EVENTS_COLUMNS`, `tabEventsGet`, its bus
reader, the `events` launcher item, `LIST_CSV.events`; `?open=tabEvents`
aliases to `tabCalendar` in wsOpenTarget; saved layouts naming `events` drop
it at render) — the Appointments tab STAYS. `fe-event_types` is a `retired`
registry key; `getEventTypeOptions()` reads the calendar-type registry via
`loadEventTypeOptions()` (one GET `/api/calendar-types?kind=hearing,deadline,
conference,other&active=1` per page, built-in list on failure) and
`newEventDialog` awaits it. `/api/calendar-range` `include_labels` adds
`display.contacts: [{id, name, role}]` (the row's own contact first, then the
anchored case's Primary + Secondary debtors) in the same contacts query
(UNION ALL — the budget stays one query). Manual:
01-YisraCase-overview/08-events.md, 05-Subsystems/13-custom-fields.md.

**Phone layout (≤768px):** one breakpoint, everything phone-specific inside
it, desktop untouched. Shared patterns, all documented where they live:
`.yc-filters` list filter bars (style.css; mobile Filters toggle + active
count via `ycFilters*` in scripts.js), `.yc-stack` for the older inline
`.input-label` forms (style.css — labels above full-width controls),
`swalWide()` for iframe-hosting dialogs (scripts.js). Tables scroll in their
own box rather than widen the page; case/contact tab rows WRAP (a swipeable
single line was tried and rejected 2026-10-06). Gate:
`scripts/mobile-survey/` (CLAUDE.md, Commands & gates).

**Field labels (all widths):** one look — bold, `--text`, `--fs-sm`
(matches yc-forms' `.yc-label`); group headings ("Docket (optional)",
"Reminder (optional)") one step up: bold `--fs` with a rule above; no
trailing colons. Set in four places that must move together: style.css
`.input-label` (carries the note), scripts.js dialog CSS (`.ncf-`/`.na-`/
`.ne-`/`.cad-`/`.oad-` labels + `.yc-flabel` for inline labels), tasks.html
`.tk-dlg-grid`, and pane-local copies on theme.css-only Admin panes
(ctaManager.html, caseconfig/firm.html, caseconfig/contactRoles.html and
settings.html's My access / Manage access sections declare
`.yc-flabel`/`.yc-hint` with these values, `js/ycNoTranscribe.js` scoped to its
`#noTxDialog`, and `js/channelAccess.js` scoped to its `.yc-acc` — style.css and scripts.js don't load there). Known divergences:
toolManager.html styles labels as `.field label` and portaladmin/portalSettings.html
as plain `label` + `.hint` (uppercase 11px `--text-muted`), and settings.html's
older sections keep `label.fld` — a different look. Hoisting `.yc-flabel`/`.yc-hint` into
theme.css would collapse this to one definition (plans.md).

**Hints (help text under a field, a dialog's explanatory note):** one look —
`--fs-xs`, `--text-muted`, weight 400 (≈ yc-forms' `.yc-sublabel`). Use the
class, never inline font/colour: `.yc-hint` (scripts.js dialog CSS — loaded on
pages without style.css too) for dialogs, `.sub-label` (style.css) in the
`.input-label` forms, where it is a 200px control-column box (on its own line,
pad it with an empty `.input-label` — hidden on phones). Warnings keep
`--warn`/`--danger`; list-row secondary text (`.cp-sub`, quick-search rows) is
not a hint.

**Theme tokens (UDS):** `public/theme.css` tokens, overridden per user from
`themeCustom.html`. The `yc-theme-vars` localStorage store is two-axis —
`preset` (palette) and `density` (compact/comfortable); density values are
written into BOTH mode sets. Axis membership is ONE regex,
`/^--(fs|ctl-h|pad|gap)/` (`DENSITY_KEY`); `applyPreset` / `applyDensity`
each rebuild only their own axis's keys. A token theme.css does not restate
under `[data-theme="dark"]` is mode-shared (`isShared`): writers put it in
both sets and `resetMode` sweeps it from both. `scripts/checkThemePresets.js`
lifts `PRESETS` only — density values stay out of it. In style.css, `body`
AND `.logTable` carry `font-size: var(--fs)` (the table restatement is
load-bearing: case/contact are quirks-mode, no doctype — the doctype slice is
in `ref/plans.md`); `.tab-row` caps at `max(850px, 53.125em)`. Mode +
overrides roam with the account (ui_config user `prefs`, §31): localStorage
is the write-through cache, adopted at boot and written through on change by
`ycThemePrefs` (index.html); values validated by `lib/uiConfigShape.js`
`themeValueProblem`. Depth: `ref/THEME-CHEATSHEET.md`.

**Self-sizing textareas:** `autoGrow(el, { max })` (scripts.js) — fits on
input AND re-fits when the box is shown or re-wraps (ResizeObserver on its
width), so it survives being filled while hidden; `max` caps only the
automatic height, and with CSS `resize: vertical` (and no CSS max-height) a
user drag becomes a floor. Call `.fit()` after setting `.value` from code.
Why it exists: case/contact `.tab-content` panes are `display:none` until
`openTab()`, and both pages fill them BEFORE showing one — anything measured
during load reads 0 (the Overview notes box sat at its 100px floor on every
load until 2026-10-06). Users: the Overview notes box (draggable) and
checklistView's note bodies (`resize: none` — render() rebuilds them, so a
drag could not last). The old one-shot `resizeTextarea()` is gone; use
autoGrow for any textarea that should fit its text.

**Content-sized checklistView frames:** `fitFrameToContent(iframe)`
(`/js/yc-frame-fit.js`, its own file because apptform2.html does not load
scripts.js) — call from the frame's onload; returns `{ fit, stop }`. Watches
the framed body for DOM changes AND inline-style changes: a note body
re-fitted from code (the bus repaint of a native card — `.value` plus an
autoGrow height write, no DOM change) left the old DOM-only watch 100px short
with a scrollbar inside the host. Users: eventform.html, checklistsView.html,
apptform2.html (which `stop()`s the previous appointment's watch on remount).
The framed page must be standards-mode with a content-sized body.

**Manual viewer** (`manuals.html` + `routes/manuals.js`): the pane's place is
its hash — `#/<sec>/<file>/<anchor>`, anchors = GitHub heading slugs;
`search` is reserved (`#/search/<q>` results, and `/manual/search` is
registered before `/manual/:section` — no manual folder may take the name); a
hit links `#/<sec>/<file>/~<n>/<q>`, n = the heading's ordinal among the
chapter's h1..h6, replaced by the heading's id on arrival. Shell deep link:
`/?manual=<sec>/<file>/<anchor>`. Chapter titles = the H1 minus its `N — `
counter; section labels + card blurbs = `manual/README.md`'s Sections table.
Search index is in-process, built on the first query (chapter bodies, not
READMEs); the server's heading count must match what marked renders —
`scripts/mobile-survey/manualOrdinals.js` checks it (rerun after a marked pin
bump or a parser change). Contracts: the route file's header.

**Workspace URL:** the shell's address bar is a live workspace snapshot
(`syncWorkspaceUrl`: replaceState, one write per microtask, gated until boot;
the version guard reloads through `window.ycReloadUrl`):
`?files=c<case_id>|p<contact_id>|b<id>[~rest],…` + `?open=file:<n>` (a file's
rest lives in its token) or `?open=<mainTabId>[~rest]`. A rest = one
`~`-joined segment per frame layer, each layer owning its vocabulary (case /
contact: `data-ws-tab`; comms: email|phone|team; a firm page's
`firm:<slug>` head (More Features / Admin: `firm:more` / `firm:admin`) and the
panel tab `tabPanel` (§31): the open drill panel's FEATURE_REGISTRY id;
automationManager / caseConfigManager: their `SUB_PAGES` id, e.g.
`firm:more~moreAutomations~triggers`). Grammar in `public/js/ycSubTab.js`:
`[A-Za-z0-9_-]{1,32}`, depth ≤4, ≤128, empty = default, invalid → dropped at
its layer (file/tab kept). Vocabulary or surrogate DB ids ONLY: the URL rides
Referer into jwt_api_audit_log, redacted by key (credentials, `q`), not value.
A leaf reports from its ONE switch function (`ycSubTab.leaf.report` → parent
`window.ycReportSubTab(frameElement, rest)`) and takes the handed-down rest
ONCE at boot (`leaf.take` → `ycTakeSubTab`); file pages add `ycApplySubTab`
for the dedup refocus. The shell accepts only a file's / main tab's own pane
frame or a drill panel's direct iframe (not Swal / tool dialogs), shows only
the ACTIVE view's rest, and never opens anything on a report. `?open=`'s head
must be a tab the effective registry offers (`wsMainTabAllowed`, after
applyAccess; else Home — Settings by its own item `moreSettings`, launcher-nits
C2); the hub tabs are gone (launcher-nits C4), so `tabMore` / `tabAdmin` are
ALIASES (`WS_HUB_ALIAS`): the firm page `firm:more` / `firm:admin`, else, with
a panel named, the panel tab — resolved client-side only, the server never rewrites a
head (`WORKSPACE_TABS` keeps both, for old links and signed tickets); a drill panel reopens ONLY via `ycLauncher.exec(id,
{ page })`, for a plain registry id whose tile ON THAT PAGE has `data-target`
— a neutral the page's layout placed there (S6c-4: `firm:more~adminUsers`
reopens Users on More Features when its page holds Users) — never
action/dialog tiles, unplaced tiles or `firm:` ids. The panels live on the stage (`#ycPanels`, below);
`wsDrillPanels(tab)` maps a page's tiles to stage panels, `wsFrameOwner` maps
a stage pane to the active page when it has a tile for the panel, else the
first drill page that has. Leaves: case.html, contact.html, comms.html, and two drill-panel
panes, automationManager.html + caseConfigManager.html (a gated sub-tab —
Config's Firm or System — is taken at boot but opened only after its reveal, and only
if the default is still showing). `reports.html` is a take-only leaf
(`report~<id>`, never reports); the manager's `<sub>~<id>[~<kind>]` tokens are
parsed at boot (`parseRecordRest`, AUTO_UI S1) and reported by every
record-bearing pane — Casey v1's shell navigation built them through this
hand-down until Casey v2 S6d-1 (2026-11-30); the URL is now their only producer. A new pane: load ycSubTab.js; report from its one
switch; take once AFTER the content deciding which choices are visible;
restore by clicking / calling its own switch; never throw on a token. Server:
`lib/shellLinks.js` builds staff deep links by exact id; legacy `?case=` /
`?contact=` (a limit=1 search) is accepted forever. One-shot dialogs ride plain
params, digits only: `?appt=`, `?event=`, and `?document=<documents.id>`
(`documentLink` → the shell's `showDocument`, which asks
`GET /api/documents/:id/view` at that click — a permanent staff link to a file,
by id, nothing in it expires). Gate:
`scripts/mobile-survey/wsurl.js` (heavy-gate `browser`) + `tests/wsurlS*.test.js`.
Detail: index.html's WORKSPACE URL comment; deferred levels: plans.md.

## 13. WORKFLOWS IN PRODUCTION — retired section
Query the live `workflows` / `sequence_templates` tables; a static list here
was stale by definition.

## 14. PENDING / TODO — retired section
Deferred work lives in `ref/plans.md` (still-live items merged 2026-09-14).

## 15. QUIRKS THAT BITE

Cross-cutting invariants live in CLAUDE.md; schema-level ones are COMMENTs
in ref/database.sql. The rest:
1. Title-Case-with-spaces status enums; 'Canceled' one L.
2. `task_status` 'Deleted' (not 'Canceled'); 'Incomplete' is a frontend
   filter = IN (Pending, Due Today, Overdue).
3. Sequence/job cancellation = UPDATE to a terminal status, never DELETE.
4. Enum migrations: expand → data UPDATE → contract. Never out of order,
   and always BEFORE code that writes new values (relaxed sql_mode coerces
   unknown enum writes to '' silently).
5. `query_db` limit silently clamps at 1000.
6. Campaign retry backoff floor = poll cadence (~1 min, the `/process-jobs` tick).
7. `email_default_from` is the app_settings key (not email_from_default).
8. Deferred `require()` inside function bodies for circular imports
   (sequenceEngine ↔ internal_functions).
9. Per-row validators keep `is_primary: undefined` distinct from `false`
   ("didn't say" = auto-promote eligible on dedicated POST; aggregate path
   never auto-promotes). Reconciler demotes the displaced primary only when
   the new primary is a DIFFERENT row, and demote runs before inserts or
   `uk_one_active_primary` fires.
10. Cloud Run filesystem is case-sensitive — iframe `src=` casing matters.
11. `ALTER TABLE … DROP COLUMN` succeeds while a DB trigger still names the
    column — then EVERY UPDATE of that table fails `1054 Unknown column … in
    'OLD'`. A zero-row UPDATE does not show it; a one-row no-op does. Rebuild
    the trigger first (`ref/migrations/2026-10-13_custom_fields_s5b_drop_clio_columns.sql`).

## 16. YISRAHOOK — WEBHOOK RECEIVER & AUTOMATION ROUTER

One route `POST /hooks/:slug` replaces per-integration endpoints; each hook
is a DB row describing auth → filter → transform → ordered delivery
targets. **Ack first, work after (10-27):** the receiver writes the
`hook_executions` row (status `received`, `claimed_at` NULL — QUEUED), awaits
a Cloud Tasks doorbell (`taskQueue.enqueueHookExecutionDispatch`, task
`he-t{tenant}-{id}` → `POST /process-hook-execution/:id`, §40) and answers
`{status:'received', slug}` in ~50–150 ms (the doorbell RPC is capped at
1.5 s, `taskQueue.HOOK_DOORBELL_DEADLINE_MS` — a slow Cloud Tasks costs
latency the cron repays, never an answer past RC's 3 s; every other doorbell
keeps the 15 s default); 503 only when the maintenance spool cannot store an
event. `lib/hookDrain.js` runs filter → transform →
every target request-bound from that route, or from the 60 s `/process-jobs`
cron (`sweepStale` + `drainBatch`, after a 20 s doorbell grace) when the
doorbell never landed. Landing-page form posts take the same record + doorbell
path before their 303 (`routes/pageLanding.js` `queueSubmission`, 11-19: the
FLAT envelope, no dedup, capture as here; `hook_async_ack`='0' falls back to
the old detached executeHook; a missing or inactive hook falls back to
`_catchall` like the receiver — the row keeps the page's hook slug, the
envelope gains `_unmatched: true`). The row is the scheduling authority, the task a
doorbell — the `domain_event_queue` pattern (§T1). Claim = ONE conditional
UPDATE (`status='received' AND claimed_at IS NULL`, `attempts+1`); Cloud
Tasks is at-least-once and the loser does nothing. Synchronous runs
(live-test, `/internal/hook-replay`, the kill-switch path) INSERT their row
already CLAIMED (`hookService.recordExecution` `claimed:true`), so the drain
never touches them; `executeHook({executionId})` skips its INSERT and the
capture intercept (capture is a receive-time decision) and stamps
`completed_at` on every terminal UPDATE. Kill switch: registry
`hook_async_ack` (the operator's: the wired tenant's row, `platformCfg`) — only `'0'` selects the 08-24 split-phase receiver (fast
targets before the answer). Why: RingCentral requires the 200 within 3000 ms
and blacklists after ~10 min of late answers; one slow body (≤ 15 s) or a
saturated hooks lane used to make every RC answer late. Measured before the
change (30 d, 5,054 RC answers): p99 0.65 s, max 1.46 s — a tail risk, not
the median. Cost: the workflow start gains a hop (~+1–2 s; the cron tail of
≤ 60 s now applies to two hops). Both INSERT and enqueue are awaited BEFORE
`res.json`: a detached enqueue starves under the post-response CPU throttle
(37% of detached domain-event doorbells land within 2 s vs 97% of awaited
ones). Research: `local/RESEARCH_async_hook_receiver_FINDINGS.md`. Depth:
`manual/03-YisraFlow/09-yisrahook.md`.

Target types: `http` (default) | `workflow` (transform output = init_data;
INSERT retries cleanly but async advance failure does NOT re-trigger
delivery retry) | `sequence` (enrollContact; duplicate enrolls throw) |
`internal_function` (`params_mapping` with literal/'flat'/dot-path sources;
NOT inherently idempotent — retried side effects can duplicate). All share
filter/transform/conditions/retry (`hook_retry` jobs). Internal deliveries
log synthetic `internal://…` URLs.

**Capture-before-publish (09-03):** the init-data capture block runs BEFORE
the never-published/inactive gate at all four execution-creation sites;
`hook_delivery_logs.status` includes 'captured'. Arming capture on a new
workflow stores the payload as its sample instead of losing it.

**Code mode:** a `code` filter, hook transform or target transform runs in
the QuickJS guest in the sandbox child (`hookService.runFilter` /
`runTransform` → `lib/guestCode.js`; async, every caller awaits). A filter
that throws or times out = filtered with `filter_passed=0` + error (the
body's answer — the house non-match rule). A filter that could not RUN
(`GUEST_CODE_BUSY`) made no decision: `runFilter` returns `failed`+`busy`,
the execution is `failed` with `filter_passed=NULL` and the tagged error,
nothing dispatched (Fred, 10-27 — overrides the non-match rule for BUSY only).
Engine limits and lanes: §26 "The shared engine".

**A failed transform delivers nothing** (10-27 — the §26 hard semantics, which
hooks used to break by delivering `{}`): `runTransform` returns `failed: true`
for a code throw / timeout / sandbox failure / `GUEST_CODE_BUSY` (error tagged
`[GUEST_CODE_BUSY]`) / a non-object return (`return {}` is an object and
delivers), a mapper whose every rule errored with nothing mapped (a PARTIAL
mapping delivers, errors recorded), or an unparseable string config.
Hook-level → the execution is `failed` with the error and a NULL
`transform_output`, no target runs. Target-level (`deliverToTarget`) → that
target only: a failed delivery log + ONE `hook_retry` at +60 s (re-runs the
transform; `executeRetry` never throws on a failed delivery, so process_jobs
completes the job and `max_attempts` is never consulted — no third attempt),
execution `partial`/`failed` by the usual tally; `executeRetry` obeys the same
rule and never delivers a NULL `transform_output`. Dry runs report both
(`status:'failed', dry_run:true` / a target's `skip_reason` +
`transform_errors`). Recovery = replaying the row's `raw_input` (Logs → Test
tab → Live Test). **BUSY is retried by the drain, never by the sender
(10-27):** a filter or hook transform that got no sandbox slot
(`GUEST_CODE_BUSY` — nothing ran) comes back `busy: true`; `hookDrain`
re-queues the row (status `received`, `claimed_at` NULL, filter/transform
columns cleared, the tagged error + "re-queued for the next drain (attempt N
of 3)") and the cron runs it again a tick later, up to `MAX_ATTEMPTS` (3),
then `failed`. The 10-27 Quo 503 path (`redeliverOnBusy` / `isQuoDelivery`)
is GONE: every sender gets 200 at receipt. RingCentral (hooks 21–23) counts
non-2xx AND answers slower than 3 s as failures and blacklists the
subscription after ~10 min (no notice, events dropped, recovery = delete +
recreate; `rc_renew_subscriptions` GETs each subscription daily and raises a
deduped daily `error` alert when its status is not `Active`). **Dedup on the
provider's event id (S3, 10-27):** `hooks.dedup_path` (a dot-path into the
event — RC `body.uuid`, Quo `body.id`; Quo sends no `webhook-id` and DOES
redeliver, 5 duplicate groups in 14 d) is resolved by
`hookService.dedupKeyFor` at receipt and stored as `hook_executions.dedup_key`
(UNIQUE with `hook_id`; >191 chars → sha256); a redelivery's INSERT fails
ER_DUP_ENTRY and the receiver answers the same 200 with NO row and no
doorbell (`recordExecution` `{dedup:true}` → `duplicate`). Only the
receiver's normal path dedups: a synchronous run (live-test, replay,
kill-switch path) is a deliberate re-run and stores NULL; NULL keys never
collide. Routes validate the path (identifier segments, ≤ 100); the editor's
Filter tab has the field. Seeded by the S3 migration on hooks 16/17 (Quo) and
21/22/23 (RC). Hooks-lane
queue budget 10 s (`GUEST_CODE_QUEUE_WAIT_MS_HOOKS`, queue cap 100) — the
lane is no longer request-bound. Stale claims (`sweepStale`, 15 min): a
claimed row still `received` is re-queued while `attempts < 3`, else
abandoned (`failed`); a claimed row in `processing` (transform written,
targets may have fired) is `failed` and NEVER re-run. Alert sweep
`_scanHooks`: a BUSY-only failure is `warning` (guestCode's
`guest_code_saturated:hooks` owns escalation; hook-level partial-mapper rule
warnings are not counted as causes), anything else `error`. Live
bodies use `console.warn` — it still reaches the log as a warning. Authoring
stays `automations.manage` (B5).

**Maintenance freeze — the hook spool:** `MAINTENANCE_MODE=1` on a revision is
a write freeze. The `lib/maintenance.js` gate (mounted in `server.js` after
cors + the build stamp, BEFORE body parsers / static / the 5xx observer —
order is tested) 503s everything except `GET /api/healthz` (a read: it
answers whether the database does) and `POST /hooks/:slug`, which captures
the authenticated event to the PAUSED Cloud Tasks queue `yc-hook-spool`
(`lib/hookSpool.js`) instead of executing; replay is `POST
/internal/hook-replay` (`routes/internal/hookReplay.js`, internal key only,
idempotent on `raw_input.meta.spool_id`). Invariants: `hookSpool.put()`
REJECTS on failure — the opposite of `lib/taskQueue.js`, which swallows —
because during a freeze the task is the event's only copy: the receiver turns
a rejection into a 503 so the sender retries, and `put` ignores the
`cloud_tasks_enabled` kill switch. The spool queue has unlimited attempts
(`max-attempts -1`) on purpose: Cloud Tasks deletes a task whose attempts run
out on any status, and here a task may leave only on a 2xx from the replay
route — so that route's 2xx means "finished with"; never answer 2xx for
something that should be retried. A new MACHINE-facing entry point that
acks-then-works (2xx regardless of its own failure) needs its own capture
path or it loses events during a freeze; today the hook receiver is the only
one — everything else retries (Gmail Apps Script, schedulers, Cloud Tasks) or
reads the response, so a 503 is safe. Landing-page form posts
(`routes/pageLanding.js`, "always 303") are that shape with a PERSON on the
other end: pages are not served during a freeze and a stale tab's POST gets
the maintenance page. The gate does not stop non-Express writers; the
maintenance revision runs on the read-only DB user as the hard lock.
Procedure: `ref/INFRA_GCP.md` §9; hook side:
`manual/03-YisraFlow/09-yisrahook.md`.

Tables: `hooks`, `hook_targets`, `hook_executions` (raw_input capped 512KB;
`claimed_at` / `completed_at` DATETIME(3) + `attempts` + `dedup_key` since 10-27 —
`completed_at - created_at` is the end-to-end pipeline time), `hook_delivery_logs`,
shared `credentials`. `hooks.auth_config` secrets (`api_key` → `key`, `hmac` →
`secret`) are ENCv1-encrypted at rest (`lib/secretAtRest.js`, access B4; every
write path encrypts, reads are dual — plaintext passes through), decrypted only
in `hookService.authenticateRequest` and, for the editor, the list/get routes
for `automations.manage` holders; `duplicateHook` copies ciphertext. Non-holders
read `GET /api/hooks` without `auth_config` / `filter_config` /
`transform_config` / `captured_sample`. Files: `services/hookService.js` (+ hookTransforms/
hookMapper/hookFilter), `routes/api.hooks.js`, `lib/hookDrain.js`,
`routes/process_jobs.js` (`/process-hook-execution/:id` + the cron fallback). UI:
automationManager Hooks tab. `server.js` mounts rawBody on `/hooks` for
HMAC.

## 17. CAMPAIGN SYSTEM

Bulk SMS/email as ONE `campaign_send` job per contact (Cloud Run timeout
constraint), idempotency_key `campaign:{id}:{contactId}`, UNIQUE
(campaign_id, contact_id) on `campaign_results` backs the reservation and
recordResult. executeSend: existing final row → replay, touch nothing
(`sending` → `unknown`) → status (paused DEFERS, canceled / finished →
skipped) → marketing switch off → skipped → consent by class →
channel check → strict resolve (marketing: after the reservation) →
(marketing: transport HOLD → pause + defer; send-start snapshot) → (bulk
transport: rate window) → RESERVE (`sending`) → (marketing: token, render,
post-render assert) → send → `sent` + checkCompletion (finalizes
sent/failed/partial_fail; `sending` is not done, `unknown` counts like
failed).
**A stored body is HTML anybody with a staff login or key wrote**, stored byte for
byte (placeholders resolve at send; marketing adds its footer and tracking), so
`campaign.html` never gives one to a node in the page: Dup and HTML Code → Rich Text go
through `setRichText` (Quill's `clipboard.convert`, then `setContents`), or the body stays
in HTML Code — on failure, when nothing of it would show, and for Dup whenever Rich Text
would drop a tag, an attribute or a comment. A copy that opens in Rich Text looks the same but
is not byte for byte the stored body: Quill writes a style's declarations and an image's
attributes in its own order. The check counts parts, not where they stand, so a body can move
one and pass (`ref/plans.md`). `convert` parses in an inert document, with one
exception in 2.0.2: for a Word document (`<html xmlns:w=…>`) it builds list items with
`innerHTML` on nodes of the live one, so `setRichText` refuses such a body before `convert`
sees it. Re-check both on any Quill upgrade. Quill fires no `text-change` when the editor was
empty and still is: code that fills it writes `#html-editor`, which is what is sent, itself.
Preview is a `sandbox=""` frame. A new place that shows a
body uses one of those; `quill.root.innerHTML = …` fails `tests/campaignBody.pane.test.js`.
**Any stored text reaches markup only through the page's escape helper** (`escHtml` /
`esc`: & < > " ', so it holds in a quoted attribute too) or as `textContent` / `.value`:
a contact's name and email can come from outside a staff login (public booking, website
intake). SweetAlert's `title` is markup as much as `html` is, and so is the second argument
of `Swal.fire(title, text)`; only `text:` is not. The same holds for the HTML of a message that is sent. A page has ONE such helper: a second
function of the same name silently wins. The sending forms, `js/videoInsert.js` (which also
uses a stored poster or GIF address only when it is http(s)) and the dialog titles of
`campaign.html` are held to this by `tests/sendingFormSinks.sweep.test.js`. The sending
forms load Quill 1.3.7, whose paste writes to a node in the page before it reads it: hand it
only markup this code built.
**Class (YisraMail C1, ref/YISRAMAIL_DESIGN.md §6.1 / §6.4 "As built (C1)"):**
`campaigns.class` operational (default) | marketing, enforced in
`createCampaign` (API keys reach it). Operational: email asks NO consent
(D18 — a deliberate change: before C1 every email campaign skipped marketing
opt-outs), SMS scope `all`; capped at `campaign_operational_cap` (50) DEDUPED
recipients — over it needs `campaigns.bulk` (admin) + `confirmCount` = the
count (403 / 409 naming it), audited (`campaign_over_cap`), stored as
`bulk_confirmed_count`, and may send through a `bulk_ok` row
(`sendEmailDirect` bulk:true, nothing else — D16). Marketing: email only,
topic, `bulk_ok` sender, `campaigns.bulk`, refused 422 while
`marketing_send_enabled` ≠ exactly `'1'` (read uncached); executeSend records
it `skipped` `marketing_disabled` (switched on: the C2 path below). ONE consent
answer for send, picker and compose preview: `consentOptsFor`.
**Marketing send (YisraMail C2, ref/YISRAMAIL_DESIGN.md §6.4 / §6.5 "As built
(C2)"):** per recipient one `comm_unsub_tokens` row (`unsubService.
mintOrReuseUnsubToken`, autocommit after the reservation — no transaction
holds the result row, so T2's result-row-then-contact lock order never meets
it; a definite retry re-uses the unused token); render from
`campaigns.send_snapshot` (written once by the first send: firm values,
topic, reply-to, List-Id, the footer-injected template) so a mid-send settings
edit never splits the footer; `lib/complianceFooter` block at the slot marker
or before `</body>` (never after `</html>`), an explicit text part with
visible link URLs; the post-render assert (`footerHoles`) on the final html +
text → `failed` `footer_missing` with no provider call. A throw in the token /
render step clears the reservation (the scheduled→sending flip after it is
C1's: a throw there → `unknown`). Email attachments: `https://` only at create
and in the test send, passed once (`attachment_urls`); the smtp / gmail
adapters never read a local file (`disableFileAccess`). Send: `sendEmailDirect` bulk:true +
List-Unsubscribe / List-Unsubscribe-Post / List-Id (`<topic.sender-domain>`)
+ Reply-To (`marketing_reply_to` → `firm_email`) + tags + `log_body:false`
(email_log body = `smtp.LOG_BODY_OMITTED`); no signature. **Hold:**
`email_credentials.held_at` / `held_reason`, checked before every marketing
send and at marketing create (422 `transport_held`); set by 24 h complaint
rate > 0.3 % or hard-bounce rate > 5 % with ≥ 200 delivered (> 0.1 % warns)
or an SES account-level refusal (`isAccountPausedError`, VERIFY(live) — the
recipient goes back to pending); pauses every running marketing campaign on
the sender; error alert once a day; lifted only by
`POST /api/campaigns/transports/:id/release` (SU + step-up, audited in the
same transaction); resume refuses a marketing campaign on a held transport. **Test send:** `POST /api/campaigns/test-send`
(campaigns.bulk, works with the switch off) — the same render + transport +
headers to the caller's `users.email`, `[TEST]` subject, a dead placeholder
token, no rows written.
**Designs (YisraMail C3a, ref/YISRAMAIL_DESIGN.md §6.3 "As built (C3a)"):**
`email_designs` (design_json + html + text, `archived` flag, no delete) behind
`/api/email-designs` (`emailDesignService`); every save validated by
`lib/emailDesignRules` (rules 1–10, reject never strip, both legs). `createCampaign`
takes `design_id` (email only; existing, non-archived) as provenance — the send
still renders `campaigns.body`. The footer slot = the last `mj-section`
(css-class `yc-footer`) holding only the `<!-- yc:footer-slot -->` comment,
where `injectFooter` injects. The validator is the security boundary (the
editor's canvas CSP is defence in depth — a crafted request skips the editor)
and stays linear: parse5 guarded by a pre-parse scan (nesting ≤ 128, ≤ 256
attributes per tag — exact only because `<script>`, `<svg>`, `<math>`,
`<select>` and `<frameset>` are refused first; never admit one without
revisiting the scan), ≤ 400 conditional comments, html ≤ 512 KB; a new
URL-valued merge tag a design may START a URL with joins `URL_LEADING_TAGS`.
**At most once:** the row is INSERTed `sending` (attempt id
`<job id>:<attempt>`) before the provider call; a later attempt finding it
`sending` records `unknown` and never resends; a DEFINITE provider error (a
reply code / status, a connection that never opened, anything unrecognized)
deletes the reservation and keeps the old retry/permanent rules; an
AMBIGUOUS one (timeout / socket drop, no reply) → `unknown`
(`isAmbiguousSendError`, codes before message heuristics). A failure after the
reservation with no retry coming (final attempt / permanent) marks that
attempt's row `unknown` — never left `sending`. recordResult is FIRST-WINS
(never overwrites).
**Pacing:** marketing + over-cap jobs are staggered at
`campaign_marketing_rate`/min with ONE `campaign_pump` job
(`campaign:{id}:pump`, inside the cancel prefix) that rings doorbells for
sends due within ACCEL_WINDOW_MS, ≤ rate per tick, and defers its own row
60 s until none remain; a bulk transport defers a send 2–8 s when it took
`rate` in the last 60 s. The cron batch claims ≤ 5 `campaign_send` rows
(`name LIKE 'campaign:%:send:%'`), other jobs first (candidate reads, then a
lock by id). **paused** (PATCH from scheduled / sending): the same
transaction PARKS the pending sends (`scheduled_time + 1000 YEAR` — never
due, so a paused campaign never holds the quota); a job claimed before the
pause defers itself 5 min (the backstop); resume (`status:'sending'`) pulls
them back re-staggered from now (a not-yet-started campaign keeps its start)
and re-inserts the pump when sends remain. The pump re-arms its row 55 s out
and rings that row's own doorbell. An over-cap bulk send carries the
`{campaign_id, result_id}` tags (T2 correlation). A DEFERRAL (`deferJob`) puts the job back to
pending at retryAt with attempts / execution_count untouched.
**Error classification:** skips + permanent errors record and return;
transient (socket/timeouts, SMTP 4xx, HTTP 429/5xx, DB blips, resolver
throws) THROW for job retry — except on the final attempt, where transient
is recorded as failed so completion can finalize. Unrecognized errors
default PERMANENT (duplicate sends are worse than one-attempt failures).
Cancellation deletes pending jobs by name prefix; in-flight jobs re-check
status and record 'skipped'. Contact refs only in resolver context.
**Email sender check at create (YisraMail T1):** `createCampaign` loads an
email campaign's sender from `email_credentials` — unknown → 400; a
`bulk_ok` (marketing transport) row → 400 for an operational campaign within
the cap (allowed over it, D16; required for marketing). A within-cap sender
made bulk after create fails each send with the permanent
`bulk_sender_refused`. Invariants: every reader that lists or picks a sender
filters `bulk_ok = 0` (a new one must too); a caller that synthesizes an
`emailRow` from a real row carries `bulk_ok`; no other row shares a bulk row's
SMTP login and no mailbox sends through it (the editor refuses both — the hub's
budget groups by login); an `events_driver` (bulk rows only) adds the
provider's headers at send, and the marketing-only options (`headers`,
`reply_to`, `tags`, `log_body`) exist nowhere else. ref/YISRAMAIL_DESIGN.md §5.2.
**Delivery state (YisraMail T2):** `campaign_results` gains
`provider_message_id`, `delivery_status` (complained > bounced_hard > rejected
> delivered > bounced_soft > unknown — never downgraded), `delivered_at` /
`bounced_at` / `complained_at` (set once per rank), `delivery_diag`,
`bounce_subtype` (SES suppression subtypes stay out of the bounce rate), written only by
`mail_event_ingest` from provider events; `recordResult` never touches them
(C1's `sent` update writes `provider_message_id` only when none is stored).
ref/YISRAMAIL_DESIGN.md §5.4.

**Designer editor (C3b — ref/YISRAMAIL_DESIGN.md §6.3 "As built (C3b)"; manual 11-campaign-manager.md "Designer"):**
`campaign.html`'s third editor mode, `public/js/campaignDesigner.js`
(`YcDesigner`). GrapesJS 0.23.8 + grapesjs-mjml 1.0.8 load from jsdelivr
with pinned SRI ONLY when Designer is picked. Invariants: the canvas keeps the
CSP `frameContent` (stored markup must not run in a same-origin frame that
reaches `parent.apiSend` — test it by behaviour, the meta is rewritten away);
the footer block holds ONLY the `<!-- yc:footer-slot -->` comment (C2 injects
AT it; visible text there would ship), is re-normalized + locked after every
load, stays last in `mj-body`, and its preview is a VIEW of the comment —
never in the model or the export; `mjml-import` / `core:canvas-clear` refuse
and history is cleared after every load (else undo / import remove the
footer); the RTE toolbar has no strike-through (Chrome writes `<strike>`, which
the save validator refuses — a new RTE action must emit only allowed tags);
rich-text editing is ended before every export; images go only
through `AssetPicker.pick` (never the GrapesJS asset manager / base64). The
editor is NOT a security boundary (C3a's save rules + C2's assert are).
`getBody()` is async in campaign.html. Native block drag is a hand check.
**Segments + reporting (C4 — ref/YISRAMAIL_DESIGN.md §6.2 / §6.5 "As built (C4)"; manual 11-campaign-manager.md "Saved segments" / "Daily digest"):** `campaign_segments` = a NAMED compose filter
(`campaignSegmentService` validates every save against exactly the
GET /campaigns/contacts keys, unknown key = 400 `segment_rejected`, `{}` =
everyone; never class/topic), re-run at pick — recipients still freeze at
create, consent re-asked at send. `getCampaign` adds `delivery` +
`transport` for marketing EMAIL only (delivered by set-once `delivered_at` —
a complaint OUTRANKS delivered in `delivery_status`, so never count
delivered by status; unsubs from the ledger by `send_ref` AND source ∈
one_click/unsub_page/pref_page — provider_bounce/provider_complaint rows
carry the SAME send_ref and are not unsubs; the join CAST pinned
`COLLATE utf8mb4_general_ci` or it is an illegal mix). Daily digest:
`mail_bounce_digest` (uiHidden, CTA-denied) over
`mailEventService.bounceDigestData`, recurring job 12:00 UTC
(`ref/migrations/2026-11-05_yisramail_c4_mail_digest_job.sql` — SU console,
AFTER the backend deploy); sends only on activity; kill
`campaign_bounce_digest_enabled`='0' (fresh read); recipient
`campaign_bounce_digest_email` → `alert_recipients`; activity with no
recipient THROWS (failed-job sweep visibility).
**Promotional automations (C7 — ref/YISRAMAIL_DESIGN.md §6.4 "As built (C7)"; manual 03-YisraFlow/05-internal-functions.md "Promotional sends"):** `campaignService.sendPromotional` = ONE recipient,
NO campaign row — a `send_email` step with `promotional:true` + `topic`
takes the full marketing path (kill switch 422, consent by topic with
opted-out → `{sent:false, skipped:'opted_out'}` — skip, never fail; real
token with `campaign_id` NULL; footer + post-render assert; marketing
headers/Reply-To; bulk transport only, named via `marketing_sender` or the
firm's ONLY bulk row; held → 422). Invariants: no campaign_results row →
invisible to transportHealth/digest, bounces still suppress via the
uncorrelated ledger write; email_log keeps the body (the MRPC record);
`design_id` loads a Designer template at RUN time and resolves its merge
tags against `contact_id` IN the function (operational: same resolver, no
footer, reaches opt-outs — D18); SMS promotional refused (D1). AUTHORING is
D13-gated: `lib/promotionalSendGate.js` (campaigns.bulk) at EVERY writer —
workflow steps/test-step/preview, sequence steps, scheduled jobs, trigger
actions + hook targets (params_mapping: the KEY's presence is gated, fail
closed); a new internal-function writer joins it in the same slice. The gate
judges what the engine runs: engines look `function_name` up as an object key
(`['send_email']` runs `send_email`), so a name that is not a plain string, or
holds a placeholder, counts as `send_email`; writers 400 a name that is not
text; a live test-step is judged on the resolved config, a dry run on the
written one. `tests/promotionalSendGate.test.js` holds the gate to the real
lookups. CTA
plans refuse promotional at mint (clicker text would be re-resolved by
renderMarketing). Casey authors promotional (impact card states the
marketing semantics; save gate still binds) but never invents design_id.
`from` is save-required unless promotional is the literal true
(`requiredUnless`); include_signature on promotional is REFUSED;
send_email's ctaInputParams stays exactly to/subject/html — no C7 param
may become a clicker input without review. Account-level SES refusal holds
the transport and fails the step; promotional steps carry no retry policy
(an ambiguous failure may have sent; no reservation row to dedupe).
**Open/click tracking (C6 — ref/YISRAMAIL_DESIGN.md §6.5 "As built (C6)"):** SES Open/Click events are ENGAGEMENT, a separate
axis from delivery: mailEventService branches on them before the
delivery/ledger path — `campaign_results.opened_at`/`clicked_at` set once
(a click stamps both), one `campaign_clicks` row per correlated Click
(idempotent on provider_event_id — INSERT IGNORE, hook retries double
nothing), never delivery_status / the consent ledger / the health sweep.
Uncorrelated engagement (C7 triggered sends) stores nothing. Stats lead
with clicks (opens are Apple-MPP-inflated). Unsub/preference links carry
`ses:no-track` wherever they appear — the footer's, and body anchors via
campaignService.addNoTrack — so an unsubscribe is never a click. Over-cap
OPERATIONAL campaigns ride the same config set: tracked too (Fred may order
the plans.md no-track toggle). LIVE since 2026-11-05: shapes captured
(fixtures open.json/click.json); an open/click SES flags as a likely bot
(`isBotEvent`, a STRING on the wire — Likely/true ignored, anything else
counts) never stamps engagement. The
tracking domain is a CNAME to CloudFront (origin r.us-east-2.awstrack.me,
Host forwarded, ACM cert in us-east-1) — HTTPS needs the CDN, a bare
awstrack CNAME serves the wrong cert (design doc §6.5 As-built C6).
`widget: 'email_design'` renders send_email's design_id as a named dropdown
in both step editors (automationManager caches /api/email-designs once).

## 18. TASK SYSTEM

`taskService` + `routes/api.tasks.js`; response `{data, total}`.
Flow: Pending → Due Today (digest run, on due date) → Overdue → Completed /
Deleted, both reversible via reopen (status recomputed from due date).
Transitions cancel/reschedule the `task_due_reminder` job
(`tasks.task_due_job_id`); reminder fires 8 AM firm time. Daily digest
(cron 13:00 UTC): ALWAYS refreshes statuses, sends only on workdays, per
`task_remind_freq`, optional SMS counts. Every event writes a linked log
row (created/updated/completed/deleted/reopened/transferred). Depth:
`manual/` task chapter.
**Task email mode:** `users.task_email_mode` (`lib/taskEmailMode.js`) — NULL /
'all' = every notice; 'digest' = for a task with `task_from = 0` (Automations)
no assignment email/SMS and no due / start reminder, only the digest. Read AT
SEND TIME from the users row each site already reads — `notifyAssignment`
(verb 'assigned' only: the transfer email always goes; the transferred
task keeps `task_from`, so its later reminders follow the new assignee's mode) and the
`task_due_reminder` / `task_start_reminder` jobs (skip result `assignee takes
automated tasks in the digest`). A new per-task send site joins the gate in
the same slice. Outside it BY DESIGN (they are not task emails): the portal
call-back reminder and its cancel notice (`portal_callback_reminder` — clock
time, a client is waiting), decision-request email/SMS (`decisions.js` creates
its task with `send_assignment_email:false`: the decision message IS the
notice), and workflows' own notification `send_email` steps. The predicate is `getTask`'s `from.id` (= `uf.user`, the
users join): it needs the users row 0 to exist — absent, every task notifies
(fails open). Editors: My Settings (profile route) and the SU Users page;
both refuse 'digest' with an empty `task_remind_freq`.
**What to call a staff member:** `lib/staffName.js`, never the columns: `goesBy`
(their `user_name_style`: first / preferred / formal / full) greets staff in the shell
header (`currentUser.goes_by`, set as text, never HTML), the task
digest + its SMS, the follow-ups and events digests, issue replies;
`formalName` (title + last name, else first + last as edited; ignores the style) is
`{{staff.formal_name}}`; `workingName` (first + last as edited, else `user_name`; no title, no
style) is the provider's name wherever a client or the office reads one — the booking
page's provider list, "With …" on the manage page, the Booking Views editor, the office's
booking alerts. All fall back and are never blank, and none reads
`user_real_name` (it may hold a different name on purpose; `{{staff.name}}` shows it). A new staff
greeting selects `NAME_COLS` and calls `goesBy`; a new place that shows a provider's name calls `workingName`.
**Session-key tasks (D3, §30):** `routes/api.keyTasks.js` — a `tasks.own`
key creates tasks (owned via `tasks.task_session_key_id`, NEVER
task_source) and manages only its own (else 404). task_source
`session_key:<id>` ("Session key #N"); log rows carry `{via:'session_key',
keyId}`. createTask names task_session_key_id only when given
`session_key_id`; the mutators take an optional `logExtra`.
**Assignee pickers vs lists:** /api/firm-data `users` lists EVERY user (pages
resolve names on old records through it — never filter it server-side); each
row carries boolean `active` (user_auth LIKE 'authorized%', the login gate =
findAssignableStaff's) and booleans `ai` / `as_staff` (an AI user, and one
shown as staff — MCP_OAUTH_DESIGN §14). ASSIGN pickers filter `u.user_type && u.active !==
false && !(u.ai && !u.as_staff)` (tasks.html transfer + create; edit always keeps the current assignee):
a hidden AI user is never offered where staff are picked, and where PEOPLE are
picked (a provider, a sender's owner) the test is `!u.ai`; every reader of the
list under public/ is classified in tests/userKindPickers.test.js.
list FILTERS and lookups keep everyone. The server refuses a hidden AI user
as a task's holder for every caller, and as its sender unless it is itself the one acting (taskService createTask /
updateTask / transferTask, update_db's tasks guard — MCP_OAUTH_DESIGN §14.8). Same rule at every other ASSIGN site
(D3b, tests/assignPickersActive.test.js): scripts.js newContact/newApptDialog
appt_with, newEventDialog reminder (+user_type) and "Blocks calendar of",
eventform.html event_with, ctaManager attribution, automationManager user
suggestions; checklistsView "Lists for" puts inactive users under an
"Inactive — view only" optgroup. Where a picker shows a stored value it is
KEPT whatever filter excludes it (event_with: inactive, lost does_appts, or
missing — '0' = Nobody, never user 0).

## 19. NOTES & LISTS (checklists tables)

One table, two shapes via `checklists.kind`: 'checklist' (N `checkitems`,
`status` DERIVED by `computeAndSaveStatus` — never write it) | 'note'
(`body` text, zero items, `status` manual). The compute fn early-returns on
notes — one guard covering all five call sites including
`caseService.mergeCases`. Tagged rows unique per
(link_type, link, kind, tag) — **every tag-identifying query must also
constrain `kind`** (a note titled/tagged "Docs Needed" beside the real list
otherwise gets checkitems written onto it while the portal reads the
checklist — renders empty, no error). `FIND_DOCS_SQL` carries the kind
predicate; workflow 42 v3 fixed the same hole in DB-stored config.

**Docs Needed upsert** (`POST /checklists/upsert-items`): find-or-create the
case's checklist; each item replaces prior items matching on first 22 name
chars; public docs page returns incomplete items only.

**NATIVE_NOTES:** pinned virtual cards that read/write the legacy notes
COLUMNS (cases.case_notes, contacts.contact_notes, appts.appt_note,
events.event_note) — a VIEW, not a migration; client PATCHes the entity.
`cases.case_notes` cannot move (searchCases hot path, report 10, 3 form
templates, merge, tabLeads). `341_notes` deliberately unmapped (no write
path exists; form template 5 maps elsewhere). Known wart: case_notes
editable in two surfaces, last write wins.

**noteLimits:** `NOTE_MAX_CHARS=10000` (String.length) enforced in code at
six sites because relaxed sql_mode truncates silently (four appt_notes were
found cut mid-sentence at exactly 1000). Machine append paths (merge
concat, appt audit CONCATs) exempt by design. `update_db` can still bypass
for `checklists.body` — accepted gap.

**Frontend (all have bitten):** body save must NOT re-render (caret dies);
filtered-out cards must not be built-and-hidden (index matching); native
cards need synthetic draft keys (id is null); `flushBodies()` before
refetch; failed saves keep the draft; plain text only — never innerHTML a
body (no sanitizer exists in this repo).

**Merge:** loser→survivor consolidation matches on tag AND kind; notes fold
body across. Generic `update_db` blocks flipping `kind`.

## 20. COMMUNICATION UI

**Entity Communications feed** (operator view: manual/01-YisraCase-overview/
16-communications-tab.md). `public/entityCommunications.html` is the iframe in
contact.html `tabSend` (ws token `send`) and case.html `tabComms` (token
`comms`), lazy-sourced on first open, `reloadCommunications()` on re-entry,
waitForParent boot. Backed by `GET /api/contacts|cases/:id/communications`
(routes/api.entityComms.js — JWT only, no API keys; `services/
entityCommsService.js`). Invariants:
- **Two row kinds.** Source-backed = `mail_messages` (readable mailbox, or a
  readable alias whose `sliceMatchJs` admits the row) + `phone_event_log`
  (readable line) — grant-gated through `mailboxService.listReadable`.
  Logged-only (`legacy: true`) = `log` rows of type email/sms/call/court email
  with no source; they carry the Log tab's exposure, NO channel grant check
  (ruled 2026-10-22: accepted for now, revisit in a roles/access arc —
  ref/plans.md).
- **Fallback suppression** is grant-blind: a log row with a source anywhere
  (`mail_messages.log_id`, `phone_event_log.log_id`, or a stored copy whose
  message_id/provider_id equals `log_extra.message_id`) never renders as
  Logged-only — else the log is a side door around the grant. `/api/log`
  does not share this rule.
- **Contact scope** = identity match (participants / `other_party`) inside the
  `contact_phones`/`contact_emails` ownership window on the firm-local day;
  the window dates are read through `DATE_FORMAT` (a raw DATE is a JS Date —
  `dayOf` normalizes both; an unreadable bound fails closed; NULL = open).
- **Case scope** is strict by default: the case-scope arm of
  `_buildCaseLogWhere` (no related-contact merge) + sources bridged by those
  log_ids, their message keys, and `mail_sends.case_id`. `include_contacts=1`
  adds the Primary/Secondary/Other contacts' contact scope (never Bystander —
  the Log tab default).
- Court = a mail item whose log row is `court email`, or the Logged-only row
  itself; in practice all court mail is Logged-only (ingest writes no store
  copy). A real SMS sent from a case is absent from the strict feed: the
  provider webhook writes its log without case context (plans.md bridge).
- Search (`q`) runs server-side over normalized fields (`searchFields`) plus a
  digits-only phone match — never the item JSON. Filtering and paging happen
  in JS after loading every readable row (plans.md performance entry).
- **Archive content** (recordings, voicemails, transcripts, summaries) is
  added AFTER grant scoping and the page cut: each page's phone items are
  decorated per party by `commsArchiveView.decorate` — the same grants and
  rules as Comms → Phone — so search never reaches a summary or transcript.
  Every served summary is audited by the route (`admin_audit_log`, tool
  `comms_archive`, action `view_summary`, ids only).
- `from_date`/`to_date` (inclusive YYYY-MM-DD) match the FIRM-local day of
  each item's `at` — not the UTC day; `sort=asc` reverses the sort exactly.
  Logged-only items carry `entered_at` (= `log_extra.logged_at`, set only on a
  hand-dated row); the card shows it as "entered …", and the log tables'
  Date/Time cell does the same (scripts.js `logDateHtml`; CSV column
  "Entered (if backdated)") — a backdated row never reads as recorded on time.
  Only POST /api/log stamps logged_at. The engine's create_log / phone_log
  forward params wholesale to createLogEntry, so a step passing `date` would
  backdate with NO marker — no live workflow/sequence/trigger definition does
  (checked 2026-10-22); keep it that way or stamp it there too.

`communicate.html` — the classic composer, now nested in the feed behind
**Send / log…** (contact: the page's contact; case: a contact picker): SMS /
Email (Quill) / Log Call panels; log-without-sending options; posts to
`/internal/sms|mms|email/send` + `/api/log`. After-the-fact logging: Log Call
has Direction (incoming swaps the From/To rows; typed `from`/`to` are sent so
the feed can name the party) and When; log-without-sending prompts for when.
A changed time goes as `date` (naive = firm time, via `parseUserDateTime`) →
`log_date`; future refused; the typing time lands in `log_extra.logged_at`.
Untouched = no `date`, server NOW(). Log tables flip order from the Date/Time
header (`GET /api/log?sort=asc`); every log_date ORDER BY has a log_id
tiebreak. The case/contact Log tab's Add Log note is one shared dialog,
scripts.js `AddLogDialog`, with the same When contract. `window.communicationContext.
case_id` (set by the feed on a case) stamps its manual logs
`about_type='case'`. `sendingform.html` (case2): modular doc-request actions,
server-side assembly via `POST /api/compose-docs-message`, Docs Needed →
`/checklists/upsert-items`.

## 21. CONNECTIONS — CREDENTIAL MANAGEMENT

Admin-only UI `connections.html`; manual chapters 14/15 in 03-YisraFlow.
Two tables: `credentials` (5 types) and `email_credentials` (smtp_pass is
ENCv1-encrypted at POST/PUT in routes/api.emailCredentials.js; decrypted
only in the SMTP adapter + /reveal, and the adapter hard-fails on a
non-encrypted value; one-time backfill scripts/encrypt-smtp-passwords.js
has run — folding email_credentials into Connections proper stays on
plans.md).

**Encryption:** AES-256-GCM, wire format `ENCv1:` + base64(iv||tag||ct);
`isEncrypted` is a literal prefix check — the old length/charset heuristic
false-positived on provider secrets and silently left plaintext; never
reintroduce heuristics. Encrypted: oauth2 access/refresh tokens +
config.client_secret; bearer token; api_key key; basic password.
`CREDENTIALS_ENCRYPTION_KEY` env (32B base64) — boot fails fast without it.

**Injection (recurring trap):** `buildHeadersForCredential(db, id, url)` —
async, all 5 types — for ALL outbound HTTP. Sync `buildAuthHeaders` returns
`{}` for oauth2: request goes out unauthenticated, provider 401s, UI blames
allowed_urls. `checkUrlScope` pre-flights URL scoping.

**Where a credential may go** (`lib/credentialInjection.js`, 2026-12-24):
`allowed_urls` patterns are matched on the PARSED url — scheme, host and
port exactly, path equal or under a prefix ending in the one allowed `*`
(`parseAllowedPattern`; a save with any other pattern is a 400). An empty
list allows NOTHING for every type but `internal` (own origin, exact port).
Userinfo, a backslash and `.`/`..` segments (encoded too) are refused. A
request carrying a credential goes through `fetchWithCredential`: redirects
are followed by hand, GET only, only while the next URL is in scope —
node's fetch drops only `Authorization` across origins, so an `x-api-key`
credential would otherwise follow a 3xx anywhere. `executeWebhook` THROWS
when a named credential is missing, out of scope or yields no header;
nothing is sent bare, and `buildAuthHeaders` builds no header from a missing
secret. Services that call `fetch` themselves with injected headers (gcal,
gmail, dropbox, RC, Quo, AI) do not use `fetchWithCredential` yet —
`ref/plans.md`. The SU API Tester does, when follow_redirects is on and a
credential is in the request.

**A templated address keeps its shape** (`lib/credentialUrlTemplate.js`): a
credentialed request whose URL came from a template is sent only when the
resolved URL has the template's structure — a placeholder fills in one piece
of data. Compared on the raw text and again on the parsed result: scheme and
authority are the template's own characters; the path has the same number of
segments, a literal segment is identical, and a segment holding a placeholder
has a non-empty filled-in part with no `/ \ ? # ;`, whitespace, control
character or dot-segment (as given, at every level of percent-decoding, and
NFKC-normalised); the query has the same parameters in the same order,
literal names and values identical, no `&` and no `]=` from a value, and a
parameter whose name holds a placeholder has as many `=` as were written
(with a written name, `=` stays data in the value); a fragment only where one
was written. The URL is cut at its first `?`
and `#`, so those are counted: as many `#` as the template has, and — when
the path holds a placeholder — as many `?` (a `?` stays data in a query
value only when the path is written in full). Enforced where the
request is sent, with the template the resolver started from:
`executeWebhook` takes `url_template` (workflow steps —
`workflow_engine.executeStep` sets it from `step.config.url`, the test-step
route from the step it was sent; scheduled
webhook jobs — `settingRefs.resolveJobData` sets it from the stored url;
sequence steps — `executeWebhookAction` passes the stored `action_config.url`)
and `actionDispatchers.deliverHttp` compares an http target's stored url with
the one its `{{setting.…}}` references produced. FAIL CLOSED: with a
credential, a missing or non-text template is a refusal and nothing is sent —
a caller whose URL is literal passes it as its own template, and the template
is always set by the engine or the route from the url as written, never read
from a `url_template` key in the stored config or the request (the workflow
test-step route sets it from the request's step config, after the spread;
`tests/credentialUrlTemplate.route.test.js`). A template
whose scheme or host is itself a placeholder (`{{file_url}}`) has no shape to
compare and is left to the allowed URLs, except that it is refused for the
`internal` credential and for any address on the app's own origin. Without a
credential nothing is compared. A new caller of `executeWebhook`, or a new
site that sends a templated URL with injected headers, passes the template in
the same slice and joins `tests/credentialUrlTemplate.engines.test.js`.

**A request with no credential does not reach a private or internal address**
(`lib/guardedFetch.js`). Nothing bounds such a request's address — it comes
from a stored definition, a placeholder value or the request — so it is sent
through `guardedFetch(url, init)`, which returns a standard `Response` and
refuses loopback, private, link-local (the instance metadata address),
carrier-NAT, multicast and reserved IPv4, their IPv6 counterparts, and the
IPv6 forms that carry such an IPv4 address (mapped, compatible, translated,
NAT64, 6to4) or stand for an address elsewhere (Teredo, NAT64 for local use)
— the ranges of `lib/ssrfGuard.js`. Where: `executeWebhook` without a
credential (workflow webhook steps, scheduled webhook jobs, sequence webhook
steps, the workflow test-step route), `actionDispatchers.deliverHttp` without
one (hook targets, trigger and ingest http actions), the RingCentral adapter's
picture-message attachment, and every email attachment named by an address on
the Gmail and SMTP adapters: `lib/attachmentFetch.js` fetches each one
(`path` or `href`) into bytes before the message is built — 60 s each, within
the adapter's size limit (SMTP: 25 MB in all) — and both adapters set
nodemailer's `disableUrlAccess` beside `disableFileAccess`, so nodemailer
fetches nothing and a part it would have fetched fails the send.
FAIL CLOSED: the step or delivery fails with "This address is not allowed:
private and internal addresses are refused." (`code` `ADDRESS_NOT_ALLOWED`)
and nothing is sent; a name that does not resolve stays an ordinary
`fetch failed`. The address judged is the address connected: the request is
made on `node:http` / `node:https` with a `lookup` that resolves, judges every
answer and hands the socket only what passed, on a socket of its own
(`agent: false`); a host written as an address is judged directly, after the
URL parser has normalised its spelling. Redirects are followed there, each hop
through the same transport, at most 5. http and https only, any port; plain
http to a public host is allowed. No setting switches it off. Time limits
hold with or without a caller's signal: 10 s to connect (resolving, the
socket, the TLS handshake), 300 s of silence after that. A caller's `host`,
`content-length`, `transfer-encoding`, `connection`, `keep-alive`, `upgrade`,
`expect`, `te` and `trailer` headers are dropped — the transport sets its own
— and a 101 answer is a failure. It advertises no compression and decodes an
answer that is compressed anyway as node's fetch does (the transport suite
compares the two on the same server). UNDER JEST the
transport is a stand-in — the host is judged by the same code against a
default lookup that asks no resolver (`localhost` is loopback, any other name
one public address), then `global.fetch` has the request — so a suite that
stubs `fetch` still intercepts, and one that needs a private answer or a real
socket uses `_setLookupForTests` / `_setTransportForTests` /
`_setScreenForTests` / `_setTimeoutsForTests` (they throw unless NODE_ENV is
`test` AND the process is a jest worker — the condition that picks the
stand-in; a plain node child in `tests/guardedFetch.defaults.test.js` pins
it). What a deployed process does
is proven on the real transport, `tests/guardedFetch.transport.test.js`; the
callers in `tests/guardedFetch.engines.test.js`. A request WITH a credential
is not judged: its allowed URLs bound it, and the internal credential's own
origin is often a loopback or private address. NOT COVERED (`ref/plans.md`):
an attachment address handed on to a provider that fetches it itself (Pabbly,
a picture message on a provider other than RingCentral); `formPdfService`'s
logo fetch; the Pabbly address itself, read from a setting
(`services/pabblyService.js`, `services/adapters/email/pabbly.js`); the court
free-look route's followed redirects (`routes/freelook.js` checks the host of
the first address only); media addresses a phone or transcription provider
supplies, fetched by its adapter; the API Tester's followed redirects without
a credential; `lib/ssrfGuard.assertSafeUrl`'s own callers (API Tester,
`pdfService`, the OAuth client document), which check and then let `fetch`
resolve again; and code steps, which keep outbound network. A new send whose address a definition or a request supplies, with no
credential, calls `guardedFetch` in the same slice and joins the engines test.

**System-only credentials** (`credentials.system_only`, 2026-12-25): a
credential reserved for the one built-in integration made for it. The refusal
is the DEFAULT of the loader — `loadCredential(db, id)` returns null for
such a row, `buildHeadersForCredential(db, id, url)` returns `{}`, and
`oauthService.getValidAccessToken(db, id)` (which Zoho Sign calls without the
loader) throws — so a
webhook step, HTTP action, hook target, the API Tester and every service
adapter are refused at RUN time without a check of their own. Only a caller
that passes exactly `{ system: true }` as the last argument gets the row, and
it is still held to the allowed URLs. That option is written in code by the
integration itself — never derived from a request, a step config or a
setting. Set and cleared on Connections (SU), `POST` / `PUT /api/credentials`
`system_only` true / false. Ticking it on a credential whose integration does
not pass the option stops that integration. A new function that hands out a
credential's secret without the loader applies the same default; the test
doubles in `tests/credentialUrlScope.test.js` (`strictDb`) return only the
columns a statement selects, because an unselected flag reads as not set.

**Who sees the credential list** (2026-12-25): `GET /api/credentials` answers
by capability. Without `automations.manage`: id, name and type of the
ordinary credentials. With it: also allowed URLs, timestamps and OAuth
status. System-only credentials are in neither, and not in the rule / trigger
editors' meta (`emailIngestMetaService` / `phoneIngestMetaService`
`targets.credentials`); a capability holder gets them with exactly
`?system=1` — the Connections credential table and the settings picker
(`public/js/ycSettingRows.js`) ask that way; no automation editor, nor the
sender and phone-line dropdowns on Channels (`public/mailboxAdmin.html`), does. The diagnostic
`/internal/email-test/*` routes (an OAuth credential list, and a send that
takes `credential_id_override`, from a staff login only a superuser's) need
`automations.manage` too. Consequence
for every picker — the seven automation editors and the API Tester: a
stored credential may not be in the list, so the editor keeps it as a
selected "Credential #N (not in your list)" option — a `<select>` built from
the list alone falls back to "none" and the next save removes the credential
(`tests/credentialPickerKeepsUnlisted.test.js` runs each page's own code). A
new credential picker does the same and joins that test;
`tests/credentialListVisibility.test.js` fails on a file under `public/` that
names the list and is not in its inventory (it cannot see a second picker
added to a page already there). Kept means kept in the
form: the server still refuses to save a step naming a credential that no
longer exists (workflows, sequences, scheduled jobs, email / phone rule
actions); a trigger rule saves and fails when it fires.

**Who may choose a credential** (`lib/credentialUseGate.js`, 2026-12-25):
naming a credential on an automation needs `automations.manage`. A caller
without it may save a definition whose credential uses are all already
stored in the SAME workflow / sequence / job / rule (any version), and may
not live-test a credentialed step (dry run stays). A "use" is a string:
webhook / http = credential + method + URL (top-level `credential_id` only —
the body is payload); any other type = every `credential_id` /
`credentialId` key at any depth, with its path and function name, so a new
shape fails closed. Called by every writer that stores one — workflow step
POST / PUT / PATCH / bulk and test-step, sequence step POST / PUT / PATCH,
scheduled-jobs POST / PATCH, trigger rule POST / PUT, email + phone ingest
rule POST and action POST / PUT — by the duplicate routes (workflow,
sequence, email + phone ingest rule, hook: `refuseRunCopy`, which refuses
only a sealed run; anyone else copies a source that holds a use, with or
without the capability), and by the
Dropbox and Calendar routers (`refuseCredentialOverride`, body and query).
Hooks are capability-gated whole. `tests/credentialUseGate.routes.test.js` runs one matrix over all 17
writers; a new writer joins the gate and that table in the same slice.
**A sealed code run is judged more strictly than a caller without the
capability**, whoever runs it (`req.codeRun`) — a credentialed step that
calls this app does so as the machine, with no run tag. A run saves a
credentialed step, action, job or hook target only when the WHOLE of it
(type + every config key, compared with sorted keys; a hook target's
`TARGET_WHOLE_COLUMNS`) equals one stored in the same definition, so it
adds no use and changes no config of a step that holds one (what is stored
outside the config — label, position, timing, condition, error policy — is
not compared, and delete / reorder are not gated); it copies no definition
that holds one (`refuseRunCopy`), tests none, overrides none, and changes no hook's own slug, auth,
filter, transform, dedup path or active flag while a target of the hook
holds one (`refuseRunEdit`). Not closed: a run may START an automation that
already holds a use, with its own start data. The whole of an item rides on
the array `credentialUses` / `usesOfRows` / `mergeUses` / `asItem` return;
uses built any other way are refused to a run. Every call site passes
`callerOf(req)`, never `req.auth`; that is how the run reaches the gate, and
`tests/credentialUseGate.codeRun.test.js` sweeps `routes/` for it and counts
the call sites. The hook writers (new hook with targets, target POST, target
PUT, hook PUT, duplicate) call the gate for a run's sake. A new writer that
stores or copies a credential use, capability-gated or not, calls the gate
with `callerOf(req)` in the same slice.
The gate reads the config AS STORED, so no engine may turn a stored config
into another at run time: the sequence engine resolves placeholders in
string VALUES only (`resolveConfigValues` — it used to resolve over the JSON
text, where a key like `"{{x|default:credential_id}}"` became a credential
the gate never saw); the workflow engine never resolved keys, but a
whole-value placeholder resolves to an OBJECT, so test-step judges the
config as written AND as resolved. Both resolvers copy keys with
`defineProperty`: assigned, an own `__proto__` key became the resolved
config's prototype, unseen by any gate that reads own keys. A new engine or resolver keeps both properties.
`PATCH /scheduled-jobs/:id` takes `data` as a plain object only (a JSON
string skipped every gate there and was parsed back by the runner); an
engine's job keeps its data whoever asks (§1, Scheduled jobs).
Not covered: a rule action of type `hook` reusing a hook's credentialed
targets (`ref/plans.md`). A templated URL is held to its written shape at run
time (above, "A templated address keeps its shape"); one whose host is a
placeholder is bounded by the credential's allowed URLs only.

**OAuth2** (`services/oauthService.js`): auth-code + PKCE(S256), state
lookup, refresh-token rotation handled. Refresh is hybrid: lazy
(`getValidAccessToken`, refreshes within 120s of expiry) + daily 03:00
Detroit internal-function job scanning expiring tokens. Both paths take
per-credential `GET_LOCK` + in-process dedupe (both layers required).
Failures: 2-strike before status flips to refresh_failed + one alert
(accommodates the daily-refresh window); admin re-authorizes in UI.
Initial exchange may lack a refresh_token (Google needs
access_type=offline + prompt=consent in extra_authorize_params) — UI warns.

**PUT is deep-merge** (one level) — single-field saves preserve the rest;
changing `type` wholesale-replaces config and wipes oauth state. Redirect
URI must exactly match `${APP_URL}/auth/oauth/callback`.

## 22. AI SESSION DB ACCESS (READONLY + SCRATCH)

A **session key** (the concept's name since access-control B3; formerly
"readonly key" — prefix, header, table and routes unchanged): header
`X-Readonly-Api-Key: ycro_<22 base62>_<expiry stamp>` (keys minted before B3:
64 hex; identity is only `ycro_<body>`, the stamp an editable note) —
SU-managed, max TTL 3 days, shown once. Every call logs to `readonly_query_log` (full SQL + params), through the table's one writer, `services/devTools/queryLog.js`: a row is a session key's (`api_key_id`) or, once `scripts/readonlyQueryLogGrant.js` has run, a connected AI app's (`grant_id`) — never both, never neither, a rule the writer holds (`ref/MCP_OAUTH_DESIGN.md` §12 P1c-2). A connection's row is written BEFORE its call runs, and the call is refused without it (`queryLog.begin`, 503 `NOT_LOGGED` — §12 P1c-3a); a key's is written beside the answer, as ever. The SQL and settings routes' bodies are `services/devTools/readonlySql.js` `run` and `services/devTools/settings.js` `read`: the pools, the caller and the sensitive tier are arguments, and `routes/mcp.js` `grantSql` / `grantSettings` call them for a connection (§12 P1c-2b) — reached only by the developer level's tools in `services/mcp/grantTools.js`, a level offered since P1c-3b: `lib/mcpLevels.js` `LEVELS_SHIPPED` is the one list of shipped levels and `dev` is on it; who may hold the level is `mayHoldDev` there; its tick is `POST /api/mcp-oauth/consent-dev` (§12 P1c-3a, P1c-3b).

**Scopes (access-control B1):** a key reaches only the surfaces in its
`readonly_api_keys.scopes` — `sql.ro`, `sql.ro.sensitive`, `scratch`,
`alert`, `keys.mint`, `tasks.own`, `casey.review`, `temp.clio` (vocabulary `lib/capabilities.js` KEY_SCOPES; each route mounts
`requireKeyScope`, except `whoami` below). NULL (every key minted before B1) = all of them EXCEPT an
`explicit` scope — today `sql.ro.sensitive`, `keys.mint` and `tasks.own`,
which a legacy key never holds. A `keys.mint` (manager) key mints its own
child keys, a `tasks.own` key manages its own tasks — both §30.
New mints default to `sql.ro`+`scratch`+`alert` — `temp.clio` or an explicit scope must be
named at mint (the dropbox and zohosign proxies were deleted 2026-12-24; their names
are retired, inert in a stored row like `temp.ringcentral`). A miss is a 403 whose body names `missingScope`.

**Table tiers (SEC-3, ACCESS_CONTROL_DESIGN §5.7, `lib/sqlGuard.js`):**
`SECRET_TABLES` (`app_settings`, `app_settings_versions`, `email_ingest_sources`, `mcp_tokens`,
`mcp_auth_requests`, `user_secrets`) — refused to every key (400). `SENSITIVE_TABLES` (`jwt_api_audit_log`, `ai_calls`,
`comms_transcripts`, `comms_no_transcribe`, `comms_summary_guides`,
`admin_audit_log`, `readonly_query_log`, Casey's `casey_chats` /
`casey_messages` / `casey_cards` / `casey_card_steps` (v1's `assistant_chats` /
`assistant_chat_messages` stay listed after their S6c drop, 2026-11-30, so a
restore is born covered), the consent ledger `comm_consent_events` — its
`evidence` holds recipients' IPs / user agents / notes since YisraMail P3 —
Follow-ups' `followup_items` / `followup_events`, and the CTA tables
`cta_links` (plaintext `/c/` bearer tokens) / `cta_executions` (clicker IPs,
inputs, plan outputs) since 2026-12-11 — copies of a sent token in
`email_log` / `mail_messages` / workflow step output stay readable,
ref/CTA_DESIGN.md R3), `page_visit_salts` (the per-day key of
`page_visits.visitor_day_hash`, leads L3a), and `mcp_drafts` (the emails and
texts a connected AI app filed for a person to send: text and recipients) — a 403 naming `sql.ro.sensitive` unless the key
holds it. The report-SQL validator (reports preview, Casey's `sql.read`)
refuses both tiers outright (its deny word-scan, lib/reportSchema/validator). The `ai_spend` VIEW (ai_calls minus `error` / `request_excerpt` /
`response`; SQL SECURITY INVOKER, created by `scripts/accessSec3SensitiveTier.js`,
in `ref/database.sql` with that clause) is
the ordinary key's spend monitor. A `sql.ro.sensitive` mint needs `sql.ro`
too and is TTL-capped (24h max, default 4h — a longer ask is a 400);
`readonly_query_log.sensitive_key` = 1 on every row such a key writes.
Matching is a bare-word regex over the whole statement, so a sensitive name
inside a string literal (an information_schema size query naming
`ai_calls`) is refused too.

**`GET /api/readonly/whoami`** (key auth, no scope — the one unscoped mount,
named in `tests/keyScopes.test.js`) → `{ok, id, label, scopes, legacy,
expiresAt, parentKeyId}`: the authority on what a key can do; the key string's
suffix is only ever a hint. `scopes` is KEY_SCOPES filtered through `keyAllows`,
never the column: legacy NULL expands to its surface, a child is its effective
set, and route / capability / retired names (inert here) drop out. `expiresAt`
is when the key stops working, for a child the earlier of its own and its
parent's. A new key surface needs no change here, only a KEY_SCOPES entry.

**`GET /api/readonly/settings`** (`sql.ro`) → `{ok, settings: [{key, value,
updated_at, registered, kind, home}], count}`: app_settings without its
secrets, judged by the settings registry in code (§32) — a registered key
unless its kind is secret / access / retired, an unregistered `is_editable`
row that does not fold onto a registered key, never a row secret by either
source, never `clio_login_code`. A new secret-kind key is withheld the moment
it is registered; a view would need its own list (a row's `is_secret` is not
reliable: the RingCentral renewal REPLACEs `rc_subscriptions` without it).
app_settings itself stays a SECRET table to the SQL endpoint.

**`POST /api/readonly/sql`** `{sql, params?, maxRows?, timeoutMs?}` →
`{ok, rows, fields, rowCount, truncated, durationMs}`. First keyword must
be SELECT/SHOW/DESCRIBE/DESC/EXPLAIN (comments stripped first). `WITH`
rejected deliberately (MySQL 8 allows WITH…UPDATE) — use subqueries.
Defense stack: SELECT-only DB grant, no multi-statements, keyword
allowlist, OUTFILE reject, the statement-form check (`sqlGuard.unsafeForm`:
no `??`, plain-value params only; then `finalText` writes the values in and
every text check — read-only, OUTFILE, no `/*!`, the table tiers — reads
that text, which is what is sent, with no values), per-query MAX_EXECUTION_TIME (default 30s / max
120s), row cap (default 5000 / max 20000, payload-truncating). The account is
`yc_ro@%` on Cloud SQL, SELECT-only. Once `scripts/roGrantsProvision.js` has
run on a database, what the account may read there is `lib/roGrants.js`: each
table and view whole, except `WITHHELD` =
`SECRET_TABLES` less `app_settings` (which `GET /api/readonly/settings` reads
on this pool, so that one table is kept from the SQL endpoint by the text
check). Never a column grant — it does not keep the other columns' values
back. The script is root's, once per database (it handles the `.env` one; a
further tenant's database needs its own run) and also gives the app account
GRANT OPTION there; from then on the app keeps the grants: `reconcile` at boot
and `reconcileSoon` before a query grant a table a migration added — on the
Cloud Run service only, never from a developer's machine, and for a tenant
on the pools it is handed (env `user_ro` / `password_ro` are the implicit,
environment-wired tenant's credential and decide for that tenant alone —
`tenant.implicit()`, whatever its id). A read-only pool that is the app's
own pool, or is signed in as the app account, is never skipped: the look
throws `RO_GRANTS_SAME_ACCOUNT` and that is alerted. At boot a read of
the schema may take 20 s and a look that times out or loses its connection is
made once more 3 s later before anything is reported; before a query the
limits stay 5 s a read, 1.5 s for the request, one try. It only adds. **One
over-grant stops all upkeep until it is fixed**: an alert, nothing granted, and
the script run again, or a REVOKE by hand when what the account holds is not
SELECT. An over-grant is a right that bears on THIS database or may: more than
planned on a table, anything on the whole of it, a routine of it, a global
right, a role, a line the code does not understand. **A line that someone
with no right over this database could have put on the account does not stop
it** — a right on another database, a proxy line: alert `ro_grants_imposed`
(counts by kind, no names; again on every change, once a day while it stays;
ONE alert group per tenant, so lines that keep changing are one group's
mail) and the upkeep goes on. So a right that names another database alone
does not stop this one's upkeep, with one exception that IS a stop: a grant
on the whole of a database whose name, read as a pattern, covers this
schema's name belongs to this database under one of the two readings and is
never classed imposed (below). A line is classed at all only when the whole
of it fits what `SHOW GRANTS` writes — privilege words with or without quoted
column lists, the two names in backticks, one account; a line that begins
with a quoted name (a role's) or names a database with no name is a stop. The
root script still refuses while an imposed line is there. **A database's name in a
grant on the whole of it is read as the server reads it**: the code asks
`@@partial_revokes` on the connection it reads `SHOW GRANTS` from (1, Cloud
SQL: the name as written; 0: a pattern, `_` and `%` wildcards unless
escaped, each `_` one BYTE of the name as the server counts it), so a grant written for the other setting is reported for what it is
— for the read-only account an over-grant, for the app account a refusal by
the script — never counted as held; the script writes only names that are
exact for the server, and does nothing when the server does not say. A name
with no `_`, `%` or backslash (tenant 1's) reads the same either way. Every
query's connection does a `USE` first (`freshRights`): MySQL lets an open one
keep a revoked database-wide right until then. **A new table or view is
withheld, with an alert,** if it has a column named in `LOOKALIKE_COLUMNS`,
looks like the settings table (named `app_settings_…`, `is_secret` beside a
value column, or `key` beside `value`), or is a view of a secret or withheld one: a new table with an
honest `api_key` or `token_hash` column needs a `KNOWN_COLUMNS` entry in the
same slice, or it is unreadable here. Three things that rule cannot see: a copy
whose columns were renamed, a copy that leaves the telling column out, and a
view that calls a stored function which reads the table. **A new secret table's name goes into `SECRET_TABLES` in a build
that is LIVE before the migration creates it** — SQL runs before the backend
deploys, so the build still running would grant it as an ordinary table.
SELECT-only also means `information_schema.TRIGGERS`,
`ROUTINES` and `EVENTS` come back EMPTY to it — MySQL hides objects you hold
no privilege on. An empty answer there is not "none exist": ask Fred to run
the query in the SU db console, which connects as the app user.

**Scratch:** `PUT /api/scratch/:ns/:k` `{v, meta?}` — `v` STRING-ONLY
(JSON.stringify objects yourself; meta may be JSON), MEDIUMTEXT ceiling.
The PUT is an unconditional upsert — last write wins, no version or etag — so
two sessions read-modify-writing one key silently drop each other's updates:
a shared key has one owner, or each write re-reads and merges immediately
before it (CLAUDE.md "Scratch").
`DELETE /api/scratch/:ns/:k`; `DELETE /api/scratch/:ns?confirm=1` wipes.
`ns`/`k` match `^[a-zA-Z0-9_\-]{1,64}$`. Reads go through the SQL endpoint
against `rw_scratch`. Live namespaces: `fred` (manager session state),
`docs` (doc-debt queue — see currency header).

**IT alert:** `POST /api/alert/it` `{subject<=200, message<=10000 (plain
text), severity: info|warn|critical}` — same key/header. No `channel` param
(a 400): delivery DERIVES from severity — info/warn email IT, critical also
SMS. Reuses the `email_it`/`alert_from_email`/`alert_critical_sms_to`/
`sms_staff_from` settings — the platform operator's (the firm's, or the
platform tenant's once env `OPERATOR_NOTICES` is `platform`), whichever
tenant's key called (§40, `lib/operatorNotice.js` `noticeOwner()`); 10/hr per ROOT key (a child shares its parent's —
§30); audits to `admin_audit_log`
tool=it_alert. Synchronous — a send that throws is a 502, but
`sent.email:true` only means the relay took the handoff; confirm real
delivery via `email_log.delivery_info`. While the firm is closed an info / warn
email waits (200, `sent.email:false`, `held_until`). Usage rules: CLAUDE.md "AI session
data access".

Targeted queries over table dumps — tokens cost. Files:
`routes/api.readonly.js`, `routes/api.scratch.js`, `routes/api.alertIt.js`,
`lib/sqlGuard.js`, `lib/roGrants.js`, `startup/dbReadonly.js`.

## 23. EVENTS SUBSYSTEM

`events` = dated obligations/milestones — distinct from appts (attendee +
attendance lifecycle) and tasks (a user's to-do). ONE link target:
'case' | 'contact' | **'case_number'** | NULL. Schema + column semantics:
ref/database.sql.

**Docket linking (case_number):** court deadlines must calendar before an
internal case exists. `event_link_id` = docket VERBATIM (trim only; never
parse). Resolution is QUERY-SIDE and self-healing — rows never rewritten:
case-scoped listEvents ORs in case_number rows matching either docket
column; `resolved_case_id` comes from a shared correlated subquery (LIMIT
1, never a JOIN — fan-out). Clickability keys off resolved_case_id. Event
LOG rows write `log_link_type='case'` + docket in link_id (the log table's
existing court-email convention). Enum is expand-only.

**Invariant:** `event_all_day=1 ⇔ event_time IS NULL` (service-enforced).
**Input normalization throws on garbage** (relaxed sql_mode would store
`9/9/2024` → 0000-00-00 and `4:00 PM` → 04:00:00): accepts ISO, M/D/YYYY,
combined date+time, 12h AM/PM; TZ suffixes rejected (firm-local).

Service (`eventService`): GCal via native `gcalService` (NOT the dead
/internal/gcal) — all-day `{date}` + exclusive end, timed local-ISO;
reschedule = delete + create (appt pattern); per-event `event_calendar_id`
(NULL = default calendar, 'none' = skip incl. teardown). Reminders are
TASKS (`task_link_type='event'`), created on create/PATCH (reminder key
PRESENCE — even null — means act); complete/cancel deletes them. Side
effects post-commit, non-blocking. Batch create: ≤50, sequential per-item
results, no idempotency (double-fire duplicates), all-fail → 400,
partial → 200 'warning'.

**Statuses:** Scheduled | Completed | Canceled | **Rescheduled** (U6c —
status AND supersession pointer coexist, mirroring appts; liveness queries
ask "is this Scheduled?"). **Approaching (U8):**
`calendar_item_types.approaching_offsets` (JSON days-before; NULL/[] =
off) + claim table `calendar_approaching_emitted`; nightly
`emit_calendar_approaching` emits `calendar.approaching` events; a trigger
RULE decides what a reminder does — policy is data, zero emissions until
configured.

**Digest:** single implementation `run_event_digest` internal fn as a
recurring job (deliberately no job_executor branch). Sends on workdays;
window = tomorrow → next workday INCLUSIVE (covers closures). Recipients:
`event_digest_recipients` → `email_default_to` → FIRM_EMAIL → abort.

**fe-\* settings pattern:** firmData exposes app_settings keyed `fe-*` only
(prefix stripped, JSON-parsed) — frontend-readable settings without
backend changes; secrets stay non-fe. First user was `fe-event_types`, a
`retired` registry key since U9b-P4 (11-12): event types come from the
calendar-type registry (§12 List tabs).

Frontend: the Calendar tab (the shell's Events tab is retired, U9b-P4) +
`event-updated` broadcast; entity tabs lazy
`refreshEvents()`; `newEventDialog` shared; rows return raw date/time,
client formats. Events hold their own notes/lists (event-scope is the only
unambiguous anchor for docket-linked rows).

## 24. YISRAVIDEO — ASSET PREP

Player `views/v.html` (`/v/<slug>`): `preload="metadata"`, so MP4 MUST be
faststart (moov before mdat) or iOS stalls. If already H.264+AAC, remux
losslessly (`-c copy -movflags +faststart`) — don't re-encode. Poster
1280×720 JPG (doubles as link preview — pick a clean frame). GIF 480×270
~12fps ~3.5s two-pass palette; Outlook freezes GIFs to frame 1, so start
on a camera-facing frame. Uploader gates: mp4 ≤500MB; insertion variants
auto-drop when poster/GIF absent. Depth: manual
05-Subsystems/01-YisraVideo.

Tracking: `/api/v/:slug/track` and `cta-click` are public, so each needs the
view's `video_views.track_token`, rendered into the page that opened the view
(ids are sequential). `watch_seconds` / `completion_pct` come from the
browser's `video.played` ranges, and `completed_at` is claimed once by a
conditional UPDATE at `COMPLETE_PCT` (90); the page's `ended` event proves
nothing, dragging the bar fires it. `?ct=` identifies a viewer and is the only thing
that opens `contact_only` or fires an event. `?ca=` names the case: beside a
token it counts only for a Primary or Secondary on it (`resolveViewCase`), alone
it means the case's Primary (a case id is 40 random bits and already the key to
`/docReq`), and a token that misses never falls through to it. `{{ca}}` in an
action URL prints only a certain case, and a button without one isn't drawn.
`?c=` was retired 2026-11-01: links still play, anonymously, and nothing may
bring it back as attribution.

Views tab: `listViews` is one row per open and never selects `track_token` or
`ip_hash`. `excluded_at` is a soft exclude (hard delete is SQL only): every
query in `getVideoAnalytics` carries `excluded_at IS NULL`, so a new stat over
`video_views` must too, and `setViewExcluded` moves `videos.view_count` in the
same transaction unless the view predates `analytics_reset_at`. "Automated" is
judged at read time from user agent + no sign of a person (`AUTOMATED_SQL`); it
hides a row from the list only and never changes a stat. The contact filter
travels as `q`, the one parameter the audit log redacts: a new free-text filter
on a route reuses it. `recordView` UPDATEs `videos` before it INSERTs: the
foreign key's shared lock otherwise deadlocks two opens of one video.

Events: `video.played` / `video.completed` / `video.cta_clicked` fire only for
`contact_verified` = 1 (a `?ct=` token resolved the contact), never for an
excluded view, once per view (per button for a click) by
conditional UPDATE. The emit is awaited inside the request. There is deliberately
no `video.open`: scanners. `video_watch_status` reads the same table and is
denied to CTA links.

## 25. SCHEMA REF AUTO-GENERATION

`ref/database.sql` regenerates itself: the pre-commit hook
(`.githooks/pre-commit`; step 0 is the secret scan, `scripts/secret-scan.js`,
the only step that can refuse a commit) runs
`scripts/dump-schema.js` SYNCHRONOUSLY by default (the
schema change lands in the SAME commit — the old detached default missed
`court_item_*` by 14 seconds). `SCHEMA_DUMP_ASYNC=1` backgrounds it for one
commit; `SKIP_SCHEMA_DUMP=1` skips it (`SCHEMA_DUMP_SYNC=1` still forces
sync — a no-op unless the hook default is flipped back). A structural
fingerprint (7 information_schema queries + a `database()` probe, volatile
fields excluded) gates the full dump — no diff churn. Commands:
`npm run db:ref` (`--force`, `--check`, `--timing`). DB failure warns and
exits 0. The same hook regenerates `ref/routes.md` (`scripts/updateRoutes.js`,
no DB, concurrently with the schema step; `SKIP_ROUTES_DUMP=1` skips it) and
`TRACKED_FILES.txt`. A laptop reaches the DB through the Cloud
SQL Auth Proxy, which `dump-schema.js` (and `npm run dev`) start on demand
via `scripts/ensure-sql-proxy.js` — opt-in by `DEV_SQL_PROXY_INSTANCE` in
`.env`, inert on Cloud Run and CI; proxy down = the hook warns, skips the
schema step and the commit goes through (`ref/INFRA_GCP.md` §10).
**Schema COMMENTs are the annotation channel**
— landmine notes go into the live DB via migration and flow into the dump
(see 2026-09-14_schema_comment_backfill.sql).

## ═══════════════════════════════════════════════════════════════
## 26. TRIGGER SYSTEM — DOMAIN EVENTS
## ═══════════════════════════════════════════════════════════════

*The fourth engine — §1's "Three Engines" framing predates it. Rules that
fire on INTERNAL domain events; third consumer of the shared automation
primitives (`hookFilter` / `hookMapper` / `lib/actionDispatchers`) after
YisraHook (§16) and the ingest rule layers (§27–28). Operator docs:
`manual/03-YisraFlow/15-triggers.md`; every table/column:
`manual/03-YisraFlow/12-database-schema.md`.*

### emit() contract (`lib/domainEvents.js`)
Fire-and-forget, NEVER throws/rejects — call it bare from service
post-commit zones, no `.catch()`. Engine failures are console.error'd and
alerted (`trigger_engine_error`); the caller's flow is never affected.

### Envelope
`{ event, ts, depth, chain, source ('manual'|'system'|'client'|'booking'|null),
actor:{user_id}|null, contact_id, case_id, data (row AFTER mutation),
changes ({field:{from,to}} — update-class events only), extra }`.
`contact_ssn` is stripped from `data` unconditionally — envelopes persist
into `trigger_executions.envelope`.

### Split-phase dispatch (2026-08-30)
`emit()` only INSERTs into `domain_event_queue` and rings a Cloud Tasks
doorbell. `lib/domainEventDrain.js` evaluates the tree request-bound
(`POST /process-domain-event/:id`; 60s `/process-jobs` cron fallback) at
full CPU. The queue row is the scheduling authority; the task is a doorbell.
(Before: detached post-response tail = CPU-throttled, unbounded wall time.)

### Tables
- `trigger_rules` — per `event_type`; `match_mode` `conditions|code`,
  `transform_mode` `passthrough|mapper|code`, `min_interval_s` throttle,
  `match_count`/`error_count` metrics. Live SQL edits propagate — no cache.
  NOT covered by automation versioning (that is workflows + sequences only).
- `trigger_rule_actions` — ordered; `action_type`
  `workflow|sequence|internal_function|http|hook` (`hook` re-enters the
  YisraHook pipeline). **The UI DELETE+REINSERTs these rows on every save —
  never patch by action `id` (§15 pitfalls / CLAUDE.md).**
- `trigger_executions` — exactly ONE row per processed event
  (`matched|partial|no_match|no_rules|depth_capped|error`), carrying the
  envelope. `no_match`/`no_rules` rows are kept ON PURPOSE — they are the
  sample-envelope source for the trigger UI's field-discovery panel.
- `trigger_execution_rules` — per-rule outcome detail.

### Hard semantics (carried from the ingest rule engine — do not soften)
- A THROWING match counts as NON-match (fail-safe), and in the trigger
  engine is RECORDED — warning on the execution row + `error_count` bump +
  `trigger_match_failed` alert. Fail-safe, not fail-quiet. The ingest engines
  carry only the fail-safe half: their `_evaluateMatch` records a throwing
  match as a `console.warn` — no execution-row warning, metric or alert
  (ref/plans.md, A20 ingest reads).
- `NULL match_config` in conditions mode = NON-match, NOT match-all.
  Explicit always-match is `{operator:'and', conditions:[]}`.
- A failed transform → rule counts as MATCHED (metrics) but its actions do
  NOT fire. Never feed garbage to actions.
- Action failures are isolated — one failure aborts neither the rule's
  remaining actions nor later rules.

### Loop guard
Actions run inside `runAsAction(ruleId, fn)` (AsyncLocalStorage): re-emitted
events carry `depth+1` and the rule id on `chain`; events at
`depth >= MAX_DEPTH` are dropped with a `depth_capped` row + alert. Known
limitation: workflow steps deferred through `scheduled_jobs` resume with a
fresh ALS scope (depth resets) — acceptable, executor cadence throttles them.

### Code mode — QuickJS guest, capability-gated
A `code` match or transform runs in the QuickJS guest in the sandbox child
(`triggerService._runCode` → `lib/guestCode.js`; it was `node:vm` in this
process until 2026-10-26, where the envelope as a host object let the
constructor walk-back reach `process.env`). Lane `events` for live rules,
`preview` for `test` / `test-draft`. Async: `_evaluateMatch` /
`_runTransform` / `evaluateDraft` are awaited everywhere. 15 s wall
(`TRIGGER_CODE_TIMEOUT_MS`), timeout error keeps the throttled-instance hint.
No `Intl`. Every route that ACCEPTS a code body takes it from any staff JWT
and refuses it from an API key without `automations.manage`
(`lib/triggerCodeGate.js`, 403 `missingCapability`; non-code modes are never
judged): rule POST/PUT that touch a code-mode side, and
`test-draft` with any side not literally a non-code mode. Same invariants as
§27 "Code mode": fail closed on mode (anything but `conditions` /
`passthrough` / `mapper` counts as code) and on code-shaped config; a PUT is
judged against the STORED mode for the side it touches. `test` and `replay`
take no code body (stored rules only) and stay open. Staff were opened by
Fred's ruling once the bodies ran in the guest; hooks stay gated
(`ref/plans.md`).

**The shared engine (`lib/guestCode.js`)** runs every code body except
`custom_code` (§10) — §16 hook filters / transforms, §26 triggers, §27–§28
ingest rules and suppressions — as QuickJS in the scrubbed sandbox child
(`lib/customCodeRunner.js`), never in-process: no `vm` / `new Function`
execution remains at these sites, and previews / test endpoints use the same
engine. Invariants: every site function is async and every caller awaits — an
un-awaited promise is truthy, so match results compare `=== true`
(`tests/codeBodySites.guest.test.js` pins the awaits); no fallback — an
engine failure is the site's own failure. Limits: 15 s wall, 64 MB guest heap
(`lib/safeCodeRunner.js` — the ceiling is the `maximum` of the WebAssembly
memory the engine is built on, since the engine's own `setMemoryLimit` does
not bound every allocation; never load the engine with `getQuickJS()`;
`tests/safeCodeMemory.test.js`), ≤ 4 children at once (`GUEST_CODE_MAX_CHILDREN`,
~85 MB each), one fork per call (~40 ms). The children are split into LANES
and every call names one: `events` (triggers, ingest rules, suppressions — 2
reserved), `hooks` (live / replayed hook code — 1 reserved), `preview`
(editor tests, dry runs, rule previews, `batchRunner`, Casey's rule reads —
none reserved, at most 1; the DEFAULT, so a site that forgets its lane never
takes a production slot). A waiter past its lane's queue-wait budget
(`GUEST_CODE_QUEUE_WAIT_MS_<LANE>`: 10 s / 10 s / 5 s) or its queue cap
(`GUEST_CODE_MAX_QUEUE_<LANE>`: 100 / 100 / 10) fails closed as
`GUEST_CODE_BUSY` (each site maps it), logged and alerted
`guest_code_saturated:<lane>` — warning, error on a repeat within 30 min
(preview never escalates), folded to one per lane per minute; the alert db is
injected by `startup/init.js`. A new code site names its lane in the same
slice and adds its row to `tests/guestCodeLanes.test.js`.

### Replay
`POST /api/triggers/replay` is execution_id-ONLY (review item S10): it
re-dispatches a RECORDED envelope — real actions, new execution row. Raw
envelopes are not accepted.

### Event vocabulary (`triggerService.EVENT_TYPES` is authoritative)
`appt.created/attended/no_show/cancelled/rescheduled/reschedule_later`,
`calendar.scheduled/rescheduled/cancelled/resolved/approaching`,
`case.created/updated/stage_advanced/stage_aged/contact_linked/
contact_unlinked/court_processed/trustee_validated`,
`checkitem.completed`, `checklist.completed/items_upserted`,
`contact.created/updated`, `document.created/updated/linked`,
`esign.sent/status_changed`, `form.submitted`. Nightly synthetic emitters follow one house pattern
(`emit_stage_aged`, `emit_calendar_approaching`; catalog in the manual).

## ═══════════════════════════════════════════════════════════════
## 27. EMAIL INGEST
## ═══════════════════════════════════════════════════════════════

*The front door for inbound (and outbound-copy) email. Operator docs:
`manual/03-YisraFlow/10-ingest.md`.*

### Entry
`POST /api/email/ingest` (`routes/api.emailIngest.js`, rate-limited),
api-key auth against `email_ingest_sources`. Adapters normalize and push:
SiteGround PHP (domain mailboxes). The Google Apps Script that fed the Gmail
firm account (`gmail-firm`) is RETIRED (trigger deleted 2026-11-06,
`ref/MAILBOX_GMAIL_PARITY.md` §4); mailbox 2 then emitted as `gmail-firm`
alone until the dedup-A console switch (2026-11-20) moved it to
`mailbox-imap` (below). The row stays active: it is the switch's rollback. Its source stays at `ref/gas.js` (code comments
cite it by FUNCTION name, never line number) and carries no secrets — the
ingest key and Pabbly URL live in its Script Properties (`INGEST_API_KEY`,
`PABBLY_DOCS_RELAY_URL`); the key was committed here 2026-06-03 → rotated 2026-10-08.

**In-process source `mailbox-imap` (mailbox S1, 2026-10-08):** the IMAP worker
(`services/mailbox/mailboxIngestService.js`, `ALL /mailbox-ingest`, Cloud
Scheduler every 2 min — every 5 until the step-6 kit, 2026-11) calls `ingestEmail` directly — no HTTP, no key (the
row's key is unpresentable by construction; ref/migrations/2026-10-08_mailbox_s1.sql).
It emits only folders flagged `emit_to_rules`, and only mail arriving after a
folder's first poll (history is stored, never emitted). **Dedupe is per
source** — `(source, message_id)` — so every mailbox emits under
`mailbox-imap` (the Workspace box too since dedup-A) and one email reaching
YC through two mailboxes is logged once. Its `headers.message_id` is the RFC
Message-ID, **content-aware** (dedup-A): the first message a source logs
with an id keeps the bare id; a later one with the same id and the same
normalized subject is a `duplicate`, one with a DIFFERENT subject is keyed
`<id>#s:<12 hex sha1(subject)>` — CM/ECF's "Docket Entry #N has been
updated" reuses the corrected notice's Message-ID, and court_extract's
processed marker keys on `message_id`. Readers resolving a key back to a
stored row split the suffix (`mailboxIngestService.splitContentKey`;
`mailAttachmentService.resolveMessage` matches the tag against the copy's
subject). Contract: worker header CONTENT-AWARE RFC KEY. Inactive source row
= emit kill switch for every mailbox emitting under it.
**Emission override (S1-G):** `mailboxes.emit_source_name` + `emit_id_kind`
(SU PATCH only, as a pair, active source, `provider` never under
`mailbox-imap`, one provider-keyed mailbox per source) let a mailbox emit
under another source, keyed by the RFC id or by `mail_messages.provider_id`
= hex(X-GM-MSGID) — how the Gmail mailbox emitted as `gmail-firm` (the Apps
Script's own key) until dedup-A, and its rollback. `resolveMessage` still
resolves a historic `gmail-firm` key by provider id once no box emits it
(`HISTORIC_PROVIDER_SOURCES`). A provider-keyed message without a
provider id is stored + alerted, NEVER emitted under the RFC id. In-process
emission reads source `id`/`name`/`active` only — never `api_key`, never
stamps `last_used_at` (that column = last HTTP post). Feeder tell in
`email_ingest_executions`: `remote_ip` NULL = worker, set = HTTP adapter.
**Gmail = `[Gmail]/All Mail` as the ONLY folder** (ruling 2026-10-11): one
copy of inbound, sent and label-filed mail; never All Mail ALONGSIDE other
folders (double store — `GET /api/mailboxes/:id/folders` warns). The
Workspace box emits its sent mail too (All Mail; design §4.1 amendment). **Drafts are never stored nor emitted** (worker DRAFT
GUARD: the `\Draft` flag OR the Gmail `\Draft` label — Gmail does not flag
drafts in All Mail — and Gmail re-creates drafts per autosave). Gmail labels
(X-GM-LABELS) are stored per row as a snapshot for the comms hub
(`mail_messages.gmail_labels`, S2-L) and never ride the envelope; `\Draft`
is the one label the worker acts on. **imapflow FETCH rows are folded per
UID** (`imapTransport.mergeFetchRows`, 2026-10-25): its results include
unsolicited flag updates for the REQUESTED UID (someone reading or answering
it mid-fetch); kept last-wins, one replaced the data and the worker stored an
envelope-less row past its cursor. A UID still answered with flag updates
only after one re-ask throws `INCOMPLETE_FETCH` — nothing from the batch is
stored, the next tick fetches it again. Never key imapflow rows last-wins.
**Poison messages are quarantined** (mailboxIngestService header, 2026-10-26):
at-least-once retries a failing message every tick, so a DETERMINISTIC
failure would hold its folder for good; the new pass counts consecutive
failures per UID (`ingest_state.<folder>.poison`) and, once one has failed 3
runs in a row AND 10 min since its first failure, skips it for good
(`.quarantined`, error alert `mailbox_ingest_quarantined`). An outage
(socket / DB-connection codes, `isOutage`) never counts — it must not cost
mail; backfill never quarantines. THE BRAKE: a failure with the same
signature (error code, else class + text) as a quarantine of that folder in
the last 24 h is HELD, not quarantined — a bad deploy or missed migration
fails every message alike and would otherwise skip one per 10 min. Streaks
(`ingest_state.<folder>.errors` + `errors_since` + `errors_alerted_at`; the
`backfill_errors*` trio for backfill): a folder feeding the rules pages
(`mailbox_ingest_failing`, error) after 3 failed runs spanning 10 min,
store-only folders and backfill warn after 5 runs spanning 20 min. Every
threshold is runs AND time (`limits.*Ms`, 2026-11-08), so the scheduler
cadence and staff Refresh runs page and quarantine no sooner. A failure in
hand of code `CONNECTION_LIMIT` (imapTransport: the server's "too many
simultaneous connections" refusal — Gmail's ~15/account cap — recast from
`AUTHENTICATIONFAILED`; transient, `authFailed:false`) stretches either
window to at least `limits.alertAfterConnectionLimitMs` (30 min, 2026-12-16).
Pilot, gate and retirement runbook: `ref/MAILBOX_GMAIL_PARITY.md`.
Operators: manual/08-Admin-Tools/08-mailboxes.md.

### Three layers — and the independence invariant
1. **Forensic** — `email_log` row for EVERY ingest, including firm-to-firm
   and duplicates: the byte-level record. Dedup is a pre-check on
   `(source, message_id)` + race-safe `INSERT IGNORE`.
2. **Suppression (Layer 2)** — decides the structured LOG WRITE only.
3. **Automation (Layer 3)** — ALWAYS runs, regardless of suppression AND of
   the downstream log-write outcome (Slice 2.3.1 hoisted it above the log
   step precisely so this holds on error branches). Matching rules'
   transforms run; actions fire via `lib/actionDispatchers` + hookService.

Then conditional `logService.createLogEntry` (skipped iff suppressed;
`INVALID_LOG_LINK_ID` → `error` execution row that still carries Layer-3
outcomes in metadata). One `email_ingest_executions` row on EVERY path,
including auth failures (written by the route). Its JSON columns
(`raw_input`, `metadata`) go through `_jsonColumnText`: lone UTF-16
surrogates become U+FFFD, because MySQL refuses an escaped lone surrogate
anywhere in a JSON value and `_truncateRawInput`'s fixed-offset cut can split
an emoji (2026-10-25). A refused execution row throws out of `ingestEmail`
AFTER Layer 3 ran — the mailbox worker retries that message and, failing on
it 3+ ticks running over 10 min, quarantines it (above).

### Code mode — QuickJS guest, capability-gated
Rule match/transform and suppression `code` bodies run in the QuickJS guest in
the sandbox child (`*IngestRuleService._evaluateMatch` / `_runTransform`,
`*IngestSuppressionService._evaluateRule` → `lib/guestCode.js`; until
2026-10-26 they were `new Function('input', code)` in this process with
`process.env` reachable and no time limit). All async and awaited by
`evaluateRules` / `evaluateSuppressions`; 15 s wall (`GUEST_CODE_TIMEOUT_MS`);
live bodies run in lane `events`, every preview / test endpoint in `preview`;
failure semantics unchanged (match/suppression → non-match + console warning,
transform → matched + synthetic failed `transform` outcome, no actions). No
`Intl`: rule 24's docs@ digest transform computed Detroit time from UTC
(`ref/migrations/2026-10-26_docs_digest_transform.json`). The
previews run the same engine — `test-match` batches its corpus into one child
(`guestCode.batchRunner`), and Casey's preview captures warnings through a
per-call `warn` sink, not a console patch. Every route that ACCEPTS a code
body takes it from any staff JWT and refuses it from an API key without
`automations.manage` (`lib/ingestCodeGate.js`, both channels;
403 `missingCapability`; non-code modes are never judged): rule
and suppression POST/PUT that touch a code-mode side, and `test-match` /
`test-transform` with a code body. Invariants: detection fails closed — any
mode other than `conditions` (match) or `passthrough`/`mapper` (transform)
counts as code, and a write's config shaped like code (a string, or an object
with a `code` key) counts whatever the mode says; a PUT that leaves both code
sides untouched passes. `duplicate` ignores its body and stays open. Casey's
code-carrying rule cards go through this gate like any other caller (any
staff user applies them). Staff were opened by Fred's ruling once the bodies
ran in the guest (`ref/plans.md`). Engine limits and lanes: §26 "The shared engine". §28
shares all of this.

### Edit stamp, change log, stale-edit precondition
A rule is live on save with no draft or version, so its edits are made
auditable and guardable instead (A20 slice 1; §0 entry; operator view in
`manual/03-YisraFlow/10-ingest.md` "Change history"):
`email_ingest_rules.definition_updated_at` is the edit stamp — NEVER
`updated_at`, which every match moves (both columns' COMMENTs say so) — and
`email_ingest_rule_changes` the append-only history, both written only by
`services/ingestRuleChangeLog.js` inside the edit's transaction. The rule and
action write routes take an optional `expected_base: {definition_updated_at}`
checked under the rule's `FOR UPDATE` lock, AFTER the code gate (refusal →
shape 400 → service). Native callers send none and are unchanged (golden:
`tests/fixtures/ingestNativeGolden.json`). Casey's ingest-rule cards (A20.2 /
A20.3, §0) send it on every edit. (Casey v1's `automation.definition` read the
stamp and the latest five change rows until S6; nothing reads them now —
ref/plans.md.) §28 shares all of this.

### Attachments as automation material (email attachments S1, 2026-11)
Bytes are never in the envelope (url null); the worker's envelope names its
stored row instead — `mailbox.message_row_id` (= `mail_messages.id`, stored
before emission) and `attachments[].part`. `services/mailbox/
mailAttachmentService.js` resolves a message (`mail_message_id` |
`mailbox_id`+`folder`+`uid` | `source`+`message_id`) and fetches a part over
IMAP through `imapTransport.fetchPart`'s identity guard — provider-neutral.
`services/emailCaseMatchService.js` picks the case (a case id or case
number named in the email, matched by equality, vs the sender's client cases;
a conflict picks none);
`services/emailAttachmentFilingService.js` files through
`filePlacementService.placeAndRegister` with a per-(message, part) claim in
`mail_attachment_filings` (re-runs file only what is missing; stale claims
re-claimed after 15 min) and renders the staff notice
(`services/emailAttachmentNotice.js`, `[[…]]`-safe for request_decision).
Functions `email_case_match` (CTA-denied), `email_attachments_file`,
`email_attachments_digest` (CTA-denied), `email_attachments_refile`.
Contract: `ref/EMAIL_ATTACHMENTS_DESIGN.md`.
First user (S2): rule 24 starts the "docs@ intake" workflow (§7 there) —
file, then a notice, or a `request_decision` whose `options` is the
decision_options array (request_decision.options takes one placeholder
since S2; the array is checked at run time). Its step 1 is the one place the
notice recipient is set. **One notice per burst** (S2d, v3, §8 there):
files go in at once; `email_attachments_file` with `digest_key` queues the
notice in `mail_attachment_notices`, and each email's execution loops on
`email_attachments_digest` (wait → `wait_for {{digest.wait}}` → ask again)
until the sender has been quiet 5 min by `mail_messages.ingested_at` (cap 30
min); the first execution to ask after that claims every pending row of that
sender (one FOR UPDATE read, `digest_of` = the claimer) and sends ONE notice
and at most ONE pick-the-case, whose answer refiles the burst's unsorted
emails (`email_attachments_refile` `digest_key` + `digest_of`). A burst of
one = the single-email notice unchanged.
**Comms filing (S3, §9 there):** any mailbox — whoever can READ an email
(`mailReadService.loadVisible`) may file its attachments from Comms
(`services/emailAttachmentCommsService.js`; `POST /api/mail/attachments/
preview`, `…/messages/:id/attachments/file` one email per request,
`…/attachments/notice`). A person may file any type but the never-file list
(`email_attachments_blocked_ext`; blank = the built-in programs/scripts list,
never "nothing"); `email_attachments_confirm_ext` / `_confirm_mb` need a
second confirmation, enforced server-side (409 `needs_confirmation`). The
review notice (one per sender in the batch, digest key `comms-<batch>`) goes
to `email_attachments_reviewer` unless that is the filer. A firm-address
sender is nobody's client in the matcher (`firm_sender`). S3b: `folder` = any
folder in the case folder, taken EXACTLY (leading spaces are the firm's sort
order; `exactFolder` refuses what could leave it); `…/attachments/folders`
lists the case folder's subfolders; an email the matcher places nowhere
offers the cases of clients named (first + last) in its subject — never staff,
never auto-picked. S3c: a template folder (docs@ and Comms' default) is
aligned with the case folder's existing names (`alignCaseFolder`: exact, else
trimmed + case-blind; no firm names in code). Filed state rides
every Comms attachment (`attachFiled` — own row, else any copy by RFC
Message-ID); the `not_filed` list filter uses the same copy rule.
**Case log (2026-11-18):** every docs door — docReq, portal, docs@, Comms —
writes the same `docs` log row through `services/docsIntakeLog.js` (actions
client_upload / email_filed / email_refiled; source docreq / portal / email /
comms; link case, else contact, else none; never throws). The filing service
logs only what a run newly filed; `refileDigest` writes one row per burst.
**One reviewer, one notice shape (2026-11-19):** every door notifies the user in
`email_attachments_reviewer` (`services/docsReviewerService.resolveReviewer`;
SB; `portal_docs_notify_to` retired — ref/migrations/2026-11-19_docs_reviewer.sql;
the docs@ workflow reads it with the generic pair get_setting → lookup_user,
step 2 set_vars notify_email = {{this.output.email}} — no function of its own). The two upload pages share
`services/clientUploadCompletionService.completeClientUpload` (post-200:
inspectUploadDestination → registerLandedInFolder, which now returns
`folder_path` → `emailAttachmentNotice.render({kind:'upload'})` — the email
notice's frame with upload nouns, per-file `preview=` links on the listed
folder's shared link, the Docs Needed block — → the reviewer → docsIntakeLog →
the unsorted task). Subject "Client upload — <client> (N files) — filed to
case X | UNSORTED, needs a case".
**On storage that hands out a key (storage-seam D5c-2d)** nothing is listed:
both link routes answer `method` / `headers` / `max_bytes` / `ticket` beside
`link`, the page sends the ticket back on `upload-landed` and all of them on
`upload-complete`, and `services/clientUploadKeyService.js` registers each file
by the ticket's key. Invariants: a client's ticket carries `door` and never a
path (it is readable, and the folder is the client's name — the folder is
worked out again from the case's binding); a door accepts only its own door's
ticket for this case (and, at the portal, this contact), checked before the
storage is asked; the staff commit refuses a door ticket; a key is registered
ONCE — a ticket presented again finds a row (deleted included) and asks,
writes and links nothing, so it cannot undo what staff did since — and
therefore the row and its links are written in ONE transaction
(`documentIngestService.registerWritten` with `atomic`, this caller only; the
events are emitted on the pool after the commit), so a row never exists
without them — and a registration that fails re-reads the key, because one
presented twice at the same moment is written by one transaction and the row
found afterwards is the other's, links included; the entry's `placement` is the rung the file was filed on, which
is the unsorted folder when the case lost its folder since the link was
issued; a file is
CLAIMED in the notice and the log row only when its registry row is read back
(a read that fails throws before anything is claimed, sent or raised, and the
batch is run again),
and what is not registered is raised — a "NOT filed" line, `failed` in the log
row, one `client_upload_unregistered` alert per batch and set of objects
(`dedup_key`: the batch's key and a hash of the objects' keys; always
`error`) with the key — never swallowed, and every keyed entry of the batch row
is judged (only the notice's lines are capped at fifty, filed files first to
go); a page names a file by its raw name and the entry holds the name its
ticket was issued under, so the two are matched through the doors' one
sanitiser (`clientUploadKeyService.ticketName`); the page shows a file as uploaded only once `upload-landed` accepted it —
that route answers 503 for a file that is neither registered nor held in the
batch row, and the page tries once more, then shows "Failed". The two
pages carry the send rule inline (their hosts serve only their own paths), held
to `public/js/yc-upload.js` by `tests/storageSeamD5c2dSenders.test.js`. Detail:
`ref/DOCUMENTS_V3_DESIGN.md`, the D5 row.
**The registry's own move and folder read (storage-seam D5c-2e-1):** on such
storage a file's path and name live only in its `documents` row, so
`documentService.moveRow` / `renameRow` ARE the move and the rename, and
`documentService.listFolder` is the listing. Invariants: the place columns
(`name`, `path`, `path_lower`, `path_hash`, `ext`) have ONE definition,
`_placeColumns`, shared with the upsert; a row's `name` is its path's last
segment (a mismatch is refused); neither function calls a provider or checks
for a row already at the path — the caller asks `freeLogicalPath` first, and
that pair is not atomic; the event is `document.updated` with
`changes.path_lower` / `changes.name` and `extra.via` `'move'` (the catalog in
`triggerService.EVENT_TYPES` lists the three `via` values), held on
`opts.events` inside a caller's transaction. `listFolder` lists status
`active` rows of one source, derives folders from deeper rows (an empty folder
does not exist), refuses the root, and matches the folder exactly — under
`utf8mb4_bin` beside the column's own collation, which equates accented
letters. A server-side writer asks `documentSourceService
.duplicateNamesAllowed()` — never the provider's declaration its own way — and
where it is true asks `freeLogicalPath` BEFORE the upload and addresses the
file by the id the upload answered, never by its path
(`filePlacementService.placeAndRegister`, `esignFilingService`, the free-look
fallback). A new server-side uploader does the same in its own slice. What is
not done: `ref/plans.md`, "D5c-2e-1".
**The email-attachment filer on such storage (storage-seam D5c-2e-2):**
`moveRow` / `renameRow` refuse a row of human-managed storage
(`DOC_PLACE_HUMAN_MANAGED`): on Dropbox a row is placed by the sync and nothing
else. `mail_attachment_filings.dropbox_id` holds the external id of the
CONFIGURED source's row — a Dropbox id or a key — and `dropbox_path` the path;
neither column is renamed. Invariants of
`emailAttachmentFilingService.refileMessageAttachments` where
`duplicateNamesAllowed()` is true: the file is read from its `documents` row
(by key, else by `document_id` of this source), never from the provider's
`stat`; the new name is `freeLogicalPath`'s, the file's own key excepted; the
entry the provider's `move` answers is registered with `atomic: true`, and that
registration is the row move — the row and its case link in one transaction, so
a failed one moved nothing: a failed part, the row, its links and the filing row
untouched; the machine's path-links to every case but the one refiled to are
removed there and then (`reconcilePathLinks`, the target case always kept), for
a file already in place too, because no sync follows and a try that stopped
after the row moved leaves them to the next one. A provider without human links
is never asked for a folder link: `folder_link` is null, the filing result says
`folder_in_app: true` with `documents_link` (the case's Documents tab) and a
per-file `shellLinks.documentLink`, and `emailAttachmentNotice` keys its words
on that flag alone — a result without it renders as it always did. A case bound
by its path is listed from the registry: `registryCaseFolders` (the folders
`listFolder` derives, plus the firm's template subfolders for the case, which
nothing records there until a file is filed into one) is the ONE set behind both
`alignCaseFolder` and the Comms folder picker. Not done: `ref/plans.md`,
"D5c-2e-2".
**The court-document sweep on such storage (storage-seam D5c-2e-3):**
`courtDocFilingService` asks `duplicateNamesAllowed()` once per sweep (an
injected `deps.storage` is storage that lists unless `deps.keyed` says
otherwise). Invariants where it is true: every folder is read from the registry
(`listFolder`), never the provider's `list`, and the to-sort folder is the
registry's view of `court_docs_inbox_path` — nothing puts a file there yet; a
taken name is `freeLogicalPath`'s answer, asked at the plan and again at the
move, and is `name_taken`, never a rename; the entry the provider's `move`
answers is registered with `atomic: true` and that registration is the move —
the row's place and its case link in one transaction, a failed one moved
nothing; where a file IS, after a failed move and for a row left `moving`, is
its `documents` row's path, never `stat` (whose answer has no path); a row found
at `to_path` is the registration's own commit, so nothing is registered again,
and `court_docket_entries.file_id` is written BEFORE `court_doc_files` turns
`filed`; the Docket folder is picked among the registry's folders and the first
level of the firm's template for the case. `skip` / `deadlineMs` / `more: true`
are as on Dropbox — the order is each file's own modified time, then its name —
and a listing the registry cut (by name, at 2000) says `more: true` as well as
`truncated`: a caller that loops on `more` stops when a page gives it nothing
new, as the digest does. A dry run writes nothing anywhere. Not done:
`ref/plans.md`, "D5c-2e-3".
**The automation functions by document number (storage-seam D5c-2e-4):**
`storage_move`, `storage_rename`, `storage_delete`, `storage_human_link`,
`parse_pdf` and `query_ai` take `document_id` beside their path and link
params, exactly one way of naming the file per call
(`lib/internal_functions/_documentRef.js`: `idOf` judges the value's TYPE
before its digits, `load` reads the row). Invariants: the provider and whether
it keeps files by key are the ROW's source's, never the configured storage's,
so a firm with rows of two storages is served by each; "by key" is
duplicate names allowed AND not human-managed — a provider that says both is
moved by its own call as Dropbox is, since `moveRow` refuses its rows; on key
storage a name is asked of the provider's `nameRules.canStore` and of
`documents.name`'s 512 characters before any provider call or row write
(`STORAGE_BAD_NAME`); a row that is not
`active`, is waiting out a delete or has no external id is refused with a code,
and only `storage_delete` on key storage accepts an already-deleted row (its
second run); the number is open to any step — it is NOT limited to documents
the same run filed, as an attachment by number is. On Dropbox a number is
the file's external id handed to the same provider call a path makes, and the
row is not written (the sync does that). Where the configured storage keeps
files by key (`duplicateNamesAllowed()`), a path or link to those five
functions is refused before any provider call (`STORAGE_NEEDS_DOCUMENT_ID`).
The keyed move is `freeLogicalPath` (own key excepted; a taken name refused
unless `autorename`) → the provider's `move` → `moveRow`, then the machine's
path-links to cases whose folder the file left are taken back best-effort; the
rename is the same with `renameRow` and never renames around a taken name; the
delete marks the ROW deleted first and removes the object second
(`STORAGE_DELETE_INCOMPLETE`, a rerun converges, not-found is done).
`storage_list` falls back to `documentService.listFolder` on
`STORAGE_NO_LISTING`; `storage_import_url`, where the provider's
`capabilities.importUrl` is false, downloads through `lib/guardedFetch.js`
with a streamed cap (`mailAttachmentService.DEFAULT_MAX_BYTES`) and registers
with `atomic: true`, removing the object when that fails (and raising the
`storage_import_unregistered` alert, `error`, one per object, when the removal
fails too); an empty body is `STORAGE_IMPORT_EMPTY`; the fallback listing asks
`listFolder` for the provider's `normalizePath` of the path;
`storage_ensure_folder` `with_link` there succeeds with a null link and
`link_unavailable`, and `storage_human_link` by number answers the staff
in-app link (`in_app: true`). `document_id` is in no `ctaInputParams`. Golden:
`tests/fixtures/storageSeamD5c2e4.dropboxGolden.json` was recorded on the
functions as they stood before the slice. Real engine:
`tests/storageSeamD5c2e4Functions.mysql.test.js`. Not done: `ref/plans.md`,
"D5c-2e-4".
**Per-file reporting + lost-batch recovery (S3, 2026-11-19):** both upload
pages mint a batch key per run and report each file as it lands
(`upload-landed`, fetch keepalive) into `client_upload_batches`
(ref/migrations/2026-11-19_client_upload_batches.sql), and send the key on
upload-complete. `services/clientUploadBatchService`: `finishByClient` closes
the row (page list merged with the landed one, landed first) and runs the
completion ONCE; `sweepLostBatches` — /process-jobs housekeeping, before the
job claim — completes a row quiet 10 min after its last file with
`closedBy:'sweep'` (the notice says the page closed early; log data
`closed_by`/`batch_key`), and retries a closed row whose completion died after
the 200 (claim stale at 15 min). Exactly once per row: both paths row-lock and
claim; the sweep closes at claim, so a late landed call is refused; the one
sanctioned second notice is a file still uploading when the sweep fired
(`lateFiles`). No key / a malformed one → the pre-S3 path exactly.

### Direction & firm-to-firm
`from.email` domain ∈ `EMAIL_DOMAINS` → `outgoing`, else `incoming`.
All addresses on firm domains → firm-to-firm: forensic row yes, structured
log no.

### Tables
`email_log`, `email_ingest_sources`, `email_ingest_rules`,
`email_ingest_rule_actions`, `email_ingest_rule_changes`,
`email_ingest_log_suppressions`,
`email_ingest_executions`, `mail_attachment_filings` (attachments filed from
stored mail — above), `mail_attachment_notices` (the burst digest's queue —
above). The `email_router_*` tables are DEAD (tear-out
pending). Collation: `court_ai_log.message_id` and `email_log.message_id`
are both `utf8mb4_general_ci` live (verified 2026-10-05) — the explicit
`COLLATE` clauses on the court-side joins are no-ops kept as insurance
against re-divergence (CLAUDE.md).

## ═══════════════════════════════════════════════════════════════
## 28. PHONE / SMS INGEST
## ═══════════════════════════════════════════════════════════════

*Calls, SMS, and other provider phone events. Operator docs:
`manual/03-YisraFlow/10-ingest.md`.*

### Entry chain
RingCentral / Quo webhook → YisraHook receiver (§16) → workflow → `phone_log`
internal function (`lib/internal_functions/log.js`) →
`services/phoneIngestService.js`. The pipeline body is a verbatim extraction
of the old inline `phone_log` implementation; Layer 3 was wired in after,
mirroring email.

### Line resolution lives in the hook transforms (DB-stored)
The firm line an SMS belongs to (`phone_event_log.line_number`, which drives
the Comms phone views and the comms archive's credential) is picked by the
hook's code transform, not by app code — and each transform carries its own
HARDCODED line map. **Adding a line in Admin → Channels → Phone lines is not
enough: add it to the provider's map too.**
- `rc-message-in` (hook 21): `LINES` — RC numbers; the first `to[]` entry in
  the map is the line, else `to[0]`.
- `quo-message` (hook 16, v3): `QUO_LINES` — Quo `phoneNumberId` (=
  `phone_lines.provider_id`) → number. Incoming: the line is the inbox the
  webhook fired for; an unknown inbox falls back to the first recipient.
  Quo sends a GROUP text's `to` as one comma-joined string (v2 ran the digits
  together); v3 splits it and emits `recipients` (wf 18 does not forward it
  today). Outgoing group send: line = `from`, other party = the FIRST
  recipient that is not the line, so it threads under that client only.
  Source + install: `ref/migrations/2026-10-15_hook16_quo_message_group_to.console.js`;
  `tests/quoMessageTransform.test.js` runs those exact bytes.
- A group text to a RC line AND a Quo line arrives once per provider → one
  event per line (no fan-out, no firm-to-firm suppression: `firmToFirm`
  tests the SENDER). The all-lines contact thread shows both copies.

### Pipeline (per event)
1. **firmToFirm enrichment** — stamped as `extra.firmToFirm`, a MATCH FIELD,
   not a hardcoded skip: suppressing firm-to-firm traffic is an operator
   choice via a normal suppression rule. (Hence no `skipped_firm_to_firm`
   status on phone — it surfaces as `suppressed` or `logged`.)
2. **MTH-2 dedup pre-check** — SELECT on the unique `(provider,
   provider_ref)` key BEFORE Layers 2/3. A TRUE redelivery of an
   already-TERMINAL event returns a `duplicate` execution row that ECHOES
   the original outcome, and Layers 2/3 do NOT re-run — redelivery can
   never re-fire automation. `log_id` alone is NOT the terminal test (the
   suppressed path never writes a log). Skipped when either key half NULL.
3. **`phone_event_log` forensic catch-all** — ALWAYS, idempotent upsert.
   Then, for an INCOMING SMS only, the **consent keyword handler**
   (`phoneConsentService.handleInbound`, YisraMail P2) — after the dedup
   pre-check (a redelivery never reaches it) and before Layers 2/3, so a
   STOP is recorded whatever suppression and rules decide; a throw is logged,
   alerted at error and contained (the layers below still run); a match or a
   failure lands in `metadata.consent`. The one path a STOP reaches YC: the
   delivery sync lists outbound texts only.
4. **Layer 2 suppression** — LOG WRITE only (design call 1A); never halts
   the surrounding workflow. `output.suppressed` surfaced for branching.
5. **Layer 3 rules** — ALWAYS, independent of suppression and log outcome —
   unless the CALLER skips it explicitly (`ingestPhoneEvent(db, event,
   { skipAutomation: '<reason>' })`, used by the delivery backfill; recorded
   in the executions row as `metadata.automation.skipped`). Never inferred
   from event age: a late provider redelivery still fires its rules.
6. Conditional `createLogEntry` (`event.date` = the provider timestamp, so a
   recovered text logs at its SEND time); exactly one
   `phone_ingest_executions` row (`logged|suppressed|error|duplicate`).

### Code mode
Same services shape, same QuickJS guest engine, same gate as §27
"Code mode" (`lib/ingestCodeGate.js` on `routes/api.phoneIngest.js`).

### Edit stamp, change log, precondition
Same as §27: `phone_ingest_rules.definition_updated_at`,
`phone_ingest_rule_changes`, `expected_base` on the same six writers.

### Outbound delivery sync (phone-delivery arc, 2026-10)
Design + vocabulary: `ref/PHONE_DELIVERY_DESIGN.md` (read before touching).
`services/phoneDeliveryService.runSync` (skin `fns.phone_outbound_sync`,
denylisted for CTA) lists each provider's OUTBOUND SMS through the adapter
READ side — `capabilities.outboundSync` + `adapter.listOutbound()`, reached
only via `phoneService.getAdapter()` — ingests whatever the webhooks dropped
(idempotent on the `(provider, provider_ref)` key) and stamps
`phone_event_log.delivery_state/_reason/_code/_checked_at`. Invariants:
- **Window, not watermark**: each run re-lists now−48h; writes only on a
  changed verdict; terminal states (`failed`/`delivered`) never downgrade.
- **Hook 22 (`rc-message-out`) carries NO message data** since S2 — any SMS
  change event (new or status transition) just dispatches
  `wf_phone_delivery_ping` (wf 53), which pokes the sync; wf 19 is retired.
  All RC vocabulary (messageStatus, SMS-* codes) lives in the adapter only.
- **Failed-send dispatch (S3c)**: a verdict TRANSITIONING to `failed` on a
  LIVE run starts the workflow named by
  `app_settings.phone_delivery_failed_workflow_id` (blank = off; wf 54 v2 live:
  plain-words email to SS + technical email to IT + a text to the sending
  line) via
  `actionDispatchers.dispatchWorkflow` — once per transition, never on
  re-checks, refinements, or backfills, and never when the RECIPIENT is one
  of the firm's own lines (any `phone_lines` row, active or not; counted as
  `dispatch_skipped_firm`): a notice that texts a staff line and fails
  would dispatch another — a loop.
- **Opt-out verdicts → consent** (YisraMail P2): every listed record whose
  verdict reason is `opted_out` (the RC 413 family) is recorded as a
  `provider_optout` SMS opt-out (`phoneConsentService.recordProviderOptOut`),
  checked on every sighting — a ledger lookup makes the re-sighting free and
  heals a failed write; a backfill records without staff tasks.
- Display: `threadItem.delivery` (Comms → Phone bubbles) and
  `entityComms` `phone.delivery` (case/contact feeds) — raw provider code is
  tooltip-only; only the adapter may interpret it.

### Tables
`phone_event_log` (+ the delivery_* columns — their COMMENTs carry the
vocabulary), `phone_ingest_rules`, `phone_ingest_rule_actions`,
`phone_ingest_rule_changes`,
`phone_log_suppressions`, `phone_ingest_executions`. The firm-number cache
has a reset hook (`resetFirmNumberCache`) re-exported through the internal
function registry for tests.

## ═══════════════════════════════════════════════════════════════
## 29. TOOLS — SU-AUTHORED, DB-STORED PAGES
## ═══════════════════════════════════════════════════════════════

Internal HTML utilities stored in the DB and served on the app origin. An SU
authors a page in the manager; it is served at `/tool/<key>` and runs as an
iframe child of the shell and reaches it through the tool shell API,
`window.parent.ycTool` (runtime contract below); `parent.apiSend`, the
customView-style contract, still works and is legacy.

Code: `routes/api.tools.js` — **its header block is the contract; read it
before changing anything here.** UI `public/toolManager.html` (Admin →
Tools (SU)). Manual `manual/08-Admin-Tools/06-tools.md`. Tests
`tests/apiTools.routes.test.js`.

### Tables
- `tools` — `tool_key` varchar(80) UNIQUE (`/^[a-z0-9-]{1,80}$/`), `title`,
  `status` enum('draft','live'), `visible_to` json (below), `html` mediumtext,
  `updated_by` varchar(100).
- `tool_versions` — save history, FK → `tools` ON DELETE CASCADE.

The tables themselves have no migration: plain DDL, wholly captured by
`ref/database.sql` (retention rule in `ref/README.md`). Absence of a file in
`ref/migrations/` is not evidence the change never happened. `visible_to` does:
`2026-11-01_tools_visible_to.sql`, applied by
`scripts/launcherL5ToolsVisibleTo.js`.

### Invariants — do not soften
1. **Same-origin is deliberate.** A tool is authored code, not user content.
   The boundary is *who may write the table*, not what the HTML may do. Never
   reason about a tool body as if it were untrusted input, and never "fix"
   this by sandboxing the output.
2. **`/tool/*` and `/api/tools/*` stay OFF the `routes/pageLanding.js`
   allowlist**, so they dead-end on the landing host. Locked by test. Nothing
   in this subsystem touches the `pages` table or the landing-host system.
3. **Write path is SU-only with step-up.** Every `/api/tools/*` route carries
   `superuserOnlyFor('tools')` — JWT-only + SU + `X-SU-Elevation` + per-tool
   rate limit; API keys are refused 403. `superuserOnlyFor` audits only
   REJECTIONS, so each successful create/update/delete/restore audits itself
   via `auditAdminAction` (same pattern as `admin.systemAlerts.js`). Reads
   are not audited.
4. **Serve path is public and unauthenticated.** `GET /tool/:key` is gated
   only by `status='live'` — a draft 404s. Treat a live tool's body as
   readable by anyone holding the URL. 404 is plain text, deliberately not
   the `deadPage` firm-site redirect: an internal utility URL is not
   marketing surface.
5. **Versioning (single source of truth).** On any save where `html` is
   provided AND differs from stored, a `tool_versions` row is appended with
   the NEW html — so the newest row always equals `tools.html` and restore is
   literally "copy row N back". A PATCH of only title, status or visible_to
   appends nothing; a no-op restore appends nothing; deleting the newest
   version row is a 400.
   The append is non-transactional by house style — a crash between the two
   statements loses one history row, never the tool.
6. **`tools.visible_to` is picker visibility, never access** (launcher-nits
   L5). It filters one list, `GET /api/ui-config/pickers` → My buttons: NULL =
   everyone, a list = those roles, `[]` = no role. Holders of `firm.settings`
   (su, admin, IT) see every tool, in My buttons as in the Firm tab: one rule
   on one route, keyed on who asks (`uiConfigService.pickers`) — Fred's ruling
   2026-11-01. Nothing refuses a restricted tool: `/tool/<key>` is public and a
   user's PUT never checks the key, because a button already made must keep
   working. That button's title comes from the reply's `held` list, the
   restricted tools the caller's own `items` open, so it does not read "(not
   live)"; nobody else's reply names the tool. Firm items are the firm's
   `visible_to`'s business, not this column's.

### Runtime contract — the tool shell API (ui-custom S3.3)
- **What:** `window.ycTool` on the shell, defined beside `openToolDialog` in
  `public/index.html`'s `<script id="ycToolDialogJs">` (its header comment is
  the contract); a tool reaches it as `window.parent.ycTool`. `version` 1;
  `apiSend(path, method, body, {quiet})`, `authReady()`, `toast(msg, kind)`,
  `close(win)`, `resize(size, win)`, `openCase(id, win)`,
  `openContact(id, win)`, `exec(id)`.
- **Invariants:** token-free — no member returns or exposes the JWT or
  `AUTH_STATE` (the two-transport rule, §3); `apiSend` delegates to the
  shell's frozen apiSend with every guard, and `quiet` rejects
  `ToolAuthError` instead of the blocking login when the client-held session
  is missing or expired — it does not suppress apiSend's prompts on a server
  401: the SU step-up (`elevation_required`) and the re-login still appear.
  `close` / `resize` /
  the dialog-closing half of `openCase` act only when `win` is the open
  dialog's page or nested in it — an API contract, not a boundary
  (invariant 1). Dialog sizes are presets end to end (`compact` | `large`):
  firm item `action.size` (lib/uiConfigShape.js `SIZES`; optional, absent =
  large and stays absent), `openToolDialog(url, {size})`, `resize`. The object
  is frozen and non-writable; `parent.apiSend` keeps working for older tools
  and customView.
- **Firm actions are tools** (2026-10-15): there is no declarative `action`
  launcher kind. An SU writes a tool; a firm admin places it as a `tool` firm
  item (wherever the firm's layout places it — a page such as More Features,
  Home, the sidebar — and All, Ctrl-K). Reference copies of DB-stored
  tools live in `ref/tools/` (`clio-code.html`, kept byte-identical to the
  live row).
- **The one sanctioned exception** (2026-10-16): `ref/tools/clio-code-2.html`
  does the same job as `clio-code` but draws its popup with `window.top.Swal`
  — the shell's SweetAlert2 — instead of rendering in its own frame, to keep
  the pre-S3.3 dialog at full screen size rather than boxed in the 480x480
  card. Same origin, no `sandbox`, so it works; it is a contract break, not a
  boundary break, and its header says so at length. The token rule is NOT
  bent: data still rides `ycTool` and nothing reads `AUTH_STATE`. Both tools
  may be live at once; `clio-code` is the pattern to copy.
  It reaches the shell in exactly TWO places, and a test asserts that count
  (`tests/clioTool2.test.js`, the `top.` set): `top.Swal` to draw, and
  `top.document.head` to append a `<style>` hiding `#ycToolDialog` while the
  popup is up — the whole dialog, not just `.yc-td`, because the dialog's own
  `--backdrop` would otherwise stack under swal's and dim the app twice.
  The WRITE is the sharper half: a read cannot leave damage, but a `<style>`
  orphaned in the shell's head by a mid-flow throw would make every later tool
  dialog in that tab invisible. Hence removal on every exit plus a `pagehide`
  backstop; the residual risk was weighed and accepted (2026-10-16). The
  sanctioned fix, if a second tool ever wants this, is a `ycTool` member the
  shell owns and resets in `close()` — additive to v1, testable, no orphan
  state possible.
- **Pointers:** manual `manual/08-Admin-Tools/11-tool-actions.md`; tests
  `tests/toolShellS33.test.js`, `tests/clioTool.test.js` (shell harness
  `tests/helpers/toolShell.js`).

## ═══════════════════════════════════════════════════════════════
## 30. ACCESS CONTROL — ROLES, CAPABILITIES, ENTITLEMENTS, KEY SCOPES
## ═══════════════════════════════════════════════════════════════

Built 2026-10-14 (access-control arc; design = ref/ACCESS_CONTROL_DESIGN.md,
the living authority — this section is the register).

**Staff authz.** `users.user_auth` is AUTHN STATUS ONLY ('authorized' /
'disabled'); the 'authorized - SU' string regime is deleted repo-wide and a
literal-guard test (tests/accessA2bCollapse.test.js) keeps it out. SU = the
`su` member of `users.roles` SET('it','admin','staff','attorney',
'automation','form_dev','su'), minted into the 24h staff JWT.
`lib/auth.superuser.isSuperuser(auth)` / `rowIsSuperuser(row)` are the only
SU predicates (row variant requires user_auth startsWith 'authorized' — a
DISABLED user is never SU). Capabilities: lib/capabilities.js CAPABILITIES
(root-grade vs firm-grade; `su` passes all, `it` passes non-root, others via
ROLE_CAPS) + `can(auth, cap)`; gate expression
`requireAuth({audience:'staff', can:'<capability>', allowApiKey:true})`.
Mounted today: firm.settings (ui-config firm writes, entitlements, the Config
vocabulary writes — field-defs, calendar-types-admin, pipeline-admin,
contact-role-types — and app-settings writes of firm / portal / config keys),
system.settings (app-settings writes AND reads of system / comms / cta keys —
it + su; admin does not hold it), firm.lists (the staff role's one grant: an
app-settings key's `alsoWrite` — today `fe-lead_sources`, §32),
automations.manage (/api/hooks management +
pages create-hook, and every writer of a STANDARD-mode code body: workflow
step routes + test-step and Casey's step preview via lib/codeStepGate, the
scheduled-jobs POST/PATCH — safe mode is open to all staff; for email/phone
ingest rule + suppression writes and tests (lib/ingestCodeGate) and trigger
rule POST/PUT + test-draft (lib/triggerCodeGate) it gates only an API key
carrying a code body — any staff JWT passes; CLAUDE.md lists the sites), users.impersonate (View-as start, §3). app-settings decides the capability PER KEY from its
registry home (§32). Roles UI: users pane
(su grants/revokes need an SU caller; nobody removes their own su).

**Staff credentials.** `password_hash`, `reset_token` and `reset_expires` live
in `user_secrets` (one row per `users.user`), apart from the staff directory; no
read-only or report account is to be granted it, and the read-only endpoint
refuses its name (§22's SECRET tier). `lib/userSecrets.js` is the only app code
that reads or writes them. Reads: `personWithHash` (named `users` columns and
the hash in ONE statement, so `password_version`, which stays on `users`, always
belongs to the hash it came with), `personByResetToken`, `credentialFlags`,
`LIVE_SQL`. Writes — `createCredentials`, `setPasswordHash` (new passwords go
through `setPassword`, never straight here), `clearCredentials`, `setResetLink`,
`clearResetLink` — are awaited on the connection of a `withTransaction`; each
locks the users row first, then writes `user_secrets`, never both in one
statement; on `users` only `password_version` moves, with the hash. No app code
reads or writes the three columns on `users` (the strip and deny lists still
name them), and `scripts/usersCredentialColumnsDrop.js` takes them out of it. A
person with no `user_secrets` row has no credentials: they
cannot sign in, a reset request issues them no link (one `[userSecrets]` line in
the log names the id), and only a new password makes the row.
`tests/userSecrets.sweep.test.js` holds every file to this. A hand edit in the
database console changes `user_secrets` alone, and adds 1 to
`users.password_version` when it changes a hash.
To find people with no row (SU console): `SELECT u.user FROM users u LEFT JOIN
user_secrets s ON s.user = u.user WHERE s.user IS NULL`.

**Entitlements (launcher denies).** `entitlement_denies` (deny-only rows;
scope firm(''), role, user; UNIQUE over the triple), resolver
services/entitlementService.deniedFor → `denied[]` in /api/firm-data
(fail-soft []). item_key = public/js/featureRegistry.js keys or `firm:<slug>` ids;
`moreSettings` + `helpSupport` + `all` undeniable (write-reject AND resolve-strip).
Visibility-only; CRUD behind firm.settings. Editor: the Firm tab's "Who sees what" section (public/caseconfig/firm.html, ui-custom S3.4) — per-USER denies only; ROLE scoping is the firm registry_overrides `visible_to` allow-list (lib/uiConfigShape.js; su implicit), never role denies.
A deny (`data-yc-denied`) only HIDES launcher elements — the delegated
`[data-target]` handler never checks it — so programmatic opens (URL restore,
§12 Workspace URL; the palette) go through `ycLauncher.exec`, which refuses
denied / admin-gated / firm-hidden ids (wsurl S2, F2 of its review).

**Key scopes.** Both key tables carry `scopes` JSON; NULL = legacy full
surface MINUS `explicit` scopes (sql.ro.sensitive, keys.mint, tasks.own — a
legacy key never gains them). Vocabulary + keyAllows/routeAllowed in lib/capabilities.js.
Session (ycro_) keys: surface scopes (sql.ro, scratch, alert, temp.*);
mints default sql.ro+scratch+alert; new bodies are 22-char base62 (old
64-hex keys valid forever; identity = sha256 of the first two _-segments).
Machine (yck_) keys: route:/<path> prefix scopes enforced in jwtOrApiKey
(403 forbidden_scope, audited under the key label) + capability scopes on
requireAuth({can}) routes; the two Cloud Scheduler keys are route-scoped.
Optional `api_keys.expires_at` (B6; NULL = never — every pre-B6 key and the
infrastructure keys): an expired key is refused exactly like a revoked one
(lookup → null → the JWT fall-through), and the 60s lookup cache re-checks
the cached row's expiry on every hit, so only REVOCATION and edits keep the
≤60s cross-instance lag. Mint input `ttlMinutes` (the session-key mint's shape;
1 min–5 years, junk = 400, never a silent "never"). The api-keys pane's scope
picker is served by the GET (`scope_vocabulary`: CAPABILITIES + route
families walked from the live router, lib/routeFamilies); the POST stays the
judge. Table tiers + sql.ro.sensitive: §22.

**Delegated session keys (D1, design §5.8).** A session key holding
`keys.mint` (SU-minted, explicit) mints / lists / revokes its OWN children:
`POST|GET /api/readonly-keys/children`, `DELETE …/children/:id`
(session-key authed; another key's child = 404). Child scopes ⊆
CHILD_SCOPES (sql.ro, scratch, alert) ∩ parent — never keys.mint, sensitive,
temp.*, route or capability; TTL ≤ 24h and ≤ the parent's; anything over /
outside = 400, never clamped or dropped; 10 mints / rolling hour / parent,
DB-counted under a parent row lock (429). `readonly_api_keys.parent_key_id`
(FK RESTRICT; child created_by = parent's). lib/auth.readonly joins the
parent on every request: parent revoked/missing/expired → 401
`rejected_parent_revoked|expired`, no write to the child row; child scopes =
`childEffectiveScopes` (own ∩ trio ∩ parent, per request). `req.auth` carries
`parentKeyId` + `rootKeyId` — per-identity budgets (the IT-alert 10/h) key on
rootKeyId. A manager renews its own children (`POST …/children/:id/renew`).
`ip_allowlist` is RETIRED (never enforced; mint 400s on it; column
dropped post-deploy by stage 2 of scripts/accessD1ParentKey.js).

**Editing scopes + expiry (D2, design §5.9).** SU: `PATCH
/api/readonly-keys/:id {scopes}`, `POST /api/readonly-keys/:id/renew
{ttlMinutes?}`, `PATCH /api/api-keys/:id {scopes}`, `POST
/api/api-keys/:id/expiry {ttlMinutes}|{never:true}`. The mint's validators,
reused; a revoked key is a 409 (terminal, no un-revoke); no key is ever set
back to NULL scopes (legacy → scoped is the retrofit); adding
sql.ro.sensitive needs ≤24h left; renew = now + ttl within the mint caps for
the key's kind, 400 over (never clamped), works on an expired key, replies
`expiresStamp`. Editing a parent never writes its children. Machine edits
invalidateCache() locally; other instances ≤60s (old scopes / old expiry).
Audited before/after.

**Renewal requests (key-renew-req, design §5.11).** An expired (or expiring)
ROOT key asks its creator to renew it: `POST /api/readonly/renewal-request
{reason (10–200 chars), ttlMinutes?}` + `GET` (status) on
`readonlyApiKeyAuthAllowExpired` — the ONE auth that admits an expired key
(revoked / unknown still 401; no usage bump), pinned to those two routes by
`tests/keyScopes.test.js`. A child → 409 (its manager renews it). Table
`key_renewal_requests`; one pending row per key, DB-enforced (UNIQUE on the
STORED `pending_key`); denied → 429 for 60 min. The email (synchronous; a
failure keeps the row pending, 502, retried on the next ask) goes to
`created_by`'s users.email only and links
`?open=tabPanel~adminReadonlyKeys~renew-<id>`. SU approve
(`/api/readonly-keys/renewal-requests/:id/approve {ttlMinutes?}`) = the ONE
`renewKey` (routes/api.readonlyKeys.js, shared with `/:id/renew`) in a
transaction with the request row FOR UPDATE — a double click renews once;
`/deny`; `GET …/renewal-requests` lists with each key's caps. The secret never
changes: the session retries with the same key. The ordinary expired 401
carries a `renewal` hint for root keys.

**Self-revoke.** Any live session key (root or child, any scopes) kills itself with
`POST /api/keys/self/revoke {reason?}` — §0 "A key revokes itself". A session that has
finished the job its key was minted for should call it.

**Session-key tasks (D3, design §5.10) — the first app-table write.**
`tasks.own` (explicit; never a child's) → `/api/key-tasks` (POST, GET,
GET|PATCH /:id, PATCH /:id/complete|reopen|delete), all through
taskService. Ownership = `tasks.task_session_key_id` (no FK); foreign or
missing = 404. Assignee = active staff (taskService.findAssignableStaff:
user_auth 'authorized%' AND lib/userKind.js staffSql — a person, or an AI
user shown as staff). from = key's created_by; log
via session_key + keyId; assignment email default on; completion email to
the minter (`notify`) default on; 20 creates / rolling
hour / root key (DB count under GET_LOCK); the action token never leaves.
Not a sync-bus write (no /api/tasks* MATCHER exists).

**Audit log.** jwt_api_audit_log stores SHAPES, never content
(lib/auditShape; credential-named keys → [secret] with no length); URL/
referer redaction (SEC-1 credentials + the separate exact-name `q` rule)
unchanged; full history scrubbed 2026-10-14.

## ═══════════════════════════════════════════════════════════════
## 31. LAUNCHER & UI CONFIG (ui-customization arc, Oct 2026)
## ═══════════════════════════════════════════════════════════════

**What.** `public/js/featureRegistry.js` holds `FEATURE_REGISTRY` (one entry
per launcher button; the id is API surface — never renamed, never reused; its
header lists retired ids; an item's `gate` — `'su'` or a lib/capabilities
name — is what its routes enforce) and `DEFAULT_LAYOUTS` (home / sidebar as
`{item}|{break}|{label}`, plus Home's icon row homeIcons — `{item}` only, ≤12:
All under Home's grid). More Features and Admin are NOT shipped: since
launcher-nits C4 they are firm PAGES, `firm:more` / `firm:admin` (made from
the old hubs by `scripts/launcherC3MoreAdminPages.js`), so a firm with no
config has neither and every hub tool lists in All under More actions.
`window.ycLauncher` (public/index.html) renders the three surfaces at parse
time, then `applyAccess({ isAdmin, roles, denied,
ui })` (from loadUserContext; re-run after any editor save) applies
the overlays. `computeEffective` (pure) = registry − gated (a `gate` the
user's roles don't pass by `can()`'s rule, su passes all; the Admin PAGE item
has no gate — the firm's `visible_to` decides it) − `denied`
(entitlement_denies, §30) − firm `hidden` − role-restricted (firm
`visible_to`) + firm items + the user's own buttons ("Mine"), renames applied.
`ycLauncher.exec(id)` is the ONE programmatic activation (All, Ctrl-K, user
shortcuts, URL restore) and refuses anything not effective. It does not need
a hub tile (launcher-nits C1): a PANEL item opens on the first page that
shows a tile for it, else on the PANEL TAB (`#tabPanel`, made on first use:
the page heading and ONE neutral tile for the hosted panel, so the drill
script, pill strip and URL — `?open=tabPanel~<id>`, restored through exec —
treat it as a page); the items the old hubs drew themselves (moreSettings,
adminEtch, casey, moreAssistant) have no element — a page tile is a neutral —
and run their `NO_ELEMENT` call. All's groups follow the FIRM's surfaces —
the shipped layout under the firm's layout document, never a user's, and with
every id counted, so All groups the same for everyone (L3): Home, the firm's
sidebar sections in its order and under its labels, More actions (registry
items no firm surface places), one group per firm page in item order, named
by its item's label (an item in the first that places it), Firm (firm items
the firm places nowhere — a placed one groups like a registry item), Mine —
and the firm editor's lists group the same way (firm.html `catalogUi` hands
computeEffective the firm's items and layout). So the All list's ORDER is
not the pages' order: a page item the firm puts in a sidebar section sorts
there. Page order (the page tabs, exec's routing, the editors' Firm pages)
is the firm's item order, then the user's — `ycLauncher.pages()`. The All tab +
palette live in `public/js/ycAll.js`, whose single keydown dispatcher also
runs user shortcuts (the All tab never lists `all` itself; the palette does);
the personal editor is `public/js/ycLayoutEditor.js` (All > Customize my
launcher; its lists are the user step over the firm's `layout`); the firm
editor is the Config shell's Firm tab (`public/caseconfig/firm.html`: the
firm's settings sections (§32), then Launcher + Who sees what, History over
both firm documents), whose "Arrange
pages and defaults…" opens the same `ycLayoutEditor` in firm mode
(`open({ scope:'firm' })`, drawn in the top document; edits the firm `layout`
over Home, the sidebar, Home's icon row and the firm's pages — panes Home ·
Sidebar · Firm pages — ONE PUT with `base`, 409 → Reload;
`open({ scope:'firm', section:'pages', page })` lands on one
firm page's block — firm.html's "Arrange its tiles…" on a Page item).
**Pages (S6c-5).** A firm item or a user's button of kind `{ type:'page' }`
is a main tab of its own (More Features and Admin are two):
`ycLauncher.buildPages` (from applyAccess) draws one `<div class="tab-main
yc-hub" id="ycPage-N" data-yc-page="<item id>">` per effective page item into
`#ycPages` (after the fixed tabs, before the stage) — heading as text + ycIcon, tiles as neutrals
(a panel item's with `data-target`, opening in place on the stage), a
`.page-egg-row`; contents from that tier's `layout.pages[id]` (`{ tiles,
icons }`; a USER page has no base: the lists ARE the page; a FIRM page's
lists are the base of the user's own overlay, `ui.user.layout.overlays[id]`
`{ placed?, removed? }` per part — the surfaces' merge rule, firm locks
holding, launcher-nits L4b1: `pageRows`; non-effective items not drawn);
`exec(pageId)` → `openMainTab`; a sidebar neutral for a page carries its
tab in `data-tab` (Settings, which no row names, lights the row of the first
page holding its tile — `updateSidebarActive`). The tab id is per session and opaque: the WORKSPACE URL
never writes it and refuses it as a head. A FIRM page is named there by its
item id instead — `?open=firm:<slug>[~panel~rest]`, a drill page
(launcher-nits L4a; index.html `wsDrillSurface`), and Casey's
workspace context (the shell's `ycAssistantContext`, carried on the v2 turn)
uses that head (v1 verified it against `FIRM_ID_RE`; went at S6). A user's own page
never is: its id is made from the name they typed and the URL rides Referer
into `jwt_api_audit_log` (Fred's ruling Q4 — F5 on it lands on Home). The class is `yc-hub`, NOT the design's `yc-page`:
`/js/ycPager.js` owns `.yc-page` in the shell document. The drawer kind is
called **List** in every UI string; its stored type stays `drawer`.

**Storage.** One table, `ui_config` (scope firm|user; `user_id` 0 / `role`
'' sentinels are load-bearing for the UNIQUE; `role` reserved). Firm
`registry_overrides` = `{ hidden, renames, locked, items, visible_to, retired }`
and firm `layout` = `{ placed, removed, pages? }` over home, sidebar and
homeIcons (the firm's default; the hubs' old surfaces more / moreIcons /
admin / adminIcons, which the live document and older History versions still
carry, are DROPPED when a firm document is read — `RETIRED_FIRM_SURFACES` —
and refused in a user's) plus
`pages { 'firm:<slug>': { tiles?, icons? } }` (S6c-5; ≤50 keys, tiles the
grid grammar ≤100, icons items-only ≤12, keys of the scope's own id shape) —
both versioned in `ui_config_versions`, optimistic `base` → 409. User keys:
`layout` `{ placed, removed, pages? }` per surface (home, sidebar, homeIcons;
`pages` keyed `user:<slug>`), `shortcuts` `{ bindings }`,
`items` (own buttons, ≤50, `user:<slug>`; a button may be a drawer,
`{ type:'drawer', items:[ref…] }` — ≤30 refs, one level deep — or a page,
`{ type:'page' }`, at both tiers), `prefs` `{ theme }`. `retired`
lists are server-managed (a deleted firm/user item id never comes back —
layouts and shortcuts point at ids). Strict validator `lib/uiConfigShape.js`
(linear regexes, timing-tested); `services/uiConfigService.js`;
`routes/api.uiConfig.js`; delivered to the shell in `/api/firm-data` `ui`.
Boundary: scalar firm facts with server-side consumers (logo, site URL,
phone) stay in `app_settings` `fe-*` / `lib/firmConfig.js`; structured
UI-layout documents live here. No tenant column by design: under the
DB-per-tenant plan (ref/plans.md) firm scope simply becomes the tenant's.

**Invariants.**
- Visibility only: every hide — deny, firm hide, `visible_to`, a user's
  removal — hides tiles; routes enforce their own gates.
- Removal HIDES, reorder MOVES: default launcher elements always stay in the
  DOM (ids like sbComms / badges are looked up elsewhere), hidden by
  attribute (`data-yc-denied`, `data-yc-unplaced`) + `!important`, never
  `style.display`. Added placements are neutral `exec` shortcuts — except a
  PANEL item's tile on a grid page, which carries the item's `data-target`
  and no listener (S6c-4): the page's delegated handler opens the panel in
  place.
- The panel stage (S6c-4): every panel div (a registry item's `target`) is
  a child of ONE container after the tabs, `#ycPanels` (not a `.tab-main`),
  and never moves — a moved `<iframe>` reloads and loses unsaved work. The
  drill is page-scoped: a tile's page is `closest('.tab-main')` (a page in
  `#ycPages` or the panel tab), each page remembers the panel it last opened
  (`drillMemory`), `openMainTab` shows the active page's remembered panel or
  hides the stage (`stageSync`), `exitDrillMode` forgets; a panel's
  `display` is '' iff it is the one on the stage now. One panel may sit on
  any number of pages (one element). `exec` of a panel item routes by page:
  `opts.page`, the active page, the firm pages in item order, the user's
  pages — the first that SHOWS a tile for it; else the panel tab.
  Panel CSS targets `#ycPanels > div`; the pages' phone grid rules and the
  egg rows key on `.yc-hub` / `.page-egg-row` (every page carries `yc-hub`).
  Pane pages reach the shell via `window.parent`, unchanged; the Simple
  Forms → Form Builder hand-off goes through `exec('moreFormBuilder')`.
- A page (S6c-5) deleted or restricted while open: `buildPages` opens Home
  first, forgets its drill memory (`exitDrillMode` — the memory is keyed by
  the tab id, which the item keeps for the session), removes the tab. A
  gated / hidden / denied item placed on a page is not drawn there and gets
  no pill — the page shows only what its viewer may open (fuzzed in
  `tests/launcherS6c5.test.js`). Blocking a page (`visible_to` / hide /
  deny on its id) hides its openers everywhere; its contents stay reachable
  through All. Per-tier page count = the items cap (50).
- Layouts resolve shipped → firm → user with ONE merge rule applied twice
  (`resolveLayout`): a firm Home / sidebar change only ADDS for a user who
  already arranged that surface (`locked` is how the firm insists). A firm
  page's lists are the base a user's overlay rearranges (L4b1); a tile left
  off a page is not drawn there (Home's default tiles stay in the DOM, hidden
  by `data-yc-unplaced`), and the wsurl drill restore refuses a panel its
  page does not show.
- A NEW registry item is on no page: More Features and Admin are the firm's
  data, not shipped lists (C4), so it lists in All (More actions) and Ctrl-K
  only until the firm places it. A slice adding a tool the firm should see on
  a page ships that placement too — Fred in the arrangement editor, or a
  checked data step on the firm `layout` (base asserted, like
  `scripts/launcherC3MoreAdminPages.js`).
- Layout entries are `{item}`, `{break}` (Home and a page's tiles) and `{label}`
  (sidebar) ONLY: no pixel spacing and no stored column counts — how many
  tiles fit a row is CSS's call per viewport. The one extension the design
  allows is a per-list density preset; anything else is a design decision
  first.
- All (`all`) is GUARANTEED in Home's icon row and in Ctrl-K (ruling
  2026-10-16): undeniable, and the resolver puts it back whatever a layout
  says; the sidebar's All is an ordinary, removable item.
- The Admin page follows the firm's `visible_to` on `firm:admin` (live: it, admin;
  su always); each Admin tile follows its own `gate` (today `su` on every
  tool but Etch, which is open, and Users, which is `users.impersonate` — it
  opens for an `it` holder's View-as; user management inside stays SU-only),
  so a non-su sees the page with only what they can open.
- DB-authored items carry no code: kinds url | tool | view | page (S6c-5,
  both tiers: the action is just its type — its tiles live in the tier's
  `layout.pages`), plus drawer for a user's own buttons (a list of ids;
  `exec` opens it as the `#ycDrawer` menu, listing only entries effective
  right now). Tool/view
  open in the tool dialog (they need the parent shell's `apiSend`) or, a
  user's own with `present:'tab'`, in the button tab (`window.ycButtonTabs`,
  `#tabUserItem`: ≤3 pages kept, LRU; never in `?open=`); links open
  a new window (noopener), never embedded. Custom behaviour for a firm = an
  SU-authored tool (§29), talking through `window.parent.ycTool`.
- Icons (S6a): ONE stored grammar,
  `^(?:(?:solid|regular|brands):)?[a-z0-9-]{1,40}$` (a bare slug is solid,
  so every value stored before S6a renders as it did), and ONE renderer,
  `public/js/ycIcon.js`, for every place that draws a stored icon (launcher,
  All / palette, both editors, the picker, firm.html via `window.top`). A
  value outside the grammar renders `fa-circle-question`, never a class built
  from it. The server's copy (`lib/uiConfigShape.js` `ICON_RE`) and the
  launcher's are pinned to it by `tests/ycIconS6a.test.js`. The picker
  (`ycIconPicker.js`) reads `/js/faIcons-6.5.0.json`, which matches the Font
  Awesome the shell loads (index.html's CDN link): upgrade the two together.
- NO_ELEMENT (S6b): an effective item with no rendered element — the
  registry's "More actions" placed in no default layout (`myTasks`,
  `logout`, `code`) and, since C4, the items the hubs drew (`moreSettings`,
  `adminEtch`, `casey`, `moreAssistant`) — runs through `exec`'s CLOSED dispatch of named page functions
  (the fixed header's own calls), never an eval of the registry's `onclick`
  string. A new element-less registry item needs an entry there, or `exec`
  refuses it ("no rendered element"). An icon-row button is clicked in
  place, with no tab switch.
- `visible_to` is an allow-list ("Hidden, except [roles]"): su always sees
  everything; a role added later sees nothing restricted until ticked.
  `moreSettings` / `helpSupport` / `all` can never be hidden or restricted.
- Editors start from a fresh `GET /api/ui-config` (a stale tab or a fail-soft
  login read can never wipe a surface); the theme account value wins at login,
  localStorage is its write-through cache (the pre-paint script reads it).

**Pointers.** Operator docs: manual 05/14 (Firm launcher, Firm pages), 01/15
(your launcher: Lists, Pages), 08/11 (tool actions). Tests:
`tests/launcherS*.test.js` (pages: `launcherS6c5`, `launcherS6c5editor`),
`tests/uiConfigS*.test.js` (`uiConfigS6c5`), `tests/firmTab.test.js`,
`tests/themePrefsS5d.test.js`.

## 32. SETTINGS — REGISTRY, HOMES, CONFIG SHELL (settings arc, Oct 2026)
## ═══════════════════════════════════════════════════════════════

**What.** `lib/settingsRegistry.js` is the one list of `app_settings` keys the
code knows (code, not config — the capabilities / featureRegistry pattern):
per key its `kind` (firm · vocab · system · secret · state · access ·
retired), ONE editor `home`, `section`, `type` (the validator + control:
string, template, number, bool, email, csv, phone, url, json, json_array,
date, enum + `options`, and the picker types user · user_csv · credential ·
sequence, plus duration), `edit` posture (`ui` | `console` | `page` | `su`), `env` (the
firmConfig fallback), `editor` (a dedicated editor renders it), `required`
(blank refused) and `automation: true` (automation may write it). The row in
`app_settings` keeps only the VALUE; its category / label / description /
type / sort_order / is_editable columns describe UNREGISTERED rows only — the
"automation variables" a person creates in the Firm tab. A new key = a
registry entry in the same slice (tests/settingsInventory fails otherwise).
Kind is also the YC 3.0 provisioning classification (plans.md open decision
16): firm / vocab tenant-configured, system platform-provisioned, state
starts empty, secret per-tenant credentials.

**Homes → capabilities (derived from the home — `HOME_CAPS` — plus a key's
`alsoWrite`).** firm (Config
→ Firm), portal (Portal Manager → Settings), config (Config vocabulary tabs:
Lists; Types & Subtypes for `fe-case_types`) — read any staff, write
`firm.settings`; cta (CTA Links → Link defaults) — read any staff, write
`system.settings`; system and comms (Config → System; comms until the comms
arc gives its knobs a home) — read AND write `system.settings` (it + su);
console — never served (secrets, the interim access lists
`comms_archive_admins` / `comms_eval_reviewers`, retired keys). A row whose
`is_secret = 1` is a secret whatever the registry says (`isSecret`).
A key may ALSO be written through `alsoWrite` (a capability, in code, never
the DB): additive to the home's, staff JWTs only (a machine key's mount gate
stays the home's), legal only on a firm / vocab key edited in the UI, not
automation-writable, in home firm / portal / config, not read through
firmConfig, naming a non-root capability — `assertAlsoWrite` throws at load
otherwise. One today: `fe-lead_sources` → `firm.lists` (the staff role). GET
rows carry `also_write` = the capability THIS caller writes the key through
when it is the grant rather than the home's (else null); Config → Lists opens
exactly those rows without the firm.settings handshake (`setTabEditable` on
the shell). PUT has no stale-value check: last write wins (plans.md).

**API** (`routes/api.appSettings.js`). GET `/api/app-settings[?home=]` (any
staff) → `{ caps: { firm, system }, sections, settings: [ROW] }`: every
registered key the caller may read — with `exists:false, value:null` when it
has no row — plus the unregistered editable non-secret rows as home firm /
section `variables`; `can_edit` computed server-side. PUT `/:key {value}`:
staff mount, then the home's write capability per key (a machine key is gated
by that capability on the mount — a scoped key passes on the capability
alone), console posture / state / secret → 403, `reg.validate` → 400, a
missing registered row is INSERTed, an unchanged value writes nothing.
POST (create an automation variable, firm.settings JWT only) refuses a
registered key (409 naming its home). History: every human write and its
`app_settings_versions` row (key, old, new, changed_by, changed_via ui ·
api_key · create · restore) commit in ONE transaction; GET `/:key/history`
(the write capability) and POST `/:key/restore {version_id}` (puts back that
version's OLD value; same checks as PUT). Secrets are never written there:
the routes never write a secret. `firmConfig.invalidate()` after a change.
The restore route is on the sync bus (yc-sync MATCHERS, `setting:<key>`).

**Posture `su` — a superuser's switch.** A key with `edit: 'su'` sits on its
home's page and is written by a superuser alone: `authorize()` →
`requireSuSelf` on PUT and restore, after the sealed-run refusal and before
the home's capability check.
`suSelf` = `isSuperuser(auth)` (a staff JWT, role su, not the AI user) and no
View-as, no impersonator, no MCP grant; anyone else gets 403 "<label> is
changed only by a superuser, signed in as themselves", no statement on
`app_settings`, and one audit row (`admin_audit_log`, tool `app_settings`,
`rejected_not_su`). Then
step-up: without a valid `X-SU-Elevation` the answer is 401 `{ code:
'elevation_required' }` (`rejected_no_elevation`), which the shell's
`apiSend` answers with the password prompt and one retry. A change writes its
`app_settings_versions` row and an `ok` audit row (key, old, new, via). A
`bool` key of this posture validates as EXACTLY `'0'` or `'1'` — no trim, no
blank — so restoring a version whose old value was NULL is a 400.
`assertSuPosture` (at load) refuses the posture on a key that is
`automation: true`, of a kind other than firm / vocab / system, or in a home
with no write capability. GET rows: `can_edit` true only for `suSelf`, plus
`confirm_on` (the registry's `confirmOn`: the sentence the page asks before
switching ON). History is read under the home's capability, as any key's.
Casey: a card step naming such a key is refused in `api_write` (proposal) and
`cardRefs.resolveStep` (claim) by `caseySensitivity.superuserOnlySetting` —
a card runs in the browser as the person, so the route cannot tell it from a
press; it folds case and trailing spaces only, so a key path that does not
decode to plain printable ASCII is refused whatever it names (MySQL's
collation folds accents too). OPEN: the seeded `operator` user of a
provisioned tenant (users row 1, role su) passes `suSelf` like any
superuser — nothing in the auth object or the `users` row marks it but its
id and username (plans.md). Page (`public/js/ycSettingRows.js` `suSwitchControl`): a checkbox that
saves at once through `commitNow`, never joins the page's dirty set, asks
`confirm_on` only when turning ON, reverts on refusal, and whose History
offers no Restore. One key today: `alert_auto_send_to_operator` (§40).

**Automation (§5).** set_setting / update_db: a registered key only with
`automation: true` (today `clio_login_code`, written by phone-ingest rule 4 —
verified the sole automation writer, 2026-10-17); unregistered non-secret
rows freely; secrets never (reads too). Automations' wider information
security is its own arc (plans.md).

**Config shell** (`caseConfigManager.html`). Tabs: Types & Subtypes,
Pipelines, Custom Fields, Contact Roles, Calendar Types, Lists, Firm (gate
`firm`), System (gate `system`). ONE `GET /api/ui-config` answers both gates
(`GATE_FLAGS`: can_edit_firm, can_edit_system — revealed only on `=== true`)
and `P.configCanEdit` (a getter: true / false, null while pending or when the
probe failed). Every loaded sub-page gets `window.onAccess({ canEdit })` when
the answer arrives, a later-loading one from its iframe load. Vocabulary
sub-pages start read-only (`<body class="cc-ro">`), apply
`ccApplyAccess(P.configCanEdit)` at init and in `onAccess`, hide write
controls (`.cc-w`), disable what they render (`ccLock`), open detail dialogs
view-only (`ccView`) and refuse every non-GET in their `api()` while
read-only; the shell hides topbar Save / New / Delete and shows the read-only
banner on ungated tabs. The server is the authority: vocabulary writes are
`requireAuth({ can:'firm.settings', allowApiKey:true })` (§30).

**My Settings** (`settings.html`) is personal only — account (+ booking
calendars), password, signature, **My access** (`GET /api/mailboxes` +
`GET /api/phone-lines/readable`: Read / Send / Manage, "via role" for the
attorney read bypass) and **Manage access** (for a non-SU `can_manage` grant:
`js/channelAccess.js`, no elevation — a grant is the authority; plus a
hosted mailbox's password, the S5 entry above). It calls no settings API.

**Invariants.**
- One editor per setting: the registry's `home` is the only place a key is
  edited; the generic row renderer is `public/js/ycSettingRows.js`.
- Values are stored VERBATIM (Dropbox folder names carry load-bearing
  spaces); validators check a trimmed copy, never mutate; blank always passes
  a type — `required` is the only way to refuse blank.
- Metadata of a registered key comes from code; never read it from the DB.
- **Keys are exact; the column is not.** `app_settings.key` is
  utf8mb4_general_ci PAD SPACE — `WHERE key = 'Firm_Name '` reads the
  firm_name row — while the registry matches exactly, so an unknown spelling
  is gated as an automation variable. Anything that judges a key by name and
  then acts on the row it reads compares the row's own `key` with the asked
  one byte for byte: the per-key routes 404 another spelling, set_setting /
  get_setting refuse it as missing, POST refuses a key that folds onto a
  registered one (`registeredSpelling`); get_settings and update_db's guard
  judge the row's own key. Missing this let an alias walk past every
  per-key gate (review F1, 2026-10-18). The column comment says so.
- Retired keys stay registered (`kind: 'retired'`) so a name is never reused.
  `unified_singleton_enabled` (singleton supersession always on) and
  `esign_webhook_hmac_mode` (a set webhook secret always enforces) retired in
  this arc; their rows are deleted post-deploy by
  `scripts/settingsArcMigrate.js --stage2` (deleting first would read as off
  to the old build).

**Pointers.** Migration: `scripts/settingsArcMigrate.js` (stage 1 before the
deploy: `app_settings_versions`, column comments, `pabbly_internal_url`
secret, the two probe rows — and a NO-GO while a retired flag is off its
final value; stage 2 after) + `ref/migrations/2026-10-18_settings_arc.sql`.
Operator docs: manual 05/15 (Firm and system settings), 05/16 (Contact
roles), 08/08 (Manage access), 06/02 (portal settings), 08/07 (Link defaults).
Tests: `settingsRegistry`, `settingsInventory`, `settingsAutomationGuard`,
`appSettingsRegistry`, `appSettingsGate`, `settingsArcMigrate`,
`vocabWriteGates`, `configShellAccess`, `configReadOnly`, `mySettings`,
`contactRolesConfig`, `settingsToolHomes`, `ycSettingRows`, `firmTab`,
`configSystemTab`, `configListsTab`. Lists draws `fe-lead_sources` only
(`fe-event_types` and its dedicated editor retired in U9b-P4, 11-12); System
draws runtime state as text, never controls.

## 33. ASK CASEY

Casey v2: a native tool-use loop over one tool layer, cards that run as the
user, Casey Notes, the superuser review, and the MCP server on the same tools.
Design and as-built record: `ref/CASEY_V2_DESIGN.md`; operator view:
`manual/05-Subsystems/17`. Entries are in slice order, so where two disagree the
later one holds.

- **Casey v2 S0 — route catalog + sensitivity (11-22):** `lib/routeCatalog.js`
  classifies every live route (six auth classes from identity, the new
  `authMeta` stamps on the auth factories in `lib/auth.*`, and a pinned
  name table of route-local gates — an unknown gate fails
  `tests/routeCatalog.test.js` by name); `lib/caseySensitivity.js` gives each
  a tier T0–T3, `proposable`, `autoGet`; `GET /api/casey/catalog` (SU) reads
  it. A NEW auth middleware joins `LOCAL_GATES` or stamps `authMeta` in the
  same slice. Design and as-built: `ref/CASEY_V2_DESIGN.md` §8–9.
- **Casey v2 S1 — the tool layer (11-22):** `services/casey/tools/` — `whoami`,
  `sql_read` (report pool + `lib/caseySqlRules.js`, v1's three rules), `api_get`
  (loopback as the user, catalog-gated by `routeCatalog.findRoute` + `autoGet`,
  JSON only, Authorization forwarded, elevation not), `lookup_routes` (judged
  for the caller), `read_source` (real-path confined to six dirs),
  `search_docs` (`services/casey/knowledge.js` ranking, 2026-12-01: snake_case
  words survive indexing (`office_alerts_to` is one term), filler words are
  dropped from the query, and one term's body count is capped at 6 so a long
  chapter repeating a common word cannot outrank the chapter about the
  subject); `runTool` wraps every result in one envelope. Exposed only to
  SU through `POST /api/casey/tools/:name` (the switch retired at S6).
  A new tool = a file there + its row in `tests/caseyTools.test.js`'s name list.
  Design §9 S1.
- **Casey v2 S2 — the loop (11-22):** `aiService.converse()` (messages + tools,
  streamed, blocks verbatim, one `ai_calls` row, per-model cache-read pricing)
  beside `call()`; `lib/caseyPrompt.js` (the system prompt as code; `signature`
  over prompt + tools = a chat's `prompt_version`); `services/casey/loop.js`
  `runTurn` (tool_use → `runTool` as the user → tool_result, until text; the
  stops and the budget in design §9 S2); `services/casey/chats.js` over
  `casey_chats` / `casey_messages` (the raw block array, user-private — until S4b: a superuser reads any chat through the review routes — one turn
  per chat by a conditional claim); `POST /api/casey/turn` (NDJSON) + the chat
  routes, all staff since S3a (the `casey_v2_enabled` switch retired at S6). Settings `casey_v2_model`
  / `casey_v2_effort` are frozen on each chat. Volatile text (time, user) is the
  first block of each user message, NEVER the system prompt — the prefix is the
  cache key and the thinking binding. Migration
  `ref/migrations/2026-11-22_casey_v2_chats.sql` (script `caseyV2ChatsMigrate.js`).
- **Casey v2 S3a — the page (11-22):** `public/casey.html` in the shell's
  `#caseyFrame` (since S6, 2026-11-24, the only pane — the boot choice and
  the v1 fallback are gone). The turn / chat
  routes are staff (`jwtOrApiKey` + `staffOnly`,
  checked in the handler); `POST /api/casey/turn/stop` + `casey_chats.
  stop_requested_at` (migration `2026-11-22_casey_v2_s3a_stop.sql`); the
  page's `context` → the user message's Page line; default model Sonnet 5.6;
  `thinking.display: summarized`; `delivery_info` readable by `sql_read`;
  prompt v2.1. Design §9 S3a.
- **Casey v2 S3a-2 — the model picker (11-22):** the pane offers a model
  dropdown while a NEW chat is being started; the firm's menu is the csv
  setting `casey_v2_models` (blank = all three), `casey_v2_model` the one
  preselected; `GET /api/casey/boot` → `models`, `POST /api/casey/turn` takes
  `model` for a new chat only (400 off the menu or with a chat_id). A chat
  keeps its model for life. S3a-3 (same day): the csv's order is the
  dropdown's, `casey_v2_model_notes` (json id → text) overrides the note shown
  beside each model, and the registry gained a per-key `check` hook. Design
  §9 S3a-2, S3a-3.
- **Casey v2 S3b — api_write, cards, the ledger (11-23):** the seventh tool
  PROPOSES 1–5 non-GET calls as a card (`services/casey/tools/api_write.js`:
  catalog + `proposable` + the user's own permission judged, `$N` refs refused
  until S3c; a non-SU never gets a T3 card); the loop ends the turn on a
  `card` line; the PAGE runs the steps as the user through `apiSend` (claim →
  send the stored body STRING with `Idempotency-Key casey:<card>:<step>` →
  settle; stop at the first failure), then `POST /api/casey/turn/resume`
  feeds the outcome — `cards.outcomeText`, from the ledger rows ONLY — as the
  first text block of the next user message (not a tool_result: a divergence
  from §4.6 recorded in design §9 S3b). Tables `casey_cards` /
  `casey_card_steps` (migration `2026-11-23_casey_v2_s3b_cards.sql`, script
  `scripts/caseyV2S3bMigrate.js`); `services/casey/cards.js` (claim order in
  SQL, claim tokens, a claimed-unsettled step is UNKNOWN and never re-sent —
  the page settles `failed` only for a route's own 4xx / 500; no status or a
  502 / 503 / 504 leaves the step claimed, review B1);
  `lib/caseyCardContent.js` renders the T2 content server-side (no field
  hidden); prompt v2.2. Routes: `GET /api/casey/cards/:id`, `POST …/claim`,
  `…/settle`, `…/decline`, `POST /api/casey/turn/resume` (staff, flag, no
  View-as). A plain turn while a card is open declines it implicitly and
  reports that first. Design §9 S3b.
- **Casey v2 S3b-2 — bearers never reach the model (11-23):**
  `lib/caseyRedact.js` `redact(value)` — values under a bearer-shaped key
  (…token, …secret, password, api_key, authorization, cookie, jwt, otp;
  paging cursors like `nextPageToken` exempt, and the two exact keys
  `appt_manage_token` / `contact_token` — the client's own manage and booking
  links, not secrets by Fred's ruling of 2026-12-21, so Casey reads them and
  may give them to staff), credential-named entries of a
  `headers` map (`x-hook-key`, `Authorization`; `Content-Type` stays) and
  `{name|key, value}` pairs inside one become `[redacted]`; each redacted
  string of 8–2048 chars is scrubbed from every other string (a token inside
  a URL) by an Aho–Corasick pass — linear whatever the values share; > 4,000
  bearers in one answer fail closed to a `withheld` marker. Applied to `api_get`'s answer (+ `redacted: n`
  before the body) and in `cards.storedResult` at settle — after the claim
  token is checked, never before (any staff JWT can post a settle; 256 KB
  cap). Two hook GETs (targets, a delivery's request) joined NEVER_AUTO_GET.
  Design §9 S3b-2.
- **Casey v2 S3c — references, abort on disconnect, size guard (11-23):**
  `services/casey/cardRefs.js`: a WHOLE value `$N.path` in a later step's
  body, or a whole path segment, is filled in at CLAIM from the earlier
  step's stored (redacted) result — never a `[redacted]` value, never an
  object; the resolved path is re-checked against the catalog for the user
  and the card's tier; what was sent is stored as `casey_card_steps.path_sent`
  / `body_sent` (migration `2026-11-23_casey_v2_s3c_sent.sql`, script
  `scripts/caseyV2S3cMigrate.js`); an unresolvable reference fails the step
  before anything is sent. A client disconnect after the `chat` line calls
  `requestStop` (the turn ends after the round in flight). The history loads
  before the stream; past `loop.MAX_CHAT_CHARS` (1.5M) the turn is a 409
  "start a new chat"; `final.chat_chars`. Prompt v2.3. Design §9 S3c.
- **Casey v2 S4a — Casey Notes, the pitfalls document (11-23):** `casey_notes`
  (versions per `scope`: `global`, or a route family as `lib/routeFamilies.familyOf`
  names it; never updated or deleted — a restore is a new version) edited in
  Admin → Casey Admin → Notes (`public/caseyNotes.html`, a section of `caseyAdmin.html`
  since S12; `/api/casey/notes*`, gate
  `system.settings`). The GLOBAL note is appended to
  the system text (`lib/caseyPrompt.systemText(notes)`) and hashed into the
  chat's `prompt_version` (`signature(tools, notes)`): an edit is a prompt
  change — open chats drop their stored thinking on their next turn, as
  after a deploy. A FAMILY note rides as `family_notes` on a `lookup_routes`
  result, once per returned family (`services/casey/notes.current`, read
  once per turn, cached 30 s per process). Caps 20,000 / 2,000 characters,
  checked on the raw length first; the normalisation is linear. A concurrent
  save is re-run once on ER_LOCK_DEADLOCK (InnoDB's verdict on the waiter).
  Casey cannot write here (`/api/casey` is never proposable). The Admin tile
  reaches the firm's page by a data step (`scripts/caseyS4aAdminTile.snippet.js`).
  Design §9 S4a; manual 08-Admin-Tools/13.
- **Casey v2 S4b — flag for review; a superuser reads any chat (11-23):**
  `issue_reports.kind` gains `casey` (a flagged Casey answer; `context.casey`
  `{chat_id, seq, model, prompt_version, by}`; a blank note allowed, the chat
  required). The pane's flag control under every stored answer, and the
  `flag_for_review` tool (one per turn, filed through the real route over
  loopback as the user) file it; the Support Inbox shows a Casey card and an
  "Open chat" link. S7 (12-01) adds `from_casey` — Casey's own message to IT via
  `message_it`, same route, no card, hidden from the user's chat, no reply outcomes (its entry below).
  RULING (Fred): a superuser may read ANY chat — `GET
  /api/casey/review[/:id]` behind the SU casey guard (elevation); Admin → Casey Admin → Chats (`public/caseyReview.html`, a section of `caseyAdmin.html` since S12) lists every
  user's chats and hosts the pane in review mode (`casey.html?review=<id>`).
  The S2 "private to its user, superusers included" rule is over; the manual
  says so. Design §9 S4b; manual 05-Subsystems/17, 09; 08-Admin-Tools/13.
- **Casey v2 S5a — the MCP server, for session keys (11-23):** `POST /mcp`
  (`routes/mcp.js`, Streamable HTTP, STATELESS, `@modelcontextprotocol/sdk`
  1.32.2) authenticates a `ycro_` session key (`lib/auth.readonly`, class
  `key`) and offers tools BY SCOPE (`services/mcp/tools.js`): whoami /
  lookup_routes / read_source / search_docs to any key; readonly_sql,
  settings_read, scratch_get on `sql.ro`; scratch_put / delete on `scratch`;
  alert_it on `alert`; casey_review_list / _chat on the NEW `casey.review`
  scope (explicit, 24 h-capped like `sql.ro.sensitive` — the keys routes now
  share one CAPPED rule). Tools with a route call it over loopback with the
  key's header (one code path, the route's logs and refusals); the review
  tools audit every read in `readonly_query_log` (the route's columns, fail
  closed — no row, no answer) and page a transcript. Record / file content
  comes behind an UNTRUSTED DATA line; results are cut at 60 KB of bytes; one
  JSON-RPC message per request. Never a JWT, never a machine key, never the
  acting tools (api_get / api_write — S5b; the user-bound credential they wait
  for is designed in `ref/MCP_OAUTH_DESIGN.md`; its tables exist and `routes/mcpOauth.js` holds the metadata, `/oauth/authorize`, `/oauth/token` and `/oauth/revoke`, dark behind `mcp_oauth_enabled`; grants and tokens are `services/mcpOauthTokens.js`; the consent pane is `public/mcpConnect.html` + `routes/api.mcpOauthConsent.js`; what a `read` connection may DO — tasks for staff (owner = `tasks.task_mcp_grant_id`, never `task_source`), an alert to IT (`services/itAlert.js`), email from the address in `mcp_email_from` to staff, the firm's own domains, mailbox addresses and `mcp_email_extra_recipients` — is `services/mcp/actTools.js`; every free text goes through its `plainText`, a thrown error reaches the model only as a fixed sentence, and the budgets are counted per person in `mcp_call_log` under a lock that is asked for, never waited for on a held connection (design §12 P1d); where a forgotten-password link is mailed — `users.recovery_email`, else the staff address — is `lib/resetAddress.js`, set only by the person with their password (`routes/auth.recovery.js`) and in force only once the code mailed to the new address is entered there — until then it waits in `user_recovery_pending`, which only that route uses (no rule reads it), and a sign-in from before the last password change cannot confirm it; the current-password check behind a person's own recovery-address, staff-address and password changes, with their shared ten-tries budget, is `lib/ownPassword.js` (sign-in, the step-up and the comms purge keep their own limiters), and a row may not become a superuser while its reset would be mailed inside (`resetRuleRefusal`, `routes/admin.users.js`); the connections page is `public/mcpConnections.html` + `routes/api.mcpOauthConnections.js` (one's own grants and ending them; a superuser, stepped up, ends anyone's and edits the three `mcp_oauth_*` settings there — the only editor in the app, the keys stay `edit: 'console'`; these routes answer while the switch is off); a disabled account ends that person's connections BEFORE the row is written (`endConnections`), and a new password is written ONLY by `setPassword` (both `lib/mcpOauthUserRevoke.js`): one transaction holding the hash, `users.password_version` + 1 and the end of that person's connections — a new route that sets a password calls it and never writes `password_hash` itself; `/login` and `/admin/elevate` read that version with the hash and carry it in their token (`pwv`), and the consent approves only when it equals the row's, under a share lock (`approveRequest`), so a session opened under an old password connects nothing new; no forgotten-password link is kept in what the app stores — `lib/accountMailScrub.js` cuts its token out of every first write of a received or sent message's text and subject (the send adapters' `email_log` rows, `ingestEmail`'s first statements, the mailbox worker before `mail_messages`, the activity-log entry of a hub send and of a case link), the two received-mail sites also drop any string that still carries a reset code live at that moment (`scrubLive`, one read of `user_secrets` per message), and a new place that stores mail text calls it; a staff token that carries the `mcp_grant` claim is judged by `lib/mcpGrantRule.js` in both staff gates (closed: superuser routes, tier 2–3, the never-lists, every write until P3; it acts without the `su` role) — its request runs in `lib/mcpGrantContext.js`, under which `mailboxService.isSuperuser` (the users-row check of mail, phone lines and the comms archive) answers false; the only mint is `lib/mcpInternalToken.js` (120 seconds, for a connection's own loopback read; never handed out), and a new file that verifies a staff token joins `tests/mcpGrantRule.test.js`'s list; dead token rows are swept daily by `services/mcpOauthSweep.js`, which never deletes a spent code or refresh token of a live grant; the shell, the consent pane and the connections page are sent `frame-ancestors 'self'`, decided by the file sent (`lib/shellFraming.js`, which now holds both senders of a `public/` file — the static middleware and `/:page`; `server.js` sends no file itself. `/:page` is ONE path segment naming a file directly in `public/` — an encoded slash is a 404, not a way to another folder's `.html` — and it sends `docReq.html` rewritten for a brand's own host, same headers: `lib/brandedPage.js`); `/mcp`'s gate is `lib/auth.mcp.js`: a session key goes to `readonlyApiKeyAuth` as before; while the switch is on, a connection's access token (`resolveAccess`, read fresh on every request — the grant, the users row, the live levels) runs the request as that person without `su`, inside the grant context, with its own tools (`services/mcp/grantTools.js`: `whoami`, the catalog, source and manual, and under `read` Casey's `api_get` — only where `grantMayCall` opens the route, over loopback with the internal token — and `sql_read` on the report pool, keyed `mcp_grant:<id>` in `report_runs`), each call logged first in `mcp_call_log` (with the method, route, tier and status of an `api_get`); the developer level (`dev`: whole-database read-only SQL with the sensitive tier, settings, scratch read and write, the Casey review reads) is offered by `lib/mcpLevels.js` `LEVELS_SHIPPED` — the one list every reader asks — and held only by a person `mayHoldDev` of the fresh row says may (a superuser today), judged on every call; it is turned on, renewed and removed on the connections page, never at consent (`POST /api/mcp-oauth/consent-dev {grant, password}`: the person's current password in that request, each time, checked by `lib/ownPassword.js` on its one budget of tries — a step-up already made in the tab does not count; `tickDev` is the only writer of a developer row and its 30-day `expires_at`), and the daily sweep mails its holder once a week before it ends (`warnDevExpiry`: claim `expiry_warned_at` with a conditional UPDATE, send, release the claim if the mail was not handed over); a connection is sent MCP `instructions` saying whom it acts as and that others may share the AI account; a new tool for a connection is added there, never to `services/mcp/tools.js`, whose `keyAllows` reads absent scopes as everything). Dev sessions: `claude mcp add
  --transport http yisracase https://app.4lsg.com/mcp --header
  "X-Readonly-Api-Key: ycro_…"` — local or user scope, never `--scope project`.
  Design §9 S5a; manual 08-Admin-Tools/02.
- **Casey's send cards honour the opt-out confirm (Casey v2 S6d-4, 11-30; §33
  / ref/CASEY_V2_DESIGN.md §9 S6d-4):** `public/casey.html`'s card runner sends
  every step through `public/js/optoutAck.js` (`ycOptoutAck.send`) — the first
  attempt the stored body STRING byte for byte, a 409 `opted_out` the shared
  confirm, OK ONE resend of the stored body plus `acknowledge_optout:true` under
  the same `Idempotency-Key` (the gate answers BEFORE the idempotency claim, so
  none was taken and the key is reusable), Cancel the step
  failed with the route's 409 (`declined.refusal`). The settle carries
  `acknowledged_optout:true`; `services/casey/cards.js` `settleStep` then sets
  `body_sent` to the STORED body plus the flag (computed server-side, never
  taken from the page — `ackedBody`), the pane's outcome reads "opt-out
  acknowledged", and `outcomeText` tells the model "the recipient had opted
  out; the user acknowledged it and sent anyway" (a failed resend is recorded
  too — "tried to send it anyway"). The ledger acks SEND steps only
  (`isSendPath`), and the validator (`services/casey/tools/api_write.js`)
  refuses a send body that already carries `acknowledge_optout` — the flag is
  the user's to give at run time, never the model's to pre-set. Ruling 17
  (`ref/archive/ASK_CASEY_ACTIONS_PLAN.md`, 2026-10-27, "casey is like the
  user") holds in its confirm half here; its "shows the opt-out up front"
  half is S6d-5 (next entry).
- **A send card names the opt-out BEFORE Approve (Casey v2 S6d-5, 11-30; §33 /
  ref/CASEY_V2_DESIGN.md §9 S6d-5):** `lib/caseyOptoutHint.js` — for each
  PENDING step on a gated send route (the SMS send, the mail hub's send /
  schedule, the CTA send by `body.channel`) the owner's card reads
  (`services/casey/cards.js` `presentFor`: the turn's `card` line and
  `GET /api/casey/cards/:id`) ask the SAME gate the route asks at Approve
  (`optoutService.optoutGate`, the destination read from the stored body as the
  route reads it, `acknowledged` = the body's own flag) and attach the refusal
  as `step.optout = { message }` — the route's 409 text, so the card, the
  confirm and a declined step read one set of words. Computed on read, never
  stored; a settled step carries none; any failure → no hint and a warn line
  (the hint is a courtesy, the route stays the gate); the review read
  (`listForChat`) stays `present()`. `public/casey.html` renders it under the
  step's purpose line with "Approve asks before sending." Tests:
  `tests/caseyOptoutHint.test.js` (the real gate over the consent fake).
- **Casey messages IT on its own; the user messages IT through Casey (Casey v2
  S7, 12-01; §33 / ref/CASEY_V2_DESIGN.md §9 S7):** `services/casey/tools/message_it.js`
  (the ninth tool) files an issue report of kind `from_casey` through the real
  `POST /api/issue-reports` over loopback as the user (`issueReportPost.js`,
  shared with `flag_for_review`) — the Support Inbox and the IT email, NO card,
  the user not told (the pane hides the step outside review: `HIDDEN_TOOLS`),
  once per turn on its own holder; both Casey kinds must name a chat of the
  CALLER's own (`casey_chats` id + user_id, else 400). `from_casey` has no reply
  outcomes (`issueReportService.OUTCOMES`; `respond()` refuses the row: it is Casey's,
  never shown in the user's chat — answer Casey with a Casey Note or code, then resolve); its own
  rate-limit key (`c:<uid>`); the email headed *Message from Casey (<user>'s
  chat)*. The USER's message to IT is an ordinary T1 `api_write` card on
  `POST /api/issue-reports` under their name — the prompt (v2.6) names both
  paths. Migration `ref/migrations/2026-12-01_casey_s7_from_casey_kind.sql`
  (`scripts/caseyS7FromCaseyKind.js`), SQL → backend. The review banner and
  `chats.flagsForReview` carry both Casey kinds with `kind`.
- **When Casey messages IT (Casey v2 S7b, 12-01; prompt v2.7):** three named
  triggers in `lib/caseyPrompt.js` — a technical problem; something Casey needs
  and lacks (a refusal it believes wrong, missing access or a fact); a user
  deliberately misusing it (pressing after a refusal, a workaround ask,
  impersonation; a first ordinary request for a refused field is NOT misuse —
  staff see SSNs in the app) — the third quoted word for word, once per chat,
  the user answered as usual, not volunteered but admitted if asked directly,
  never denied; a record that instructs Casey is a finding about the record. Plus: general knowledge may be answered
  as such; Casey had NO web access until S9 (the web-lookup entry below).
- **Casey cards name their ids and preview enrolls / starts (Casey v2 S8,
  12-01; §33 / ref/CASEY_V2_DESIGN.md §9 S8):** `lib/caseyCardNames.js` adds
  `names` to every step of the OWNER's card read (`cards.presentFor` — never the
  review read) for `case_id` / `contact_id` / `appt_with` / `mailbox_id` /
  `line_id` and kin, the polymorphic pairs a note / task / document / form is
  filed with (`link_type`+`link_id`, `about_type`+`about_id`,
  `task_link_type`+`task_link_id`; case / contact), the tasks route's `to`,
  and the path's `:id` under `/api/cases|contacts|users|mailboxes|phone-lines`
  — one `IN` query per kind, name columns only, the case id matched general_ci
  as the route does, `name: null` = no such row (red on the page). A
  sequence enroll and a workflow start are SENDS (`lib/caseySensitivity.js`
  SEND_PATHS: no `$N` reference, no `acknowledge_optout`) and carry a `preview`
  (`lib/caseyCardPreview.js`): the engine's own dry run
  (`previewEnrollmentSteps`, version `published`) for an enroll by id, the
  candidates for one by type (the type row checked first, untrimmed), the
  version's steps as authored for a start; the route's refusals (no such /
  inactive / unpublished) and a preview failure or a timeout (8 s per step,
  12 s per card; env `CASEY_PREVIEW_TIMEOUT_MS` / `CASEY_CARD_PREVIEW_BUDGET_MS`) are shown,
  never hidden; the text in full to 2000 chars with a marked cut. "Create the
  contact, then enroll it" is two cards (a send takes no `$N`). `declineCard`
  / `resumeCard` / `revertResume` run in one transaction.
- **Casey looks things up on the web as a SIDE CALL (Casey v2 S9, 12-03; §33 /
  ref/CASEY_V2_DESIGN.md §9 S9):** the `web_lookup` tool
  (`services/casey/tools/web_lookup.js`, offered only while `casey_web_lookup`
  is not `'0'` — seeded `'0'`, so dark until a firm flips it (4LSG's is `'1'`
  since 2026-12-03); a flip changes
  the tool list and so the prompt signature) runs `lib/caseyWebLookup.js`: a
  separate NON-STREAMING `aiService.converse` (new `stream:false` option) whose
  whole context is a fixed system text and the one question, with Anthropic's
  basic `web_search_20250305` server tool (`max_uses` 3, `blocked_domains` from
  `casey_web_lookup_blocked_domains`; NO allowlist, Fred 2026-12-03), model
  `casey_web_lookup_model` (blank = Sonnet 5.6), effort low. The web search
  tool never enters Casey's own turn (the chat's case data would make the
  query the exfiltration channel; result blocks would have to replay
  verbatim). The question is scrubbed first (`scrub()`, against the firm's rules —
  next entry; a hit → REFUSED; names, case numbers, phones,
  addresses pass — the question may be about the client). The answer + the
  pages read (`sources`, cited first) + the search count come back as an
  `untrusted` envelope; the loop's `tool_result` event and the stored
  `tool_calls` summary carry `sources`, which the pane shows under the step as
  links. `converse` now puts `cache_control` only on the last CUSTOM tool
  (a `type`d server tool is passed as given), bills `WEB_SEARCH_CENTS` (1¢)
  per `usage.server_tool_use.web_search_requests` on top of the tokens, and
  logs each search query as `[server_tool_use web_search "…"]` in the
  ai_calls response. The side call's row: `prompt_key casey_web_lookup`,
  `consumer_ref assistant_v2:u<user>:c<chat>:web` (the cap sums it). Not
  offered to MCP keys.
- **The blocked-pattern rules ARE the web lookup's check (Casey v2 S10 → S11 →
  S13, 12-03; ref/CASEY_V2_DESIGN.md §9 S11, S13):** `casey_web_lookup_blocked_patterns`
  (json: up to 20 rules, each `{pattern, label, answer?, paused?}` or a BUILT-IN
  `{builtin, label?, answer?, paused?}`) is the whole check — nothing is
  hard-coded behind it (Fred: "it's bad to have a setting that is hiding a
  hardcoded rule"). A built-in (`BUILTINS` in `lib/caseyWebLookup.js`; the one
  today is `luhn`, the S10 card check: a 13–19-digit run, contiguous / grouped /
  Amex, that passes Luhn) is code the list CARRIES — it runs only when a rule
  names it, once per list, the Rules page shows it as a checkbox and a card
  without a pattern. `paused:true` keeps a rule in the list, compiled (its
  problems are problems) but skipped by `scrub` and `redact`. Blank =
  `DEFAULT_RULES` (an SSN shape, an EIN shape, nine bare digits with
  `answer:false`, `{builtin:'luhn'}` — a non-Luhn 16-digit run passes again),
  printed verbatim in the description; `[]` = no check at all (a bare SSN then
  goes to the web — the description says so). The page's Reset to defaults puts
  the defaults in the editor; a Save of exactly the default list writes BLANK. Rules compile on V8's LINEAR-TIME engine (`l` flag, enabled at load like
  ctaService; no lookarounds / backreferences / repeats > 16; no `i`, so the
  pattern's literals are lower-cased outside escapes and the text is NFKC
  lower-cased — a digit boundary is written `(^|\D)…(\D|$)`); a rule that can
  match the empty string or only separators is refused. `compileRules` names
  every problem, the registry `check` refuses the save, the tool FAILS CLOSED
  (`RULES_INVALID`) on a value that cannot be applied — the defaults included, so
  a Node without the engine refuses every lookup. A hit refuses the question with
  the rule's LABEL (never the match); rules with `answer` on cut their spans from
  the answer (`[withheld]`, one pass over a same-length lower-cased copy — İ
  folded — overlapping hits re-scanned so adjacent numbers are all cut, boundary
  whitespace / punctuation kept, at most 200 hits per rule or the whole answer is
  withheld; overlapping rules merge so a partial rule cannot leave the rest of a
  number; no rule sees a marker).
- **Casey v2 S12 — Casey Admin, one Admin page (12-03):** `public/caseyAdmin.html`
  (tile `adminCasey`, gate `system.settings`, panel `caseyAdminDiv`) hosts three
  lazy sections: Chats (`caseyReview.html`, su only), Notes (`caseyNotes.html`) and
  Rules (`caseyRules.html`, new — an editor over `casey_web_lookup_blocked_patterns`
  through `PUT /api/app-settings/:key`; Restore defaults saves BLANK, Turn off saves
  `[]`; its dry run `POST /api/casey/web-lookup-rules/check {rules?, question?, answer?}`,
  system.settings, the lookup's own compileRules / scrub / redact). The tiles
  `adminCaseyNotes` / `adminCaseyChats` are RETIRED (never reuse an id); the shell's
  `WS_PANEL_ALIAS` (`wsRestoreDrill`) keeps `?open=tabPanel~adminCaseyChats~c23~s5`
  landing on the chat as `adminCasey~chats~c23~s5`. The host hands the panes
  `apiSend` and a live `firmData` getter and is a ycSubTab host AND leaf
  (`<section>~<pane rest>`). Live Admin page: a DATA step after the deploy,
  `scripts/caseyS12AdminTile.snippet.js`. Design §9 S12; manual 08-Admin-Tools/13.
- **Casey offers, looks before "I cannot", and tells IT at once (Casey v2 S15, 12-24; ref/CASEY_V2_DESIGN.md §9
  S15):** prompt v2.10; `lookup_routes` matches `q` word by word ("send" = SEND_PATHS too); `whoami` returns
  `sends_from`, the user's default number and address; `read_source`'s `dir` may be one file. `log.log_link_id` on
  `case` rows is the docket for `court email` / `event` and the `case_id` for every other type — match both.

### v1 — retired (Casey v2 S6, 2026-11-24)

Casey v1 — `services/assistantService.js` (~106 typed card kinds, the plan /
investigate / answer stages), `public/assistant.html`, `/api/assistant/*`, the
`assistant_*` services and prompts, the 23 per-family `casey_*_enabled`
switches (kept in `lib/settingsRegistry.js` as `retired` so no key is reused)
and the `casey_v2_enabled` successor switch — was deleted at Casey v2 S6
(`ref/CASEY_V2_DESIGN.md` §9 S6; Fred's parity sign-off 2026-11-24). Casey v2
is the only Casey: the entries above and the design doc describe it
(the loop, the tool layer, cards and the ledger `casey_cards`, Casey Notes,
the flag-for-review, the superuser review, the MCP server). What stays of v1
(its three tables `assistant_chats`, `assistant_chat_messages`,
`assistant_action_ledger` and the 24 retired `casey_*` settings rows were
archived and dropped at S6c, 2026-11-30 — `scripts/caseyS6cDropV1Tables.js`;
the archive is Fred's, outside the repo):
the `assistant_%` `consumer_ref` family in `ai_calls` (history, still
counted by the one monthly cap), `report_runs` rows with `report_key
'assistant_chat'`, and the lessons folded into v2's rules
(`lib/caseySqlRules.js` is v1's SQL rule set; `services/casey/knowledge.js`
is v1's manual index). The retired section's text is in git before the S6
land (`git show 48e3cff:ref/AI_CONTEXT.md`, §33).

## 34. COMMS ARCHIVE — RECORDINGS, TRANSCRIPTS, SUMMARIES (comms archive arc, Oct 2026)
## ═══════════════════════════════════════════════════════════════

**What.** A private, long-retention copy of every call recording, voicemail
and MMS file the phone providers hold (RingCentral, Quo), in the firm's
private comms-archive bucket (`services/commsArchiveService.js`: put / stat / V4
signed URL, 5 min for viewers), plus the derived text: AssemblyAI transcripts
and Claude summaries. Contract and every state machine: `ref/COMMS_ARCHIVE_DESIGN.md`
(§5 schema, §6 pipeline, §7 access, §8 restrict / purge / redo, §10 alarms).
Operators: manual 08/09 (transcription, summaries, redo) and 08/10 (where it
shows, grants, restrict / purge, switch, alerts, health, the Quo re-arm).

**Whose bucket (tenancy TB2, 2026-12-30).** The archive bucket and the uploads
bucket (`services/storageService.js`, `routes/api.assets.js`,
`routes/api.videos.js` — world-readable objects, never archive content) are
named by the PLATFORM REGISTRY, never by a setting: `lib/tenantDb.js`
`archiveBucketFor(db, what)` / `uploadsBucketFor(db, what)` give the record's
name (a registry tenant's `yc_master.tenants.archive_bucket` /
`uploads_bucket`; the environment-wired tenant's env `COMMS_ARCHIVE_BUCKET` /
`GCS_BUCKET`) or null. One service account serves every tenant and a tenant's
superuser writes its own `app_settings`, so a name read from a setting let a
tenant point at another tenant's bucket; `gcs_bucket` and
`comms_archive_bucket` are retired keys now (`lib/settingsRegistry.js`; not in
`lib/firmConfig.js`, so `cfg()` of one throws) and a stored row does nothing.
Invariants: a reader asks the getter BEFORE its first await and keeps the name
for the whole call (a stream listener never asks again); it hands over the
`db` it holds (the upload readers: the request's) or asks for the ambient
tenant (the archive service holds no db) — strictly either way, so no tenant
is `NO_TENANT` and never the only tenant or the environment's bucket; null is
the site's old unset refusal (uploads: 500 `GCS_BUCKET not configured`;
archive: `ARCHIVE_CONFIG`, ourSide, the sweep ends its tick). A new reader of
either bucket joins the caller inventory in `tests/tenantCaches.sweep.test.js`
and the per-tenant tests (`tests/uploadsBucket.registry.test.js`,
`tests/commsArchiveBucket.registry.test.js`); a suite that reaches a real
reader names the bucket on the record and runs inside the tenant
(`tests/helpers/tenantBuckets.js`).
Infra: `ref/INFRA_GCP.md` (bucket, IAM, signing).

**Tables** (each table's COMMENT in `ref/database.sql` is the column truth):
`comms_media` — the registry, one row per file (`pending | archived | none |
gone | failed | purged`), never deleted; `channel_id` (the phone line) is the
grant anchor. `comms_transcripts` — transcript + summary per recording /
voicemail, never broader than its media row (readers JOIN it). `comms_stt_jobs`
— every STT job, write-ahead: the spend ledger and the owed-vendor-delete list
(ids and money only). `comms_summaries` — the summary work queue (no content;
`skipped` + `skip_reason`). `comms_redo` — transcripts being redone.
`comms_summary_guides` — a call's re-summarise model + staff note.
`comms_no_transcribe` — numbers never sent to STT. `comms_eval_items` /
`comms_eval_reviews` — lane D's evaluation sample (ids and scores only).

**Jobs** — recurring `internal_function` rows, every 2 min unless noted,
all CTA-denied (`services/ctaService.js`), each safe to run by hand — the
four sweeps hold a tick lock (a held one returns `skipped:'locked'`); verify
takes none (idempotent, deduped alerts): `comms_archive_sweep` (RC call
recordings + the cliff guard), `comms_archive_media_sweep` (Quo recordings,
RC + Quo voicemails and MMS), `comms_archive_verify` (nightly 07:15 UTC,
delete detection over 1/7 of the objects), `comms_transcribe_sweep`,
`comms_summarize_sweep`. Kill switches, read uncached and fail-closed:
`comms_archive_enabled` (the cliff guard and verify still run while it is
off), `comms_transcribe_mode` / `comms_summarize_mode` (`off | sample | on`).

**Invariants.**
- **Providers only through the registry.** A sweep reaches a provider's fetch
  functions via `commsArchiveCommon.archiveAdapter(provider, fns)` →
  `phoneService.getAdapter`, which requires `capabilities.archiveFetch` and
  every function the sweep promises; never `require('./adapters/phone/<p>')`.
  A miss is the `comms_archive_adapter:<provider>` error from the first tick,
  never a quiet skip — RC hard-deletes recordings 90 days after the call
  (`hasCliff`: RC `call_recording` only; the guard pages from day 75).
- **The tick lock.** `commsArchiveCommon.acquireLock` holds `GET_LOCK` on a
  dedicated connection, named per database. Nothing is awaited between
  `acquireLock` and the `try` whose `finally` releases it — a throw there
  leaked the lock and stalled every later tick (2026-10-14).
- **Who reads.** `commsArchiveAdmin.canReadMedia`: staff JWT only; the media
  row's phone line through `mailboxService.getAccess` (re-derived from the
  event's own line — a mismatch refuses everyone); a line-less row → SU or a
  read-bypass role; `restricted` → archive admins only. **Archive admin** =
  `isArchiveAdmin`: SU, or listed in `app_settings comms_archive_admins` (SU
  console, interim — plans.md swaps it for a capability), and still
  authorized. Restrict / unrestrict / purge, the do-not-transcribe list and
  the archive-admin flag use it; redo and health are `superuserOnlyFor`.
  Every content view, search hit and served summary is audited
  (`admin_audit_log`, tool `comms_archive`, ids only).
- **Purge** runs under the row's sweep lock, `PURGE_PARTS` in order —
  `transcripts` FIRST, as the fence every sweep write is conditional on —
  then the tombstone; a failed step is a 502 with no tombstone. It clears
  the bucket objects, the transcript and summary text, and the content of
  every `ai_calls` row of `consumer_ref` `comms_transcript:<id>`; cost and
  ids stay. What it cannot reach (Cloud SQL automated backups + PITR, ~7 days; the vendors'
  TTLs; the providers' originals): design §8.
- **A skipped summary is never served.** `commsArchiveView.hideSkippedSummaries`
  (and search's page re-check) hides `summary_text` whose `comms_summaries`
  row is `skipped` — a summary-mode redo and the sweep's skip both leave the
  old text on the row. Only `skipped` hides; a pending / calling redo keeps
  showing the previous summary.
- **Money.** One monthly cap, `comms_ai_monthly_cap_cents`, summed in ONE
  place: `commsTranscribeSweep.monthToDateCents` (the STT ledger + this
  month's `comms_transcript:%` `ai_calls` + `calling` estimates written ahead
  of each call). Every path charges; a call lost in flight is charged its
  worst-case estimate.

**Landmines.**
- `comms_transcripts` carries a FULLTEXT index (`full_text`, `summary_text`),
  so an ADD COLUMN can be neither INSTANT nor INPLACE — only a table-locking
  COPY. New per-transcript state goes in a side table: why `comms_redo`
  exists (and `comms_summary_guides`, which must survive the redo deleting
  `comms_summaries` rows).
- `ai_calls` holds NO content for this consumer: the summarize sweep calls
  `aiService` with `logContent:false` (tokens, cost, status only). Do not
  look there for summaries, and keep it that way.
- Sensitive tier (`lib/sqlGuard` SENSITIVE_TABLES, §22): `comms_transcripts`,
  `comms_no_transcribe`, `comms_summary_guides` and `ai_calls` need
  `sql.ro.sensitive`; `comms_media`, `comms_stt_jobs`, `comms_summaries` and
  the eval tables are ordinary.
- `job_results` is load-bearing: the media sweep reads its own last 240
  `comms_archive_media_sweep` rows (~8 h) to know when it last completed the
  RC voicemail listing (`rc_vm_listing`). Any pruning of `job_results` keeps
  at least 8 h of that job's rows, or the stale-listing alarm misfires.
- A `failed` row is never retried or rediscovered (discovery tests existence,
  whatever the state). Re-arming is a hand UPDATE scoped to the cause — the
  Quo 403 recipe in manual 08/10 is the worked example; never re-arm a
  `purged` row (it would fetch the content back).

**Pointers.** Services: `commsArchive{Common,Service,Sweep,MediaSweep,Verify,Admin,View,Search,Redo,Resummarize}.js`,
`commsTranscribe{Sweep,Vendor,Audio,Service}.js`, `commsSummarizeSweep.js`,
`commsSummaryGround.js`, `commsNoTranscribe.js`, `commsEvalService.js`;
`lib/aiPrompts/commsSummary.js`; `lib/internal_functions/comms{Archive,Transcribe,Summarize}.js`.
Routes: `routes/api.commsArchive.js`, `api.commsEval.js`; the archive rides
`api.phoneComms.js` / `api.entityComms.js` via `commsArchiveView.decorate`
(§20). Health: `GET /api/comms-archive/health` (System Alerts → Comms archive).
Deferred work: `ref/plans.md`, the comms phone-tab list.

## ═══════════════════════════════════════════════════════════════
## 35. SHARED VALUES — STAFF-WRITTEN NAMESPACES (settings-access arc, Oct 2026)
## ═══════════════════════════════════════════════════════════════

**What.** Runtime data several staff write — an office high score, a "who is
on call" note, a counter a tool keeps. NOT configuration (that is
app_settings, §32: one editor per key, history, cache) and NOT AI-session
state (rw_scratch, §22). Tables `shared_namespaces` (ns, write_mode,
max_value_bytes, max_keys, created_by) and `shared_values` (ns, k, v, rev,
updated_by, updated_act; FK ns ON DELETE CASCADE); migration
`scripts/sharedValuesMigrate.js` (+ `ref/migrations/2026-10-28_shared_values.sql`).
Rules in `services/sharedValuesService.js` (its header); HTTP in
`routes/api.shared.js`: GET/POST `/api/shared`, GET/PATCH/DELETE
`/api/shared/:ns`, GET/PUT/DELETE `/api/shared/:ns/:k`, GET
`/api/shared/:ns/_history` (`_history`, not `history`: a key may be named
history, none starts with `_`). History table `shared_values_history`
(`scripts/sharedValuesHistoryMigrate.js` + its dated SQL). Admin page
`public/sharedValues.html` (Admin → Shared values; the tile's `firm.settings`
gate is visibility only); operator chapter manual 08/12.

**Invariants.**
- Staff JWT only (`requireAuth({audience:'staff'})`, no API keys). Read-only
  View-as writes are refused by the middleware; a live View-as writes as its
  target with the human stamped in `updated_act`.
- Any staff member creates a namespace (Fred, 2026-10-28); its creator and
  `firm.settings` holders manage it. `write_mode` staff (default) | creator |
  own_key (k = the caller's users.user); any other stored value (relaxed
  sql_mode turns a bad enum into '') refuses every write.
- Every value write is compare-and-set on `rev`: PUT `{v, rev}` with rev null
  = create-only, rev n = update only from n; a miss is 409 with `current`.
  `rev` is required — there is no blind overwrite. Creates lock the namespace
  row so `max_keys` holds under concurrency (real-engine twin
  `tests/sharedValues.mysql.test.js`). Every 409 / 404 decision after a
  failed write re-reads FOR SHARE: under REPEATABLE READ a plain read returns
  the transaction's snapshot, so a loser was told a stale rev (and a lost
  delete race read 409, not 404) — review of b902a84.
- A namespace page (`GET /api/shared/:ns`) holds at most 8 MB of values:
  limit ≤ floor(8 MB / max_value_bytes); `trimmed` says it was cut. Storage
  caps per creator / per namespace are deferred (`ref/plans.md`).
- Sizes are refused in UTF-8 bytes BEFORE SQL (relaxed sql_mode truncates
  silently): `max_value_bytes` ≤ 1 MB, `max_keys` ≤ 10,000.
- ns / k match `^[a-z0-9][a-z0-9_-]{0,63}$`; the columns are utf8mb4_bin, which
  is still PAD SPACE — the pattern (no spaces) is what keeps names distinct.
- Values are UNTRUSTED staff-written text: render with textContent, never
  innerHTML (a tool runs on the app origin as whoever opens it).
- Out of automation's reach: not in update_db / insert_db WRITE_POLICY nor
  query_db (lib/internal_functions/db.js, DELIBERATELY EXCLUDED). Readable by
  session keys through `/api/readonly/sql` (not a secret table) — as data.
- HISTORY: every SUCCESSFUL write — namespace create / rules change / delete,
  value create / update / delete — inserts ONE `shared_values_history` row
  in the write's own transaction (`recordHistory`): op, old_v / new_v (for a
  namespace, its rules as JSON; ns_delete adds key_count — one row, not one
  per value), old_rev / new_rev, changed_by (+ changed_act for View-as). A
  failed write writes none; a history insert that fails rolls the write back.
  An update / delete locks the row FOR UPDATE first, so "before" is the value
  it replaced. No FK: `_history` stays readable after the namespace is
  deleted (namespace null). Reads are newest first, `?k` / `?before=<id>`
  paged, held to 8 MB of old_v + new_v per page (two passes: ids + byte
  lengths, then only the rows that fit; never empty). A deleted namespace's
  history: 404 only when the name never had any; a `?k` it lacks is an empty
  page. History is keyed by NAME: a namespace re-created under a deleted one's
  name shares its history (each ns_create row marks a beginning). The page's
  "History by name" box reaches a deleted namespace (it is not listed). Indexes
  (ns, k, id) and (ns, id). No retention yet (`ref/plans.md`).

## ═══════════════════════════════════════════════════════════════
## 36. CUSTOM FIELDS (custom-fields arc, Sept–Oct 2026)
## ═══════════════════════════════════════════════════════════════

**Custom fields (arc S0–S6 + CFG-1, 09-24 → 10-13):** admin-defined
fields on cases and contacts. `field_defs` is the registry; values live in
one JSON column per entity (`cases.custom`, `contacts.custom`); a reconciler
keeps one typed **VIRTUAL generated column named exactly the `field_key`**
(always `cf_*`) per active def. Design: `ref/CUSTOM_FIELDS_DESIGN.md`
(living; §7 says what shipped). Operators: `manual/05-Subsystems/13-custom-fields.md`.
What a session touching unrelated code needs to know:
- **`SELECT *` on `cases`/`contacts` now carries `cf_` columns** you did not
  write and cannot write — they are generated. Never UPDATE one (ER 3105);
  `mergeCases` skips them via `GENERATION_EXPRESSION <> ''`.
- **The raw `custom` bag never travels whole**: it is on the domainEvents
  scrub list, `resolverService.BLOCKED_COLUMNS`, the report `DENIED_COLUMNS`,
  `query_db`, and stripped from the petition egress. Only NAMED `cf_`
  columns ride those surfaces. Do not "fix" that by adding the bag back.
- **Never read or compare `custom->>'$.k'` in SQL** — the virtual column is
  the only comparison surface (a matching functional index can silently flip
  raw `->>` results; measured). `tests/customFields.s2.test.js` greps
  `lib/ services/ routes/` for it, comments included.
- **The only writers** are `caseService.updateCase` / `contactService.updateContact`;
  `fieldDefService.splitCustomFields` + `customAssignment` compose one
  `JSON_SET`/`JSON_REMOVE` into the same UPDATE as the core columns. Both
  take an opt-in `{ customFillOnly: true }` (leads L2c — the public booking
  page is its one caller): the payload is `cf_` values only (400 otherwise),
  the row is read `FOR UPDATE`, the keys it holds are returned as `kept` and
  left alone, the rest are written with `JSON_INSERT` (`customAssignment`'s
  `insertOnly`) and returned as `filled`; the log row, the event and
  `contact_updated` follow only what was filled. Off by default — every
  other caller is unchanged. A caller that must never overwrite a value
  uses this mode rather than reading first and writing after. At
  creation the only thing written is a def's `default_value` (S6), stamped
  once by the create chokepoints below; a `cf_` key in a create payload is a
  400 — values go through PATCH.
- **One INSERT per table:** `caseService.createCase` is the ONLY
  `INSERT INTO cases` and `contactService.createContact` the only
  `INSERT INTO contacts` — both pinned by a filesystem-grep test, so a new
  create path calls them rather than writing its own INSERT.
- **`validation.required` is enforced ONLY by the renderer**
  (`public/js/yc-custom-fields.js`), never the chokepoint — a partial PATCH
  that omits a required key must succeed.
- **Reports:** `lib/reportSchema/manifest.js` stays hand-maintained; the
  custom fields are appended per request by
  `lib/reportSchema/customFieldsAppendix.js` through the new
  `aiService.call({ systemAppend })` option.
- **Log:** a cf_ change on a CONTACT writes an app-side row from inside
  `updateContact`'s transaction, shaped like `after_contact_update`'s.
  Cases write none — `updateCase` logs no core-column edit either, and there
  is no `after_case_update` trigger (`ref/plans.md`).
- **The Clio ids are custom fields:** `cf_clio_matter` (case) and
  `cf_clio_id` (contact), migrated 09-25 (S5-A). The old columns
  `cases.clio_matter`, `cases.case_clio_id` and `contacts.contact_clio_id`
  were DROPPED 10-13 (S5-B) — read and write the Clio ids only by the `cf_`
  keys.

## ═══════════════════════════════════════════════════════════════
## 37. CTA LINKS — SU-MINTED ACTION LINKS (CTA arc, Oct 2026)
## ═══════════════════════════════════════════════════════════════

**CTA links (arc S0–S4, live 10-07):** SU-minted bearer
links (`4lsg.com/c/<token>`) whose option buttons run frozen plans of
registry internal functions as user 0. Design (canonical, review-folded):
`ref/CTA_DESIGN.md`; operators: `manual/08-Admin-Tools/07-cta-links.md`;
code: `services/ctaService.js` (substrate), `routes/ctaActions.js` (/c/),
`routes/api.cta.js` (SU mgmt + send), `lib/ctaLinks.js` ([[tokens]]/email),
`lib/internal_functions/cta.js` (`cta_expiry_sweep`, `create_cta`),
`public/ctaManager.html` (Admin → CTA Links pane; mirrors `deriveState` /
`isStaleRunning` / `CTA_FN_DENYLIST` client-side as hints only).
What a session touching unrelated code needs to know:
- **A new internal function with `__meta` is CTA-eligible by default**
  (unless `controlFlow`, `__`-prefixed, or in `CTA_FN_DENYLIST`). The
  explicit eligible-set test in `tests/ctaService.test.js` fails on every
  registry addition, so eligibility is a reviewed decision, not a
  surprise. Low stakes — mints are SU-gated and audited, plans are frozen
  at mint, and a runtime guard fails any step returning
  `delayed_until`/`next_step` — but decide, don't rubber-stamp.
- **Standing rule (review R3): `cta_links`/`cta_executions` never enter
  `QUERY_DB_ALLOWED_TABLES` or `WRITE_POLICY`** — tokens and password
  hashes live there in the clear (v1 posture; hashing filed to the
  access-control arc). Both are in the `lib/sqlGuard` SENSITIVE tier
  (2026-12-11; §22).
- **Clicker inputs are live (10-08, §12):** options may declare typed,
  length-capped inputs bound via `[[input:name]]` into params a function
  opens with `__meta.ctaInputParams` (snapshot:
  `tests/ctaInputs.test.js` — opening a param is the same reviewed
  decision as function eligibility) — as the param's whole value, or
  (S3i, 10-11) inline inside a `kind:'content'` param's text, never a
  recipient, and **only on SU mints** — `create_cta` text has been
  through `{{...}}` and may be a lead's words, so a marker in it stays a
  mint error. `ctaService.applyBindings` is the ONE substitution (mint
  samples and click alike): per-occurrence, one pass, function
  replacement — keep it that way. Non-html inputs bound into
  `html:true` params are escaped at substitution. Enums may carry
  page-only `display:'radio'` + `choice_labels`; the value is always the
  choice. **Landmine:** input
  `pattern`s run on V8's linear-time regex engine — the Dockerfile `CMD`'s
  `--enable-experimental-regexp-engine` is load-bearing; if the boot log
  says UNAVAILABLE, pattern-bearing mints refuse.
- /c/ lives in ALL THREE pageLanding sets (allowed, migrated,
  credentialed), `C_POST_RE` tested before `C_VALUE_RE`; raw `plan_result`
  is SU-only (`/api/cta/:id/executions`); timeouts run via the recurring
  `cta_expiry_sweep` job (claim-first, no per-CTA jobs — PATCH never
  touches scheduled_jobs); CTA passwords are mint-scoped bcrypt secrets,
  never user passwords; workflow mints (`create_cta`) are exempt from the
  active-SU click check via `mint_source='workflow'` and refuse password
  protection and `dry_run`.

## ═══════════════════════════════════════════════════════════════
## 38. RECIPIENT CONSENT & UNSUBSCRIBE (YisraMail P1–P4, Oct–Nov 2026)
## ═══════════════════════════════════════════════════════════════

Consent is the gate every promotional send asks (§17 marketing, C7); the
campaign side is §17. Design: `ref/YISRAMAIL_DESIGN.md` §4 ("As built" per slice).

**Consent core (P1, 10-29 — ref/YISRAMAIL_DESIGN.md §4.1–§4.4 "As built"):** consent belongs to a DESTINATION (10-digit number
/ lowercased address), per channel and SCOPE, in `comm_consent_state` (THE
truth) with an append-only ledger `comm_consent_events` (the proof) and
`comm_topics`. ONE reader and ONE writer: `services/optoutService.js`
(`findOptedOut` / `assertNotOptedOut` / `optoutGate` / `*OptedOutSql` /
`consentVersions`; `recordConsent(conn, …)` on the CALLER's connection —
event (UNIQUE source+provider_event_id → no-op), guarded upsert (newest
`(occurred_at, id)` wins), sync of the active row's cache flag). The row
flags are a CACHE for one release, dual-read (state OR flag) and dual-written:
`contact_phones.sms_optout` = SMS scope `all`, `contact_emails.email_optout`
= email scope `marketing`. WHAT A SEND CHECKS: operational (the default)
SMS → `all`; operational EMAIL → nothing (D18: an email opt-out is
marketing-only — send_email, forwards, request_decision, the mail hub, CTA
and `/internal/email` sends and the appt/booking confirmations all send);
`klass:'marketing'` → `marketing`/`all` + topic (a campaign asks by its
class since C1: `campaignService.consentOptsFor` — operational email asks
nothing). For SMS the 2026-10-27 rule stands (D19): AUTOMATION
REFUSES (`OptOutRefusal`, code `RECIPIENT_OPTED_OUT` → workflow step
`skipped`, sequence `skipped`/`recipient_opted_out`, never `failed`; appt /
booking / manage confirmations skip the channel, logged); STAFF ARE WARNED
(`POST /api/phone-lines/:id/sms`, JWT callers of `/internal/{sms,mms}`, the
SU CTA send → 409 `opted_out` until `acknowledge_optout:true`, gate before
the limiter and the idempotency claim; `public/js/optoutAck.js`); API-key
callers get 422. LOCK ORDER everywhere: the destination's contact row,
then its state row — a row writer holds its row by primary key and passes
it to recordConsent (`rowId`: no further row lock, cache sync by id); a
direct caller's recordConsent locks the active row through `*_active_uniq`
first. Never re-lock a held row through that index (a deadlock against a
waiting direct caller). Flag-deciding state reads are `FOR SHARE`, the
post-upsert read `FOR UPDATE`; the consent-bearing contact saves re-run
their pure-DB span once on `ER_LOCK_DEADLOCK` (`retryOnDeadlock` — the
state-gap cycle, design §4.4), as the direct writers' `consentTx` already do (P2 / P3 / P4). The app's row
writers (contactPhone/EmailService create/update, contactService aggregate
+ scalar + createContact) go through optoutService on their own
transaction: a new row is written, then `bornRow` sets its flag from the
state (never an opt-in; a correction carries the old number's consent as
`row_replace`, a transfer donor's flag only where the destination has no
state); an active row's flag goes through `decideRowFlag`'s three-way
compare — the contact form sends each loaded row's `*_optout_base`; a
resent unchanged value records nothing, a change against moved consent is
409 `consent_changed` — then `applyRowDecision` (one `staff` event).
Opt-in needs a signed-in user: an API key gets 422 `opt_in_needs_staff`
(opt-out is fine, evidence `via:'api_key'`). `update_db` / `insert_db`
cannot write the flags (WRITE_POLICY block) and realign every row they
touch from the state (`syncRowCaches`, no event);
`scripts/reviveScalarReplacedValues.js` revives rows outside that rule (its
header). Override audits record `acknowledged_optout` (contact ids) AND
`acknowledged_optout_destinations`. A hit for a destination no row holds
has null `contact_id` / `row_id`. Exempt by design: the portal login PIN and
the Quo opt-out confirmation (P2, below). Migration:
`scripts/yisramailP1MigrateConsent.js`. Manual: 01-YisraCase-overview/02-contacts.md,
03-YisraFlow/08-error-policies.md.
**Email unsubscribe (P3, 10-30 — design §4.5 "As built"):** one
`comm_unsub_tokens` row per marketing send (minted by C2's marketing send
through `services/unsubService.mintOrReuseUnsubToken(conn, …)`), a bearer for ONE address's MARKETING consent only (D18: no control
stops case mail; recordConsent refuses an email `all`). Three public routes,
`routes/unsubActions.js`, landing origin (or a brand's own address — §42 BR14b), sessionless: `GET /u/:token` (the
page — never mutates), `POST /u/:token` (RFC 8058 one-click: any content
type, body ignored, 200 EMPTY, never a redirect, NO per-IP limiter — a 429
would drop a mail provider's unsubscribe), `POST /u/:token/prefs` (the form;
10/min/IP; the GET 30/min/IP). Sources `one_click` (the token's topic, D4),
`unsub_page` (topic / "stop all" = `marketing`), `pref_page` (checkboxes —
ticking a topic after "stop all" opts `marketing` back in). Idempotent on
STATE (a scope is written only when its state changes); tokens never
expire; `used_at` = first POST. No oracle: unknown token → neutral page /
200 empty; bogus topic → 422 for any token. Locks: token `FOR UPDATE`, then
a PLAIN state read, then recordConsent's own order. Every response:
no-store, noindex, `Referrer-Policy: no-referrer`. The free-text note → one
post-commit task for firm setting `consent_task_user_id` (unset → daily IT
warning; the note stays in `evidence.note`). The marketing footer is a
BLOCK (`lib/complianceFooter.js`, throws on a hole), not a placeholder;
its scalars are resolver pseudo-tables (§8). Migration:
`scripts/yisramailP3Migrate.js`. Manual: 06-Client-Facing/07-email-unsubscribe.md.
**Inbound SMS opt-out (P2, 10-30 — design §4.6 "As built"):**
`services/phoneConsentService.js` decides, `recordConsent` writes — inbound
keywords (ingest step 2b, incoming SMS only; `sms_keyword`, key
`'<provider>:<message id>'`, occurred_at = the provider's `ts`; START & co.
only while opted out; the raw body rides in `evidence`, hence the sensitive
tier), RingCentral 413 verdicts (`phoneDeliveryService`, every sighting,
ledger lookup first) and the read-only RC reconcile (`provider_optout`;
never a push — D15; dark: `sms_rc_consent_sync_enabled` unset, the consent
API is 403 CMN-408 for the connected user). Each is one pure-DB transaction
in the direct-caller lock order (the active row through
`phone_active_uniq`, passed on as `rowId`) with one `ER_LOCK_DEADLOCK`
retry. Post-commit, never thrown: a stranded-client task (a TRANSITION into
opted out on a contact with an open Primary/Secondary case; for a text that
is only CANCEL, `cancelTask` instead — "call: appointment or texts?", open
case or not, `task_dedupe_key 'consent_cancel:<number>'`) and a review
task for plain-language revocations (one open per number,
`task_dedupe_key 'consent_review:<number>'`), both to
`consent_task_user_id` through P3's `unsubService.resolveAssignee` (an
ACTIVE user, else the same daily `consent_task_unassigned` warning, no
task). No confirmation text from YC: RC and Quo confirm every word YC
honors themselves (Quo REVOKE + OPT OUT proven live 2026-10-30), and the
`consent_sms_confirm` job P2 shipped for the words Quo's docs omit was
removed the same day. The nightly
`sms_consent_sync` (CTA-denied) runs the reconcile and the inbound liveness
alert (`sms_inbound_liveness_hours`); `scripts/yisramailP2CheckInbound.js`
checks wf 17/18's `phone_log` wiring. Manual:
01-YisraCase-overview/17-text-opt-outs.md.
**Staff consent UI (P4, 11-01 — design §4.7 "As built"):** staff read
consent only through optoutService (`consentSummary`, `consentHistory` —
evidence through the `redactEvidence` allow-list); `routes/api.consent.js`
holds the history / export / preview routes and the SU suppression import,
which writes only via `recordConsent`, one transaction per destination.
Manual: 01-YisraCase-overview/02-contacts.md.
**Booking-page consent (leads L2b, 12-28):** `services/bookingConsentService.js`
is a direct caller of `recordConsent` — the first writer of source `web_form`:
SMS scope `all`, `opt_in`, key `booking:appt:<appt id>`, occurred_at = the time
the wording was shown, evidence `{via:'booking_page', appt_id, view_id,
view_slug, mode, wording, ticked?, host, ip, user_agent}`. It holds the lock
order (the number's ACTIVE row through `phone_active_uniq`, passed on as
`rowId`; then a PLAIN `scopeState` read) in its own post-commit `consentTx`,
and writes NOTHING when the state or the row flag says opted out, when the
row is not the booking contact's, or when the visitor was matched by email.
An unauthenticated opt-in is allowed here and nowhere else, because it can
only add evidence to a number that is not opted out: it never changes what
may be sent. `redactEvidence` does not pass `wording`; the appointment's
`appt_intake.consent` is where staff read it. Residual: the state orders by
`occurred_at`, so a STOP with an earlier provider time that is processed
after the booking loses to it (`ref/plans.md`, leads L2).

## ═══════════════════════════════════════════════════════════════
## 39. FOLLOW-UPS — WHO IS WAITING ON THE FIRM (follow-ups arc, Dec 2026)
## ═══════════════════════════════════════════════════════════════

Design and as-built record: `ref/FOLLOWUPS_DESIGN.md` (§5 the engine, §13 per
slice). F1 (12-09) is the sweep and F2 (12-09) triage, both shipped dark; F3
(12-10) the daily digest, shipped dark, with F3b's buttons (12-10); F4 (12-10)
is the page; the acknowledgement (F5) is not built.

**Sweep (F1):** `followup_sweep` (recurring job `idempotency_key
followup_sweep`, every 10 min; CTA-denied; switch `followup_sweep_enabled`,
on unless `'0'`, seeded `'0'`) → `services/followupSweepService.js`, whose
header is the contract. Keyset reads of `mail_messages` and `phone_event_log`
by id and `comms_transcripts` by `(updated_at, id)` (index `idx_ct_updated`)
from `followup_cursors`; never `entityCommsService` and never `log`. ONE open
item per party (`followup_items.open_uniq`, UNIQUE; writers lock it `FOR
UPDATE`, a racing insert re-runs on `ER_DUP_ENTRY` / deadlock). Invariants:
(1) a batch stops at the first row younger than `COMMIT_LAG_S` (60 s) by OUR
clock, because a lower id can commit after a higher one was read and a send's
log row can land after its echo; (2) each applied event writes item + event
+ cursor in ONE transaction (exactly once; counters added after commit; the
cursor write is forward-only and must hit its row, so a second tick beside one
whose lock connection died stops with `FOLLOWUP_CURSOR_MOVED`);
(3) the three sources are merged in event time, so a cross-channel reply
closes the item; (4) an outbound closes an item `replied` only when a person
sent it: no matching log row with `sent_by` NULL or < 1 (`rc_messages_log`
success row for the text's provider id; `email_log` `outbound-%` row for the
mail's provider id, Message-ID or bracketed Message-ID — the smtp adapter logs
it bracketed) and not from `email_automations`, so a staff send through
YisraCase (`sent_by >= 1`) closes and no automated send (0) or pre-F1b row
(NULL) answers a person — never `IS NOT NULL`; (5) transcripts only add the `voicemail` channel,
never open or close; (6) a text's time is the earlier of `raw_extra.ts` and
`processed_at` (a recovered text is stored late; a `ts` > 7 days early is
ignored), and mail stored > 3 days
after its Date (`MAIL_BACKLOG_HORIZON_S`: a new folder or a re-key) or dated
> 1 day after storage is dropped, never fresh. Drops are counted in the tick result, which
`job_results.output_data` keeps. Settings: Config → Firm → Follow-ups (the
`followup_*` keys; one bad value stops the tick with a daily `error` alert).
`followup_items` / `followup_events` are `lib/sqlGuard` SENSITIVE
(`followup_cursors` is not). Migration and the dark backfill:
`scripts/followupsF1Migrate.js`, in order: `--apply` (before the backend:
tables, index, cursors, settings) → deploy → `--backfill-days 14` (refuses
once items exist) → `--job` (the scheduled row, refused unless the live
build's commit registers `followup_sweep` and the switch reads `'0'`; a tick
against a backend without it fails and alerts every 10 min) → the switch on.
With the switch off the sweep writes no item, event or cursor; the runner
still records a `job_results` row every 10 min. `--job` checks a row that is
already there (its fields and the live backend) before a GO. Real-engine twin: `tests/followupSweep.mysql.test.js`.

**Triage (F2):** `services/followupTriageService.js` (header = contract),
prompt `lib/aiPrompts/followupTriage.js`; stage two of the sweep tick, under
the same lock (one writer), never in the backfill, switch
`followup_triage_enabled` (on unless `'0'`, seeded `'0'`). Invariants:
(1) `triage_hash` covers only facts that change when something HAPPENS —
inbound refs, every settled transcript id + state of each call, F1's own
`last_outbound_at` (an automated send never moves it), case id + stage,
Scheduled event ids + dates in a window ANCHORED on the last inbound (never
today), open task ids; T5 adds two facts only where they apply, so every
item without them hashes as before — the prompt version on a `phone:` party
with no contact (a person's act is NOT a fact and re-sends nothing), and the
unread recordings while any are (every entry with its strength on an unknown
number; elsewhere only those strong without the clock — an archived recording —
so a weak placeholder never re-sends a client); a call with two or more
settled transcripts hashes differently from before T5 on every item, clients
included — never the clock, or every item is re-sent daily (one exception: a
no-answer call's pending voicemail is strong for 24 h, so that fact flips once);
the rendered input (today, in N days) is built after hashing. (2) The model
proposes, `decide()` closes: restored party → open; no readable text + a
withheld call → open, `kept: withheld`, in Waiting (T5); no readable text + a
recording not read yet (pending / archived without a settled transcript, or
the number's pending / unsettled voicemail within 2 h of a call) → open,
`kept: unread`; no readable text + a media row not `none` that nobody could
read (failed, gone, purged, skipped, empty) → open, `kept: unheard`; a person's
event (`user:%`, `cta`) not older than `last_inbound_at`, ANY category → open,
`kept: person_acted`, never closed or folded until a new inbound; bare call
(no readable text, every media row `none` or none) → open, folded only when
the model saw everything (`unseenWhy`: no inbound past the five shown, no
unshown voicemail mark, no voicemail of the number nearby) — else `kept:
not_shown`, in Waiting; a person's event newer than the one read before the
model call makes the verdict write a race; a STRONG unread
recording (archived unsettled, a no-answer call's voicemail in its first 24 h,
an RC voicemail) + a verdict that would close → open, `kept: unread` (T5); `closeUnseenWhy` set (an item
with a call or voicemail ref only: more than five inbound, an unshown voicemail mark, the number's
voicemail nearby when settled / archived / gone / failed — never a pending placeholder or purged) + a
verdict that would close → open, `kept: not_shown` (T5c: the model never closes what it was not shown); dropped category → `dismissed`;
`needs_reply` false + code's `nothingSaidWhy` null → open, `kept: no_message`, any
`no_message` (T5c: a silent caller is never closed on the model's word; a
non-unknown category stays in Waiting); `needs_reply` false → `no_reply_needed`; the model's `no_message` + category
`unknown` + code's `nothingSaidWhy` null → still open, `kept: no_message`
(T5: folds, never closes; every transcript of every call is read, all
speakers, with only the matched SPAN of a recording / call-screen /
firm-greeting phrase cut and transcriber noise tags dropped, and what is
left is an allowlist — NO content word, no digit in any script, no non-Latin
letter, no named party; any doubt — a recording untranscribed, skipped (short
included) or heard short by > 15 s, the number's voicemail nearby, a withheld
or unsettled transcript, a person's event or answer — refuses it). No free text
closes anything; a failure never closes. (3) The item is JSON with `<`/`>` escaped inside
aiService's untrusted block; the party never as a number (digits can still
ride in bodies, SMS-gateway addresses, titles, docket numbers — design §13);
no SSN, DOB or restricted content; outbound shown only when it reached this
party (F1's recipient rule), labelled `by` staff / automation / unknown by
F1's attribution and `after_newest_inbound`, every row with its firm-local
time; an item with a row younger than F1's commit lag waits a tick (filtered
before the batch); the sweep runs triage only on a caught-up tick
(`sweep_behind` otherwise); `logContent:false`. (4) The write is guarded on the
`last_inbound_at` read (`raced` otherwise); a verdict span that loses a lock
re-runs once, a second loss is `raced` and the batch goes on. (5) Daily cap counted from
`ai_calls` (`prompt_key followup_triage`), one warning a day at the cap;
a crash alert is graded (transient and first of the day → warning).
`case_id` by code (`bestCase`); the 3-day priority raise at READ time
(`effectivePriority`), never stored. (6) A person's reassignment sticks: the
verdict's UPDATE leaves `owner_user_id` alone when the item has a
`reassigned` event (decided in that one statement, never read-then-write).
Seed: `scripts/followupsF2Migrate.js
--apply` BEFORE the backend; checkpoint and re-triage:
`scripts/followupsF2Eval.js` (T5c: `--silent-closes` lists v5 no-reply closes code
says were silent, READ-ONLY; `--refold --ids … [--apply]` puts them back as fresh
folds — a row write, Fred runs `--apply`). Twin: `tests/followupTriage.mysql.test.js`.
Design §13 F2.

**Digest (F3):** `followup_digest` (recurring job `idempotency_key
followup_digest`, `*/5`; CTA-denied; switch `followup_digest_enabled`, on
unless `'0'`, seeded `'0'`) → `services/followupDigestService.js` (header =
contract). Each person's own switch, days and time are `users.followup_digest_on`
/ `_days` (SET; NULL = `followup_digest_default_days`) / `_time` (TIME, office
time; NULL = `followup_digest_default_time`), written by `POST
/api/auth/update-profile` only when the key is in the body, edited in My
Settings, times on the 5-minute grid 00:00–23:50 (a 5-minute tick never
reaches 23:58); default off for everyone; active staff only (`STAFF_WHERE`:
authorized, a role, not `automation`, not user 0). Recipient `users.email`, sender
`email_automations` (the sweep's own address: a delivered digest never opens or
closes an item), `sent_by` 0. Invariants: (1) due = their day and their slot
(office date + time, Luxon in `FIRM_TIMEZONE`; the skipped spring hour moves
forward, the repeated autumn hour resolves to its second occurrence) has come,
for the rest of that office day, and the office open AT THE SLOT AND AT NOW by
`calendarService.isSlotRestricted` — the firm's closed days (§9; a quiet day is
open), from sunset; days that cannot be known send nothing.
NEVER `calendarService.isWorkday`: it reads the server's zone (UTC on Cloud
Run). Nothing is sent while the office is closed, even late; a lost day is a
`closed` row (`office_closed`). Today's ledger is read before any calendar
lookup. (2) Once per person per office day: the ledger `followup_digests`,
UNIQUE `(user_id, digest_date)`, claimed by INSERT before anything is read or
sent; a failure known to come BEFORE any provider call (`PRE_SEND` /
`preSend`, pinned to the throwing source) is `failed` (an error CODE only,
never the message) and re-claimed by a conditional UPDATE up to 3 attempts;
any other send failure is `unsure`, never retried (the provider may have it);
every terminal failure alerts once per row (`followup_digest_failed:<id>`;
not transient or repeated in 7 days → error); a claim left by a dead
process is NEVER re-sent, and raises one alert per row (`alerted_at` by a
conditional UPDATE; warning first, error when the person repeats within 7
days); nothing to show = `empty`, no mail. `shown` = item ids per group, ids
only (ordinary tier). (3) Content only from F4's read model
(`followupListService.listFollowups`, `state: 'open'` — a running snooze stays
out), own items plus unowned; Due soon = `effective_priority` 'high' only
(triage's 3-day event bump owns "an event is near"; no second window);
`personal` excluded outright; F4's
`unknown_calls` group is the one collapsed line, never re-derived; every item
string escaped; links ids only: `<app_url>/?open=tabFollowups[~item-<id>]`
(`PAGE_PATH`, `ITEM_SUFFIX`; the item link sits in each item's action row, after
the buttons), a contact party's name and the matter → `lib/shellLinks`
`contactLink` / `caseLink` (`?files=` form only; an id off the shell's shape
gets no link, never the legacy search form); the text part carries the item
link only. Migration: `scripts/followupsF3Migrate.js`
`--apply` BEFORE the backend (users columns `ALGORITHM=INSTANT` under
`lock_wait_timeout` 5, the ledger, four settings) → deploy → `--job` (refused
unless the live build registers `followup_digest` and the switch reads `'0'`).
Dry render (sends and writes nothing): `scripts/followupsF3DryRender.js --user
<id>`. Twin: `tests/followupDigest.mysql.test.js`. Design §13 F3.

**Digest buttons (F3b):** Done / Snooze 2 days / Not needed under each listed
item = ONE `once` CTA per item minted by the tick after its claim
(`mintButtons`; `mint_source` `su` as the active SU, the `lib/alerting.js`
pattern; `protection` `none`; 4-day expiry; switch `followup_digest_buttons`,
on unless `'0'`, no seed). Plan step `followup_digest_action`
(`lib/internal_functions/followupDigest.js`), CTA-ELIGIBLE ON PURPOSE, every
param frozen (`item_id`, `action`, `for_user`, `digest_id`,
`expect_last_inbound_at`, `snooze_days`). Invariants: (1) it acts only through
`followupActionService.act(…, { cta: { digest_id } })` — actor `cta`, detail
`{for_user, digest_id, via:'digest'}`, `closed_by` = `for_user`; the routes
never pass `cta`, and a body's `actor` / `as` / `cta` / `detail` is ignored.
(2) Anything that runs internal functions can NAME it (engine, test-step,
scheduled jobs and the `executeJob` dispatchers, another SU mint,
`create_cta`); what holds them is the CLICK BINDING: it acts only while a
`running` `cta_executions` row (inserted with the claim, before the plan)
exists for the `cta_links` row whose id the ledger recorded for that item
(`followup_digests.shown.buttons`; an SU's same-name hand-mint has another
id) — named `buttonName(item, digest)`, su, once, spent, attributed to
`for_user`, that option, one step, the frozen params exactly the ones handed
in, younger than `BUTTON_CLICK_WINDOW_MIN`. An SU with the DB console is
outside the guard. Also: refused with
`_execution_id`; `expect_last_inbound_at` required; the item listed in the
`shown` of a `followup_digests` row of `for_user` in `claimed` / `sent` /
`unsure`, at most `BUTTON_DIGEST_MAX_AGE_DAYS` old (`shown` is written before
the send — a DB error there is pre-send, `failed` and retried — so a row
without it accepts nothing); `for_user` active staff with
`followups.manage`. The digest's audience is staff with `followups.view`. (3) Every expected no-op is `success: true`
with "Nothing changed: …" — a `success:false` fails the CTA execution and
pages IT. (4) The mail links the GET confirm page (never acts); the landing and
confirm pages show the item's email line (F3c: `context_html`, escaped by
`buttonContext` — the /c/ pages render it raw) and the result page the same
line above the sentence (`result_template` text; an item's `[[` broken up);
the prompt (digest date) names no item — a spent link's page and the JSON
descriptor carry none; links minted before F3c get theirs once from
`scripts/followupsF3dButtonContext.js` (live, unused, su, right name, still
NULL; the binding never reads `context_html`). The mail opens with an intro
under the greeting (F3d: what it is, the time, the buttons, one page link).
(5) A failed mint costs that line
its buttons, never the digest or the ledger; one `followup_digest_buttons`
alert per person per day. (6) The dry render mints nothing
(`ctaLinks.PLACEHOLDER_TOKEN`). Twin: `tests/followupDigestButtons.mysql.test.js`.
Comments: `scripts/followupsF3bComments.js --apply` (after F4b's). Design §13 F3b.
**Still open is short (F3c):** an item of Still open is listed in full only
when `days_open` ≤ `followup_digest_open_days` (blank = 3, 0 = all), its
category is client / lead / court_trustee / counsel (`ALWAYS_LISTED`), or it
is not triaged yet (NULL); the rest — staff, vendor, vendor_pitch,
automated_notice, spam, unknown — are one counted line to the page, no
buttons, ids in `shown.open_folded` — never a list `followup_digest_action`
accepts. Comment: `scripts/followupsF3cShownComment.js --apply` (after F3b's).
Design §13 F3c.
**Expiry (T5 part 2):** `services/followupExpiryService.js`, stage three of a
caught-up, unforced sweep tick under its lock, closes a folded unknown caller
(`phone:` party, no contact, category `unknown`, latest verdict a fresh fold
whose hash is still the facts hash now, no `triage_failed` after it, no person
or `cta` event ever, not restored, and — what the hash does not carry — no
nearby voicemail of the number read or not (`elsewhere`), nothing `unread`,
nothing inside F1's commit lag (`young`)) once FOLDED
`followup_unknown_expire_days` days (blank 7, `0` off, 1–90; a bad value stops
the stage with one warning a day) from the later of `last_inbound_at` and the
fold's start (which restarts at the last verdict that did not fold AND at the
last `FOLD_BREAKERS` event): one guarded UPDATE restating every
condition → `dismissed` / `close_reason` `expired` / `closed_by` NULL, plus a
system `expired` event, ≤ 25 a tick, a no-match is `raced`. It is a dropped
row everywhere (Dropped view, Restore, `--retriage` leaves it). The digest
counts what expiry closed in (last sent `as_of`, this digest's `as_of`] —
each close in exactly one sent digest — (`followupListService.expiredSince`:
theirs + unowned, still closed by it, no `restored` event after it) in
ONE line, no buttons, ids in `shown.expired` (never a list the action
accepts); a digest of that line alone still sends. Comments:
`scripts/followupsT5ExpiryComments.js --apply` (after F3c's). Design §13 T5 part 2.

**Page (F4):** `public/followups.html` (`#tabFollowups`; registry item
`followups`, gate `followups.view`) → `routes/api.followups.js` →
`services/followupListService.js` (the READ MODEL, shared with F3's digest:
`listFollowups` / `rowById`) and `services/followupActionService.js` (the six
actions + details). Invariants: (1) the effective state, the group and the
dropped set are decided ONLY in the read model — an expired snooze reads
`open` everywhere, at read time, never written back; `unknown_calls` = active
+ category `unknown` + `phone:` party + latest `triaged` event's `detail.kept`
in `GROUP_MARKERS` (`bare_call`, `no_message`), never channels or text, and only
while that fold is FRESH (`latestKept`): not older than `last_inbound_at`, and no
`inbound` / `reopened` / person (`user:%`, `cta`) event after it
(`FOLD_BREAKERS`) — else Waiting at once, no model call; part 2's expiry SQL
repeats the same test. (2) Every action is
one `withTransaction(retries:0)`. An active item is locked in the SWEEP'S
order — plain read of `open_uniq` on the pool BEFORE the span (inside, it
would start the span's snapshot before the lock), then `… WHERE open_uniq = ?
FOR UPDATE`, then id + state re-checked under the lock — the sweep's order while the key
is unchanged. A closed item is locked by id, and so is one re-keyed between
the read and the lock (rekey pass, merge winner, another click's restore):
active and PRIMARY-first, that one CAN deadlock `lockOpen` and relies on the
re-run. Any span that loses a lock
(`ER_LOCK_DEADLOCK` / `ER_LOCK_WAIT_TIMEOUT`; restore also `ER_DUP_ENTRY`)
re-runs once, then 409 `busy` — never a 500. Guarded on the item's
state (not open/snoozed → 200 `changed:false`), one `followup_events` row
with actor `user:<users.user>` (the View-as target), and a close always sets
`closed_by` — that is what keeps a person's close out of the dropped view and
out of `--retriage`; the next inbound opens a NEW item. (3) Done / Not needed
/ Snooze / Make task send `expect_last_inbound_at`; a newer inbound is 409
`changed`. (4) Make task creates through the span's connection with
`schedule_reminders:false`; nothing is scheduled in the span — the due
reminder (`scheduleDueReminder`) and the assignee's mail
(`taskService.notifyAssignment`) go after commit, each with its own catch.
(5) Restore's re-run is the SAME span (merge if an open item now exists,
re-open if none), never a success it did not make, and records `restored` on
the open item too (`{restored_from}`), so triage's lookup holds through its
key. (6) An API key reads, never acts (`no_user`); user ids are 1–127 (signed
TINYINT columns, `USER_ID_MAX`, a test reads the dump). (7) Details never
return a verdict's `want` / `suggested_action` in event detail. Capabilities `followups.view` /
`followups.manage` (staff, attorney, admin). Bus address `followup:<id>`
(response `changes`; a merge refetches `merged_into`). Deep link
`?open=tabFollowups~item-<id>`. Comments: `scripts/followupsF4EventComments.js
--apply` (a re-run of `followupsF2Migrate.js --apply` reverts the action
comment). Manual `manual/01-YisraCase-overview/19-follow-ups.md`; design §13 F4.

**Flag / Report a problem (F4b):** `services/followupFlagService.js` (header =
contract; `POST /api/followups/:id/flag`, `POST /api/followups/report`,
`followups.manage`). A flag = one task for the reviewer + one `flagged` event
(`{task_id, to}`; the note is in the task) and NOTHING written to the item, so
any item (closed and dropped included) can be flagged; the span locks no
`followup_items` row (`followup_events.item_id` has no FOREIGN KEY); lost
lock → re-run once → 409 `busy`; the assignment mail after commit. Report = a
task only. Reviewer: `followup_review_user`, else `followup_owner_default`,
else 400 `no_reviewer`. The task text: the note (≤ 700), who, the item id, the
deep link — never want or message text. The Flagged chip is decided in the
read model: `flagged = {task_id, reviewer}` while a flag's task is in
`taskService.OPEN_TASK_STATUSES`; never name a bus field object's key `to`
(yc-sync `normalize` reads it as a `{from, to}` diff). A flag is the item's
latest event, so `--retriage` leaves a flagged dropped item closed. Comments:
`scripts/followupsF4bEventComments.js --apply`. Design §13 F4b.

## ═══════════════════════════════════════════════════════════════
## 40. TENANT SPINE (tenancy P0, Dec 2026)
## ═══════════════════════════════════════════════════════════════

Plan and the ten invariants: `ref/plans.md` "YC 3.0 — Tenancy plan". T1
(12-19) shipped the three primitives dark; T2 (12-19) is the flip: every
database handle a request, a boot step or a process guard uses is asked for
BY TENANT, and `server.js` holds no pool. T3 (12-19): the two config caches
answer for a tenant (below), and no file but `lib/tenantDb.js` requires a pool
module. T6 (12-20): every app-minted token and MAC belongs to a tenant (below).
T5 (12-20): every MySQL named lock is per database (below).
T7 (12-20): every Cloud Task says whose it is, and a Scheduler tick runs once
per tenant (below).
T4a (12-20): the auth path's process-wide caches and throttles answer per
tenant (below). T4b (12-20): so do the data caches, the in-flight slots and
the id-keyed route limiters (below).
T8a (12-22): the registry can be read from a control-plane database
(`yc_master`), behind a switch that is off (below).
T8b (12-24): a registry tenant other than the implicit one gets its own three
pools, each its own MySQL account on its own schema (below); still behind
that switch.
T8c (12-24): the request entry — which tenant a request is entered as (below).
T8e (12-24): a tenant's database can be created — service code with a step
ledger, run by hand, never by the app (below).
R0 (12-29): the implicit tenant's id comes from env `IMPLICIT_TENANT_ID`, and
"the platform tenant" (id 1) is a notion of its own (below); unset in
production, where nothing changed.
For the implicit tenant (4LSG) each handle is the same object as before and
every read returns what it returned; every other tenant comes from the
registry (two tenants are live in production).

**`lib/tenant.js`** (its header is the contract). A tenant is a frozen
`{id, slug}` the registry made; `isTenant(x)` is identity (a WeakSet), never
shape — a look-alike built from a request is not a tenant. The implicit
tenant is made at load: id env `IMPLICIT_TENANT_ID` (1 when unset), slug env
`TENANT_SLUG` (default `4lsg`; not a slug → the load throws). `all()` and `byId(id)` answer LIVE tenants,
`active()` the active ones, `implicit()`. `ownerOfHost(host)` says whose a
NAME is by the last installed load — `{kind:'tenant', tenant}` (an active
`tenant_hosts` row of a non-implicit tenant whose own row is `active`),
`{kind:'held', tenantId}` (every other name the load read for a non-implicit
tenant id: provisioning, suspended, set aside, a host row that is not active
or has a fault of its own) or `{kind:'none'}` — every row of the implicit
tenant included: it is never resolved from the registry. `soleOrNull()` is the
implicit tenant while the process has made one tenant object. Both are for
`lib/frontDoor.js` alone; there is no `resolveHost`. The ambient is an
AsyncLocalStorage: `run(tenant, fn)` (refuses a non-registry object),
`current()` (or null), `must()` (or throws `NO_TENANT`); a run inside a run is
allowed, inner wins.

**Implicit and platform (R0)** — two notions that were one number.
- **The implicit (environment-wired) tenant** is `rules.IMPLICIT_ID`: env
  `IMPLICIT_TENANT_ID`, read ONCE at module load; unset or blank is 1, any
  other value is a positive whole number written plainly or the load throws
  (a bad deploy fails its boot, it never serves as tenant 1 by default).
  Every rule of this section that says "tenant 1" is keyed on it — the row
  whose fault refuses a whole load (`implicit_missing`, `implicit_not_active`,
  `implicit_db_name`, `implicit_slug`), whose hosts are never resolved, whose
  token may lack the claim, whose task may lack the header, whose pools are
  the environment's. Where this section and the code comments still write
  "tenant 1" for it, that is its id today, not a rule.
- **The platform tenant** is `rules.PLATFORM_ID` = 1, `tenant.platform()`:
  the implicit tenant while that holds id 1; otherwise the registry tenant 1
  (an ordinary row: stored credentials, own pools and hosts, a fault sets
  only it aside) or null when no row 1 is loaded. Only id 1 may hold the slug
  `platform` (`rules.PLATFORM_SLUG`; another row holding it is set aside,
  `platform_slug`; provisioning takes `--id 1` with that slug only, and only
  once the implicit tenant is not 1).
- **No duty reads `platform()` yet.** The console gate, the operator's alerts
  and notices, the tick fan-out, the machine-key rule, the platform-only
  settings and the front door's fallback all ask `tenant.implicit()`, by
  identity. Moving them is owed (`ref/plans.md`).
- **Never compare a tenant id with a literal 1** — ask `implicit()` /
  `platform()` or read the rule: `tests/tenantLiteralOne.sweep.test.js` fails
  on one in `lib/ routes/ services/ startup/ scripts/tenants.js
  scripts/ycMaster*.js`, and on a named constant that holds a tenant's id as
  a number (`const ENV_TENANT_ID = 1` in `lib/roGrants.js` survived the
  renumbering unseen: no comparison in it names a literal).
- **A changed id is a changed identity for everything minted before**: a
  token's `tn`, a task's name and header, a MAC's input. A process that holds
  the old id is refused every registry load once the row has moved
  (`slug_taken`), keeping its last good registry. The registry side is
  `scripts/ycMasterRenumber.js`; the order with the service's environment,
  what a raised `JWT_VERSION` costs every tenant and which token kinds it
  does not end:
  `ref/TENANCY_RUNBOOK.md` "Renumbering a tenant / the platform tenant".
  `scripts/tenants.js` refuses every verb but `list` in a shell whose
  `IMPLICIT_TENANT_ID` does not name the tenant the registry puts its
  `database` under (`provisionTenant.wiredTenantProblem`).

**The registry (T8a)** — `lib/tenantRegistry.js` (loader), `startup/dbMaster.js`
(its pool), `scripts/ycMasterCreate.js` (creates the schema; DDL recorded in
`ref/migrations/2026-12-22_yc_master_create.sql`; the table and column
COMMENTs are the schema's documentation).
- **Two sources, one switch.** Env `MASTER_DATABASE` (+ `MASTER_DB_USER` /
  `MASTER_DB_PASSWORD`, an account with SELECT on that schema only; same
  server as the main pool). UNSET, the registry is the one implicit tenant:
  no pool, no query, no timer, no log line, `listen()` on the same line as
  before. SET — production, with two tenants live — `server.js` calls
  `tenantRegistry.boot()`
  and listens only when a load is installed (3 attempts, then
  `process.exit(1)`; the boot log carries a code and a tenant id, never a
  row's text or an env value); the loader then refreshes every 60 s (unref'd
  timer, one load in flight). What the exit costs depends on why the process
  started: on a DEPLOY Cloud Run keeps the old revision; on a COLD START of
  the serving revision (scale from zero, a replaced instance) nothing older
  exists, so the instance does not come up until the registry loads — a
  refused load is then an outage. Hence the two guards below: the tables'
  CHECK constraints, and setting ONE tenant aside instead of refusing.
  Requiring the loader takes `tenant.claimRegistry()` at module load, switch
  set or not; its `_test` seam exists only under jest.
- **Objects vs records.** A tenant object is made once per id and never
  changes or goes away, so identity (`=== implicit()`, WeakMap keys, `t.id`
  cache keys) survives every reload. The mutable part is `tenant.record(t)`:
  a frozen snapshot `{dbName, status, credentialRef, docBucket,
  uploadsBucket, archiveBucket, hosts:[{hostname, role, kind}]}`, new per
  load, null once the row is gone
  or set aside. It never
  carries a credential. Its ONE production reader is `lib/tenantDb.js` (is
  the tenant live; which database is its own; which document bucket —
  sweep-pinned). Only the
  loader can write: `tenant.claimRegistry()` hands `{apply}` to one caller per
  process.
- **The document bucket.** `docBucket` is the NAME of the tenant's document
  bucket or null (it has none). It is `yc_master.tenants.doc_bucket`
  (varchar(63), unique, CHECK), written only by `scripts/tenants.js` as root
  (`provision --doc-bucket`, `set-doc-bucket`) — on the registry and not a
  setting, because a firm's superuser can write its own settings. The
  ENVIRONMENT-WIRED tenant's (`tenant.implicit()`; tenant 3 in production)
  is env `DOC_BUCKET` (unset or blank = null) and its row's column is not
  read. The shape is `services/gcsDocumentProvider.js` `BUCKET_SHAPE`,
  required when a record is built; the table's CHECK is that pattern ending
  on `\z`, since the engine's `$` also matches before a line end that closes
  the text. A value that cannot be kept never refuses a load and never sets
  a tenant aside: the tenant stays live with `docBucket` null and one error
  alert `tenant_registry_bad_doc_bucket` per tenant and rule
  (`bad_doc_bucket`, `duplicate_doc_bucket` — neither holder gets it,
  `doc_bucket_is_implicit` — a name the wired tenant's environment holds,
  `bad_doc_bucket_env`, `doc_bucket_shape_unread`). The loader asks
  information_schema whether the column exists before it reads it, so the
  code and `scripts/ycMasterDocBucket.js` reach production in either order;
  absent, every record carries null and one warning
  `tenant_registry_no_doc_bucket_column` names the script. The storage
  code asks `tenantDb.docBucketFor(db, what)` — the name or null, for the
  tenant strict `tenantFor()` answers (its refusals, `TENANT_MISMATCH` and
  `NO_TENANT`; never the one-tenant answer), read at each call; its one
  caller is `services/gcsDocumentProvider.js` (`tests/tenantCaches.sweep.test.js` lists its callers).
  `tenantFor()` itself returns the tenant OBJECT (`{id, slug}`), which has
  no such field.
- **The uploads and comms-archive buckets.** `uploadsBucket` and
  `archiveBucket` are held the same way: `yc_master.tenants.uploads_bucket`
  / `archive_bucket` (varchar(222), each unique, each a CHECK), written only
  by `scripts/tenants.js` (`set-uploads-bucket`, `set-archive-bucket`); the
  WIRED tenant's are env `GCS_BUCKET` / `COMMS_ARCHIVE_BUCKET`, read once at
  load, its row's columns not read. The shape is Google's own rule for a
  bucket name, `lib/tenant.js` `BUCKET_NAME_RE` (linear; the CHECK is that
  rule as the engine spells it, pinned in
  `tests/tenantStorageBuckets.rules.test.js`). **One name, one holder, one
  kind, across the three bucket columns and the wired tenant's three env
  names**: a name two cells carry — two rows, two columns of one row, or
  one row's document bucket and another's uploads bucket — is kept for
  NEITHER (`duplicate_<column>`); a row naming any env name, as typed or
  lower-cased, does not get it
  (`<column>_is_implicit`); an env name typed for two kinds is kept for
  neither (`duplicate_<column>_env`, the document bucket's included). The
  table can hold only part of that (a unique key per column, a CHECK per
  row), so the load and the set verbs hold the rest. A fault costs that
  bucket only: one error alert `tenant_registry_bad_bucket` per tenant,
  column and rule (group key `…:<column>:<id>`; the document bucket keeps
  its own kind). The two columns are asked for as one question, after
  `doc_bucket` is known to be there; absent, the records carry null and one
  warning `tenant_registry_no_bucket_column` names
  `scripts/ycMasterStorageBuckets.js`. Two limits, known and left: the
  CHECKs hold a name's shape, not its greatest length, so under the relaxed
  sql_mode a value past 222 characters written by hand is cut by the engine
  rather than refused (`scripts/tenants.js`, the one writer, judges the
  whole name first); and a process WITHOUT a registry raises no alert for
  an env name it cannot keep — `lib/tenant.js` says it once on
  `console.error` at load, and the alert is the registry loader's.
  `tenantDb.uploadsBucketFor(db, what)`
  and `archiveBucketFor(db, what)` have `docBucketFor`'s contract. Their
  callers are the four readers (`storageService`, `api.assets`,
  `api.videos`, `commsArchiveService`), listed in
  `tests/tenantCaches.sweep.test.js`; the settings `gcs_bucket` and
  `comms_archive_bucket` are retired and read by nothing.
- **Live.** `active` and `suspended` rows are live (`all()`, `byId()`);
  `active()` drops the suspended — the tick fan-out uses it, so a suspended
  firm's jobs do not run. `provisioning`, a row that is gone, or a row set
  aside (next bullet) is an object that is not live. Tenant 1 must be
  `active`: suspended, it would drop out of the fan-out with the platform's
  own jobs, so the load is refused (`implicit_not_active`).
- **A load is all or nothing.** Both tables are read on ONE connection inside
  `START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY` (as of one moment;
  each statement and the whole read bounded; the connection released only
  after a clean COMMIT, destroyed otherwise), every row checked before
  anything changes, then installed in one synchronous step or not at all.
  - **Refused whole** (`TENANT_REGISTRY_REFUSED`, with a `rule` and a tenant
    id, never a row's text): any fault in tenant 1's own row or hosts (it must
    be present, `active`, under the implicit slug, in env `database`), an
    unusable or repeated id, the same slug / `db_name` / host name on two
    rows, a host naming a tenant the load does not carry, a slug that changed
    for a known id or a new id under a known object's slug.
  - **One tenant set aside** (quarantined; the rest of the load is installed):
    a fault of that tenant's own row or hosts — a slug that is not one or is
    reserved (`RESERVED_SLUGS` in `lib/tenant.js`, or any slug ending
    `-portal`: `<slug>-portal.<zone>` is a tenant's client portal;
    `rules.isReservedSlug`, refused at provisioning too, never to the
    implicit tenant), a `db_name` that is not
    lower-case `[a-z0-9_]` of ≤ 32 characters (lock names are suffixed with
    the schema — `lib/dbLock.js`), an unknown status, a host of its own not in
    normal form or of an unknown role / kind / status. It is not live for
    that load — no record, none of its hosts — exactly like a row that left;
    one error alert `tenant_registry_tenant_quarantined` with the rule and
    the id (again only if the rule changes — per process: each instance
    alerts once, a new instance once at its boot). Its object IS made when its id
    and slug are usable, so the one-tenant count below moves all the same;
    with a bad or reserved slug no object is made (a slug is fixed when the
    object is made).
  - **A host name** is lower-case labels, at least two, the last not all
    digits: no port, no trailing dot, no `localhost`, no IP literal. One rule
    in three places — `lib/tenant.js`, the script, the CHECK on
    `tenant_hosts.hostname` — pinned against each other in
    `tests/ycMasterCreate.mysql.test.js`.
  - **The engine is the first gate**: every enumeration (`tenants.status`,
    `tenant_hosts.role` / `kind` / `status`, `tenant_credentials.role`) and
    every name shape is a case-sensitive CHECK — the tables are
    `utf8mb4_general_ci`, under which `Active` = `active`.
- **Slugs are per process.** An object's slug is fixed when it is made. A
  slug renamed, or reused under another id, refuses every load on instances
  that already know it (they keep their last good registry) while a new
  instance accepts it — a split fleet. Never rename or reuse a slug; if it
  happened, restart every instance.
- **Failure policy.** A refresh that fails or is refused keeps the last good
  registry, is logged and counted (`health()`), and alerts on the platform
  sink (`tenant_registry_load_failed`: a repeat in a row or a refusal an
  error; the first transient failure in a row NO alert while the last good
  load is at most two reload intervals old, `FRESH_MS`, else a warning; a
  code and a tenant id only). A transient failure is tried once more inside
  the same refresh before it counts. Quiet failures are counted over a
  rolling hour (`health().quietFailuresLastHour`); five inside one hour raise
  the same grouped warning, once per hour. The registry pool keeps its one
  connection between reloads (`startup/dbMaster.js` `IDLE_TIMEOUT_MS`, longer
  than the reload interval: at 30 s every reload dialled again, and on Cloud
  Run that dial sometimes timed out, five false warnings in a day). A tenant that stops being live is applied and
  alerted as an error (`tenant_registry_tenant_left`); `active → suspended` is
  not that. A live tenant that is set aside has left the same way, and its
  quarantine alert stands for that one.
- **Added tenants.** `tenantRegistry.onAdded(fn)` runs fn once per tenant, in
  its ambient, the first time a load finds it live (at boot for the tenants
  of the first load). The hooks are STARTED before listen, not finished: a
  hook's promise is not awaited, so the first requests can arrive while a new
  tenant's host list is still loading. The request entry therefore waits
  (bounded) for that tenant's first host-list load before entering it
  (below).
  `startup/init.js` registers its per-tenant steps and `server.js` its
  `publicHosts.prime`; registering after a load is installed throws
  (`TENANT_REGISTRY_HOOK_LATE`). A hook that throws or rejects is
  `tenant_added_hook_failed`. A tenant with no usable database (no
  credential rows, no key, a refused account) fails soft: init's steps each
  report `boot_step_failed` themselves and the process goes on; `server.js`'s
  prime does not go through that — it never rejects, and fails as a host
  list that did not load. For a tenant OTHER than the implicit one
  `boot_step_failed` carries the step, the tenant id and the error's CODE
  (and, of its `reason`, only `tenantDb`'s four fixed words) —
  never its message or stack: the sink is tenant 1's database, and MySQL's
  text names the other tenant's account. Tenant 1's alert is unchanged.
- **Expected noise for a live tenant with no usable database**:
  `boot_step_failed` once per init step (three; two under maintenance) at
  every process start, and — while it is `active` — `tick_tenant_failed`
  each minute. Give a tenant its credential rows before its row goes live.
- **THE COUNT THAT ENDS THE ONE-TENANT ANSWER** (`currentOrOnly`,
  `ambientOrSoleOrNull`, below) is tenant OBJECTS ever made in the process —
  not live tenants — and never goes back to one. So inserting a `tenants` row
  in ANY status, `provisioning` included, is the production switch: within one
  refresh (≤ 60 s) every instance throws `NO_TENANT` at every no-ambient site.
  The no-ambient list must be empty, and its log proven to fire, BEFORE the
  first second row is inserted — not before that tenant is activated.
  Instances refresh on their own timers, so for up to 60 s they differ.
- A request reaches a tenant other than the implicit one through the request
  entry (T8c, below), so its pools are opened by requests as well as by the
  per-tenant boot steps and the tick fan-out. The alert sink
  (`lib/platformDb.js`) is the main pool of its owner, `sinkOwner()` — the
  implicit tenant, or the platform tenant while env `ALERT_SINK` is
  `platform` and that tenant can be written to.

**Creating a tenant (T8e)** — `services/platform/provisionTenant.js` (the
steps; its header is the contract), `services/platform/schemaTemplate.js`
(the schema a new tenant gets), `scripts/tenants.js` (the command line: `list`,
`status`, `provision`, `store-credentials`, `activate`, `suspend`,
`operator-login`, `set-doc-bucket`, `set-uploads-bucket`, `set-archive-bucket`, `drift`, and `migrate` / `migrations`, below), the ledger
`yc_master.tenant_provisioning_steps` (`scripts/ycMasterProvisioningLedger.js`;
DDL in `ref/migrations/2026-12-24_yc_master_provisioning_ledger.sql`). Who
runs which command, step by step: `ref/TENANCY_RUNBOOK.md`.

**Seeing tenants in the app (PC2)** — `routes/admin.platform.js`
(`GET /api/admin/platform/tenants`, `GET /api/admin/platform/tenants/:slug`),
`services/platform/tenantOverview.js` (the reads; its header is the contract),
the page `public/platformTenants.html` (feature-registry item
`adminPlatformTenants`, "Tenants (SU)", group admin, gate `platform`). Read-only: no
route here writes anything. Operator's steps: `ref/TENANCY_RUNBOOK.md`,
"Seeing tenants in the app"; the page: manual 08 chapter 15.
- **Who.** A superuser of the PLATFORM tenant (`lib/tenant.js` `platform()`,
  id 1 — tenancy R1) with the password step-up —
  `superuserOnlyFor('platform')`, nothing added to it; an API key is never a
  superuser (and env `INTERNAL_API_KEY` is the wired tenant's: on the
  platform tenant it is no key at all). The platform tenant is the implicit
  tenant only where the environment is wired to id 1; in production the
  implicit tenant is 3, a customer firm, and it is NOT served. Where the
  wired id is not 1 the platform tenant is the live row 1 whose slug is
  `platform` — the slug rule is inside `platform()`, so no caller can leave
  it out; a row 1 under another slug is a customer. With no such row
  (`platform()` null) nobody is served: the implicit tenant never stands
  in. Operator accounts of their own in `yc_master` are not built
  (`ref/plans.md`).
- **One question, asked in two places:** `tenant.isPlatform(req.tenant)` —
  the router's first layer, and `/api/firm-data` `platform`, which the shell
  copies to `firmData.platform` and hands the launcher
  (`applyAccess({ platform })`). The registry gate `platform` is the su gate
  on the platform tenant only: on any other tenant the item is in nobody's
  effective registry, so All, Ctrl-K, the shortcut picker, a placed tile, the
  deep link (`exec` refuses) and the Firm tab's catalogues all lack it. A
  caller of `computeEffective` with opts of its own passes `platform` or
  gets the item hidden (`tests/launcherS6c.test.js` sweeps the callers); a
  new operator page takes the same gate and joins the sweep in
  `tests/platformConsoleR1.test.js`.
- **The handlers never read the asker's tenant.** The registry is the
  control-plane handle, a tenant's database is reached by the id of its
  registry row, and the schema reference is `tenant.implicit()` by name —
  the platform tenant is itself a compared tenant. The page's texts say "the
  wired tenant", never "this firm".
- **Every other tenant gets the app's own "no such route".** The router's
  first layer (`platformOnly`) passes only a request whose `req.tenant` IS
  `tenant.platform()`; anything else — another tenant, the implicit tenant
  where it is not tenant 1, no tenant — leaves the
  router (`next('router')`) and gets the answer of an unknown address. It is
  decided BEFORE authentication, so a signed-out caller, staff and a
  superuser of another tenant all read the same bytes, and no data. That the
  route exists is NOT a secret: the route catalog is one per process
  (`lookup_routes`, and `lib/codeRunGate.js`'s route-class check, tell a
  catalogued path from an unknown one on any tenant) and the repo is public.
  What another tenant is kept from is the registry's data. Keep the check
  ahead of the guard all the same: behind it, another tenant's superuser
  would be asked for a step-up to a page that is not theirs.
- **What it never returns.** A credential's value in any form, or its account
  name: the one statement on `tenant_credentials` selects `tenant_id, role`,
  and `password_enc` is still named in two files only
  (`tests/tenantSpine.sweep.test.js`). No error text — a code. A provisioning
  step's `detail` has every key named like a secret removed (`scrubDetail`).
  It does return every tenant's schema name and host names: the caller is the
  operator.
- **The registry is read on the control-plane pool**, reached through
  `tenantRegistry.masterDb()` — `startup/dbMaster.js` is still required by the
  loader alone. Fixed statements, each with a time limit; tables a registry
  may lack (`tenant_migrations`, `tenant_provisioning_steps`, the
  `tenants.doc_bucket` column, the `uploads_bucket` and `archive_bucket`
  columns) are looked up first and answered as `null`,
  never as an error. Who is behind is `migrateTenants.behindOf`, the
  command line's own rule. The pool has two connections and the loader needs
  one: every statement carries `MAX_EXECUTION_TIME` (4 s, the server ends
  it), and once the whole-read limit (15 s) has passed no further statement
  of that read is sent.
- **A tenant's health is one read on that tenant's own main pool**
  (`tenantDb.getDb`; the read-only pool cannot read `app_settings`): the
  worker heartbeat and the last alert sweep. ACTIVE tenants only — a view of
  the page builds no pool, so a suspended tenant (a pool nothing else builds,
  a stored login that may be bad, an error alert if it is) has `health:null`.
  Per tenant, in parallel, 2 s each, isolated — one tenant's database being
  down gives that tenant `health.ok:false` with a code and leaves every other
  row whole. A tenant the registry lists but this process has not loaded
  reads `TENANT_NOT_LOADED`.
- **A tenant that does not answer costs it one connection, briefly.** The
  health statement carries `MAX_EXECUTION_TIME(1500)`: the SERVER ends it
  (`ER_QUERY_TIMEOUT`, shown as `HEALTH_TIMEOUT`; measured on 8.4 behind
  `LOCK TABLES … WRITE` and behind a queued ALTER alike) and the connection
  returns. mysql2's own `timeout` does not do that — it stops waiting, the
  statement runs on, and `lib/dbPoolFactory.js` then sends a read a second
  time: two held connections of ten per Refresh. And one question per pool
  at a time (`healthInFlight`, a WeakMap by pool, emptied when the read
  settles): a second overview waits for the first one's answer and sends
  nothing. A new statement on another tenant's pool from an operator page
  takes the same two measures.
- **The switch unset:** 200 `{ registry:{ enabled:false }, tenants:[] }`. A
  registry that cannot be read: 503 `registry_unreadable` with the cause's
  code. `tenantRegistry.health()` is the loader's own state (loads, last
  load, last good load, consecutive failures, last error code, tenants live)
  and reads nothing.
- **Closed to automation.** `lib/caseySensitivity.js` `NEVER_PROPOSABLE`
  names `/api/admin/platform`: no Casey card, AI connection or code run
  proposes it.

**Is a tenant's schema in step (PC2.5)** — `services/platform/schemaDrift.js`
(its header is the contract): `snapshot` / `expectedCustomColumns` / `diff` /
`summary`, behind `node scripts/tenants.js drift [--only <slug>] [--json]`,
the Tenants page's "Schema check", and the daily watch
`services/platform/schemaDriftWatch.js`. Operator's steps:
`ref/TENANCY_RUNBOOK.md`, "Is a tenant behind?". Read-only everywhere.
- **The reference is tenant 1's LIVE schema**, read from `information_schema`
  at the moment of the check — not `ref/database.sql`, not a stored
  baseline. Migrations reach tenant 1 first, so a difference means "behind"
  (tenant 1 has it, or the two differ) or "ahead" (only the tenant has it).
- **What is taken out before comparing**, each pinned by a test: the
  schema's own name in view / trigger / CHECK / generation text;
  `AUTO_INCREMENT`, row counts, DEFINER, column position; tenant 1's
  left-out `test` table with its triggers (the TABLE of that name only — a
  column, index or view called `test` is compared); the `after_contact_update` edits
  of `schemaTemplate.TRIGGER_FIX`, applied to the reference's body by
  `schemaTemplate.tenantTriggerText` (the same edits provisioning makes — a
  new edit there reaches the comparison with no change here). A trigger's
  `sql_mode` and its order among triggers of one event are NOT compared.
- **Custom-field columns are each schema's own.** A `cf_` column or
  `idx_cf_` index is in order when that schema's own active `field_defs`
  account for it — the reconciler's own plan is asked
  (`fieldDefReconciler.planFor`), not re-derived — and is `orphan_custom`
  otherwise, on either side: a `cf_` column with no field, and an index over
  `cf_` columns alone that no field accounts for. Not judged: an accounted
  column's type, and a field with no column yet (the reconciler's own
  report). The template leaves tenant 1's custom columns out of a new
  tenant (below, "Creating a tenant"); a tenant built before 2026-12-29
  holds them and reports them until its first reconcile drops them.
- **An account that cannot see is refused, not believed — judged by
  evidence, not by privilege tables.** Without TRIGGER
  on a table `information_schema.TRIGGERS` leaves its triggers out, and
  without SHOW VIEW a view's definition is `''` (measured on 8.4).
  `USER_PRIVILEGES` / `SCHEMA_PRIVILEGES` list nothing held through a role,
  and Cloud SQL's root holds everything through one, so the snapshot asks
  `SHOW GRANTS` for the session instead (it includes ACTIVE roles; a role
  on `*.*` is written as the full privilege list, not `ALL PRIVILEGES`;
  the one statement with no server-side time limit, since SHOW takes no
  hint) and `triggerSight` wants TRIGGER or ALL on `*.*` or at the
  schema's database level — else `DRIFT_BLIND:triggers`. A database-level
  name is read as the server reads it (`@@partial_revokes`, asked with the
  first statement): ON, as production runs, it is the schema's name as
  written; OFF it is a LIKE pattern, and the server goes by the ONE most
  specific fitting grant, never the union (rows on the exact name hide
  TRIGGER on a wider pattern: 0 triggers shown, measured), so every fitting
  line must carry it. Table-level
  TRIGGER is refused on purpose: that account is shown 3 of 13 triggers
  with nothing to say ten are hidden; beside database-level sight it is
  refused too. Grants that see + a `contacts` table
  + no trigger back = `DRIFT_BLIND:triggers_none_seen` (the two disagree);
  a view with empty text = `DRIFT_BLIND:views`. A REVOKE line naming
  TRIGGER on the schema, or a line the parser cannot read, refuses. The
  account provisioning creates passes, and reads the
  same snapshot as root. **Tenant 1's own app account has not been measured**
  (a dev machine cannot ask production): if it cannot see, every check
  reads `DRIFT_BLIND` with side `reference` and the command line — which
  reads everything on the admin connection — is unaffected.
- **One class per kind for FK / CHECK / trigger / view** (`*_differs`),
  whichever side holds it: one that exists only on the TENANT is counted
  *behind* (detail "only on this tenant") and can raise the daily alert.
  Only tables, columns and indexes have an *ahead* class.
- **Not seen:** table options other than engine and collation, an index's
  comment, trigger order and `sql_mode`, routines, events, grants, rows.
- **Cost and bounds.** Eleven statements per schema, each with
  `MAX_EXECUTION_TIME(3000)` and a 4 s driver limit above it, 10 s per read,
  12 s per comparison; one read per pool at a time (`readsOut`, a WeakMap by
  pool). Measured: 81 ms for three 208-table schemas on a local 8.4.
- **On the page** (`tenantOverview`): `drift` on each ACTIVE tenant other
  than tenant 1 — `{ behind, ahead, comments, orphans, checkedAt, error }`,
  and in the detail `total` and at most 200 `findings`. The LIST never
  compares: it shows what `driftCache` holds (per process, by tenant id,
  ten minutes, at most 500 entries, dropped when the tenant's slug or schema
  changed), else `null` — "not checked". The detail compares when nothing is
  kept, or always with `?fresh=1` ("Check now"). A failed comparison is a
  code in a 200, is not kept, and removes what was kept. With more than one
  instance the list shows what THAT instance compared.
- **Once a day** the watch runs at the end of the error sweep of the alert
  sink's owner (`lib/alerting.js` `_watchSchemaDrift`, as the mail-provider
  watch does; never in a dry run, never in another tenant's sweep). It takes
  TWO handles by name, `run({ reference, sink }, …)`: `reference` is read for
  its schema and nothing else and is always the implicit tenant's; `sink` is
  that sweep's own handle and holds the alerts, the state row and the switch
  `schema_drift_watch`. While the implicit tenant owns the sink they are the
  one handle; a call that does not name both does not run. State and switch
  are the SINK's rows and are not copied when the owner changes: the new
  store starts empty (its first check runs at once, what it finds is on its
  first day there — a warning), the store that was left keeps its days, and
  each store is checked at most once in 24 hours however often the owner
  changes (the watch's header). A watch that COULD NOT RUN — it answered
  `error` (with `code`), or its reference handle could not be had — raises
  `schema_drift_not_run` on the sink, at most one row a day per severity
  (`lib/alerting.js` `_driftNotRunSeverity`): a warning, and an error only
  when the state row's `at` says no check has FINISHED for more than a day
  past the day it was due (48 hours), so a failure that a good run follows
  is never an error. Where no check ever finished (no `at`: a new sink) it
  is a warning the first day and an error when the day before has a not-run
  row; a state that cannot be read is an error. The state row
  `app_settings.schema_drift_watch_state` holds `lease` (one conditional
  UPDATE takes the turn for 30 minutes, so of several instances one
  compares), `at` (written when a run FINISHES — a run that died, or could
  not read the reference, is tried again when its lease lapses), `behind`
  and `unread` (since which day, per tenant or `reference`) and `next`
  (the first tenant the 60 s budget did not reach: the next check starts
  there). Not due = three statements. The reference is read ONCE per run.
  BEHIND raises `schema_drift` on the sink — one row per tenant and UTC day,
  warning the first day, error after. A schema that cannot be read raises
  `schema_drift_unread` (per tenant, or one `schema_drift:unread:reference`
  and no comparison): error at once for a cause that does not pass
  (`schemaDriftWatch.PERMANENT`: `DRIFT_BLIND`, a missing schema or table,
  access denied), else warning the first day and error from the second in a
  row — a warning mails nobody, and a blind watch must not stay quiet. A
  result that cannot be written raises `schema_drift_state`. Ahead-only,
  comments and orphans raise nothing. `schema_drift_watch` = `'0'` switches
  it off. It is the second caller of `tenant.active()` outside the tenant
  modules (`tests/tenantSpine.sweep.test.js` lists both).
- **"Tenant 1" here means the implicit tenant** (`tenant.implicit()`), the
  reference because it is the environment-wired one that migrations reach
  first. No drift code compares an id with a literal 1: the route passes
  `tenant.implicit().id`, the hook filters on `tenants.implicit()`, the
  command reads `lib/tenant.js` `rules.IMPLICIT_ID`. When a platform tenant
  takes id 1 (ruled 2026-12-29; `ref/plans.md`), the words in the docs
  change and the code follows the implicit tenant — its texts too: every
  finding's detail and every alert title says `schemaDrift.REFERENCE_NAME`
  (`tenant <rules.IMPLICIT_ID>`). No alert or state key holds the
  reference's id (its own subject is the word `reference`; every other key
  is the compared tenant's id), so the renumber moves no alert row.
- **Tests.** `tests/schemaDrift.rules.test.js`, `tests/schemaDriftWatch.test.js`,
  and on a real engine `tests/schemaDrift.mysql.test.js`
  (`YC_TEN_DRIFT_MYSQL_URL`; it loads the whole dump — a database prefix of
  its own).

**A migration on every tenant (PC1)** — `services/platform/migrateTenants.js`
(its header is the contract) behind `scripts/tenants.js migrate <script>
[--only|--from <slug>] [--apply] [-- args]` and `migrations`; the applied
ledger `yc_master.tenant_migrations` (`scripts/ycMasterMigrationsLedger.js`
for a registry that is already there, `scripts/ycMasterCreate.js` for a new
one; DDL in `ref/migrations/2026-12-29_yc_master_tenant_migrations.sql`).
Operator's steps: `ref/TENANCY_RUNBOOK.md`, "A migration on every tenant".
- **The standing rule.** A migration script in `scripts/` reads `.env`, which
  names tenant 1's schema, so run directly it reaches tenant 1 only. Every
  migration is run through `tenants.js migrate`, which starts the script once
  per tenant as a child whose env `database` names that tenant's schema
  (dotenv never replaces a variable already set). Tenant 1 first, then by id;
  `active` and `suspended` tenants; a CHECK shows every tenant, an `--apply`
  stops at the first that does not exit 0.
- **A new migration script must take its schema from env `database`** (or a
  `--database` option that falls back to it) and ask `information_schema`
  about `DATABASE()` — the runner refuses a script whose source names
  neither, one whose source never names `'--apply'` (no read-only mode: a
  CHECK of it would write on every tenant), and, when the run is on a port
  that is not the default, one that does not read env `port`. The runner
  cannot see inside the child: a script that hard-codes a schema in its SQL
  is not caught.
- **The child's environment is tenant 1's, but for `database` and the
  login.** A script that requires `../lib/` or `../services/` gets a WARNING
  line before its child on every tenant but tenant 1 (not a refusal): what it
  derives from the environment or from app modules — the app's address, the
  firm's zone, an encryption key, the bucket — is tenant 1's value. Every
  variable named like a test database's address (`DB_URL_ENV`: `…_DB_URL`,
  `…_MYSQL_URL…`, `…_TEST_URL`) is REMOVED from the child's environment:
  some thirty scripts connect there in place of `database` when one is set.
  `tests/tenantMigrate.rules.test.js` sweeps `scripts/` for URL-named
  variables, so a new one fails until the pattern covers it.
- **A signal to the runner** (SIGINT / SIGTERM / SIGHUP) ends the live child
  (SIGTERM, then SIGKILL), writes its row as `failed` with an "interrupted"
  last line, releases the lock and answers NO-GO with the resume command.
  A stopped child — by signal or by the time limit — does not take back a
  statement already sent.
- **The ledger is the record, never the authority.** One row per tenant per
  `--apply` run (script path, sha256 of the file, outcome, exit code, last
  stdout line); a CHECK writes nothing; without the table the run goes on and
  says so. Nothing skips a tenant because a row says applied. A migration run
  before the ledger existed, or directly, has no row — `migrations` calls a
  tenant behind only on a script recorded applied on another tenant.
- **Refused by name** (`DENIED_SCRIPTS`, whatever the letter case): the
  registry's own scripts, `tenants.js`, the two account-provisioning scripts
  and `frontDoor*` — each takes the registry or the tenant as its own
  argument — and `dump-schema.js` / `updateRoutes.js`, which write files of
  the checkout. A script is run only under the exact name `scripts/` lists
  it by: on a file system that ignores case another spelling would open the
  same file past the list and under another ledger key.
- **Never the app.** A person runs it as an account that may create a
  database, on ONE connection; nothing under `routes/`, `server.js` or
  `startup/` requires it. A console or a purchase flow calls the same
  functions.
- **A step is done when its check of the REAL state says so** — the ledger is
  the record and what tells "a schema this run started" from "a schema someone
  else owns" (never adopted). `provision` is CHECK by default; `--apply` runs
  what is missing and resumes a run that stopped (the schema step at the
  statement it stopped at). The ledger's `detail` holds counts, ids and an
  error's code — never a secret, never an error's text.
- **An apply checks everything first.** Every step's check runs before
  anything is written, and one `problem` stops the run with nothing written —
  the `tenants` row is never inserted ahead of a step known to fail. A verb
  that writes then holds the named lock `yc_provision:<registry>` (not waited
  for: a second run is refused). It is the operator scripts' lock
  (`scripts/ycMasterProvisioningLedger.js` `withRegistryLock`): server-wide
  on purpose, on a connection with no default database — not one of the
  app's per-database locks of `lib/dbLock.js`.
- **The second-row gate.** For the registry's second row a CHECK prints a
  warning and shows the whole plan; an apply is refused unless told
  `allowSecondRow` (CLI `--i-know-second-row`, which no `Next:` line ever
  hands back) — the count above is why.
- **Never tenant 1.** A request whose slug or database is tenant 1's is
  refused, as is a host name tenant 1's own `hosts` table holds in any
  status or that is the host of tenant 1's `app_url` setting (the one
  database read besides the tenant's own; names compared lower-cased and
  without a trailing dot), a database
  name that already exists as a schema, and a tenant whose ledger holds an
  `abandoned` row (how a half-made tenant is retired: its `tenants` row
  stays, so its id and slug are never given out again).
- **A host name another tenant holds is refused at every write**, not only
  in the checks: a registry row of another tenant in any status, a row of
  tenant 1's own `hosts` table, or the host of tenant 1's `app_url`. It is asked again inside the transaction
  that inserts the registry rows, the one that seeds the tenant's own
  `hosts` rows, and the one in `activate` that turns names live (code
  `HOST_HELD_ELSEWHERE`). The request entry does not close that overlap on
  an instance whose tenant-1 host list failed to load; these writes and the
  Hosts page are where it is closed.
- **The zone is checked on the server, not only in JavaScript.** The
  `validate` step asks the target server `CONVERT_TZ(NOW(), '+00:00', ?) IS
  NOT NULL` for the request's zone and refuses on 0 (a server without its
  named time zones answers 0 for every name); the seed step asks again in
  the transaction that writes `firm_timezone` (code `ZONE_UNKNOWN_TO_SERVER`).
  A zone provisioning accepts is one `lib/firmTime.js` `isValidZone` accepts.
- **Not live until activated.** The row is inserted `provisioning`, its hosts
  `pending`; `activate` refuses unless every step and `credentials` are done in
  the ledger, all three `tenant_credentials` rows exist and the database still
  verifies. The object counts are held to what the schema step built for the
  FIRST activation only — a tenant that has been `active` has had migrations,
  and must still come back from `suspended` and take a new host. `suspend`
  refuses tenant 1.
- **One copy of the rules.** The request is checked with `lib/tenant.js`'s
  exported `rules` — the objects its own row checks use; a new rule goes
  there.
- **The template is `ref/database.sql`, read at run time**, cut by its own
  splitter (`DELIMITER`, quotes, comments), without the `test` table,
  without tenant 1's custom-field columns (a VIRTUAL GENERATED column of an
  entity table named as `fieldDefReconciler.COLUMN_NAME_RE` names one, and
  its `indexName` index — the reconciler's own constants; anything else that
  still names such a column is refused, rule `custom_column`), and with
  the contacts trigger `after_contact_update` reading the zone from the
  tenant's `app_settings` key `firm_timezone` into a variable (UTC when the
  row is missing or the zone unknown) and logging as user 0. The conversion
  it replaces is found by its shape — one quoted zone name, whichever name —
  so the file spells no zone. It also PUTS BACK two
  things a dump written before `lib/schemaDump.js` kept them does not say
  (the dump is rewritten only when its fingerprint moves — until then, and in
  a worktree not yet rebased, the older text is read; both texts give
  the same statements and hash, and `restored` names what was put back): a
  view without a SQL SECURITY clause is built `SQL SECURITY INVOKER` (left
  to the server it is DEFINER with the provisioning account as definer — a
  view that reads with that account's rights), and the `MODIFY` that adds
  AUTO_INCREMENT repeats the rest of the column's own CREATE TABLE line (its
  COMMENT; a MODIFY restates the column, so without it the comment is lost).
  A view the dump declares SQL SECURITY DEFINER is refused (`view_security`),
  a MODIFY that is not the column's own line with AUTO_INCREMENT added too
  (`auto_increment`). A tenant built before this is repaired by
  `scripts/tenantTemplateFidelityFix.js` (through `tenants.js migrate`). The template is
  an ALLOWLIST: a statement kind it does not list (a routine, an event, a
  view with an ALGORITHM or DEFINER clause), a `SET` that is not one of the dump's own to the letter, a
  name with a schema in front of it, the words DROP / RENAME / GLOBAL /
  PERSIST outside quoted text, a version-conditional comment inside a
  statement, any other trigger that converts or sets a time zone (however
  the zone is spelled) or writes a `log` row as a numbered user — each is
  REFUSED (`SCHEMA_TEMPLATE_REFUSED` with a `rule`), so such a migration on
  tenant 1 stops provisioning until `schemaTemplate.js` decides it. The
  schema-name check reads where a table is named (after FROM, JOIN, INTO,
  UPDATE, TABLE, REFERENCES, ON, VIEW, TRIGGER); it is not a SQL parser.
  Tenant 1's own trigger is untouched and it holds no `firm_timezone` row.
- **Seeded rows are typed, requested or generated — never copied from another
  schema**: `app_url`, a fresh `internal_api_key` (+ empty `_prev`),
  `storage_provider`, `firm_timezone`, the alert settings, `operator_access`
  = `1` (registered; nothing reads it yet), users 0 (Automations, `user_type`
  0 as on tenant 1 — a tenant seeded while the seed gave 1 still holds 1,
  which `status`, `provision` and `activate` say in a `note:` line and never
  rewrite or refuse on; the hand UPDATE is in the runbook, P7) and 1 (the
  operator superuser, `user_type` 1: `disabled`, no password until `scripts/tenants.js
  operator-login <slug> --stdin --apply` sets one and enables it — bcrypt at
  the staff cost through `setPasswordHash`, on an active or suspended tenant,
  never tenant 1; ledger step `operator_login`. It stops on a live AI-app
  connection the operator holds, on a live one the operator APPROVED for an AI
  user — `mcp_grants` rows not revoked, read whole and asked of
  `mcpOauthTokens.approverOf`, so no statement names `approved_by` — and on a
  schema whose `mcp_grants` has no such column: not known, never "none").
  Each seeded user gets its `user_secrets` row — no hash, no reset link —
  from `lib/userSecrets.js` `createCredentials`, in the seed's transaction
  and only where the user has no row (the writer would put a password
  given since back to none); verify fails on a seeded user without one. The
  writer names no schema, so the seed step sends ``USE `<tenant db>` ``.
- **The starter rows** (`services/platform/tenantStarter.js`, T8d-4): what a
  tenant cannot work without, in words no firm chose — `firm_closed_days` =
  `[]` (without the row `calendarService.loadRules` throws
  `CLOSED_DAYS_UNKNOWN`), `storage_folders` (the platform tree of
  `lib/storageDefaults.js`), one intake pipeline (`new`, `in_progress`,
  `closed`) and one appointment type (`meeting`, 30 minutes, on both picker
  surfaces). The seed step writes them ONCE, in the transaction that inserts
  EVERY seed user (the first seed of the database; a run that puts one seed
  user back writes none), and never again; they are the tenant's to change or delete, so
  `verify` and `activate` ask for none of them. The rule of a write: a setting
  only where the tenant has no row under the key, a group only where every
  table of it is empty; INSERTs only. A tenant built before this gets them
  from `scripts/tenantStarterSeed.js` through `tenants.js migrate` — it asks
  the registry whose schema it is on and gives the environment-wired tenant
  nothing (GO, nothing read further); a schema the registry does not know is
  a NO-GO. Never by hand: a shell that lacks `IMPLICIT_TENANT_ID` after a
  renumber takes the firm for another tenant. The runner's shell check is the
  first lock; the script's own is the second — before the ids are compared
  it is a NO-GO when the schema's registry row carries the wired tenant's
  slug (`tenant.implicit().slug`) under another id, when the registry has no
  row under the shell's implicit id, or when that row's slug is another. Not seeded, on purpose: case types, matter pipelines, contact
  roles and relations, reminder sequences (`ref/plans.md`).
- **The tenant's OWN `hosts` table is seeded too**, each host of the request
  `active` (the first public one the primary): `lib/publicHosts.js` reads
  that table, and a tenant with no active row there is answered 503 on every
  request whatever the registry holds. The rows are active from the seed
  step on, while the registry's `tenant_hosts` rows stay `pending` until
  `activate` — the registry is what gives a host to a tenant, so an active
  row in a database no host resolves to serves nobody. `verify` and
  `activate` require at least one active row there.
- **Accounts are printed, never created.** `accountStatements` returns the
  `CREATE USER` / `GRANT` text of `<prefix><id>_app|ro|report` on the tenant's
  schema only. The schema name of a database-level GRANT is written as the
  SERVER reads one, asked each time (`SELECT @@partial_revokes`,
  `scripts/ycMasterCreate.js` `grantNaming` / `grantDb` — the registry
  account's GRANT too): at 0 `_` and `%` are wildcards and are escaped, at 1
  (Cloud SQL) the name is literal and the escaped text names no schema; no
  answer → nothing is printed. `store-credentials`' login proof
  (`scripts/tenants.js` `connectLogin`) refuses an account that holds a
  database-level grant on a pattern. A CHECK run by an account that cannot
  see the registry says so (`cannotSee`), never that it is absent. The `ro` account's grants are
  `lib/roGrants.js`'s own — `classify()` over the schema as it is,
  `grantStatements()` for the text: SELECT table by table, nothing on the
  schema, the withheld tables and their look-alikes left out — and the app
  account is granted WITH GRANT OPTION, so the state is the one
  `scripts/roGrantsProvision.js --apply` leaves and `reconcile` finds
  nothing to do; a table added later is granted by the service as the
  tenant's app account, one that becomes withheld is `RO_GRANTS_OVER` until
  the script is run for that tenant (runbook P5). No list of tables lives
  in provisioning. The report account's grants are
  `scripts/reportGrantUserProvision.js`'s, which takes `--database <schema>`
  for a tenant (without it, tenant 1 as before). A report-manifest change is
  re-granted per tenant. That script refuses `--apply` on the service's own
  database for any account but env `user_report`, and on an existing account
  that holds a grant on any OTHER schema: it revokes every grant line before
  it grants, so a wrong account/schema pair would strip another tenant's
  report access. `storeCredentials` is CHECK by default; it first proves
  that each account logs in to the tenant's database with the password
  given (a password that does not open its account is never stored), then
  encrypts with `lib/masterCredentials.js`, bound to tenant id, role and
  account name, and reads the rows back inside the transaction; passwords
  arrive by stdin or env, never as arguments.

**`lib/tenantDb.js`** (its header is the contract): `getDb` / `getRoDb` /
`getReportDb(tenant)` — synchronous, refuse whatever `isTenant` rejects
(invariant 4). For the implicit tenant the SAME object as `startup/db`,
`startup/dbReadonly`, `startup/dbReport`, required lazily — built once from
the service's env, exactly as before (`tests/dbPools.capture.test.js` pins
every `createPool` argument against the commit before the factory); no
credential row is ever used for it. `tenantOf(handle)`: the tenant a handle
was handed out FOR (a WeakMap filled by the getters), else null — null for a
test fake and for a transaction connection.

**A tenant's own pools (T8b)** — `lib/dbPoolFactory.js` (the one place a pool
is built: `buildMain` / `buildReadonly` / `buildReport`, the option sets and
the idle-policy note that were in the startup modules; no option is
configurable), `lib/masterCredentials.js` (the cipher).
- **What a pool is made of.** Database = `tenant.record(t).dbName`. Account =
  the tenant's row in `yc_master.tenant_credentials` for that role (`app` |
  `ro` | `report`), read by the loader as a THIRD statement in the same
  snapshot and handed to `tenantDb` through `claimCredentials()` — a port
  taken once, at the loader's module load, installed in the same synchronous
  step as `apply()` (a refused load installs none; a tenant set aside or not
  live gets none; rows naming tenant 1 are ignored with one warning). Where
  = wherever tenant 1's SAME role connects (`dbPoolFactory.roleTarget`: that
  role's instance / host / port env), same limits (main 10, read-only 3,
  report 3 per tenant per instance).
- **Lazy.** A pool is opened the first time that (tenant, role) is asked
  for, and is the same object afterwards. The loader and `tenantDb` open
  nothing themselves; the `onAdded` boot steps and the tick ask.
- **The password** is stored encrypted — `MCv1:` + base64(iv | tag | body),
  AES-256-GCM, bound to (tenant id, role, username) so a ciphertext copied to
  another row does not decrypt — under env `MASTER_CREDENTIALS_KEY` (base64
  of exactly 32 bytes; NOT `CREDENTIALS_ENCRYPTION_KEY`), read once, only
  when the switch is set. Decrypted at pool open; the plain text exists only
  in mysql2's pool config. Key SET but malformed: `boot()` rejects at once
  (`MASTER_CREDENTIALS_KEY_INVALID`, exit 1), rows or none. UNSET: the
  process serves, tenants with rows have no database, one error alert.
- **No database = `TENANT_DB_UNAVAILABLE`** with `reason` (`not_live`,
  `no_credentials`, `no_key`, `bad_credentials`), `tenantId`, `role` — never
  another tenant's pool, never another role's account: a tenant without a
  report row has NO report pool (the report → read-only fallback is tenant
  1's alone). A row that cannot be used costs that role only and is one
  error alert; it never refuses a load.
- **A wrong password** is found at the first connection: the engine's error
  reaches the caller unchanged, and the first `ER_ACCESS_DENIED_ERROR` /
  `ER_DBACCESS_DENIED_ERROR` of a (tenant, role) raises
  `tenant_db_access_denied` — once, until that role's pool is retired (a
  rotation arms it again).
- **Rotation / leaving.** A changed username, ciphertext or database name,
  or a tenant no longer live, RETIRES the open pool: the next ask opens a new
  one (or throws). The retired pool is never ended in its first 30 s
  (`RETIRE_MIN_MS`), idle or not — a caller holding the handle between two
  statements has nothing checked out; after that it is ended when nothing is
  checked out and nothing queued (polled each second), or at 120 s regardless
  with a warning (`tenant_db_retired_pool_cut`): mysql2's `end()` fails the
  next statement on a checked-out connection and rolls its transaction back.
  THE RULE THIS RESTS ON: no code keeps a non-implicit tenant's handle beyond
  one unit of work; a kept handle answers "Pool is closed." 30–120 s after a
  rotation.
- **Credentials that cannot be put into use** — a throw while the loader
  sifts the rows (`tenant_registry_credentials_not_sifted`) or while
  `tenantDb` builds the set (`tenant_db_credentials_not_installed`) — change
  nothing: the last installed set and every open pool stay. One error alert
  each (code and a count), again only after a good one.
- Every alert and log line here carries a code, a tenant id and a role —
  never a username, a ciphertext, the key, or the engine's text; a pool
  error of another tenant's pool is logged as its code.

**What reads the spine (T2)** — the exact lists are
`tests/tenantSpine.sweep.test.js`:
- `server.js`: `req.db = tenantDb.getDb(req.tenant)` (same place in the
  chain).
- `routes/pageLanding.js` `pageHostMiddleware()` takes no pool: it runs before
  `req.db` is attached and asks `tenantDb.getDb(req.tenant)` per request, on
  first need (`getDb` option = test seam; a pool passed the old way throws).
- `routes/api.readonly.js`: `tenantDb.getRoDb(req.tenant)` at each use.
- `services/reportService.js` `execute(db, …)`: the report pool of the tenant
  `db` was handed out for (`tenantOf`), else the ambient's; both known and
  different → `TENANT_MISMATCH`, neither → `NO_TENANT`, decided as execute's
  first statement, so a refusal comes before anything is validated, logged or
  read. No caller passes a tenant. A caller with
  a fake or a transaction connection for `db` and no ambient now throws.
- **Platform sink — `lib/platformDb.js`**: `platformDb()` is where faults of
  the APPLICATION are written, whichever tenant's request tripped them: the
  main pool of the sink's owner. Each caller asks at the moment it
  alerts — `lib/guestCode.js` too: handed the sink at boot (`setAlertDb`), it
  keeps a resolver, not the handle. Users (exact): `server.js` (the two
  process guards), `startup/init.js` (`guestCode.setAlertDb`, and the alert
  for a failed boot step), `lib/responseObserver.js` and
  `lib/errorMiddleware.js` (a 5xx), `lib/alerting.js` (a tenant's held
  digest, below), `lib/guestCode.js`, and the modules that raise a coded
  platform fact of their own (`lib/tenantRegistry.js`, `lib/tenantDb.js`,
  `lib/tickFanOut.js`, `lib/frontDoor.js`, `lib/doorbellTenant.js`,
  `lib/roGrants.js`). Not for a tenant's own data.
- **The sink has ONE owner (R2a)** — `platformDb.sinkOwner()`, whose answer is
  the implicit (environment-wired) tenant unless the switch below is set.
  Nothing else says whose database
  the sink is: `platformDb()` is `tenantDb.getDb(sinkOwner())`, `owns(handle)`
  and `about(t)` ask it, and the sites that decide by tenant ask
  `isSinkOwner(t)` — (a) which database the operator's alert is written into
  (`platformDb()`); (b) is THIS tenant the owner, so its own fault carries
  the text there instead of a coded row (`about(t).full`, `raise`,
  `tickFanOut.raiseTenantFailed`, `startup/init.js` `stepFailed`); (c) is
  this the owner's own sweep or delivery, which does the operator's extras
  (`lib/alerting.js`: the platform's last-resort slot, the schema drift
  watch). The owner is asked again at each alert and never kept, so an
  answer that changes while the process runs is followed.
  NOT the sink, and asked for by another name so they do not move with it —
  `platformDb.wiredDb()` / `ownsWired()`, the implicit tenant's main pool:
  `server.js`'s one bare call at load (a pool module that throws stops the
  boot instead of leaving a revision that answers 500), `lib/healthProbe.js`
  (the process's default database), `lib/appBuild.js` (`min_client_build` is
  the operator's SETTING, a row of the wired tenant's until the Platform
  settings move) and `lib/operatorNotice.js` (the handle a notice is sent
  through whenever the wired tenant is its operator; the platform tenant's
  comes from `platformDb.platformNow()`, the sink's own "can it be had" test
  with no switch and no fallback of its own — R3, below). The schema drift watch
  takes two handles for the same reason (below). No code asks `implicit()`
  for a reason of the sink's: `tests/alertSinkOwner.sweep.test.js` lists
  every site that names the wired tenant, with its reason, and fails on a
  new one; `tests/alertSinkOwner.seam.test.js` and `.alerting.test.js` put
  the platform tenant in the owner's place (wired tenant 3, as production)
  and show each site following.
- **The switch and its fallback (R2c)** — env `ALERT_SINK`, read at each
  call. Exactly `platform`: `sinkOwner()` answers `tenant.platform()` while
  that tenant can be written to at that moment — the registry knows it, its
  row is `active` (a suspended tenant's sweep does not run) and
  `tenantDb.getDb` hands out its pool. Unset, blank or any other value: the
  implicit tenant, as before (a value that is not understood is said once in
  the log). The env is `platform` on the production service since 2026-12-30; setting
  it is the operator's step (`ref/TENANCY_RUNBOOK.md`, "Alert mail on the platform tenant").
  THE FALLBACK IS PERMANENT and decided inside `sinkOwner()`: the platform
  tenant's login is a registry row, so the fault the sink must report can
  take its handle away, and then the implicit tenant answers — `platformDb()`,
  `owns()`, `about()` and `isSinkOwner()` agree because they all ask the one
  function. A question asked while it decides (`lib/tenantDb.js` raising
  about the platform tenant's own credential) is answered the implicit
  tenant. A fallback is said: a log line per change, and on the WIRED store
  one `alert_sink_fallback` row a day per severity (a code; a warning when
  first used, an error after `FALLBACK_ERROR_MS` in one process; before the
  registry's first load it waits `FALLBACK_BOOT_GRACE_MS`, since
  `startup/init.js` asks for the sink before `server.js` loads the
  registry). It sees a handle that cannot be HAD, not a database that does
  not answer: that is the watchdog's. THE WATCHDOG (`lib/alerting.js`
  `_watchSink`): the wired tenant's sweep, whenever it is not the sink's
  owner, reads the sink's `alert_last_sweep_at` (one read, 5 s) and raises
  `alert_sink_stale` on its OWN store when that is older than 45 minutes,
  absent, not a time or unreadable — a warning first, an error when a sweep
  of this hour or the hour before found it too, then one error row an hour.
  The row's text differs by verdict: a heartbeat that was read means the
  operator's alerts are recorded there and not mailed; `unread:<code>` means
  they may not be recorded at all (process log only). A watchdog that could
  not ask (the sink's handle threw) logs it and answers
  `sink_watch.code` = `not_run:<code>` in the sweep's result.
  With the firm no longer the owner it is "another tenant": its 5xx, failed
  tick pass and failed boot step reach the operator as a coded row (above).
  `tests/alertSinkOwner.flip.test.js`, `.boot.test.js`, `.watch.test.js`,
  and `.real.test.js` (the fallback through the real alert(), tenantDb and
  platformDb together: a credential that does not decrypt).
- **What the sink may be told (T8d-3)** — it is a tenant's database (its
  owner's — the implicit one's), so the TEXT of a fault met for any other tenant never goes
  into it. `platformDb.about(t)` → `{full, tenantId}`: `full` for the sink's
  owner, and for "no tenant" while the process has made one tenant object
  (`tenant.soleOrNull()` — a `provisioning` second row already counts);
  anything else gets a CODE. `platformDb.raise(t, full, coded)`: one row with the text on the
  sink when `full` (every alert of production today, byte for byte); otherwise
  the coded alert on the sink and the full one on THAT tenant's own handle,
  best effort, not awaited; a text that reaches no database (nobody's, or
  that tenant's handle cannot be had) is printed to the process log. Sites: a 5xx (`errorMiddleware.raise5xx`, both
  emitters, tenant = `req.tenant`) — coded row: status, method, the route's
  own pattern (`routeCode`: `(unmatched)` for a path no route matched,
  `(mounted)` for a router's mount point), tenant id, `group_key`
  `route_500:t<id>:<route code>`; the tenant's own row keeps
  `route_500:<routeKey>`; the storm cap is one budget per tenant and route
  (the implicit tenant's key is the bare routeKey). The process guards read
  the AMBIENT tenant (the only readers outside `tenantDb.tenantFor`) and, for
  any tenant but the implicit one, raise the coded alert ALONE — no copy to
  that tenant's database: the ambient can be another request's (an exception
  thrown from a timer or socket callback; a rejection handler runs in the
  context where the promise was REJECTED) — group `…:t<id>`, the error's code
  or class (`platformDb.codeOf`: `/^[A-Z][A-Z0-9_]{1,59}$/`, else an Error's
  class name, else `error`), the stack in the process log only. A request or a
  fault with no tenant, while two exist: codes on the sink, the text nowhere.
- **Alert delivery follows the handle (T8d-3)**: `alert(db, …)` and
  `runErrorSweep(db)` deliver as the tenant that OWNS `db`
  (`tenantDb.tenantOf`), inside `tenant.run(owner, …)` — sender, recipients,
  links, CTA mint, closed hours — whatever tenant the caller is in. A handle
  nobody handed out: the ambient tenant, else the only tenant, else
  `ALERT_HANDLE_UNOWNED` (the row is still inserted; a critical pages the last
  resort; `runErrorSweep` rejects before any query). The sweep's last step,
  for a firm that switched it on, mails its error and critical alerts to the
  platform operator (`_autoSendToOperator`, operator notice kind `alert_auto`
  — the operator-notice bullet below). The last-resort slot is
  one for the platform (the criticals of the sink's owner — the implicit
  tenant — and unowned ones) and
  one PER other tenant (`fire({reason, tenantId})`), same content-free body.
  Closed hours: a tenant other than the implicit one whose zone is not known
  (`FIRM_TZ_UNSET` / `FIRM_TZ_NOT_LOADED`) has its digest HELD — nothing sent,
  no heartbeat, `digest_held_reason` in the result — and the sink gets
  `tenant_digest_held` (code + tenant id, one a day; warning for NOT_LOADED);
  a digest carrying a critical still goes. `alerting.closedNow` checks the
  zone itself, before it asks `sendGate`.
- **A zone that is not known is never answered with a default** (T8d-3). The
  sites that caught `FIRM_TZ_*` and carried on now say so or stop:
  `sendGate.check` answers `unknown` for EVERY asking purpose, `later`
  included (and for `NO_TENANT`), so the send is held — callers defer or store
  a `held_message` and re-check — with a `send_held_no_time_zone` alert row
  on the tenant's own list (code only, one a day; warning for NOT_LOADED) and
  `why()` = "the firm's time zone is not set"; `taskService.fmtStampDate`
  rethrows (no task mail with a UTC date); the Casey card preview, the
  key-revoked notice and the digest's no-buttons alert print the time in UTC
  and name it; a triage / expiry crash the sweep cannot grade ("the first
  today") is raised `error` with `not_graded: <code>` in its context. The
  implicit tenant never reaches any of it (`tests/tenantZoneSwallows.test.js`,
  golden recorded on the base).
- **The browser is told the zone, or told there is none.** `GET
  /api/firm-data` `firmTimezone` is null for a tenant with no zone and the
  shell keeps the null: `firmZone()` / `firmZoneOpts()` / `firmWallParts()`
  in `public/scripts.js` are the readers (panes that do not load that file
  read `P.firmData.firmTimezone` with the same null). With no zone an instant
  is SHOWN in UTC with "UTC" in its text, a firm wall-clock INPUT (a log's
  When, Send later, a new appointment time in either dialog or a reschedule)
  is not offered or is refused in words, and "today" (task pills, the Tasks badge) is the UTC day with a note
  saying so. The booking and manage pages take theirs from their own answer
  (`firm_tz` on `GET /api/book/:slug/config` and `GET /api/m/:token`) and
  build the "Eastern Time" words from it with `Intl`; an answer without a
  readable zone is the page's dead-link state. `tests/publicZone.sweep.test.js`
  fails on a zone literal, a fixed offset given as a zone, or a UTC fallback
  in any spelling (`||`, `??`, a ternary arm) anywhere under `public/`.
- **A machine-key scope survives the scope dialog.** `GET /api/api-keys`
  serves `scope_vocabulary.machine_scopes` (from `MACHINE_KEY_SCOPES`; the
  page holds no copy) and `public/apikeys.html` shows a held one as a fixed
  chip and sends it back. `PATCH /api/api-keys/:id` refuses (409, nothing
  written) a list that leaves out a machine-key scope the key holds unless
  the body's `remove` names it — taking `tick.fanout` off is an API call that
  says so, never a side effect of a save.
- **Boot, per tenant — `startup/init.js`** takes no pool. Once per
  `tenant.all()`, inside `tenant.run(t, …)`: the read-only and report pools
  are created (`getRoDb(t)`, `getReportDb(t)` — a require, no I/O; this is
  what puts `startup/dbReport.js`'s least-privilege / fallback line in the
  BOOT log, a documented deploy check), then the storage-provider read
  (`documentSourceService.refreshConfigured`, moved here from `server.js`; its
  cache is one value per tenant, set for the tenant of the handle) — both on a maintenance
  revision too — then the custom-field reconcile, on `getDb(t)`. A throw or a
  rejection for one tenant does not stop the next; it is logged with the
  tenant and raises `boot_step_failed` on the platform sink (`warning` for a
  dead-socket error, else `error`).
  KNOWN LIMIT for more than two tenants: `fieldDefReconciler.scheduleReconcile`
  coalesces into ONE process-wide follow-up slot, so a third tenant's boot
  reconcile would replace the second's (still to be keyed; T5 made only the
  reconcile's LOCK per database).
- A tenant with no database is stopped AT THE REQUEST ENTRY (T8c, below): its
  host list and settings cannot load, so the entry answers 503 + `Retry-After`
  and nothing behind it runs. The `req.db` middleware is the second line, for
  a tenant that loses its database AFTER it loaded (its credentials withdrawn
  between refreshes, while its cached list and settings still stand): `getDb`
  throws, no later middleware or handler runs, the answer is the error
  middleware's 500 `internal error`, and the alert names the tenant. What is
  mounted ABOVE that line still answers for such a request — `express.static`
  (the shell's files), the build stamp, and `pageHostMiddleware` when the host
  is a landing or portal host (it asks `tenantDb` itself, on first need).

**Config per tenant (T3) — `lib/firmConfig.js`, `lib/publicHosts.js`.** One
cache per tenant (a map keyed by tenant id), each loaded for an EXPLICIT
tenant: `refresh(t)` asks `tenantDb.getDb(t)` and writes `t`'s entry, and
nothing in a loader, its `.then` or its timer reads the ambient (a
single-flight load runs in its first caller's context). TTL, fail-open and the
host list's time limit are per tenant and unchanged.
- **Whose values a reader returns**: no signature changed. `cfg()` / `cfgList`
  / `cfgJson` / `publicUrl*` and every `publicHosts` reader answer for
  `tenant.currentOrOnly()`: the ambient; with none, the registry's ONLY tenant;
  with none and more than one tenant, a throw (`NO_TENANT`). That is NOT a
  default tenant — it answers only while there is nothing to choose between,
  and stops the day a second tenant is registered. `lib/tenant.js` counts the
  no-ambient answers by call site (bounded) and logs ONE line per new site,
  `[tenant] no ambient: <file>:<function>`; `noAmbientSites()` returns the
  tally. The tally is off unless the process turns it on:
  `tenant.countNoAmbient(true)`, called by `server.js` at load and by nothing
  else — a script or a jest run never counts or prints. Those lines are the work list for T4/T7: each is a read
  that will throw with two tenants. `currentOrOnly` has four callers: the two
  caches, the last line of `tenantDb.tenantFor` (T4, below) and
  `lib/tenantDefaults.js` (next bullet), sweep-pinned line by line — nothing
  else may use it.
- **A literal default is the implicit tenant's only** (`lib/tenantDefaults.js`,
  T8d-1). Where a missing setting used to fall back to a 4LSG value in code —
  the app URL, a sender address, the firm's name, phone and logo, its own-domain
  list, a pinned credential id — the site reads
  `cfg(k) || implicitOnly(LITERAL, k)`: the literal for `tenant.implicit()`,
  `null` (one warning per tenant and key, never the literal) for any other,
  the tenant decided exactly as `cfg()` decides it. `implicitOrThrow` is the
  same question for a site whose own failure path is a throw
  (`TENANT_SETTING_MISSING`, `.setting`, `.tenantId`). On null the site fails
  closed its own way: no link (the document-request message leaves its portal
  sentence out and warns the sender — never a link with no host), a send
  refused for want of a sender, a matcher that matches nothing, a page without
  the firm's block. The tenant loses that value and nothing around it: a page
  that must load still loads (`/api/firm-data` gives `publicUrl: null`, the
  video page a canonical that is the path alone, `{{firm.public_url}}` null), a
  client upload with no `app_url` loses its notice and keeps its log row and
  task, and an AI call with no credential answers `no_auth` as an empty
  credential does. "Missing" includes "not loaded yet": `cfg()` is synchronous,
  so the process entry primes `firmConfig` for a tenant before serving it.
  Tenant 1 is unchanged byte for byte. `tests/tenantDefaults.sweep.test.js` fails on a new 4LSG
  literal in a code line under `lib/ routes/ services/ startup/ server.js` that
  is neither behind the helper nor a classified row. `implicitElse(LITERAL, k,
  own)` is for a site whose literal was the WHOLE default (no setting was read
  there, and for tenant 1 none is read now — `validate_case_trustee`'s dry-run
  addresses): the literal, or for another tenant what `own()` answers, else
  null. The sweep also knows a user id written as a default (`…_to = 6,`); its
  `A-open` rows — lines still unguarded, a count that only goes down — are two
  user ids in `services/courtExecutor.js` (the court-event provider, the Show
  Cause task's fallback assignee).
- **Four more defaults that were the first firm's** (T8d-4), each unchanged for
  the implicit tenant. The provider of an appointment nobody named one for:
  `apptService.createAppt` gives the implicit tenant user 1 and refuses any
  other tenant with a 400 (`Missing appt_with`) before any database read — there user 1
  is the platform operator; `create_appointment` and
  `calendarWriteService.schedule` hand `undefined` on and let it decide. The
  marketing footer (`lib/complianceFooter.js`): the statutory debt-relief
  wording when `marketing_debt_relief_statement` is blank, and the refusal
  over a missing `firm_attorney_name`, are the implicit tenant's; another
  tenant gets its own text or no such line, and is still refused without a
  sender name, a postal address or an unsubscribe link. The "Advertisement"
  line is the one default every tenant has, and every tenant can leave it
  out (T8d-5): the setting `marketing_ad_label_off`, only when exactly
  `'1'` — the flag is named for the exception, so a box never ticked reads
  true on the settings page and a value restored to never-set (the page
  writes `''`; no route deletes a row) sends the label. A blank
  `marketing_ad_label` is still "Advertisement". Left out:
  `firmValues().ad_label` is null and `complianceFooter.firmOmit()` is
  `['ad_label']`, which `campaignService.marketingSender` and
  `brandService.marketingValues` hand on as `omit` and the send-start
  snapshot keeps (an unbranded snapshot has an `omit` key only then) — the
  mechanism of a brand's "none", so the snapshot reader has no new rule. A
  brand on "the firm's" for that line follows the setting; its own text is
  shown whatever the setting says. Storage
  (`lib/storageDefaults.js`): writers ask `storageDefault(key)` at the point of
  use — the implicit tenant's `STORAGE_DEFAULTS`, any other tenant's
  `PLATFORM_STORAGE_DEFAULTS` (`/Unsorted/…`, `/Cases/{{number}} -
  {{lfm_name}}`); never read `STORAGE_DEFAULTS` for a path, never keep the
  answer at module scope. Closed days: seeded `[]` (the starter rows, above).
- **A notice carrying a tenant's data goes to that tenant or nowhere** (T8d-3).
  The password reset (`routes/auth.password.js`) resolves its sender, link
  base and IT address BEFORE it looks anyone up or stores a token: a tenant
  other than the implicit one with no `email_automations` or no `app_url`
  gets the generic answer, no token, no mail, and one row a day in its own
  alert list (`password_reset_unavailable`); the link's host is the `app_url`
  setting, never a request header — and for another tenant only its ORIGIN
  (`tenantDefaults.ownAppUrl`: parsed, https only, no user or password; a
  path is dropped; anything else is `TENANT_SETTING_INVALID`, refused the
  same way as a missing one; the issue report's Support Inbox link uses the
  same helper; the implicit tenant's value is used as written); with no
  `email_it` the "reset requested" notice is not sent. The new-AI-app-connection notice and `rc_renew`'s
  "subscription removed" notice write the same text to the tenant's own
  `system_alerts` when it has no sender or no IT address; the court digest
  leaves the IT copy out; a `validate_case_trustee` dry run has no default
  task recipient and mails no summary. Never tenant 1's mailbox, sender, host
  or user id.
- **A notice to the platform operator** (`lib/operatorNotice.js`, T8d-3; Fred
  2026-12-24): `POST /api/alert/it`, a new feature request or a staff comment
  on one, and an issue report go to the operator for EVERY tenant. WHO THE
  OPERATOR IS has one answer, `noticeOwner()` (R3), asked at each notice and
  never kept: the environment-wired tenant (the firm) unless env
  `OPERATOR_NOTICES` is exactly `platform` AND the platform tenant can be had
  at that moment — `platformDb.platformNow()` (the sink's own test: known,
  active, a pool handed out) and its settings read at least once. The switch
  is its own, not `ALERT_SINK` (a critical alert texts, and the platform
  tenant needs a phone line first), read per call, and is set to `platform`
  in production since 2026-12-31; any other
  value leaves the wired tenant and is logged once. Platform wanted and not
  to be had → the wired tenant is the operator for that notice (delivered by
  the firm beats not delivered): one log line per change and one
  `operator_notice_fallback` alert a day through the alert sink, a code only
  (`no_platform_tenant`, `not_active`, `no_handle`, lib/tenantDb's reason,
  `settings_not_loaded`), warning then error after 15 minutes; the two boot
  states are not told inside 2 minutes. There is no timer: the clock is read
  when a notice is sent, so the alert is raised by the first notice after
  that time and never if none follows, and two faults with no notice between
  them are one fallback. No setting is new: the operator's `email_it`, its
  `email_automations` (`alert_from_email` first for the alert route), its SMS
  line and list, its closed hours, its mail credentials and `email_log`.
  `asOperator(db, fn, { kind, platformOnly? })` runs `fn(db, null)` in place for the operator itself
  (the firm with the switch unset: unchanged byte for byte) and, for another
  tenant, `fn(<the operator's handle>, origin)` inside `tenant.run(operator)`
  — `wiredDb()` for the wired tenant, the handle `platformNow()` gave for the
  platform tenant — so every read in
  `fn` answers for the operator and none of the caller's settings decides
  where the notice goes. While the platform tenant is the operator THE FIRM
  IS ANOTHER TENANT (Fred's ruling): named, budgeted and answered with the
  fixed sentences below; and the 4LSG literals behind `lib/tenantDefaults.js`
  and the env fallbacks answer null in `fn`, so a platform tenant with no
  `email_it` / sender row mails nothing, and a critical alert is mailed and
  NOT texted when it has no `alert_critical_sms_to` or both line settings
  are empty (a noted skip, 200) or when `sms_staff_from` names a number that
  is not one of its `phone_lines` rows (the send is attempted and fails:
  502, "sms to the operator failed") — never the firm's line either way.
  With it as operator all the firm's session keys and the MCP alert tool
  share ONE budget of 30 `alert` notices an hour per instance (`BUDGET`), on
  top of each root key's 10. `scripts/tenantNoticeReadiness.js --database <schema>`
  is the read-only gate before the switch (texts missing is its NO-GO);
  `ref/TENANCY_RUNBOOK.md` "Moving the operator's notices". R3 moves the
  MAIL and the texts only: a report or request is still stored in its own
  tenant's database and read in that tenant's Support Inbox.
  `mark(origin, mail)` puts `[tenant <id> <slug>]` in
  the subject and "From tenant <id> (<slug>)." at the top of the body. What is
  the caller's own stays outside `fn`: its audit row, its stored report, its
  rate limit, the Support Inbox link (built from ITS `app_url`; none → the
  report is filed and `emailed:false`). A feature request's mail to its
  SUBMITTER is the tenant's own (its sender, or no mail). A throw — the
  operator's handle unavailable, no tenant in context — sends nothing and never falls back
  to the caller's settings (`/api/alert/it` → 502). Two limits on another
  tenant, neither on the operator's own calls. BUDGET: 30 notices an hour per
  origin tenant and kind (`alert` / `feature` / `issue` / `alert_report` / `alert_auto`), counted in memory
  per instance before `fn` runs; over it `asOperator` throws
  `OPERATOR_NOTICE_BUDGET`, nothing is sent, the request itself still
  succeeds where it did (a filed report says `emailed:false`; the alert route
  is a 502). NOTHING OF THE OPERATOR'S COMES BACK: what another tenant's
  caller is told and what is written to ITS `admin_audit_log` / its report
  row are fixed sentences ("email to the operator failed", "sms to the
  operator failed", "sms to the operator skipped", "held", "the operator
  could not be reached") — the provider's error, the operator's numbers,
  which of its settings is missing and its closed hours go to the server log
  only.
  HELD IS NOT SENT: while the operator is closed its mail service stores a
  notice and answers `{ held: true }`. An issue report then keeps
  `emailed_at` NULL, stores `email_error` "held: …" (the reason and the time
  for the operator's own caller; "held: the notice goes out when the operator
  reopens" for another tenant) and answers `emailed:false, held:true`;
  nothing stamps `emailed_at` when the stored notice later goes.
  KIND `alert_report` (tenancy E1; `ref/plans.md` R2c, the ruling's first
  thing): `POST /admin/system-alerts/:id/send-to-operator`
  (`routes/admin.systemAlerts.js`, the page's own superuser guard, no body)
  mails ONE row of the caller's `system_alerts` — title, message, context,
  the group's first / last seen and count, who sent it, the app build — to
  the operator's `email_it` from its `email_automations` (settings only: no
  literal, no env), plain text, purpose `later`, and then stamps
  `sent_to_operator_at` / `sent_to_operator_by` with one conditional UPDATE
  (`… AND sent_to_operator_at IS NULL`). Once per alert: 409 `already_sent`
  by the stamp, 409 `in_flight` for a second request in the same process;
  across instances a second mail is possible and the stamp is written once.
  400 `is_operator` when `fn` is handed no origin (the caller IS the
  operator — a caller never asks `noticeOwner()` itself), 429 `budget`, 502
  `failed` (nothing stamped), 503 `no_columns` on a schema where
  `scripts/systemAlertsSentToOperatorMigrate.js` has not run — the list
  (`GET /admin/system-alerts`) reads around the missing columns and answers
  `operator_send:false`, and the page then draws no button. A held notice
  is stamped WHEN IT IS QUEUED, not when it goes out, answered `held:true`,
  and can still be sent only once; a mail that left with a stamp that
  failed answers 200 `recorded:false`, and the page then says not to send
  again and draws no button for that row while it stays open. Every refusal
  is `{ error, code }` with a fixed sentence. The subject is one header
  line: whitespace collapsed, control characters removed.
  NEVER BY THE FALLBACK: the notice is sent with `asOperator`'s
  `platformOnly: true`. While `OPERATOR_NOTICES` says `platform` and the
  wired tenant answers in the platform tenant's place, `asOperator` throws
  `OPERATOR_NOTICE_NO_PLATFORM` before `fn` and before the budget — for
  every caller, the wired firm included — and the route answers 502
  `failed`, nothing sent, nothing stamped (audit `rejected_no_platform`):
  one law firm's alert text is not mailed to another firm. With the switch
  unset the wired tenant is the operator by design and the option changes
  nothing. Two notices pass the option: this one and `alert_auto`.
  KIND `alert_auto` (tenancy E2; the ruling's second thing): while a firm's
  own setting `alert_auto_send_to_operator` is exactly `1` (read from its
  database at each sweep; no row = off; kind firm, home firm, routing,
  `edit: 'su'` (§32) — a superuser's to switch, on the Firm page, signed in
  as themselves with step-up; the route stores exactly `0` or `1`; every other
  writer refused; an `alert_` key, so refused to a sealed run; the SU db
  console still writes it and leaves no version row), the LAST step of its
  `runErrorSweep` (`lib/alerting.js` `_autoSendToOperator`; not on a dry
  run; after the digest and the heartbeat, whatever the digest did) mails
  ONE notice: its `system_alerts` rows of severity `error` / `critical` with
  `sent_to_operator_at IS NULL` and `created_at` inside 24 hours, `ORDER BY
  created_at, id LIMIT 20`, built by `lib/alertReport.js` `autoMail` (the
  module that also builds E1's mail: same fact lines and sections; message
  4,000 characters, context 2,000, the text at most 120 KB — an alert that
  does not fit is left out WHOLE and counted as waiting). To the operator's
  `email_it` from its `email_automations`, plain text, purpose `later`,
  subject `[YisraCase] Alert report (automatic): N alert(s)`, `platformOnly`.
  BEFORE the mail, a write probe over the same ids (`SET sent_to_operator_by
  = NULL … AND sent_to_operator_at IS NULL`, which changes nothing): if it
  throws — writes refused, a row locked past the lock wait — nothing is sent
  (`failed`). Without it a stamp that could not be written would have every
  sweep mail the same rows again for 24 hours (about 96 times; four sweeps an
  hour never reach the 30-an-hour budget); what is left is a stamp failing
  after a probe that passed (`sent_unrecorded`, an error line each sweep).
  THEN one conditional UPDATE over exactly the ids in the text:
  `sent_to_operator_at = UTC_TIMESTAMP(), sent_to_operator_by = NULL …
  AND sent_to_operator_at IS NULL` — a NULL person with a date IS the
  automatic mark (the page: "Sent to operator automatically <date>"); a held
  notice is stamped when queued. ONE AT A TIME PER DATABASE: the read, the
  mail and the stamp run under the named lock `alert_auto_send:<schema>`
  (`lib/dbLock.js`, no wait; the expression is `lib/alertReport.js`
  `SEND_LOCK`). E1's route takes the SAME lock, no wait, around its read,
  mail and stamp and answers its 409 `in_flight` when it is taken — so a
  hand send and the automatic notice never mail one alert together, and hand
  sends from one database go one at a time. The job claim serializes ordinary ticks, but a
  sweep past the runner's 15-minute recovery window is queued again and the
  internal function can be run by hand; a sweep that finds the lock sends
  nothing (`busy`). IT NEVER FAILS THE SWEEP AND NEVER CALLS `alert()`: no
  platform, budget, mail error, missing columns, lock busy → nothing sent,
  nothing stamped, heartbeat untouched, one log line, and a code in the
  sweep's answer (`operator_auto: { code, sent, … }`: `sent`, `none`, `busy`,
  `is_operator`, `no_platform`, `budget`, `no_columns`, `failed`,
  `sent_unrecorded`). An alert row about a failed send would be an error
  alert the next sweep tries to send. The operator's own tenant: `fn` gets no
  origin, nothing is sent, nothing is logged. `sent_unrecorded`: the mail
  left and the stamp failed — an error line, and the next sweep sends those
  rows again.
  A sealed code run is ASKED before the route (kind `notify`, its own
  words, `ask: true` in `lib/codeRunRules.js`) — a fourth asked exception,
  the arc manager's stricter default of 2026-12-31, not one of the owner's
  three; the other `notify` routes are not asked.
  An issue report's notice is sent with purpose `later` (a person filed
  it: it waits only while the operator is closed); `GET /api/issue-reports`
  leaves a held row (`email_error LIKE 'held:%'`) out of `never_emailed`,
  the Support Inbox marks it "held", and the shell's dialog says "Saved —
  it will be delivered when support reopens".
  The helper lives beside `lib/tenant`, not in `firmConfig`, because suites mock
  `firmConfig` with partial factories.
- `invalidate()` / `prime()` (and `publicHosts.ready()` / `isReady()`) act on
  the caller's tenant, or on `t` when one is passed; a non-registry object is
  refused. `server.js` primes the host list once per `tenant.all()`.
  `publicHosts.forTenant(t)` is the ONE code path — a frozen object of every
  reader bound to `t`; the module-level readers are wrappers that pick the
  tenant and call it.
- **The firm's time zone (T8d-2)** is a tenant's value read at the point of
  use: `lib/firmTime.js` `firmTz()` (the ambient tenant, by `cfg()`'s rule) and
  `firmTzFor(t)`. Source: the row `firm_timezone` when it is a zone both Luxon
  and `Intl` accept; else — the implicit tenant ONLY — env `FIRM_TIMEZONE`,
  else `America/Detroit`. Any other tenant with no valid row gets a coded
  throw, never a default: `FIRM_TZ_NOT_LOADED` while its settings have not
  been read, `FIRM_TZ_UNSET` once they have. Whatever enters a tenant other
  than the implicit one awaits its settings first (T8d-3): the request entry
  `firmConfig.ensureLoaded(t)` (else 503); the tick fan-out
  (`lib/tickFanOut.js`), the boot steps, a tenant the registry adds later and
  the maintenance spool warmup (`startup/init.js`) `firmConfig.loadedWithin(t)`
  — bounded (10 s, or the tick's per-tenant wait when smaller), and a tenant
  whose settings cannot be read is SKIPPED and reported by code
  (`TENANT_SETTINGS_NOT_LOADED`), never run unloaded (two boot steps read no
  setting and do not wait: the read-only/report pools and the storage
  provider read). A failed read is not repeated by `ensureLoaded` for 5 s
  (`FAIL_BACKOFF_MS`), and a read with no answer after 30 s
  (`INFLIGHT_MAX_MS`) is abandoned and counted as failed — neither applies
  to the implicit tenant, which is never waited for. Another tenant's failed
  read is logged by tenant id and error code, never its text. A new way into
  a tenant does the same. The key
  is console posture (read-only in Config → System). `firmConfig.rowState()`
  is that module's one door into the cache. Every call site asks it per call
  — never capture the answer at module scope; `tests/firmZone.sweep.test.js`
  fails on an env read or a zone name anywhere else under `lib/` `routes/`
  `services/` `startup/` `server.js` that is not a classified row. SQL takes
  the zone as a bound parameter (`CONVERT_TZ(NOW(), 'UTC', ?)` ← `firmTz()`),
  never spelled in the statement; the `after_contact_update` DB trigger that stamps `log_date`
  still spells `America/New_York`.
- **Platform config**: the front door decides BEFORE a request has a tenant
  (the host that selects the tenant is believed only once the mode and the
  secret are known), so everything it reads is the platform's, read for
  `tenant.implicit()` BY NAME: `firmConfig.platformCfg(key)` (keys
  `front_door_mode`, `front_door_secret`, `front_door_secret_prev`, `app_url`
  — any other key throws; its caller, `lib/frontDoor.js`) and
  `publicHosts.forTenant(tenant.implicit())`. `cfg('front_door_*')` THROWS;
  `cfg('app_url')` stays an ordinary tenant read everywhere else.
  The same reader holds the operator's two PROCESS switches,
  `custom_code_child_process` (read by `lib/job_executor.js`) and
  `hook_async_ack` (`routes/api.hooks.js`, `routes/pageLanding.js`): one
  process serves every tenant, so they are read from the wired tenant's rows
  whichever tenant's step or hook it is, and `cfg()` / `cfgFor()` /
  `rowState()` THROW on them. A tenant's own row for either key is ignored:
  a tenant superuser can write any row of its own `app_settings` (the SU
  console), and `custom_code_child_process` = `'0'` is the in-process path
  whose `vm` escape reaches `process.env`. Unread (the wired tenant's
  settings not loaded) is not `'0'`: the child runs, the receiver acks first.
  The operator's own `'0'` for `custom_code_child_process` reaches the WIRED
  tenant's steps only (`firmConfig.callerIsWired()`; a step with no nameable
  tenant counts as not wired): the legacy path does not exist for another
  tenant.
  A new switch over the PROCESS (where code runs, what the whole service
  does) joins `PLATFORM_ONLY_KEYS` in `lib/firmConfig.js`, never an ambient
  `cfg()` (`tests/operatorSwitches.tenants.test.js`). `platformCfg` is the
  one place that says the operator's settings are the wired tenant's. Consequence
  until `yc_master` (T8): the gate knows the implicit tenant's hosts only, so
  another tenant's host reads `unknown` — 421 in accept and enforce alike, the
  closed direction (`tests/frontDoor.tenants.test.js`).
- **The force-update floor** (`min_client_build`, `lib/appBuild.js`) is a
  platform value: one build, one floor. `refreshMinBuild()` / `getMinBuild()`
  take no handle (one passed the old way throws) and read `wiredDb()`
  (`lib/platformDb.js`: the wired tenant's row, by that name — not the alert
  sink's handle).
- **The health probe** (`GET /api/healthz`, `lib/healthProbe.js`) answers
  for the database of the host it is asked on: `check(req.db)` — the
  wired tenant's handle (or none: loopback, the maintenance path) is `SELECT 1`
  on `platformDb.wiredDb()`; another tenant's handle is probed itself, with its own
  cached answer (a WeakMap by handle), so a tenant's host says `down` when
  ITS database is and never reports another's. No ambient read, bounded 3 s
  (query timeout + race), cached 15 s, one probe in flight per database.
  200 `{"status":"ok"}` / 503 `{"status":"down"}`, nothing else; no alert
  (`res.locals.healthzDown` — `lib/responseObserver.js` skips it); open under
  `MAINTENANCE_MODE`; app host only. `/api/version` answers 200 with the
  database down — it is not a health check. Uptime check: INFRA_GCP §2.
- `pageHostMiddleware` ends a request in the error middleware (500) when the
  host list has no tenant to be read for (`NO_TENANT`) — its fail-open to the
  app would be a guess.
- Tests: `_test({ db | rows })` with no `tenant` is the implicit tenant's, as
  before; `_test({ tenant, … })` names another. Under jest a cache asks for no
  handle unless one was injected (unchanged); a suite that has MOCKED the pool
  modules and wants the production lookup says `_test({ viaTenantDb: true })`
  (`appBuild`: `viaPlatformDb`) — the sweep refuses that flag in a suite that
  does not mock them.

**Tokens belong to a tenant (T6) — `lib/tokenTenant.js`** (its header is the
contract). ONE `JWT_SECRET` signs for every tenant (Fred, 2026-12-19), so the
tenant is IN the token: claim `tn` = the registry id (a number), written by
`stamp(payload, tenant)` at every mint and compared by `check(payload, tenant)`
at every verify with the REQUEST's tenant. That module is the only file that
spells the claim; `tests/tokenTenant.sweep.test.js` holds the exact lists.
- **Mints (5)**: `/login` 24 h, View-as start 30 min, View-as mode switch (the
  replaced token's `exp`), the portal PIN token 90 d / 12 h, SU elevation
  15 min. Every one carries an expiry — the sweep refuses a `jwt.sign` without.
- **Verifies (4)**: `jwtOrApiKey`, `requireAuth` staff, `requireAuth` contact,
  `verifyElevationToken(token, userId, tenant)`. A token of another tenant is
  an INVALID token: the site's bad-signature answer byte for byte — status,
  body, headers, and at the staff sites the `jwt_api_audit_log`
  `invalid_token` row, written to the request's tenant — plus one log line,
  `[auth] token of tenant <a> on tenant <b>` (ids only). A claim of the wrong
  type (`'1'`, null, 0, an object) is a mismatch, not "no claim".
- **MACs keyed on `JWT_SECRET`**: the upload ticket (`lib/uploadTicket.js`
  `sign(payload, ttl, tenant)` / `verify(ticket, tenant)`) and the booking
  form signature (`routes/booking.js` `signTs` / `sigValid`) sign
  `tokenTenant.macInput(tenant, text)` — the tenant id framed in front — so one
  tenant's MAC is a bad signature on another. `pin_hash` and the video
  `ip_hash` are unchanged: stored in, and compared within, the tenant's own
  database.
- **The tenant is always handed in**, never read from the ambient: `req.tenant`
  at a route or middleware (`tokenTenant.ofRequest(req)` at a mint,
  `checkRequest(payload, req)` at a verify), a `tenant` argument in a function
  (`mintElevationToken(userId, tenant)`, `portalAuth.verifyPin(db, {…, tenant})`,
  the ticket and booking signers — resolved by `tokenTenant.ofArgument`).
  Casey's tool ctx carries it (`ctxFromRequest`, `routes/mcp.js` `toolCtx`:
  `tenant: req.tenant`) for `whoami` and the turn's context block. No tenant:
  a mint THROWS (TypeError — `/login` answers its 500), a verify answers
  invalid and logs `[auth] no registry tenant at a token check (<route>)`;
  an elevation is never judged tenant-blind (false).
- **Tokens from before T6 carry no claim**: accepted on the implicit tenant
  ONLY (`legacyAllowed`), as is a MAC of the old shape. No date: every token
  the app ever minted expires by its own lifetime, the longest in 90 days, so
  the branch is dead code 90 days after T6 deployed. Deleting it needs a
  shared test mint helper first (some 94 test files sign staff tokens by hand
  with no claim).
- **The one jest-only branch in auth code**: ~190 suites mount a router on a
  bare app, with no `req.tenant`. Under jest (`NODE_ENV=test` AND
  `JEST_WORKER_ID`) AND while the registry holds ONE tenant, an ABSENT tenant
  resolves to the implicit one — one expression, in the module's `resolve()`.
  A tenant that is present but not a registry tenant is refused everywhere. A
  suite that registers a second tenant gets no allowance: it sets `req.tenant`
  (or passes `tenant`) itself.
- The implicit tenant's id (1) is now inside live tokens: `yc_master` (T8)
  must register 4LSG under id 1.

**Named locks are per database (T5) — `lib/dbLock.js`** (its header is the
contract). `GET_LOCK` names are global to the MySQL SERVER, so every lock the
app takes is `<base>:<schema>`, the schema being `DATABASE()` evaluated in SQL
on the connection that takes the lock — never a tenant object, the ambient or
config. A name over 64 characters becomes `#` + 63 hex of SHA-256 over the
whole name, schema included (a base may not start with `#`, so a hashed name
never equals a plain one); no default schema → a NULL name → `GET_LOCK`
refuses. Every lock is ONE name: no app site (lib/ routes/ services/
startup/) takes a bare (unsuffixed) name — the front-door operator scripts
take server-wide names on purpose — and
`lib/dbLock.js` cannot send one — a bare name is the lock two tenants'
databases on one server would share. Key tasks and the custom-field reconcile
send `getLockSql` with `nameParams(base)` and release with `releaseName`;
enrollment (`seq_enroll_…`), booking and manage (`book:<provider>`), pipeline
advance (`pipeline_case_<id>`) and the OAuth refresh (`oauth_refresh_<id>`)
call `acquire` / `release` on ONE connection. A `GET_LOCK` that THROWS (as
opposed to answering 0 or NULL, the ordinary busy answer) may have been
applied on a live connection: `acquire` marks the error `dbLockMayBeHeld`,
and the connection is destroyed as after a failed release: by booking and
manage always, by enrollment and OAuth only when it is one THEY pinned from a
pool (a connection handed in by the caller is left to the caller). A RELEASE_LOCK answering anything but 1 (0: another session
holds it; NULL: nobody does) is a FAILED release (`DB_LOCK_NOT_RELEASED`), and
the site's release-failure policy applies: enrollment, OAuth, booking, manage
and the reconcile destroy the connection; pipeline and key tasks swallow it. The two older expression takers stay —
`commsArchiveCommon.acquireLock` and `mailboxIngestService.acquireLock` — and
every expression handed to them names `DATABASE()`: the sweeps' (and
`commsArchiveAdmin`'s copies), which hash a schema over 32 characters, and
`mailbox_ingest` / `sms_consent_sync` / `phone_outbound_sync`, which are
`dbLock.literalExpr` (byte-identical to their old `CONCAT` wherever that fit
in 64; an over-long one, an error before, is hashed). Exact lists:
`tests/dbLock.sweep.test.js` (which also refuses any file naming the T5
rollout's double take). `oauthService` takes and releases its
lock on a pinned connection since T5 (before, through the pool, the
RELEASE could land on another session and leave the lock on an idle one); a
failed release destroys that connection, and every provider POST (refresh,
code exchange, revoke) is bounded by `PROVIDER_POST_TIMEOUT_MS` (30 s, headers
and body; a timeout fails as a network error does). MySQL folds lock names to lower case
(8.4, measured): two schemas whose names differ only in letter case would
share every lock. Real engine: `tests/dbLock.mysql.test.js`
(`YC_T5_LOCK_MYSQL_URL`, judged at module scope by
`tests/helpers/twinUrl.js` — explicit non-3306 port, no socket, a `*_test`
name — or skipped with nothing connected; it drops only what it created).

**Doorbells and ticks know their tenant (T7)** — `lib/doorbellTenant.js`,
`lib/tickFanOut.js` (their headers are the contracts).
- **A task says whose it is.** Task ids collide across tenant databases, so a
  Cloud Task is NAMED for its tenant (`d-t<tenant>-<job>-<due>`,
  `de-t<tenant>-<id>`, `he-t<tenant>-<id>`, the spool's
  `hs-t<tenant>-<spool id>`) and carries `x-yc-task-tenant: <tenant id>`.
  `lib/taskQueue.js` `_enqueue` and `lib/hookSpool.js` `put` read the ambient
  tenant once, at the top (`tenant.ambientOrSoleOrNull` — their only
  callers), and take the URL and the key from THAT tenant's rows by name
  (`firmConfig.cfgFor(t, key)`). No ambient: one tenant → that tenant,
  counted; two → no task (the row rides the cron), and `put` rejects.
  `CLOUD_TASKS_TARGET_URL` is NOT set: a task goes to its tenant's `app_url`.
  Set, every task would reach one host and all but that host's tenant's
  would be refused.
- **The handler checks; the host still selects.** The four task handlers
  (`/process-job/:id`, `/process-domain-event/:id`,
  `/process-hook-execution/:id`, `/internal/hook-replay`) call
  `doorbellTenant.refused(req, res, kind)` before they read a handle. Another
  tenant's task: no row touched, **200** (a retry could never succeed) with
  `refused: 'task_tenant_mismatch'`, one alert on the platform sink grouped
  by kind. A refused SPOOL task was the only copy of its event: its payload
  is written to the log first (`REFUSED spooled event <id>`), as the
  dropped-no-hook line is. NO header (a task from before T7): accepted on the
  implicit tenant only, with no end date — the paused spool queue can hold
  one for 31 days.
  A new task handler joins that list and `tests/doorbellTenant.sweep.test.js`
  in the same slice.
- **One Scheduler tick, every tenant.** `/process-jobs` and `/mailbox-ingest`
  ask `tickFanOut.plan(req, tick)`: with two or more registry tenants, on the
  implicit tenant's host, from the internal key or a machine key holding the
  `tick.fanout` scope (`lib/capabilities` `MACHINE_KEY_SCOPES` — yck_ keys
  only, explicit, never a session key's or a child's), the pass runs once per
  tenant, in registry order, awaited, each inside `tenant.run(t, …)` on
  `tenantDb.getDb(t)` — never on `req.db`. A staff token never fans out; a
  key without the scope runs the implicit tenant only and raises
  `tick_no_fanout` (grouped per tick). A tenant's throw or timeout is caught
  and alerted (`tick_tenant_failed`, grouped by tick and tenant; a warning
  for a first transient failure or timeout, an error for a second in a row)
  and does not stop the next. The platform sink gets a CODE and the tenant's
  id; the failure's text is written to that tenant's own database — one row,
  not two, for the sink's owner (the implicit tenant). The answer's top level is the implicit tenant's own result,
  and a 500 still means ITS claim failed; `tenants: [{id, ok, …}]` is the one
  new key, only when more than one ran, errors as codes. With one tenant
  `plan()` is null before it looks at the request: one pass on `req.db`, no
  timer.
- **A timeout is a wait, not a stop.** Per-tenant wait: `/process-jobs`
  min(240 s, 840 s / N) against the job's 900 s deadline; `/mailbox-ingest`
  a run budget plus 30 s, the run budget ROLLING FORWARD: worked out when each
  tenant's turn starts, max(20 s, what is left of `MAILBOX_INGEST_BUDGET_MS` /
  the tenants still to run), so a tenant with no mailboxes leaves its time to
  the ones after it (`tickFanOut.runAll` takes the wait as a number or as a
  function asked per turn; the whole tick's bound is unchanged,
  `tests/mailboxIngest.fanOutBudget.test.js`). `runJobPass` cannot be
  cancelled: past its wait the loop moves on and the pass keeps running, so
  two tenants' passes can overlap in one process; its unfinished rows come
  back through the 15-minute recoveries. `ref/plans.md` holds the real fixes.
- Nothing a tick or a doorbell runs may depend on the ambient being the
  REQUEST's: a chore takes its handle from the loop. The mailbox Refresh
  throttle is one bucket per tenant; `taskQueue`'s one-shot "off" warning is
  per tenant, its "no tenant" warning once per kind of task.

**Caches answer per tenant (T4a: the auth path)** — one helper, two doors.
- **`tenantDb.tenantFor(db, what, { tenant, strict })`** is the ONE answer to
  "whose cache entry is this" for a cache that is handed a db: the tenant the
  caller names (a route passes its request's), else the tenant the handle was
  handed out for, else the ambient; any two known and different →
  `TENANT_MISMATCH`. With none — a transaction connection or a test's fake db
  outside any `tenant.run` — the registry's only tenant while it holds one
  (counted in the no-ambient tally under `tenantFor:<what>`; the site logged
  is the code that called the cache: a cache passes its own public function
  as `caller`, or its file as `from` when several public functions reach the
  call — every frame of that file is then skipped), `NO_TENANT` once it
  holds two. `strict` never
  takes the one-tenant answer (`reportService.execute`, unchanged). A cache
  calls it BEFORE its first await and never inside a single-flight loader.
  Callers are an exact list (`tests/tenantCaches.sweep.test.js`).
- **`rateLimiter.tenantKey(req, key)`** → `t<id>:<key>` is the bucket of any
  throttle keyed by a row id (a user, a key): ids collide across tenants. The
  tenant is the request's, never the ambient; a request with none lands in
  the shared `t0:` bucket. Keyed so far: the SU limiter, `/api/alert/it`,
  `/mcp`, the comms archive's five limiters and its wrong-password lockout,
  and the internal key's refresh-on-miss throttle (which primes the
  request's tenant by name, `prime(req.tenant)`). A client-IP bucket needs
  none. T4b keyed the rest: Casey's turn limit, the mail and phone send
  limits, the report draft / preview limits, issue reports, the public
  form's per-case limits, and the three webhook receivers' limiters (hooks:
  slug + IP; email ingest and e-sign: the vendor's IP). Every `makeLimiter`
  limiter is called with a client IP or through `tenantKey` — an exact
  exception list in `tests/tenantCaches.sweep.test.js`.
- **Machine keys.** `apiKeys.lookup(db, rawKey, tenant)` caches by
  (tenant, key hash) and throttles `last_used_at` by (tenant, row id); both
  callers pass `req.tenant`; no registry tenant → null, nothing read.
  `invalidateCache()` clears every tenant's entries. Session keys (`ycro_`)
  have no cache — `lib/auth.readonly.js` reads the table per request.
- **`tick.fanout` is the platform tenant's to hold.** `machineKeyScopes(scopes,
  tenant)` — the mint and the scope edit hand it `req.tenant` — refuses the
  scope with a 400 for a key of any other tenant
  (`tickFanOut.grantableOn`), before anything is read or written; and
  `mayFanOut` refuses such a key at run time whatever its row holds, because
  the key a request authenticated with is a row of the host tenant's own
  table.
- **The hook credential-header union** (`lib/hookCredentialHeaders.js`) is
  one state per tenant — names, TTL and single-flight load — read on that
  tenant's handle; the receiver names `req.tenant`, `hookService` hands only
  its db (the drain runs inside `tenant.run(t)` on `getDb(t)`). A save
  invalidates every tenant's. Nothing nameable with two tenants is a throw,
  the caller's failure: an event is never stored with headers stripped by
  another tenant's list.
- **The write-path data caches (T4b, first cut).** All four ask `tenantFor`
  before their first await. `update_db` / `insert_db`
  (`lib/internal_functions/db.js`): the write-schema whitelist is cached by
  (tenant, table); its reader holds a TRANSACTION connection, which names no
  tenant, so the tenant is resolved from the handle the function was given,
  before the transaction opens. `fieldDefService`: defs and writable columns
  by (tenant, entity), with a generation per tenant: `bump()` clears every
  tenant's (the def mutations call it), `bump(tenant)` one tenant's (the list
  query's self-heal bumps only its own).
  `calendarTypeService`: one state per tenant — registry, options and the
  fail-soft last good copy (a failed load serves THAT tenant's last good
  registry, or an empty one); a loader returns the index it wrote, never a
  module variable read after the await; `invalidate()` drops the states, so a
  load that was out when an admin write landed is not cached (before T4b it
  was put back for the TTL); `_primeCache(rows, tenant)` /
  `_primeOptions(rows, tenant)` prime one tenant (named, else the ambient,
  else the only one). `documentSourceService.configured()` stays sync and
  no-arg: the ambient tenant's value, else the only tenant's; two tenants and
  no ambient is `NO_TENANT`. `refreshConfigured(db)` sets the value of the
  handle's tenant (boot passes `getDb(t)`) and no other; a failed or refused
  read keeps that tenant's current value (its last good one, else the
  default `dropbox`). None of `configured()`'s 16 readers runs in a stream or
  upload callback: each has the ambient exactly when its entry point does.
  `lib/apiKeys` `touched` is bounded (5000 entries; lapsed ones go first).
  `tests/tenantCaches.data.test.js`.
- **The other data caches and slots (T4b, second cut)**, same rule (the
  handle's tenant, else the ambient, asked before the first await):
  `brandService.getCached` keys `<tenant id>:<brand id>`;
  `hostRouteService.lookup` holds one state per tenant (Map, TTL, in-flight
  load, last good Map) and, never throwing, answers null — logged once per
  process per reason — when no tenant can be named; Casey's notes, the
  document relink inventory, the firm's phone numbers and the GCal free/busy
  results are per tenant; `fieldDefReconciler.scheduleReconcile` has a slot
  per tenant and its follow-up re-enters `tenant.run(t)` on the handle its
  trigger brought; `oauthService.refreshTokens` is in flight by (tenant,
  credential id); the GCal alert throttle, the portal card refusal gate, the
  video event-lost flag and the two admin `schemaReady` promises are per
  tenant. `firmConfig`'s ENV fallback applies to the implicit tenant only:
  another tenant without the row gets null. That fails closed where it is
  read by name: `lib/taskQueue.js` `resolveConfig` has no `apiKey` for such
  a tenant (and no `targetBase` unless `CLOUD_TASKS_TARGET_URL` is set), so
  no task is created and the row rides the 60 s cron; `lib/hookSpool.js`'s
  read gets null; `routes/admin.apiKeys.js` `rotateInternal` displaces the
  env key into the previous slot for the implicit tenant only.
  `tests/tenantCaches.data2.test.js`, `tests/tenantCaches.freebusy.test.js`.
- **New process-wide state is classified** (`tests/tenantState.sweep.test.js`):
  an exact list of every module-scope empty `new Map()/Set()/WeakMap()` and
  every module-scope `let` under lib/ routes/ services/ startup/, each marked
  T (held by tenant), P (the process's own) or O (open — tenant-owned and not
  keyed; the list is exact). A new one fails until its row is added. It does
  not see object-literal caches, factories or state on exports.
- A reset / invalidate seam clears EVERY tenant; a call that names no tenant
  under jest resolves through `tokenTenant.ofHolder` (the one jest allowance)
  or `tenantFor`'s one-tenant answer — a test that registers a second tenant
  names its tenant everywhere.

**The request entry (T8c)** — `lib/frontDoor.js` `tenantVerdict(req)` (its
header, WHICH TENANT, is the contract), judged twice: by the gate, which
refuses, and by `tenantEntry()`, which `server.js` mounts directly behind it.
In order: (0) a request that CARRIES the door header with a secret that does
not verify, in `accept` / `enforce`, once a second tenant object exists: 503 +
`Retry-After`, whatever the name (it would otherwise be judged on its raw Host
and served as tenant 1); with one tenant, unchanged. (1) a LOOPBACK SELF-CALL —
loopback socket, not from the door, carrying `x-yc-tenant: <id>`: the ACTIVE
tenant with that id (a suspended tenant's own in-flight self-call gets the 421), only when
`x-yc-tenant-proof` is this process's nonce (`lib/loopbackTenant.js`: 32
random bytes, memory only, never an env var / log / child argument;
`headersFor(tenant)` is called by the three loopback callers alone —
`services/mcp/tools.js`, `services/casey/tools/api_get.js`,
`issueReportPost.js`); anything less is refused. (2) THE NAME
(`tenantHostOf`: from the door `x-original-host`, else the raw Host; from
anyone else the raw Host only, in every mode): a tenant's name from the door
→ that tenant; a tenant's name NOT from the door → refused; a held name →
refused always. Mode `off` serves no non-implicit tenant by name, and refuses
when any of the three host headers carries another tenant's name. (3) nobody's
name → the implicit tenant and the gate's old judgement — except a loopback
call that names no tenant once a second tenant object exists: refused.
Invariants: every tenant refusal is the unknown-host 421 to the byte (the
reason goes to the log, one line a minute per reason and tenant) — FROM THE
DOOR a held name, a suspended tenant's and an unregistered one answer alike; a
DIRECT caller in `off` / `accept` gets that 421 for a registered or held name
where an unregistered one is served as tenant 1, so it can learn that a name
is in the registry (not whose), and `enforce` answers every direct request its
403 BEFORE the tenant judgement and shows nothing. The gate deletes both
headers, with the secret, from every request (the proof is also in the two
credential scrub lists, `lib/hookCredentialHeaders.js` and
`CREDENTIAL_HEADER_RE`). A non-implicit tenant is entered only when ITS
`publicHosts` list is loaded AND holds an active row and
`firmConfig.ensureLoaded(tenant)` resolved true — one 3 s bound per request,
else 503 + `Retry-After: 2`, an empty list or a failed settings read at once
— never the implicit tenant instead. Entered by NAME, it is entered only when
the request's name is an ACTIVE row of that tenant's own list, any role (the
name exactly as its `pageLanding` reads it: a trailing dot is no row's, for
any role) — else the unknown-host 421, reason `host_not_in_tenant_list`,
judged last and by the entry alone (the gate reads no other tenant's list): a
`tenant_hosts` row left active after the tenant's own `hosts` row went off or
away enters nobody, where it used to show that tenant's staff shell. A proven
self-call is not asked for a name. A row added to a tenant's `hosts` table is
seen by an instance within the list's 60 s, so a new name can answer 421 for
that long where its registry row is already active.
A name both tenant 1's own host list and
another tenant's `tenant_hosts` row hold stays tenant 1's, with one
`tenant_host_overlap` error alert per process and claiming tenant; that needs
tenant 1's list, so while its first load is not over a registry-claimed name is
`pending`: the gate passes it on without waiting, the entry waits in the same
bound and enters nobody (503) if it is still pending.
`kindOfHost` still knows tenant 1's names only: a tenant's own name from the
door passes the gate without it and that tenant's `pageLanding` judges
public / portal / app. Behind the entry, a reader that wants the kind of the
request's host asks `kindOfHostFor(tenant, host)` with the entered tenant
(the diagnostic route's `host_kind`, `lib/shellMeta.js` for `og:url` /
`canonical`): `kindOfHost` for tenant 1; for another tenant that tenant's own
`hosts` rows and its own `app_url`, and `unknown` for anyone else's name, for
no tenant, and while its list is not loaded or holds no row. The gate, the
entry and `routes/mcpOauth.js` (closed to other tenants) keep `kindOfHost`. A test that needs a request to arrive as a second
tenant without a registry row mocks the entry with
`tests/helpers/hostEntryStub.js`. `POST /api/readonly/no-ambient-probe`
(`sql.ro`, once a minute per root key) is the positive control of the
no-ambient tally: it makes one real counted read outside any ambient
(`tenant.probeNoAmbient`) and answers what the tally holds for it.

**`server.js`**: directly after the front door, `frontDoor.tenantEntry()`
hands it the tenant — `req.tenant = t` — and the ambient is entered; it is
entered AGAIN after the last body parser. Invariants: (1) the ambient MAY not
survive a body reader that calls `next()` from the request stream's own event
— `lib/multipartBody.js`, `lib/rawBodyFallback.js` and a route piping the
request into busboy lose it when they attach as the request arrives, and keep
it when they attach only after the whole body is there; `express.json` /
`urlencoded` and multer keep it regardless (`tests/tenantChain.test.js`, "who
keeps it"). Hence the second entry is unconditional. A body reader mounted in
`server.js` goes ABOVE it; a route that reads the stream itself
(`routes/api.videos.js`, `routes/api.assets.js` today) re-enters with
`tenant.run(req.tenant, …)` in its callback before anything there reads the
ambient — `api.assets` does, on busboy's `file` and `close` (they reach
`tenantDb.uploadsBucketFor` and the database); `api.videos`' callbacks read neither.
`storageService.putStream` builds its result URL from the bucket it captured
at the call, never from config inside the write stream's `finish` listener: a
stream listener runs in the emitter's context, not the request's. A
response ENDED from such a callback also runs its `finish` / `close` listeners
with no ambient (`tests/tenantAmbient.listeners.test.js`), as does `close`
when the client hangs up before the answer. `req.tenant` survives regardless. (2) The ambient can be WRONG, not
only null: a long-lived resource created inside one request (a timer, a pooled
socket, a limiter queue) fires its callbacks in that request's tenant, and a
single-flight loader runs as its first caller — caches are keyed and loaded by
an explicit tenant, never `current()` inside the loader (`lib/tenant.js`
header). (3) Access to the spine is by exact lists:
`tests/tenantSpine.sweep.test.js` holds who requires `lib/tenant` /
`lib/tenantDb` / `lib/platformDb`, who reads the ambient
(`tenantDb.tenantFor` reads `current()` / `must()`, and `server.js`'s two process guards `current()`; `currentOrOnly` is
read by the two config caches, `tenantFor`'s last line and `lib/tenantDefaults.js`), every line under `lib/ routes/ services/ startup/` that reads
`req.tenant`, who calls `platformCfg`, and who requires a pool module
(`lib/tenantDb.js` alone) — a slice adding a consumer edits the list in the
same commit. (4) `tests/tenantChain.test.js` loads the real
`server.js` (mocked pools; served on an ephemeral loopback port, never
`server.js`'s own listen) — the one suite that does; a new module-scope side
effect in `server.js` shows up there. (5) A route or a suite that mounts a
router WITHOUT `server.js` sets `req.tenant` itself (`tenant.implicit()` in a
test) wherever `routes/api.readonly.js` or `pageHostMiddleware()` is used, and
runs `reportService.execute` inside `tenant.run(…)` when its `db` is a fake.

**The isolation suite (S6a)** — `tests/tenantIsolation.mysql.test.js` is the
proof that two tenants in one process do not reach each other, on a real
engine and the real `server.js`: registry, a stand-in tenant 1 and a second
tenant made by `scripts/tenants.js` itself (provision → the printed accounts →
store-credentials → activate), then its lettered properties (a–m), each asserted
on rows in BOTH databases — host → tenant, staff tokens, keys and the key
cache, read-only SQL and the engine's own refusals, writes and the settings
cache, the two fanned ticks, doorbells and loopback self-calls, alerts and the
platform sink, NO_TENANT, the tenant-bound tokens, the time zone, suspend /
activate / new credentials. Its header is the list. Invariants for whoever
touches it: (1) the server runs in a CHILD process under plain `node`
(`tests/helpers/isolationServer.js`) — in jest's own process five modules take
a jest-only branch and refuse a real pool, so a tenancy claim proven there is
a claim about the branch; (2) four boundaries are replaced in the child and
no more — `dotenv`, `lib/dbTarget.js` (the main pool, every tenant's app pool
and the registry pool pass NO port, so an environment alone cannot point them
off 3306), `nodemailer`, `@google-cloud/tasks` — and its first test asserts
every pool's host, port, schema and account; (3) a slice that adds a
tenant-keyed cache, a token, a tick, a doorbell kind or an alert path adds its
row to the matching letter and mutation-checks it against the product (the
header's count is of product lines broken, a kill being jest's exit code);
(4) a property the code does not yet have is written as the correct test,
left OUT of the file and listed under the header's "FOUND, NOT YET TRUE" —
never `test.failing`. Gate `YC_S6A_ISOLATION_MYSQL_URL` (its own
`*_master_test` database; skipped in CI); how to run it:
`ref/TENANCY_RUNBOOK.md`, "How to run the isolation suite".

## ═══════════════════════════════════════════════════════════════
## 41. HOSTS, ADDRESSES & THE FRONT DOOR (hosts-routes arc, Dec 2026)
## ═══════════════════════════════════════════════════════════════

Operator steps: `ref/FRONT_DOOR_RUNBOOK.md`; the Worker: `cloudflare/front-door/README.md`;
open work: `ref/plans.md` "Front door, hosts and routes".

- **Hosts — the `hosts` table (hosts-routes S3a, 12-08):** the firm's public hosts are
  rows, not a setting (`landing_hosts` is no longer read; its row is deleted by
  `scripts/hostsS3aMigrate.js --retire-setting`): `hostname` (unique, lower-case),
  `role` public | app | portal, `is_primary`, `redirect_to_primary`, `brand_id`, `status`
  active | off. `lib/publicHosts.js` is the ONE reader — synchronous over a 60 s cache,
  `role IN ('public', 'app', 'portal') AND status = 'active' ORDER BY (brand_id IS NULL) DESC, is_primary DESC, id`, the public rows kept apart from the app rows and from the portal rows; `list()`,
  `primary()`, `redirectsToPrimary(host)`. `brand_id` groups them (S3c): the firm's hosts (NULL, listed
  first) and each brand's, one primary per group — `primary()` is the firm's, `primaryFor(brandId)` a
  brand's (null when it has no host), `brandOf(host)`, `primaryOfGroup(host)`; a flagged host redirects
  to the primary of ITS group, and so does a redirect-mode address. A dead end on a brand's host
  goes to that brand's `site_url` when it is an http(s) URL, else to the firm's
  (`pageLanding.brandDeadUrl`; a retired brand's host still goes to the brand's site). `firmConfig.publicUrlFor(brandId)`
  = that brand's primary else `publicUrl()`, never null. These key on the host row's status only — a
  retired brand's host keeps resolving. The app sees a brand's host only because the front-door Worker
  passes it. Everything that decides "is this a public
  host" reads it: `pageHostMiddleware`'s gate, `hostRouteService`'s host rule,
  `firmConfig.publicUrl()` (the primary, else `app_url`). `GET /api/host-routes` hands them to the
  Addresses screen as `hosts` (names) and `host_rows` (name, `is_primary` = leads its group, `redirect_to_primary`, `redirects_to`, `brand_id`; its read-only
  "Public hosts" line, S3b). Invariants: (1) a failed
  refresh — or a load that has not answered in 5 s — KEEPS the last good rows (retry in 5 s) — an empty list un-gates every public
  host, so nothing may empty it on an error; (2) before the first successful load the
  list is empty, so the middleware awaits `ready()` (the first load attempt finished;
  bounded at 3 s) and `server.js` primes at boot — a first load that FAILS, or outlasts
  the bound, still leaves that instance ungated until a refresh succeeds; (3) a
  secondary host 302s GET / HEAD to the primary only when its row has
  `redirect_to_primary` (the seed sets it on every secondary); with the flag off it
  serves in place under the same allowlist; (4) two primaries or none never throw —
  the first row of the GROUP by that ORDER BY leads, and the reader logs it per group; (5) `role = 'app'`
  rows are read by ONE file — `appHosts()` (names only), for `lib/frontDoor.js` (`kindOfHost`, `kindOfHostFor`, the entry) — and are
  never in `list()` / `rows()`; a public row is never in `appHosts()` (S4a); (6) `role = 'portal'`
  rows are in `portalHosts()` / `isPortal(host)` and nowhere else — never a landing host, never an
  app host, no link minted on one; `brandOfHost(host)` is the brand of a public OR a portal row
  (`brandOf` stays public-only), and `lib/hostBrand.js` `hostBrand(req)` → `{ brand_id }` | null
  (never throws) is the one function a route asks whose host a request came for (a public PAGE with no brand of its own asks `lib/pageBrand.js` `pageBrand(req, db, { stamped, caseId })` instead — stamp, then host, then the case's brand, then the firm — and prints `identity(brand)`, never a firm value where the brand has none (a brand that cannot be read at all is the firm's page): the video page and the `/r/` dead-link page); any other role
  is ignored (S4d). No editor in the app: rows are written by `scripts/frontDoor.js` (`host` /
  `hostname` stages), never by hand (instances converge within 60 s). `landing_redirect` stays a setting.
  Seed + retire: `scripts/hostsS3aMigrate.js` (`--apply` before the backend,
  `--retire-setting` after it is live).
- **Portal hosts (hosts-routes S4d-1, 12-10):** a `hosts` row with role `portal` names an origin
  of the client portal (`brand_id` = whose; NULL = the firm's). The portal keeps its token in
  localStorage, so that origin serves ONLY repo portal code: on a portal request
  `pageHostMiddleware` lets through GET/HEAD `/portal`, `/portal/`, `/portal/<one safe file
  segment>`, GET/HEAD/POST under `/api/portal/` (the slash is part of the prefix —
  `/api/portal-access-admin`, `/api/portal-cards-admin` are staff routes and are not it),
  GET/HEAD `/favicon.ico`, and `/api/readonly/front-door` from the front door only; `/` → 302
  `/portal/`; GET/HEAD of a short link (`/r/<slug>`) or a migrated public path → 302 to the same
  URL on the portal's brand's primary public host, else the firm's (404 with no public host;
  not gated on `landing_redirect`); EVERYTHING else is a plain 404, `no-store` — never
  `next()`, never a page, never a `host_routes` lookup, and an error inside the middleware is a
  404 too. Which requests: any `frontDoor.hostCandidates` name that is a portal host (the union rule;
  `portalHostOf`); one whose candidates name a landing host too gets neither surface, a 404.
  An allowed path carries no `%`, backslash or empty segment (`req.path` is not decoded and
  `express.static` decodes). `kindOfHost` says
  `portal`, so `enforce` serves it. Like the landing gate, it does not exist before the first
  successful host load (invariant 2). The allowlist is `portalAllowed`; a new same-origin URL in
  `public/portal/*` fails `tests/pageLanding.portalAssets.test.js` until it is on it. The portal
  still answers on the app host as before. The first portal row is live
  (`portal.virtualmediationcenter.com`, `hosts` row 6, brand 1, since 2026-12-19); its rollout
  is `scripts/frontDoor.js` `host --portal` / `check` / `prove` and the runbook's "A portal host"
  (the rollout tooling, below). A portal host goes to the Worker one of three ways: a Custom Domain or a route
  `<host>/*` when its zone is in the platform's Cloudflare account, or — a firm's own domain, whose zone is not — as a
  custom hostname on the platform zone, the portal row attached as it stands by `hostname add --adopt` (run against the real
  accounts on the firm's portal host, 2026-12-30; the rollout tooling, below, "A PORTAL row"). The app reads neither
  `cf_custom_hostname_id` nor `cf_adopted_at`: it serves a portal row the same whichever way the name arrives.
- **Front door — `lib/frontDoor.js` (hosts-routes S4a, 12-08) + the Worker
  `cloudflare/front-door/` (S4b1, 12-08; deployed as `yc-front-door` by the rollout tooling, below):** the one place that decides
  whether a request came through the firm's own proxy, and so which of its headers are believed.
  The proxy (the Cloudflare Worker) proves itself with a shared secret in the
  header `x-yc-front-door`, compared in constant time against `front_door_secret` /
  `front_door_secret_prev` (kind `secret`, dual slot like the internal key; an empty slot matches
  nothing; stored values are compared trimmed, the header as sent). The MODE: the env var
  `FRONT_DOOR_MODE`, when it is `off` / `accept` / `enforce`, IS the mode and the row is not
  consulted; only otherwise does the row `front_door_mode` decide (console-only; unset, blank or
  anything else = `off`). Env first because it is there before the first settings load and can be
  changed with gcloud when the app cannot be reached (the way out of an `enforce` lockout); the
  row is the no-deploy convenience for off / accept. An `enforce` set ONLY by the row has a
  cold-start window — a cold instance, or one whose first settings load fails, reads the row as
  unset and runs `off` — so the crossover sets `enforce` by env. The modes:
  **off** — today's behaviour, and a correct secret changes nothing: the host is
  `x-original-host`, else `req.hostname` (both client-suppliable, hence pageLanding's union
  rule), the client IP the last X-Forwarded-For element; the middleware only logs a client-sent
  `x-original-host` / `X-Forwarded-Host` that differs from the raw `Host` (`[frontDoor]
  client-sent host header …`, one line per (Host, header name) per hour showing the first value
  seen, ≤ 200 keys; pairs that find the map full are counted and the count logged once an hour) —
  the evidence for turning `accept` on. **accept** — a request WITHOUT the secret is never refused,
  whatever its `Host` (the run.app URL, Cloud Tasks, loopback); a front-door request whose host is
  `unknown` to `kindOfHost` is refused (421 `Misdirected Request` with `x-yc-refused: unknown-host`, as in `enforce`) — never the staff
  app on a hostname merely pointed at the Worker (Fred, 2026-12-10) — after the same bounded wait for
  a cold instance's first host list, but ONLY while the instance holds a host list (`hostListKnown`:
  a load has landed ≥ 1 active row of any role): with none — the first load failed or outlasted the
  wait, or the table has no active row — `accept` FAILS OPEN and serves as before, so an unreadable
  list never takes the routed app host down (`enforce` stays closed: 421). From the front door the host is
  `x-original-host` (the raw `Host` when missing or blank) and the client IP is
  `x-yc-client-ip`, else `cf-connecting-ip` (each only when it parses as an IP); from anyone else
  the host is the raw `Host` ONLY and the IP the last XFF element — neither client-IP header is
  read. **enforce** — `accept`, and a request without the secret is refused (403) unless its
  SOCKET is loopback (the MCP tools and Casey's `api_get` call `127.0.0.1`) or its path is on
  `DIRECT_PATHS`; a front-door request whose host is not public, portal or app
  (`kindOfHost`: a public row | a portal row | the `app_url` host or an app row | unknown) is refused (421).
  `enforce` is for the crossover only, once every host is behind the front door. All three keys
  are PLATFORM settings, not a firm's choice (they are rows only because that is the one store
  that changes without a deploy). Readers: `routes/pageLanding.js` (`hostOf`, `hostCandidates`,
  `clientIpOf`) and `lib/rateLimiter.getClientIp` (= `clientIpOf`, the key of every limiter built
  on `lib/rateLimiter` — pageLanding's own limiter too, which until S4a keyed on
  `cf-connecting-ip || req.ip`). The three throttles that keyed on `req.ip` call `getClientIp`
  too (S4b1): `routes/api.hooks.js` (`<slug>:<ip>`), `routes/api.esign.js` and
  `routes/api.emailIngest.js` (express-rate-limit `keyGenerator`); so do the document-request page's four limiters
  (`routes/api.checklists.js`) and the short link's (`routes/api.redirects.js`), which a brand's
  host serves through the front door. Under `trust proxy 1` `req.ip` IS the last XFF element, so
  a request not from the front door keys as before (`tests/frontDoorLimiterKeys.test.js` holds
  the comparison; the one differing input, a tab or a no-break space straight after the last
  comma — `String.trim` strips both, express keeps both — cannot come through Google's front
  end). In production `req.ip` is the caller's address (measured 12-08 in
  `email_ingest_executions.remote_ip`: 29,173 rows of public IPv4 over 199 addresses, 21 IPv6,
  4 `0.0.0.0`, 9 `::1` in one four-minute burst on 05-27). `req.ip` written to LOG rows (`hook_executions.remote_ip`, the
  email ingest rows) is unchanged: behind the Worker it is Cloudflare's egress address.
  **The Worker** (`cloudflare/front-door/src/handler.js`, plain CommonJS so jest requires it;
  `src/index.mjs` is the module entry, run by no test; `README.md` there is the contract): every
  request goes to `ORIGIN_URL` + the visitor's path and query, sliced from the URL string — the
  handler rewrites nothing, but the `fetch` it hands that string to parses it (node sends
  `/a/../b` as `/b`; `%2F` stays; the Workers runtime is unverified). It SETS three headers — `x-yc-front-door` (the secret), `x-original-host` (the
  visitor's URL host, lower-case, no port), `x-yc-client-ip` (the incoming `CF-Connecting-IP`;
  none when there is none) — after STRIPPING six from the visitor's request: those three,
  `x-forwarded-host`, and `x-yc-tenant` / `x-yc-tenant-proof` (the origin's own loopback self-calls name their tenant with them, and
  the origin honours them on a loopback socket only — §40, the request entry); `host` is not copied; every other header passes untouched. Why its own
  client-IP header and not `cf-connecting-ip`: what an origin receives there on a Worker
  subrequest depends on the origin's kind (a non-Cloudflare origin gets what the Worker
  forwards, another Cloudflare zone a fixed Worker address). The body is handed on as the
  stream it arrived as (never read — uploads); `redirect: 'manual'`, so the origin's 302s reach
  the visitor unfollowed; the origin's response is returned as it is. `cache: 'no-store'` on
  every subrequest: a Worker's fetch otherwise reads through its zone's cache keyed on the
  SUBREQUEST's hostname — the origin URL, one key for every visitor host — so a public host's
  302 / 404 for `/scripts.js` would be served to the app host, and a cacheable 200 from behind a
  login without reaching the origin (needs compatibility date ≥ 2024-11-11,
  `cache_option_enabled`). The origin's half of that: every answer `routes/pageLanding.js`
  itself generates that depends on the host says `Cache-Control: no-store` (`deadPage`'s 302 /
  303 / 404, the canonical and migrated-path redirects, the 405s, the submit 303). Its own answers are fixed
  plain text, `no-store`, never the secret or the origin URL: 503 (`ORIGIN_URL` /
  `FRONT_DOOR_SECRET` missing, or `ORIGIN_URL` not a bare https origin), 508 (the request is for
  the origin's own host), 400, 502 (the subrequest threw). `ORIGIN_URL` and the secret are
  Worker secrets set at deploy and the routes are per host — none is in `wrangler.toml`
  (`ORIGIN_URL` because a secret survives `wrangler deploy` and keeps a project number out of
  the file, NOT because the URL is unknown: it is not a secret in fact, and only `enforce`
  closes the direct path); `workers_dev` /
  `preview_urls` are off. The header names are constants on both sides
  (`frontDoor.HEADER` / `HOST_HEADER` / `CLIENT_IP_HEADER`) and
  `tests/frontDoorWorker.test.js` sends the Worker's request over a socket to the real
  middleware, so a rename on either side fails. `cloudflare/` is in `.dockerignore`.
  **What the origin saw — `GET` | `POST /api/readonly/front-door`** (`routes/api.readonly.js`,
  S4b2a): a session key holding `sql.ro` (`X-Readonly-Api-Key`, gated like
  `GET /api/readonly/settings`, so a legacy NULL-scope key passes; no staff JWT path), one
  `readonly_query_log` row per AUTHENTICATED call (a 401 / 403 writes `admin_audit_log`, as on
  every key route), `Cache-Control: no-store, no-transform` on every answer
  (`compression()` honours `no-transform`, so the answer leaves as written). It echoes the caller's OWN request as the origin judged it: `mode`,
  `from_front_door`, `host` / `host_kind` (the host's kind among the hosts of the tenant the request was entered as — `frontDoor.kindOfHostFor`; `unknown` when the request carries none), `tenant` (`{id, slug}` of the tenant the request was entered as — the key's own; null when the request carries none), `client_ip`, `req_ip`, `socket.address` /
  `socket.loopback`, the forwarding headers under `seen` (header values and the values derived from
  them cut at 300 characters, `seen.path` at 2000; never a credential;
  `secret_header_present` must read false), the build `commit`, and for a POST the body's
  `bytes` + `sha256`, hashed as it streams (send `application/vnd.yisracase.proof`, a type no
  parser claims — NOT `application/octet-stream`: `routes/badge-ask-route.js` mounts a pathless
  `express.raw` for it, and `server.js` loads `routes/` in `readdirSync` order, so whether it
  runs ahead of this route depends on the image's directory order; a body it buffered reads
  `bytes` + `sha256` + `note: "buffered upstream"`, a JSON or urlencoded body the global
  parsers consumed reads nulls + `note: "parsed upstream"`;
  over 64 MB → 413, 30 s idle → 408). It is what the front door's live proofs read, and how the
  socket address Cloud Run presents is measured before `enforce` (whose loopback exemption
  rests on it). The contract is pinned key by key in `tests/frontDoorEcho.test.js`.
  **Rollout tooling — `scripts/frontDoor.js` + `ref/FRONT_DOOR_RUNBOOK.md` (S4b2b; run for
  `4lsg.yisracase.com` 2026-12-08, the app in `accept`):** the only way the Worker is deployed and the secret set. Stages `check` | `deploy` |
  `secret` | `rotate` | `host` | `routes` | `prove` | `platform` | `hostname` | `zone`, each read-only without `--apply`, no prompt, a time
  limit on every external call, ONE `GO` / `NO-GO` last line, every line (the children's too)
  through one masker; the Cloud Run env var, the Worker route (or Custom Domain) of a whole hostname and every zone
  Cache Rule are by hand, from the runbook. A host reaches the Worker by a zone route OR by a
  Custom Domain of the Worker (the first host's way); `check` reads both and no route list
  shows the second. A BRAND's public host whose site is hosted elsewhere is routed by PATH
  (`host --public --brand <id>` writes its row; `check` and `prove` choose their variant by the
  row's role). Every stage that inserts a `hosts` row or changes its status (`host`, `hostname add`,
  `hostname status --apply`, `hostname remove`) writes the name's `tenant_hosts` row in the tenant
  registry IN THE SAME TRANSACTION and refuses a name the registry gives to another tenant
  (`scripts/front-door/lib.js` `readRegistry` / `planRegistryHost` / `syncRegistryHost`) — the
  registry's primary key on the host name, not an earlier read, keeps a name with one tenant; a
  new hosts write joins it in the same slice (`tests/frontDoorScript.test.js` sweeps the script for
  one that does not). Those stages need an account that can read and write the registry
  (`admin_user` / `admin_password`; `scripts/frontDoorAccountProvision.js` makes one, `yc_hosts`: five
  table grants, no delete, no write to `app_settings`): MySQL answers "denied" for a missing schema and a forbidden one
  alike, so "denied" is never read as "no registry". A removal is never held up by it. `check`
  compares every `hosts` row with its registry row; `prove --tenant <slug>` makes the tenant the
  origin entered the request as a proof. The runbook's "The tenant registry" is the operator's page. Its expected routes are `PUBLIC_ROUTE_PATHS` (`scripts/front-door/lib.js`): every
  path `landingAllowed` serves but `/favicon.ico`, and `tests/frontDoorScript.test.js` fails on
  a line added to that allowlist without a route (or a named exemption) — a new kind of public
  link adds its route, its runbook table row and its test row in the same slice. `routes --host`
  prints the Cache Rule expression of that list (`publicCacheRuleExpression`; the rule stays by
  hand) and with `--apply` creates the MISSING routes with the API token, never editing or
  deleting one; the two vendored files are EXACT routes, so a vendored-file version bump adds a
  route that must be created on every brand host (`routes --host <host> --apply`, and the new
  Cache Rule expression) BEFORE the deploy that serves the new name; a root page slug and a `host_routes` address cannot work on a path-routed host; for `prove` the diagnostic route is on the public-host allowlist, exact path,
  GET / HEAD / POST, ONLY for a request the front door sent (`landingAllowed`) — its siblings
  stay dead ends on every public host. A PORTAL host (`host --portal [--brand <id>]`; no brand = the firm's own) is the
  whole hostname or nothing, because whatever answers any path of that origin can read the
  client's login: `check` counts it routed only by a Custom Domain or a route `<host>/*` (path
  routes are a `!`) and never points at `prove` while the routes or the Custom Domains are
  unread; `prove`, before ANY request goes to the host, reads both lists (unread, or a zone not `active`,
  = refusal) and refuses a route covering the hostname on ANY path that names another Worker or
  none (a wildcard-hostname `/*` loses to our exact `<host>/*` and is only a `!`),
  asks the keyless question a public host is asked, and holds the host to the portal allowlist
  without a key (`/` → 302 `/portal/`, the login page, six paths that must be 404, one of them the
  encoded way round the allowlist) — then the cache on `/portal/portal.js` and the brand seam on
  `/api/portal/branding`'s `Cache-Control` (`no-store` for a brand's portal, `public, max-age=300`
  for the firm's). The row comes BEFORE the routing and goes AFTER it: in `accept` a routed
  hostname the app does not know is refused (421), and by an instance holding no host list is
  served the staff app. An APP row's hostname gets
  that same whole-hostname judgement (`wholeHostState`, one function for both kinds — path routes
  alone are not "routed" for `check` and are a refusal for `prove`), then the keyless question per
  address family, before anything goes to it, and every keyed request to the target names a family
  that passed (`keyedSender` refuses any other; the path rule stays public / portal only). Only the
  app's own host — the ORIGIN of `app_url`, port included — is not judged or asked: the key goes
  there on every run. A row's role is read by ONE reader (`lib.js` `roleOf`, `lib/publicHosts.js`
  `roleOf` mirrored: case and trailing spaces aside, no role = public; `readHosts` returns rows
  already read so); a role outside app / public / portal is a NO-GO naming the row, never a
  fallback kind. The keyless answer shows our app answered, not that nothing sits in front of it. A FIRM's own public host (a public row with no brand and no custom
  hostname id — `brand_id` decides; hosts-routes S5d, built and rehearsed against the stand-in only, never run for real; in the
  runbook's "The firm's own hosts (4lsg.com, www)" this is the FALLBACK — the procedure there attaches the firm's hosts as client
  hostnames, ADOPTION below) is the app on every path, so it is judged as a WHOLE hostname: by a route `<host>/*`
  only — a Custom Domain is a ✗ in `check` and a refusal in `prove`, because it replaces the DNS record whose "DNS only" switch is
  the undo — and `check` reads the Cloud Run domain mapping that undo rests on (`gcloud beta run domain-mappings describe`; READ and
  missing / not ready / another service's is a ✗ — a NO-GO while the host is neither routed nor answered through Cloudflare, a ✗
  that is printed and does not decide once it is; unread is a `!`; never a ✓). `prove`, before any request carries the key: the whole-host judgement, the keyless
  question per family, then the landing boundary without a key (`FIRM_DEAD_ENDS` each a 302 to a site or a 404, `no-store`, never
  a 200; `/api/manage-config` and `/theme.css` twice, not from Cloudflare's cache, the css byte-for-byte the app's own); then the
  key, to the diagnostic path only; last a cross-host cache proof (`/scripts.js` on the public host, then on a routed app host,
  which must get the app's own 200) — not made without such a host, and then the GO line says EXCEPT. A public row that REDIRECTS
  to its primary (`redirect_to_primary` = 1 and not its group's leader — `groupPrimary` / `redirectsToPrimary`, compared with the
  real `lib/publicHosts.js` on a real engine) answers every GET with that 302 before the allowlist is acted on, so `check`'s host
  line, the keyless question and every keyed request are a POST there, and its boundary is "every GET is the 302 to the same path
  on the primary"; the stand-in's copy of that step is pinned to `routes/pageLanding.js` — change the canonicalize step or
  `landingAllowed`'s `/theme.css` / `/api/manage-config` lines and the copy in one slice. `zone --export <file> [--zone]
  [--proxied a,b] [--account other]` is READ-ONLY and writes nothing (no database, GET only, the API token of the `hostname` stages; no child but
  the `git rev-parse` that finds the config when `--config` is not given): the export is a hand-made copy of the old DNS host
  (`scripts/front-door/zoneExport.js`: the strict JSON format, a strict Markdown-table converter that refuses whatever it would
  skip or guess, how records compare; the export stays out of the repo), so THREE things are held to each other — the OLD HOST's
  own nameservers (while the world's NS records do not name Cloudflare: every export set, every set Cloudflare lists, and always
  the apex MX / TXT / A / AAAA and `_dmarc`, both directions; a dead name proven at its doubled name and not as typed; a wildcard
  found by asking a name nobody made), Cloudflare's record list (every page, both directions; an extra there is reported with
  what the old host answered for it, never a flat "delete it") and each ASSIGNED nameserver. Every nameserver question goes to
  each address by itself (a disagreement or a silent server is a ✗). Apex `NS` is compared nowhere; `SRV` / `CAA` are counted,
  never compared as text (a `!`). Not found by anything: a record at a name nobody listed. `--proxied` is the exact set of proxied names; an entry marked
  `"drop": true` with a `"reason"` is deliberately not copied and a ✗ if found; a name ending `<zone>.<zone>` (a registrar that
  appends the zone to a host typed in full) is dead and must be entered under that real name or marked dropped — never as typed,
  which at Cloudflare lands on the apex; no `TXT` value is ever printed. `--account other` (the firm's zone as a tenant's, Fred
  2026-12-16: the platform's account holds only the platform) wants the zone in `FRONT_DOOR_OTHER_ACCOUNT_ID` and NOT in
  `CLOUDFLARE_ACCOUNT_ID` (a ✗ if the token sees it there), and reads `FRONT_DOOR_CF_ZONE_TOKEN` before the other two token
  variables — masked, kept from every child (`ALL_TOKEN_VARS`; `scripts/ensure-sql-proxy.js` strips it too) and fake-only in a
  rehearsal, like them; a DNS-only `CNAME` at the zone's apex in both the export and the list is flattened, so it is compared at
  the API only (a `!`). A CLIENT's own hostname (hosts-routes S5b; run against the real accounts since 2026-12-17 —
  `michtax.net` added, proven and removed that day, the firm's own two hosts adopted 12-19; runbook, "A client's own hostname
  (Cloudflare for SaaS)") is a custom hostname on the platform zone (`FRONT_DOOR_PLATFORM_ZONE`, whose route `*/*` names the
  Worker) and a `public` row that also carries Cloudflare's id, `hosts.cf_custom_hostname_id` (a `portal` row carries it too
  when attached by adoption — "A PORTAL row", below)
  (`scripts/hostsS5bCustomHostname.js`, then `scripts/hostsS5eAdoptedAt.js` for `hosts.cf_adopted_at` — each CHECK / `--apply`; every stage
  that reads or writes a client hostname's row is a NO-GO naming the missing one until then) —
  the id is what makes a row a client hostname to the script. Stages `platform` (read-only) and `hostname add | status | remove | release
  --host <h> [--brand <id>]` (`add` also `--dcv http|txt`, `--apex`, `--adopt`); these are the one place the script writes to Cloudflare's API itself, with an API token from the
  environment (`FRONT_DOOR_CF_API_TOKEN`, else `CF_FULL_ACCESS_TOKEN`; masked like every secret), never wrangler's login. Rules:
  the app must run mode `accept` or `enforce` (`platform`, `hostname add` and `hostname status --apply` are a NO-GO in `off` or
  when the mode cannot be read: `off` refuses no host, so a pending name would get the staff app);
  an apex is refused unless `--apex` AND its public NS records, read, all end `.ns.cloudflare.com` (a zone hosted at Cloudflare
  flattens an apex CNAME); `--dcv txt` makes `hostname status` print the certificate's TXT record whole (`masker.allow` — public
  DNS data, never the token) and read NOT READY until `ssl.status` is active;
  the row is inserted `pending` — a status `lib/publicHosts.js` does not load — never primary, and turned `active` only by
  `hostname status --apply` when Cloudflare reports the hostname AND its certificate active AND, before the write, the whole
  platform judgement holds and the name itself, asked without a key per address family, answers the app's refusal of an unknown
  host through Cloudflare (`421`, `cf-ray`, `no-store`, `text/plain`, `Misdirected Request`, the app's own header
  `x-yc-refused: unknown-host`, set on that answer and no other — a copy of `lib/frontDoor.js`'s
  `refuse`, pinned by `tests/frontDoorScript.test.js`; change the app's answer and that copy in one slice); primary only when
  its owner has no other active public host, decided under the server's named lock `yc_front_door_client_host_activation` (one
  activation at a time, whatever the isolation level); `remove --apply` switches the row off FIRST from the database alone, then
  asks Cloudflare — with Cloudflare down or the token missing it is a NO-GO saying the row IS off and the DELETE is still to do;
  ADOPTION (hosts-routes S5e, the firm as the first tenant; live for `4lsg.com` and `www.4lsg.com` since 2026-12-19): `hostname add --adopt` attaches
  an existing ACTIVE public row as it stands — ONE POST, then ONE statement writing `cf_custom_hostname_id` and the MARK
  `cf_adopted_at` = `UTC_TIMESTAMP()` (the row read back and compared in the transaction) — and `hostname release` is its undo:
  Cloudflare's DELETE first, then the id and the mark cleared in one statement, the row left ACTIVE, refused while the name still
  answers with a `cf-ray`. INVARIANT: what a row IS comes from the mark, never from anything read outside the database — a row
  with `cf_adopted_at` set is never switched off by the script (`remove` refuses it before gcloud or Cloudflare is asked, the
  switch-off `UPDATE` restates `cf_adopted_at IS NULL` on the locked row, and no line names `remove --apply` for it; `wayOut`
  picks release or remove from the mark; a plain `hostname add` refuses a marked row up front in lib `planClientHost`, and the
  two statements that write a pending row — the id filled, the row turned active — restate `cf_adopted_at IS NULL`). A marked
  row that is not active is a hand state: status, release and remove say so and name no command. `directRoad` — the name's Cloud Run domain mapping read by gcloud (`own` | `none` |
  `other` | `notready` | `unread`; "none" only on gcloud's NOT_FOUND naming that host and kind DOMAIN_MAPPING; `gcloud beta` run
  only after `gcloud info` lists the component) — answers one run-time question, whether the name's own road stands today: only
  `own` permits adopt and release, and `status` / `check` of an attached adopted host say a road that does not stand as a NO-GO.
  `remove` asks gcloud nothing. `hostname status` never changes an adopted row's status or primary; attached-and-not-yet-pointed
  is a GO in `status` (the stage that says what to do next) and a NO-GO "nothing proven yet, and nothing wrong" in `check` and
  "nothing to prove yet" in `prove` (exit 1 both); after the tenant's DNS change the row is proven as any client row;
  A PORTAL row (hosts-s12; rehearsed in `stubRun.js` step 15b; add, status, check and prove run against the real accounts 2026-12-30, release not; runbook, "A portal host",
  (c), the third way): `hostname add --adopt` takes an ACTIVE portal row as well as an active public one (`L.ADOPTABLE_ROLES`)
  and writes the same two columns, nothing else — the row is made first by `host --portal --allow-other-zone`, and there is
  no born-pending portal row and no flag: the row's role says what the host is. Differences from a public row, all read from
  the role: `directRoad` is never asked (a portal row has no domain mapping — nothing serves the name until the tenant ADDS
  its one DNS-only `CNAME`, and a released row stays active and reached by nothing, switched off by hand as the runbook's
  portal undo); `add --adopt` refuses a name whose zone IS in the platform's account (that host takes a Custom Domain or a
  route) and `--apex` — it asks every suffix of the name of two labels or more, by name and account, and only an EMPTY answer
  to each counts as "not ours" (a zone returned under another account or none, or a read that failed, is "not shown", a refusal);
  the two hand states (the mark with no id; a portal row with an id and no mark) are one sentence each in add, status and
  release (`L.markWithoutId`, `L.portalIdWithoutMark`); `release` takes a name that no longer RESOLVES (no A and no AAAA answer, `DNS_NONE` only) as shown
  not to arrive; `check --host` judges it as a client hostname is judged (never by the routes of a zone its last two labels
  name) with no road condition; `prove --host` is keyless (`stageProvePortalClient`, pinned on source like the client
  variant; `proveTarget` gives it kind `client`, which `keyedSender` refuses) — per address family the key gate, `/` → 302
  `/portal/`, the login page, the refused paths, `/portal/portal.js` twice uncached and byte-identical to the app host's,
  `/api/portal/branding` twice with the owner's `Cache-Control` — and names the keyed proofs it did not make; `--tenant` is
  refused there. A portal row holding the id WITHOUT the mark is a state no stage writes (a ✗ in `check`, a refusal in
  `prove`, `release` and `add`). The platform zone's Cache Rule covers the name (the tenant's record is DNS only); no rule is
  made in the tenant's zone; an
  adoption that stopped half-way (a custom hostname, an active row without its id) is looked up and named by `status` and
  `check`; a hostname Cloudflare reports gone, replaced, moved, blocked or being deleted under a live row is a NO-GO naming
  `remove` (or `release`, by the row's mark),
  never an automatic write, and an active row is left alone only while the hostname reads `active` or `active_redeploying`; ANY
  route of the platform zone that does not name the Worker is a fault. A rehearsal (`FRONT_DOOR_STUB=1`) refuses any API token
  that is not a fake (`stub-…`): a real token is never sent to a stand-in. And NO request to a client hostname carries the session key, on any path:
  `prove` branches before the key is read and `keyedSender` refuses the kind — the client's DNS, proxy or own Cloudflare zone
  can stand in front of us; the keyed proofs are made on a host whose zone is ours. Invariants: (1) the secret lives in the row and on the Worker only and
  reaches wrangler on stdin; the row is written first, then 75 s (one `firmConfig` TTL + margin),
  then the Worker — the wait does NOT mean every instance knows the value: an instance re-reads
  only on a request at least 60 s after its own last settings read and answers that request
  from the old cache, so after a rotation the Worker's first request to an instance is
  expected to be judged a stranger's (`ref/plans.md`, before enforce: the re-read on a
  mismatch); (2) wrangler
  cannot read a secret back, so nothing asks whether the Worker has it: `secret` never makes a
  second secret — it re-sends the stored one, and is the repair for any doubt — and `rotate`
  ALWAYS sends the stored one first and rotates only when the locked row still holds exactly
  that value (`writeSecret` refuses otherwise, and decides young-or-old — 600 s — from its own
  locked read), so the Worker's value is the current or the previous slot at every moment;
  between that put and the rotation it waits 30 s, never skipped (Cloudflare's locations take a
  new Worker version up one after another; the number is ours, Cloudflare documents none);
  (3) `secret` / `rotate` hold `GET_LOCK('yc_front_door_secret')`; a first secret is refused
  while the service carries a `FRONT_DOOR_SECRET` env var; (4) never run `wrangler secret put`
  on a Worker that may not exist (it creates a draft unasked) and never add a route to
  `wrangler.toml` (a deploy would replace the hand-made ones); (5) wrangler gets an ALLOWLISTED
  environment (a shell `CLOUDFLARE_API_TOKEN` / `WRANGLER_*` never reaches it), its config by
  `--config` (it would otherwise take a `wrangler.json(c)` from any directory above), and
  `cloudflare/front-door/` is listed before every call — a stray `.env` there (gitignored, so
  invisible to git) would be loaded into wrangler's environment; (6) every `--apply` runs from a
  clean checkout of a commit on origin/main; (7) `prove` sends the session key only to an active
  `hosts` row or the `app_url` host, and `--app-url` must repeat the row; (8) the wrong-account
  guard is the ZONE: `FRONT_DOOR_APP_ZONE` must be a zone of `CLOUDFLARE_ACCOUNT_ID` by
  Cloudflare's own answer — ✗ in `check`, a refusal in `deploy` / `secret` / `rotate` — because
  wrangler's login lists every account and `FRONT_DOOR_OTHER_ACCOUNT_ID` only feeds the masker;
  (9) SIGINT / SIGTERM / SIGHUP kill the child's process group and end on one NO-GO line.
  Config: `local/front-door.env` of the main checkout (`CLOUDFLARE_ACCOUNT_ID`,
  `FRONT_DOOR_OTHER_ACCOUNT_ID`, `WRANGLER_VERSION`, `FRONT_DOOR_APP_ZONE`).
  Rehearsal (the real pinned wrangler against a stand-in API and a scratch database):
  `node scripts/front-door/stubRun.js`. Tests: `tests/frontDoorScript.test.js`, and the
  real-engine twin `tests/frontDoorScript.mysql.test.js` on its OWN variable
  `YC_TEST_MYSQL_URL_FRONTDOOR` (database `yc_frontdoor_test`).
  Invariants: (1) the middleware is mounted in `server.js` right after `trust proxy`, before
  anything that reads the host, keys a limiter or records headers, and DELETES the secret header
  (and its `rawHeaders` pair) in every mode; the name is also on the audit log's and the hook
  receiver's credential-header lists as a net; (2) the request is judged once (`{mode,
  fromDoor}` on a Symbol) and that never throws — if reading the settings THROWS, the request is
  "not from the front door" under the last mode read. That covers a throw only: `firmConfig.cfg`
  does not throw for a registered key, so an empty settings cache reads as "row unset", and a
  secret not loaded yet matches nothing (under env `enforce` a cold instance refuses, it does
  not open); the env var is what holds the mode; (3) the
  gate's own error lets the request through in `off` / `accept` and refuses it (503) in
  `enforce`; (4) `DIRECT_PATHS` is exact paths / anchored bounded patterns of the machine
  callers that reach Cloud Run directly (Cloud Scheduler `/process-jobs`, `/mailbox-ingest`;
  Cloud Tasks `/process-job/<id>`, `/process-domain-event/<id>`, `/process-hook-execution/<id>`,
  `/internal/hook-replay`) — never a prefix; an exemption opens nothing, each route keeps its
  own credential; a new direct machine caller adds its path there in the same slice; (5) a new
  reader of the request host or of the client IP (`x-yc-client-ip`, `cf-connecting-ip`) goes
  through this module, never the headers, and a new limiter keys on `getClientIp`, never
  `req.ip`. Before `enforce` may be used: the loopback exemption is measured on two paths — an
  outside request through the `app.4lsg.com` domain mapping reaches the container on a link-local
  socket (`::ffff:169.254.169.126`), not loopback (`GET /api/readonly/front-door`, 2026-12-08), and so
  does one through the Worker (`4lsg.com`, 2026-12-28).
  The run.app URL is still to be measured (`prove`); replace
  the exemption with a per-process token if either can arrive on a loopback socket
  (`ref/plans.md`). The `hosts.role` column comment is corrected by
  `scripts/hostsS4aComments.js` (CHECK / `--apply`; `ref/migrations/2026-12-08_hosts_s4a_comments.sql`), then
  for the portal role by `scripts/hostsS4dPortalRoleComment.js` (same stages, run after it;
  `ref/migrations/2026-12-10_hosts_s4d_portal_role_comment.sql`).
- **Addresses — `host_routes` (hosts-routes S2, 12-07):** one table binds host + path on
  a public (landing) host to what the platform already serves at a canonical path:
  kind `page` → `/p/<slug>`, `booking` → `/b/<slug>`, `form` → `/f/<key>`, `redirect` →
  `/r/<slug>`; `target` is that natural key (no FK — a renamed target leaves the address
  dead). `mode` serve | redirect (302 to the canonical path on the primary public host).
  `services/hostRouteService.js` owns the rules, the CRUD (`/api/host-routes`,
  jwtOrApiKey) and the lookup cache (all active rows in one Map, 60 s, dropped on
  write); `pageHostMiddleware` → `servePin` serves. Invariants: (1) the ALLOWLIST still
  wins — the lookup runs only for a non-allowlisted path, and a path the allowlist
  answers is refused at write; (2) the lookup runs BEFORE the canonical-host redirect,
  so a secondary landing host serves its own addresses, and only on `lHosts.includes
  (effectiveHost)` — a row on any other host is inert; (3) a one-character first
  segment is reserved (S1) at write and never looked up; (4) `path` is `''` for the
  root, never NULL, so UNIQUE(host, path) covers it; (5) a booking address serves
  `book.html` through `lib/bookShell.js`, which names the view in
  `<meta name="yc-book-slug">` (+ `yc-book-src`, the row's default tag) — the page reads
  the meta before its pathname; never hand an EMBED a redirect-mode address (the
  iframe leaves the origin its host page checks); (6) form and redirect kinds are
  served by rewriting `req.url` to the canonical path — one implementation; (7) a page
  on a host other than the primary public host is `noindex` unless the row is `is_site`.
  `pages.host` / `pages.path` are retired (always NULL; a write with a value is a 400;
  no query names the two columns since S2c — `scripts/pagesHostPathDrop.js` drops
  them, after that code is live). The tag shape is `lib/bookingSrc.js`, shared with
  `routes/booking.js`. UI: the Addresses view of `public/pageManager.html` (the one editor;
  a PATCH carries only the changed fields — the service re-checks whatever it is sent); `bookingviewsmanager.html` lists a view's
  addresses read-only. Operator view: manual 06 "Addresses".

## ═══════════════════════════════════════════════════════════════
## 42. BRANDS (Brands arc, Dec 2026)
## ═══════════════════════════════════════════════════════════════

Design contract: `ref/BRANDS_DESIGN.md`; operator view and set-up checklist: manual 05/18.

- **Brands BR1 — the table, the service, the stamp (12-07):** a brand is a separately
  branded public face of the one account, an OVERRIDE layer on the firm identity — not
  a tenant (`ref/BRANDS_DESIGN.md`). `brands` (nullable columns, each COMMENT naming the
  firm setting it inherits), `services/brandService.js` (the one reader/writer; 60 s
  `getCached`; no delete — retire with `active = 0`), `routes/api.brands.js` (any staff
  reads, `firm.settings` writes). `booking_views.brand_id` is set through the views API.
  `appts.brand_id` is STAMPED, never derived: `createAppt` stores what it is handed
  (bind 17, last), the booking widget hands its view's brand, and the two successor
  paths — `rescheduleAppt` and the manage-page rebook — hand the PREDECESSOR's, so a
  view edited later cannot re-brand a booking. `POST /api/appts` takes the staff pick: the body's
  `brand_id` through `brandService.stampable` (null or an ACTIVE brand, read fresh; else 400),
  handed over after the body spread. No route changes an existing appointment's brand.
  `brands` (with `staff_user`), `appts.brand_id`, `cases.brand_id` and `cases.staff_user` are in the report manifest.
  `cases.brand_id` (BR5b) is a case's brand, set through `caseService` only: `createCase` /
  `updateCase` take NULL or an ACTIVE brand (`stampable`; `updateCase` keeps the value the case
  already holds, retired or not). The case page's Brand box writes it (BR5c), and
  `newApptDialog`'s Brand box follows the case chosen in it (`followCaseBrand`:
  `caseFixed.brand_id`, the case-list rows, the picker's rows —
  `contactService.getContact` 'cases' and `caseService.searchCases` return
  `brand_id`) until staff change the box by hand.
  `{{staff.*}}` (BR6b) is the person a message is from — `lib/staffRef.js` alone decides:
  `refs.staff_user`, `appts.appt_with`, `cases.staff_user`, the send's brand's
  `brands.staff_user`, setting `firm_default_staff`, the first ACTIVE user (never user 0). The
  two `staff_user` columns take NULL or an active user through `caseService` / `brandService`
  only (an update keeps the held value). In workflow steps since BR6d (below). Screens (BR6c): the
  case page's Staff box and the Brands tab's Default person, both from `firmData.users`
  (ref/BRANDS_DESIGN.md "The person a message is from").
- **Brands BR2 — the sends and the manage page read the brand (12-07):** every read is
  `brand value ?? firm value`, per field; no brand (null, unknown id) = the firm exactly;
  a RETIRED brand still brands the appointments stamped with it. There is no one
  "identity" read: each consumer merges where it already read the firm —
  `brandService.sendersFor(db, {brandId})` is the senders of a
  client send — used at exactly three sites: `routes/booking.js` `fireSideEffects` (the
  view's brand), `routes/manage.js` `fireManageSms` (the appointment's), `apptService.
  sendApptConfirmation` (one `SELECT brand_id FROM appts`; if it throws, nothing is sent —
  never a fallback to the firm line). Each site passes `refs.brand_id` to the resolver.
  Staff / office / provider notices are not branded; opt-out is global. INVARIANT — the
  firm identity has TWO read paths and each caller keeps its own: `lib/firmConfig`
  (cached, env fallback) for template values, a fresh `getSettings` for the senders and
  the manage settings (`sms_default_from`, `email_default_from` and `manage_*` are NOT in
  firmConfig's REGISTRY — `cfg()` throws on them). So `routes/manage.js` overlays the
  brand row on `loadManageSettings` (`loadManageSettingsFor`): texts, fallback link,
  logo, site, phone, tab icon (`favicon_url`, null = the pages' built-in firm icons —
  also in the booking config, from the view's brand; BR10); the view's logo still wins;
  allow flags / cutoff / horizon stay firm-wide; `/api/manage-config` (no token) is
  the brand of the public HOST the request came for (`hosts.brand_id` through
  `lib/hostBrand.js`: `frontDoor.hostOf` → `publicHosts.brandOfHost`, the same overlay; `no-store`), else the firm
  with `favicon_url` null (hosts-routes S4c1b). `getCached` hands out copies and a generation counter stops a read in
  flight across a write from re-caching the old row. The PORTAL takes a brand through
  ONE seam, `lib/portalBrand.js` `brandIdOf(req)` (BR11) — the brand of the request's
  role-`portal` host row (hosts-routes S4d), null on every other host; `portal.branding` lays the brand over the
  firm's values and `portalAuthService.requestPin({brandId})` names and sends the code
  as the brand. The two callers never read a host or a request value themselves — only
  the seam's id: the branding route is unauthenticated. EACH PORTAL SHOWS ITS OWN CASES
  (BR12): `portalBrand.caseScope(id)` — `c.brand_id IS NULL` on the firm's portal, `= ?`
  on a brand's — is in every statement that decides which case a client reads (the list,
  a case by id, its documents); a new portal read of a case takes the clause and the
  seam's id in the same slice (`tests/brandsBr12.test.js` inventories every route of `routes/portal.*.js`). EACH PORTAL
  SHOWS ITS OWN CARDS (BR13): `portal_cards.brand_id` (NULL = the firm's portal) through `portalBrand.cardScope(id)` in
  `portalCardEngine.renderCards`'s one SELECT; a new caller of `renderCards` passes `brandId` or it renders the firm's
  cards. Resolver: §8. Operator
  view and the set-up checklist: manual 05/18.
- **Brands BR6d — a workflow run knows its case and appointment (12-08):**
  `workflow_executions.case_id` / `appt_id`, stamped at creation by
  `workflow_engine.resolveExecutionLinks` (explicit > `init_data[workflows.default_case_id_from
  / default_appt_id_from]` > a sequence enrollment's `appt_id` > NULL) at all four creation
  sites — a fifth site joins the helper AND `tests/brandsBr6d.test.js`'s INSERT sweep. They
  list the run on the case page (`listCaseWorkflows`), move on a case merge, and anchor
  `{{firm.X}}` / `{{brand.X}}` / `{{staff.X}}` in step configs (`lib/workflowBrandRefs.js` →
  the resolver, one bare token at a time, read AFTER the run's variables; unfillable → `''`).
  `PUT /workflows/:id` is the only writer of the three `default_*_id_from` keys
  (ref/BRANDS_DESIGN.md "Workflow steps").
- **Brands BR7 — an operational campaign may be sent as a brand (12-09):**
  `campaigns.brand_id` (NULL = the firm), set only by `createCampaign` through
  `campaignService.campaignBrand` — null or an ACTIVE brand. `executeSend` and
  `previewCampaign` pass `refs.brand_id` only when it is set, and never for a marketing
  campaign (BR9, below). The sender is not changed by
  the brand. `campaigns` is in the report manifest: a new column there needs the
  `yc_report` regrant (ref/BRANDS_DESIGN.md "Where a send's brand comes from").
- **Brands BR8 — documents take the case's brand (12-09):** e-sign `firm.*` prefills
  (`esignPrefillService`: the brand row is stashed on the context under the `_BRAND`
  symbol by `buildContext`; brand's own value, else the firm's; `attorney.name` is
  always the firm's), the recall notice's "from", and the form PDF logo (case or
  appointment link). No column, no setting; an unbranded case reads what it read.
- **Brands BR9 — a marketing campaign may be sent as a brand (12-09):** its `refs.firm`
  snapshot and compliance footer come from `campaignService.marketingSender` →
  `brandService.marketingValues`: the brand's name / phone / address over the firm's, and
  the attorney, debt-relief and ad-label lines per `brands.marketing_footer` (firm's /
  none / own). `buildComplianceFooter({omit})` drops only a named line; never the sender,
  the address or the unsubscribe links. Frozen in `campaigns.send_snapshot` (`brand_id`,
  `omit` keys only on a branded one).
- **Brands BR14 — a marketing transport belongs to one sender (12-19):** the firm's are
  the `bulk_ok` rows no brand claims; a brand's is `brands.marketing_sender`.
  `campaignService.assertTransportFor` refuses any other pairing (`sender_brand_mismatch`,
  `brand_no_transport` — a brand with none sends no marketing, never from the firm's) at
  create, test send, first send, and every over-cap operational send on a bulk row,
  reading the brand row fresh. Reply-To of a brand's
  send = `marketing_reply_to` → brand `email` → none (`marketingReplyToFor`).
  `sendPromotional` derives the brand from the transport's owner (a retired owner →
  `brand_retired`, nothing sent); its default is the firm's only unclaimed bulk row. A new marketing send path asks the rule and uses
  `marketingReplyToFor` — `tests/brandsBr14.test.js` block G pins the sites.
- **Brands BR14b — the unsubscribe page is the brand's (12-20):**
  `comm_unsub_tokens.brand_id` is STAMPED at mint (`mintOrReuseUnsubToken({brandId})`: the
  campaign snapshot's brand, a promotional send's transport owner; a reused token is
  re-stamped) and `/u/` names that brand — name / address / phone from
  `brandService.marketingValues` — else the firm; with no token known, the serving host's
  brand (`routes/unsubActions.js` `senderInfo`). Consent and the topic list are NOT per
  brand. The link host: `unsubService.urlFor(token, base)`, `base = baseFor(brand)` — the
  brand's `public_url`, else its primary public host — ONLY while `brands.unsub_own_host`
  = 1; default the firm's host. The app cannot see which paths a brand's site routes to it
  (the list is `scripts/front-door` `PUBLIC_ROUTE_PATHS`), so the switch is turned on by
  hand after that host answers `/u/`. A campaign freezes its base in
  `send_snapshot.unsub_base` (absent = the firm's); a switch turned OFF mid-campaign
  moves the remaining sends to the firm's host. A new marketing send path passes both
  the brand and the base — `tests/brandsBr14b.test.js` block D pins the sites.

## ═══════════════════════════════════════════════════════════════
## 43. BILLING (billing arc, Dec 2026)
## ═══════════════════════════════════════════════════════════════

A tenant charging its own clients. Design, seams and slice list: `ref/BILLING_DESIGN.md`
(living). Built: the schema (six `billing_*` tables, seven triggers — column facts in
their COMMENTs), the writer, the hand-run Clio import, and a read-only Billing tab on
the case page (`GET /api/cases/:id/billing` → `services/billing/reader.js`, drawn by
`public/js/case-billing.js`), and a TEMPORARY cross-case list, "Who owes"
(`GET /api/billing/receivables` → `reader.receivables`, `public/billingTemp.html`,
registry item `moreBillingTemp`) — firm-specific (Clio ids from two custom fields), to be
removed when the real billing pages exist. No route, page or job WRITES billing yet.

- **The tab's "owed" is not `owedOnCase`.** The reader leaves out entries that count on
  a void invoice (a bill voided in Clio after import keeps its entries) and returns them
  as `not_counted_minor`. An entry counts on its charge's CURRENT invoice, else the one
  it names; a reversal follows the entry it reverses. A new reader of a balance over
  mirrored rows applies the same rules or says why not (`ref/BILLING_DESIGN.md`, "The
  Billing tab").

- **One writer.** `services/billing/ledger.js` is the only code that writes the
  invoice, charge, payment and ledger tables. A new billing write is a function there,
  called inside the caller's `withTransaction` — never SQL in a route or another service.
  Open the transaction with `ledger.transaction(db, fn)`: `withTransaction` that runs
  the callback again once after a deadlock (the writer closes a deadlocked connection,
  so nothing later on it is written). Each function is one fact or nothing (its own
  SAVEPOINT), locks the case and payer it names `FOR SHARE`, and answers a repeated
  import `existing: true` only when the stored row says the same thing
  (`BILLING_DIFFERS` otherwise; what is compared is tabled in the design doc). Keep the
  transaction short — one bill, never one import.
- **The ledger is append-only** (triggers refuse UPDATE and DELETE). A correction is
  `reverseEntry`. Balances are never stored: what is owed is the sum of `receivable`
  entries, what is held the sum of `held` entries, and the two are never added.
- **Money is a whole number of minor units** beside a currency code. The writer refuses
  text and fractions (the relaxed sql_mode would store text as 0).
- **No card number, CVV, expiry or bank account number is stored**, anywhere: only a
  processor's method id, kind, brand, last four and holder name.
- **A case that any billing row names is not merged away** (`mergeCases` →
  `MERGE_BILLING`, 409; asked again inside the merge's transaction under a lock on the
  case row, so a write made at the same moment is seen). Nothing deletes a contact; a path that ever does asks first.
- **The Clio import mirrors, it does not decide** (`services/billing/clioMirror.js`,
  source `clio_mirror`; `scripts/billingClioFetch.js` then `scripts/billingClioImport.js`,
  CHECK by default). One bill is one transaction through the writer. A bill whose
  matter or client is on no row or on two, one Clio now tells differently, one whose
  derived balance is not Clio's, and a stored one the run does not cover are LISTED —
  never guessed, corrected or reconciled. A bill voided in Clio after import keeps its
  entries (counted twice if it was issued again): show no balance from mirrored rows
  until a charge can be voided (`ref/plans.md`). All Clio money sits in one fund `clio` (kind `other`): Clio's API does
  not say which bank account took a payment. The fetched files are client records and
  go under gitignored `local/` (the fetch refuses a folder git does not ignore).
- Real-engine proof: `tests/billingB1aSchema.mysql.test.js` (the rules the database
  holds), `tests/billingLedger.mysql.test.js` (the rules the writer holds),
  `tests/billingClioImport.mysql.test.js` (the import).
