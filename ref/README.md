# ref/

Reference material that lives next to the code. Three tiers:

## Root — living documents only
- `database.sql` — auto-generated schema dump (`npm run db:ref`, pre-commit
  hook). **Never hand-edit.**
- `routes.md` — auto-generated route inventory (`node scripts/updateRoutes.js`).
- `SCHEMA_CONVENTIONS.md`, `plans.md`, `SETUP_cloud_tasks.md` — living reference.
- `YISRACASE_VISION.md` — the destination YisraCase is built toward (Fred's
  north star): a general CRM, legal first; engine vs template vs module; the
  tenant-two milestone. Governs *what it is for*; `plans.md` governs *how*.
- `CASEY_VISION.md` — the destination Ask Casey is built toward (Fred's
  north star) and the standing default that the burden of proof sits on
  excluding a capability. Governs *whether*; the actions plan governs *how*.
- `archive/ASK_CASEY_ACTIONS_PLAN.md` — Casey v1's actions arc (v1 retired 2026-11-24, Casey v2 S6)
  (action slices A*, platform slices P*, release gates, rulings pending). Moves
  to `archive/` when the arc closes; its worker paste-prompts live in
  gitignored `local/`.
- `INFRA_GCP.md` — the Google Cloud setup that lives nowhere in git (service
  config, Cloud SQL, schedulers, queues), its rebuild runbook, the
  maintenance-mode procedure, and new-machine setup for local development.
- `FRONT_DOOR_RUNBOOK.md` — putting a host behind the Cloudflare Worker,
  step by step: the stages of `scripts/frontDoor.js` and the three steps done
  by hand (the Cloud Run env var, the Worker route, the Cache Rule).
- `TENANCY_RUNBOOK.md` — creating a tenant, step by step: who does each step
  today, the exact `scripts/tenants.js` command, and what would automate it.
- `AI_CONTEXT.md` — deep context for AI sessions. Read its CURRENCY header
  first: §0 carries the newest deltas and OVERRIDES the body sections where
  they conflict, so a section found by grep alone can be out of date.
- `DOCS_REVIEW.md` — the full review that keeps `AI_CONTEXT.md` and
  `manual/` honest, run when Fred asks. Its input is the doc-debt queue in scratch `ns=docs`.
