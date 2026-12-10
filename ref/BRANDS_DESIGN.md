# Brands — design

*A living design doc (CLAUDE.md, "Living documentation"). Arc state: scratch `fred/brands_state`. The code is authoritative over this file; a slice that falsifies a claim here fixes it in the same commit.*

## Why

The firm runs public-facing businesses that are not "Legal Solutions Group" through its one YisraCase account: Virtual Mediation Center (virtualmediationcenter.com, booking views `ssmediate` / `fr-mediate` / `mediate`), Michigan tax prep (view `mich-tax-prep`, sender `fred@michtax.net`), ditchurdebt, and static sites for mdbl / mdlg / mdcd / wsg. Every client-facing send and page falls back to the firm's one identity, so a VMC client books on a VMC-branded page and then hears from 4LSG.

## Rulings (Fred, 2026-12-07)

1. **Brands, not tenants.** Same data, staff and calendars; a different public face. A brand's records are not kept apart from the firm's.
2. **Straight to the brands model.** No interim per-view sender columns.
3. **248-783-2000 is VMC's line** (`phone_lines` id 16, RingCentral).
4. **`appts.brand_id` is stamped**, not derived through `appt_view_id`. It survives a view edit or delete and covers staff-created appointments, which have no view.
5. **Opt-out stays global.** Consent belongs to a destination number (`services/optoutService.js`, SMS scope `all`); the sending line is never consulted, so a STOP to any line stops every brand's automated texts. This over-honours, which is the safe direction.
6. **Per brand:** the manage-page cancel and reschedule templates and the fallback link. **Firm-wide:** `manage_allow_cancel` / `manage_allow_reschedule` / `manage_allow_rebook`, the cutoff and the horizon.
7. **`{{firm.*}}` is merged** (brand override, else firm), with one limit: in the merge, `attorney_name`, `debt_relief_statement` and `ad_label` always return the firm's values, and a template for a brand that is not the law firm must not use them. A MARKETING email is the exception (Fred, 2026-12-09): each brand sets those three lines for its own marketing footer — the firm's, none, or its own text (`brands.marketing_footer`, "Marketing campaigns (BR9)" below).
8. **`brands.public_url` carries the brand's base URL.** The hosts table's nullable `brand_id` (hosts-routes S3c) is the fallback behind it: a brand without a `public_url` uses its primary public host, else the firm's. In production virtualmediationcenter.com is brand 1's primary public host row (hosts-routes S4c, 2026-12-10).
9. **`brands` is readable by reports and Casey**: it joins `lib/reportSchema/manifest.js`, with the grant re-provision step before the backend deploys.

## The client-facing surfaces

What each used before brands was verified against `49423ab` and the live DB on 2026-12-07; the last column is what it reads now.