- Design contracts still canonical for shipped subsystems:
  `FORM_TEMPLATE_SCHEMA_V1.md`, `EXTERNAL_FORMS_DESIGN.md`,
  `EXTERNAL_CODE_CSS_DECISION.md`, `UNIFIED_EVENTS_DESIGN_V0_5.md`,
  `YISRACASE_STORE_AND_BUS_DESIGN_V2.md`, `THEME-CHEATSHEET.md`,
  `THEME-HANDOFF-v2.md`, `TOKEN-MAP.md`, `CTA_DESIGN.md`,
  `CUSTOM_FIELDS_DESIGN.md`, `PHONE_DELIVERY_DESIGN.md`, `YISRAMAIL_DESIGN.md`
  (the last three arcs are closed or shipped — marketing email live since
  2026-11-05 — but code, tests and live schema COMMENTs cite them as the
  subsystem's contract, through their "As built" sections — they stay here).
- Design docs of arcs still open (each moves to `archive/` when its arc closes,
  unless it becomes the shipped subsystem's contract): `ACCESS_CONTROL_DESIGN.md`,
  `COMMS_ARCHIVE_DESIGN.md`, `MAILBOX_SYSTEM_DESIGN.md`,
  `MAILBOX_GMAIL_PARITY.md` + its `.console.js` (the Apps Script retired
  2026-11-06; both move to `archive/` with the step-6 kit),
  `EMAIL_ATTACHMENTS_DESIGN.md` (email attachments → Dropbox, docs@ first),
  `EMAIL_PROVIDER_PLAN.md` (S0–S1 ran 2026-12-23; S3, the 4lsg.com move, still planned), `BRANDS_DESIGN.md` (separately branded
  businesses on the one account, VMC first), `FOLLOWUPS_DESIGN.md` (the
  live list of people waiting on an answer — design, nothing built), `CHAT_DESIGN.md`
  (design only), `DOCUMENTS_V3_DESIGN.md` (YCv3 storage providers,
  folders and onboarding — ratified 2026-11-17, no arc open), `MCP_OAUTH_DESIGN.md` (the OAuth
  connector for `/mcp`: staff sign in as themselves — design; the tables, the public OAuth routes and the consent pane exist, dark; `/mcp` does not take its tokens yet), and `AUDIT_TENANCY.md` (the tenancy arc's input inventory).
- `gas.js` — deployed Apps Script source, kept byte-identical to the live
  script. Cite it by FUNCTION name (`services/emailIngestService.js` cites
  `forwardTestTrigger()`), never by line number — the file is re-pasted from the
  editor whenever the script changes. It holds no secrets: those live in the
  script's Script Properties (`INGEST_API_KEY`, `PABBLY_DOCS_RELAY_URL`).
- `artifact-registry-cleanup-policy.json` — GCP artifact-registry retention
  policy, applied out-of-band.
- **dbkq script I/O** — a captured source page, the definitions the converter
  generates from it, and the coverage report. Dated like migrations and easy to
  mistake for them, but nothing here was ever applied to the DB:

  | File | Used by |
  |---|---|
  | `2026-09-04_dbkq_coverage.md`, `2026-09-04_dbkq_definition.v1.json`, `dbkq_source_2026-09-04.html` | `scripts/dbkq_convert.js`, `scripts/dbkq_verify.js` |
  | `2026-09-06_dbkq_definition.v1.2.json`, `dbkq_live_definition_2026-09-06.json` | `scripts/dbkq_v12_polish.js`, `tests/dbkqV12Polish.test.js` |

  This is the only dated material left at root, and the rule that put it here
  is KIND, not who reads it. Applied migrations go to `migrations/` even when a
  test loads one — `genTypeKeyBackfill.js` reaches them through a `MIG()`
  helper, and the U2b, U8 and r15_rules suites spell out `ref/migrations/` in
  their `path.join`. Test fixtures go to `tests/fixtures/` and are not
  reference material at all. If a new file is neither, it lands here; if it is
  one of the two, move it and fix the reader.

  Corollary: never derive one file's path from another's by string surgery.
  `genTypeKeyBackfill.js` used to build the E0a path by replacing the E0b
  filename inside `E0B_PATH`; the moment the two sat in different directories
  the suite stopped loading. Each path gets its own constant.

## migrations/ — applied, historical
Dated `.sql` and definition-JSON payloads already applied to the live DB and
worth keeping. The filename date is the applied date. These are records, not
templates — several predate automation versioning and are unsafe to copy
(see `manual/03-YisraFlow/16-versioning.md`). Current schema truth is
`database.sql`.

**Not every applied migration is kept, and not every one needs to be.** Keep it
when it records something `database.sql` cannot: a one-time data backfill or
transform, a definition payload, a rationale worth re-reading, or a file a test
or script loads. Plain DDL whose entire result is visible in the schema dump —
add a column, add an index, widen a varchar — has already been captured by the
dump and can be dropped once applied. The corollary: the absence of a file here
is not evidence a change never happened; `database.sql` is, and git history
holds the rest. When unsure, keep it — deleting one a guard walks breaks tests.

New migrations: land here as `YYYY-MM-DD_name.sql` once applied, if kept.

Two guards walk this directory rather than a fixed path, so seeds stay covered
wherever they sit: `tests/aiMatchTypes.registry.test.js` recurses all of
`ref/**/*.sql` looking for `INSERT INTO ai_match_types`, and
`tests/schemaConventions.test.js` cites the collation migration.

## archive/ — dead working documents
Worker prompts, arc charters, one-off audits, superseded plans, source
snapshots. Kept for archaeology; nothing here is current. When an arc closes,
its working docs move here.

Archived does not mean unreferenced: `ORIGIN_SEPARATION_ROLLOUT.md` is still
cited from `lib/auth.superuser.js`, `lib/firmConfig.js`,
`lib/internal_functions/decisions.js`, `routes/pageLanding.js` and
`services/taskService.js` as the rationale for the public/app origin split, and
`AUTOMATION_VERSIONING_AUDIT.md` from `tests/versionPredicateCoverage.test.js`.
Those are provenance citations, not live reads — but keep the paths honest when
files move.

## Subdirectories
- `manual/` — deploy runbooks staged alongside the served `manual/` chapters,
  not yet folded into one. Currently just the FIL-1 trustee-validation runbook.
- `pages/` — external-form page templates (`form.html`, `submitted.html`);
  read by `tests/sendingformBk.dbkqLink.test.js`.
- `templates/` — e-sign template artifacts; read by
  `tests/esignPrefill.notice.test.js`.
- `tools/` — reference copies of SU-authored tools whose live copy is a row
  of the `tools` table (served at `/tool/<key>`; manual
  `08-Admin-Tools/11-tool-actions.md`). Like `gas.js`, each is kept
  byte-identical to the live tool — edit here and paste, or copy back after an
  edit in Tool Manager — and its header says how to install it. Nothing serves
  these files. `clio-code.html` (Get Clio Code) is read by
  `tests/clioTool.test.js`, and `clio-code-2.html` (the SweetAlert2 variant of
  the same tool) by `tests/clioTool2.test.js`.

## Known dangling references
One file this tree is expected to contain does not exist and has no git
history — it is cited but was never committed:

- `streak-schema.sql` — the external Streak schema `gas.js` feeds. Cited from
  `routes/api.streak.js`.

Restore it here or drop the citation; right now the trail dead-ends.

`AI_CONTEXT.md` was on this list until 2026-09-14, when it landed at
`ref/AI_CONTEXT.md` and every citation to it was repointed: the "AI_CONTEXT §N"
form in `services/gcalService.js`, `services/dropboxService.js`,
`services/esign/zohoSignProvider.js` and `routes/api.temp.zohosign.js`, and the
old `YISRACASE_AI_CONTEXT.md` filename in `ref/plans.md`,
`startup/dbReadonly.js` and `manual/03-YisraFlow/README.md`.