| Surface | Code | Identity |
|---|---|---|
| Booking confirmation SMS/email | `routes/booking.js` `fireSideEffects` | The view's brand: its senders, else `sms_default_from` / `email_default_from`; the template resolves with that brand |
| Manage-page cancel/reschedule SMS | `routes/manage.js` `fireManageSms` | The appointment's brand: its template, else the firm's `manage_cancel_template` / `manage_reschedule_template` (whose live text hardcodes `https://4lsg.com/book/consult` and `https://4lsg.com/m/…`); its line, else `sms_default_from` |
| Staff-created appt confirmation | `services/apptService.js` `sendApptConfirmation` | The appointment's brand: its senders, else the firm's |
| Staff Cancel / Reschedule dialogs, the suggested text | `public/index.html` `apptUpdate`, `apptCancelBrandMsg` | Cancel: the brand's `manage_cancel_template`, else the firm sentence on the brand's fallback link, else the firm's text (looked up from `GET /api/appts/:id` → `GET /api/brands/:id` when the dialog opens; never over an edit). Reschedule: `{{firm.public_url}}/m/…` |
| Reminders | `pre_appt` template 21, the unfiltered fallback (`consultation` and `mediation` have no template of their own) | Still the firm: client steps 1, 2 and 3 send `from: {{users.default_phone}}` (the provider's own line); step 4 is the staff reminder. BR3 switches the `from` |
| Manage page, valid token | `GET /api/m/:token` | Logo and link: the view's, then the appointment's brand's, then the firm's. Phone and fallback: the brand's, else the firm's |
| Booking page | `GET /api/book/:slug/config`, `public/book.html` | Logo and link: the view's, then the view's brand's (logo, website); no firm fallback, as before brands. The booked screen keeps the logo above the thank-you |
| Manage page, bad token | `GET /api/manage-config` | The brand of the public host the request came for (`hosts.brand_id`): its logo, site, phone, link and tab icon over the firm's; on the firm's hosts, the app host and any other host, the firm — also when the brand cannot be read |
| Booking/manage page favicon | `favicon_url` in `GET /api/book/:slug/config` (the view's brand) and `GET /api/m/:token` (the appointment's brand); `applyBrandIcon` in `public/book.html`, `public/manage.html` | The brand's `favicon_url` replaces the pages' three built-in firm icon links when it is an http(s) URL; null leaves them. A view has no icon of its own. `GET /api/manage-config` carries the key too — the host's brand's, null on the firm's hosts — and both pages apply it on a dead slug / token |
| Links in confirmations | per-view `confirm_template`; `firmConfig.publicUrl()` | `{{firm.public_url}}` is the brand's `public_url`, else `firmConfig.publicUrlFor(brand.id)` — the brand's primary public host, else `publicUrl()` (`mergeTemplateIdentity`). A template that types the firm's host still shows it |

Staff-facing sends stay on the firm identity and are not brand surfaces: `apptService.staffSmsFrom` and the office/provider notices, `taskService`, `lib/alerting.js`, alert-IT, CTA staff sends, the decisions function, the event digest.

On the same identity but out of v1: `routes/portal.branding.js`, `services/portalAuthService.js`, `routes/api.redirects.js`, `routes/pageLanding.js`, `routes/unsubActions.js` (the unsubscribe / preferences page a marketing email links to names the firm, a brand's email included), and `campaignService.sendPromotional` (a workflow's promotional email: always the firm's footer).

## Model

A **brand is an override layer on the firm identity the code already has**, not a parallel identity system.

- The firm identity is the settings in `lib/settingsRegistry.js` sections `identity` (`firm_name`, `fe-firm_logo_url`, `fe-firm_phone`, `fe-firm_site_url`, `firm_email`, `firm_address`, `firm_attorney_name`) and `senders` (`sms_default_from`, `email_default_from`), plus the manage-page templates and fallback in `booking`.
- The firm identity has **two read paths**, and each consumer keeps the one it had, which is what makes an unbranded send unchanged: `lib/firmConfig` (`cfg`, a 60 s in-memory cache with env fallback) serves the template values, and a fresh `settingsService.getSettings` serves the senders and the manage-page settings. `sms_default_from`, `email_default_from` and the `manage_*` keys are not in firmConfig's registry (`cfg()` throws on them).
- `brands` holds the brandable keys as **nullable** columns. NULL = inherit the firm's value. Plus brand-only fields: `slug`, `public_url`, `favicon_url`.
- **No brand = the firm.** Every brand-aware read is `brand value ?? firm value`, so an unbranded send is byte-identical to what it was before the arc.

### Two template namespaces

The resolver has `{{firm.*}}` and `{{brand.*}}` pseudo-tables (`services/resolverService.js` `PSEUDO_TABLES`).

- `{{firm.*}}` is **merged**: brand override else firm, within ruling 7's limit (`brandService.mergeTemplateIdentity`). Fields: `name`, `postal_address`, `phone`, `email`, `logo_url`, `site_url`, `public_url`, `sms_from`, `email_from`, and the three unbrandable ones. The firm's values come from firmConfig in memory, and only the fields a text names are read; `firm.sms_from` / `firm.email_from` are the fresh settings read the send sites make (`brandService.sendersOf`), made only when the text names one the brand does not supply — so the placeholder and a send's real sender cannot disagree.
- `{{brand.*}}` is **raw**: the brand's own values (`name`, `slug`, `phone`, `email`, `postal_address`, `logo_url`, `site_url`, `public_url`, `sms_from`, `email_from`, `favicon_url`), unresolved when the send has no brand or the field is NULL. It exists for fallbacks the merged view cannot express, such as the reminder sender `{{brand.sms_from|default:{{users.default_phone}}}}` (branded appt → brand line; unbranded → the provider's line). The manage-page templates and fallback are not fields of it. A caller cannot supply it: `refs.brand` is ignored.
- A caller-supplied `refs.firm` snapshot wins untouched: `firm.*` is the snapshot (a field it lacks is unresolved), `brand.*` is unresolved, and no brand is looked up whatever else the refs hold. `lib/complianceFooter.firmValues()` is the snapshot's shape and does not grow.

No stored sequence step or booking view uses a `{{firm.*}}` placeholder as of 2026-12-07, so merging changes no existing output.

### The person a message is from

Fred, 2026-12-08: every appointment and case is tied to a brand (NULL = the firm) and to a person, so a message can be signed. The name is `{{staff.*}}`, not `{{brand.staff_*}}`: the person belongs to the appointment or the case, and a brand has more than one mediator.

`lib/staffRef.js` is the one place that decides who it is — `refs.staff_user` when the caller passes the key, `appts.appt_with`, `cases.staff_user`, the send's brand's `brands.staff_user`, the firm setting `firm_default_staff` — the first that is an ACTIVE user (`user_auth LIKE 'authorized%'`), fetched in one `users` query; user 0 is automation and never a person. An appointment's person is `appt_with` and nothing else: there is no second column, and unlike the brand it does not decide alone — a deactivated provider is passed over. Fields: `id`, `fname`, `lname`, `name`, `initials`, `email`, `phone` (the default sender columns first, else the user's own).

The resolver's `staff` pseudo-table is filled from it, only when the text names it; `refs.staff` is ignored. The brand is the one Step 4b finds, so beside a `refs.firm` snapshot there is none and the brand's person is skipped. `scanExpressionRefs` reports `staff` as a table, so the e-sign and portal allow-lists refuse it.

Writers: `caseService.createCase` / `updateCase` and `brandService.create` / `update` store NULL or an ACTIVE user (`staffRef.assignable`, 400 otherwise); an update keeps the user the row already holds, deactivated or not (`assignableKeeping`). Both columns are `tinyint` like `users.user`, added by `scripts/brandsBr6aStaffColumns.js` (applied 2026-12-08, `ref/migrations/2026-12-08_brands_br6a_staff_columns.sql`; proven on the real table definitions by `tests/brandsBr6a.mysql.test.js`). The contract is pinned in memory by `tests/brandsBr6b.test.js` and on the engine by `tests/brandsBr6b.mysql.test.js`.

The screens (BR6c): the case page's Overview tab has a Staff box under Brand (`renderCaseStaff` / `caseStaffChanged` in `public/case.html`: the shell's `firmData.users`, active people and never user 0, plus the user the case holds; `PATCH /api/cases/:id {staff_user}`; repainted by the sync reader), and the Brands tab a Default person select (`drawStaff` in `public/caseconfig/brands.html`, the same list, `staff_user` in `SEND_FIELDS`; its hint names the firm's `firm_default_staff`). Tests: `tests/brandsBr6c.test.js`, `tests/configBrandsTab.test.js`.

Reports and Casey read the three columns (BR5d): `cases.brand_id`, `cases.staff_user` and `brands.staff_user` are in `lib/reportSchema/manifest.js`, each note naming its join and what NULL means.

**Workflow steps (BR6d).** A workflow step has no refs; its RUN has a case and an appointment. `workflow_executions.case_id` / `appt_id` are stamped at creation by `lib/workflow_engine.resolveExecutionLinks` — explicit (the start route's wrapped `case_id` / `appt_id`, a bad one is a 400) > `init_data[workflows.default_case_id_from / default_appt_id_from]` (a non-id is skipped) > for a sequence-started run the enrollment's `appt_id` > NULL — at all four creation sites, and never change. `lib/workflowBrandRefs.js` collects the bare `firm.X` / `brand.X` / `staff.X` tokens of a step's config and asks `resolverService.resolve` for each with `refs.appts` / `refs.cases` built from the run's links, so a token means what it means in a sequence step (Step 4b's brand order, `lib/staffRef.js`'s person order); `attachSettingRefs` loads them (`context.brandRefs`), `resolveSingle` reads them AFTER the run's variables and not at all when the run has a variable named `firm` / `brand` / `staff` (that run's `{{staff.phone}}` stays its own variable's field, empty or not), a token the resolver cannot fill is `''`, a DB error fails the step like an unreadable setting. No modifiers: the engine has none. The links come from the row the engine already loaded (`SELECT *`), no extra query. `PUT /workflows/:id` saves the three `default_*_id_from` keys (the Edit Workflow dialog's "What a run is about"; before BR6d `default_contact_id_from` had no writer but SQL — 1 of 44 workflows had it, 33 of 20,564 runs a contact); a duplicate copies them. `caseService.listCaseWorkflows` lists `we.case_id = ?` beside the related contacts' runs; `mergeCases` moves the column to the survivor. Columns: `scripts/brandsBr6dWorkflowLinks.js`.

### Where the placeholders exist

`{{brand.*}}` and the merged `{{firm.*}}` resolve wherever `resolverService.resolve` runs with `refs.brand_id`, `refs.appts` or — with no appointment — `refs.cases`: sequence steps (`executeStep` resolves the whole `action_config`, `from` included, with `buildRefsForStep`'s refs, which set `refs.appts` from `trigger_data.appt_id`), view confirmation templates, the manage-page templates and `apptService` confirmations. **Workflow steps do not go through the resolver**, so neither namespace exists there; the one resolver call a workflow step makes — a `send_email` design's merge tags — passes the contact only, so it gets the firm.

The whitelist validators built on `scanExpressionRefs` (esign expressions against `ALLOWED_TABLES`, portal cards against `PORTAL_FIELD_WHITELIST`) are allow-lists: `brand.*` is refused there exactly as `firm.*` is, as long as `brand` joins neither list.

### Where a send's brand comes from

- **v1:** `appts.brand_id`, stamped from `booking_views.brand_id` at booking. A staff-created appointment gets the brand staff pick: both appointment dialogs in `public/scripts.js` carry a Brand select (`ycBrandPick`, hidden until `GET /api/brands` returns an active brand), and `POST /api/appts` checks the body's `brand_id` with `brandService.stampable` — null, or an ACTIVE brand; unknown, retired and malformed are a 400 — and hands the checked value over after its body spread. Nothing changes a brand on an existing appointment. `createAppt` stores the `brand_id` it is handed and never looks one up: the booking widget hands its view's brand, and the two paths that create a successor row — `rescheduleAppt` and the manage-page rebook — hand the predecessor's, as they carry `appt_view_id`, so a view edited afterwards cannot re-brand a booking (`rescheduleLater` creates no successor). The resolver derives the brand when the text holds a `firm.*` / `brand.*` placeholder and `refs.appts` is anchored on `appt_id`: one `SELECT brand_id FROM appts`, only then (the brand row itself comes through `getCached`). `refs.brand_id`, when the key is present, replaces the lookup — `null` meaning the firm — and the three send sites pass it: they know the brand already, or look it up once for the sender.
- **Documents (BR8)** — no column: a document reads its case's brand when it is made. `esignPrefillService.buildContext` loads the row of `cases.brand_id` (a failed read fails the build) and the sync `firm.*` resolvers serve the brand's own name / phone / email / site_url / whole postal address, else the firm's; `attorney.name` never. `esignSendService._tryNotifyRecall` names the brand of the request's case. `formPdfService._logoDataUri(db, sub)` takes the brand's `logo_url` through the submission's case or appointment (`appts.brand_id`), else the firm's; one fetch per URL. A contact-linked or unlinked document is the firm's.
- **Marketing campaigns (BR9)** — `brands.marketing_footer` (json, NULL = the firm's for all three; `scripts/brandsBr9MarketingFooter.js`): `{attorney_name, debt_relief_statement, ad_label}`, each `{mode:'none'}` or `{mode:'own', text}`, an absent key = the firm's (`brandService.cleanField`). `brandService.marketingValues(brand)` → `{firm, omit}`: `complianceFooter.firmValues()` with the brand's name / phone / whole postal address laid over it and the three lines as set — an omitted line is `null` in `firm` (a body naming it is unresolved, so not sent) and named in `omit`. `campaignService.marketingSender(db, brandId)` is the one reader: `ensureSendSnapshot` freezes `firm` and, for a branded campaign only, `brand_id` and `omit` into `campaigns.send_snapshot` (an unbranded snapshot has neither key); `previewCampaign` and `testSendMarketing` read it live. `buildComplianceFooter({omit})` leaves out only a NAMED line (`OMITTABLE`) — a missing attorney name without it still throws; sender name, postal address and the unsubscribe links cannot be omitted. Not the brand's: the Reply-To (`marketing_reply_to`), the sender, the List-Id, `sendPromotional`, and the `/u/` page. Not in the report manifest (no regrant). Real engine: `tests/campaignC2.mysql.test.js` block B, `tests/brandsBr9a.mysql.test.js`.
- **Campaigns (BR7)** — `campaigns.brand_id`, nullable, picked at compose (the Send as box, `brand_id` on `POST /api/campaigns`), on a campaign of either class: `campaignService.campaignBrand` takes null or an ACTIVE brand (`brandService.stampable`). For an OPERATIONAL campaign `executeSend` and `previewCampaign` pass it as `refs.brand_id`, and only when it is set — an unbranded campaign's refs are `{contacts}` as before the column. A marketing campaign passes a `refs.firm` snapshot and never `refs.brand_id` (next bullet). The sender stays the composer's choice — the brand's `sms_from` / `email_from` are not applied. Column added by `scripts/brandsBr7CampaignsBrandId.js` (one `ALTER … ALGORITHM=INSTANT`, after `design_id`; `tests/brandsBr7a.mysql.test.js`); the send proven on the real engine by `tests/brandsBr7b.mysql.test.js`.
- **A brand on a case** — `cases.brand_id`, nullable, set by staff on the case and never derived. The column is added by `scripts/brandsBr5CasesBrandId.js` (one `ALTER … ALGORITHM=INSTANT` under a 5 s lock wait, placed after `bk_7steps_course`, ahead of `custom` and the cf_ VIRTUAL columns; proven on the real table definition by `tests/brandsBr5a.mysql.test.js`). Applied 2026-12-08 (`ref/migrations/2026-12-08_brands_br5a_cases_brand_id.sql`). Built (BR5b): a send with no `refs.brand_id` and no appointment, anchored on `refs.cases.case_id`, takes the case's brand (the resolver's Step 4b, one `SELECT brand_id FROM cases`); an appointment in the send decides alone, so an unbranded appointment on a branded case is the firm's. `caseService.createCase` / `updateCase` take `brand_id` as NULL or an ACTIVE brand (`brandService.stampable`, 400 otherwise); `updateCase` keeps the value the case already holds, so a case whose brand was retired still saves. A case merge treats it like any column: the survivor's, else the loser's, a conflict when they differ. The case page's Overview tab has the Brand box (BR5c: `renderCaseBrand` / `caseBrandChanged` in `public/case.html` — `GET /api/brands` once per page, active brands plus the one the case holds, `PATCH /api/cases/:id {brand_id}`), and `newApptDialog` opened from a case starts its Brand box on the case's active brand (`caseFixed.brand_id` → `ycBrandPick.fill(id, preselect)`); a dialog that picks its case from a list does not. Reports and Casey read it (BR5d: the manifest entry; the `yc_report` regrant comes before that backend, as for any column added to a manifest table). It never re-brands an appointment that exists, and it says nothing about the case's contacts. `caseService` accepts any real column of `cases` (`fieldDefService.writableColumns`), which is why the two writers check `brand_id` themselves.
- **Later:** pages and forms, and the hosts table (a host names its brand: `/api/manage-config` is branded by Host, and link minting falls back to the brand's host).

## Schema (BR1)

- `brands`: `id`, `slug` (unique), `name`, `active`, the nullable identity and sender overrides, `manage_cancel_template`, `manage_reschedule_template`, `manage_fallback_url` (json), `public_url`, `favicon_url`, audit columns. Column COMMENTs carry "NULL = inherit the firm setting <key>".
- `booking_views.brand_id` and `appts.brand_id`: NULL by default, no FK cascade (brands are deactivated, never deleted).
- Migration as a node script on one connection (CHECK, then `--apply`, low `lock_wait_timeout` — `appts` is a live table), per CLAUDE.md.
- `brands` joins the report manifest; `scripts/reportGrantUserProvision.js --apply --rotate` runs before the backend deploys.
- `brands` is not a sync-bus entity: no `yc-sync.js` matcher.

## Slices

0. **BR0 — this design into the repo** (doc-only).
1. **BR1 — table + service + manager, no behaviour change.** In three landings:
   - **BR1a** the migration (`scripts/brandsBr1Migrate.js`), run before the code.
   - **BR1b** the backend: `services/brandService.js` (CRUD, a 60 s cache invalidated on write), `routes/api.brands.js` (any staff reads; `firm.settings` writes), `brand_id` on the booking-views API, the stamp in `createAppt` and the carry on the two successor paths, the report manifest.
   - **BR1c** the screens: a Brands tab in YisraCase Config (`public/caseconfig/brands.html`; every staff member reads, `firm.settings` writes; retire and restore, no delete), and a brand picker on the booking-view editor (a retired brand is offered only on a view that already carries it; when the brands fail to load, Save leaves `brand_id` out of the body).
2. **BR2 — the sends and the manage page read the brand.**
   - The merged read is brand value ?? firm value, made by each consumer where it already read the firm (`sendersFor`, the resolver's `mergeTemplateIdentity`, the manage page's `loadManageSettingsFor`) — there is no single `identityFor`: one was built and had no caller, since any shared read would have changed an unbranded site's settings query. Null or unknown id = the firm; a retired brand still applies. `getCached` hands out copies and carries a generation, so a read in flight across a write is not re-cached.
   - Resolver: merged `firm.*`, raw `brand.*`, `refs.brand_id` or derivation from `refs.appts`.
   - One sender helper, `sendersFor(db, { brandId })`, at the three code send sites in the table. In `sendApptConfirmation` a failed brand lookup sends nothing rather than falling back to the firm's line.
   - Manage page: `loadManageSettingsFor(db, appt)` lays the appointment's brand over the firm's manage settings — the two texts, the fallback link, logo, site and phone. `GET /api/m/:token` keeps its keys; `public/manage.html` is unchanged.
   - Booking page (BR2c): `GET /api/book/:slug/config` serves the view's logo and link, else its brand's logo and website — one cached brand read, only for a branded view missing either; a failed read costs the logo, not the page. `public/book.html` puts the logo back on the booked screen and centres it (`tests/brandsBr2c.bookingPage.test.js`).
   - Tests: an unbranded send pinned at every site against the statements and output of the code before brands (the regression gate); the snapshot path untouched with no query; each field's fallback; a real-engine twin for the derivation query (`tests/brandsBr2*.test.js`).
3. **BR3 — VMC cutover (data, Fred's console).**
   - Create the VMC brand row and point views 3/4/5 at it. Move them to `type_key='mediation'`, and give that type `client_attends=1` and a default length (it has `client_attends=0`, no length, and is unused).
   - Switch the `from` of template 21's three client steps to `{{brand.sms_from|default:{{users.default_phone}}}}`, through draft and publish, so any branded appointment texts from its brand line without a per-brand template. Optionally a mediation-worded template filtered on `type_key=mediation`.
   - Confirmation links use `{{firm.public_url}}/m/…`.
   - Console scripts assert their base and end state.
4. **BR6 — the person a message is from.** BR6a the two `staff_user` columns; BR6b `lib/staffRef.js`, the resolver's `staff` pseudo-table, the checked writers, the firm setting; BR6c the two screens; BR6d the run's case and appointment, and the three families in workflow steps.
5. **BR4 — later.** Hosts tie-in, the portal (e-sign and form PDFs take the case's brand since BR8), the code that reads `cases.brand_id` (BR5). The favicon swap in book/manage.html is BR10 (the pages do it themselves; the interim proxy's swap is no longer needed).

## Coordination with the hosts-routes arc

That arc builds a hosts table with one primary public host per tenant, where `publicUrl()` mints. Brands need links minted on the brand's host: the hosts table gets a nullable `brand_id`, and link minting is `brands.public_url ?? brand's primary host ?? tenant's primary host` (`brandService.mergeTemplateIdentity` → `firmConfig.publicUrlFor`). `/api/manage-config` can only be branded by Host; that arc built it (the host's brand over the firm).

Shared file lanes: `routes/api.bookingViews.js`, `public/bookingviewsmanager.html`, `lib/firmConfig.js`. One arc at a time on each; the order is agreed between the two managers in scratch.

## Interim in place

- None on virtualmediationcenter.com: eight path routes (`/b/*`, `/book/*`, `/api/book/*`, `/m`, `/m/*`, `/api/m/*`, `/api/manage-config`, `/api/readonly/front-door*`) send the app's paths to the front-door Worker `yc-front-door`, which rewrites nothing and passes the visitor's own address, so the per-IP limits (reads 30/min, bookings 5/10 min) count per visitor; every other path is VMC's own site (`ref/FRONT_DOOR_RUNBOOK.md`, "A brand's public host on someone else's site"). The earlier Worker `vmc-booking-proxy` holds no route.

## Prerequisites outside the code

- **VMC text line:** confirm in RingCentral that SMS is enabled on 248-783-2000 and that it sits under a registered 10DLC campaign. If VMC is its own legal entity, its campaign is registered under VMC's brand.
- **VMC email:** virtualmediationcenter.com has no mailbox (MX is forwarding only; no DKIM, no DMARC). `emailService.sendEmail` needs an `email_credentials` row for the sender, so sending as a VMC address needs a path first: a Workspace alias or secondary domain, or an SMTP sender. Either way SPF, DKIM and DMARC records go in DNS.
- **Inbound replies** to the VMC line land in YisraCase like any other line's. Someone has to watch them.
