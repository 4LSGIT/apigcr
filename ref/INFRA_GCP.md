# INFRA_GCP.md — Google Cloud setup for svpcac (app.4lsg.com)

Captured from live state 2026-09-20; `mailbox-ingest` scheduler job added 2026-10-09; maintenance mode + the `yc-hook-spool` queue (§9) added 2026-10-12; the database moved to Cloud SQL 2026-10-13 (§1, §2, §5–§7; local development §10) and the VPC connector / NAT / static-address chain was removed in 2026-10 (§1); the comms archive bucket, its grants and `COMMS_ARCHIVE_BUCKET` added 2026-10 (§2, §5, §6 step 10a, §7); the 1-year Cloud SQL commitment bought 2026-10-27 (§2); the uptime check's route and create command added 2026-12-21 (§2; the check and its alert policy created in the console 2026-12-21); the runbook for a tenant's document bucket added 2026-12-25 (§6 step 10b); the test document bucket `lsg-yc-docs-twin1` and one developer login's right to act as the runtime SA added 2026-12-28 (§2); tenant 1's document bucket `lsg-yc-docs-4lsg` made 2026-12-29 and both document buckets' CORS rule set to any origin the same day (§2). No open TODOs. Project `lsg-api-425223` (number `618099140949`), region `us-east1`.

**Why this file exists.** The deploy pipeline (`cloudbuild.yaml`) only ever runs
`gcloud run services update --image=...` — every other piece of the system (env vars,
scaling, the Cloud SQL attachment, the build trigger, cleanup policies, DNS) is sticky mutable
state that was configured once in the console or CLI and lives nowhere in git. This file
is the rebuild runbook and drift reference for that state.

**Redaction rule.** This repo is fetched unauthenticated, so: secret env vars appear as
NAMES only, and the DB coordinates (database name, account names, the
instance's IP) are deliberately not written here. Resource names — the service, the
Cloud SQL instance, the queues — are not secrets: every one is IAM-gated.
Values live in the live service config (console → Cloud Run → svpcac → revision → variables)
— keep a private export current with:
`gcloud run services describe svpcac --region=us-east1 --format=export > svpcac.export.yaml`
(contains all secret values; store off-repo, e.g. local `~/keys/`).

---

## 1. Architecture

GitHub push to `4LSGIT/apigcr` `main` → Cloud Build trigger (GitHub App, currently in
location **global**) runs repo `cloudbuild.yaml` → docker build (classic builder,
`--cache-from` a `:cache` tag; app image `FROM` a prebuilt base with node+chromium) →
push to Artifact Registry `us-east1/cloud-run-source-deploy/apigcr/svpcac` → `gcloud run
services update svpcac --image=...:$COMMIT_SHA`. Push-to-live ≈ 2 min.
The build runs no tests and does not wait for any: the suite runs on GitHub Actions
(`.github/workflows/node.js.yml`, on `main` and `land/**` pushes), and `local/land.sh`
fast-forwards `main` only after a green run on the same SHA. The trigger's `^main$`
filter is what keeps those `land/**` pushes from deploying — keep it anchored.

**Database:** Cloud SQL for MySQL 8.4, instance **`yc-mysql`** (same project and
region). Cloud Run reaches it over the Unix socket `/cloudsql/<connection name>`, which
Cloud Run mounts on a revision deployed with `--add-cloudsql-instances`; the connection
is IAM-authorized and encrypted by Google's connector: no IP allowlist, no VPC
connector, no NAT. The app picks the socket when `INSTANCE_CONNECTION_NAME`
is set (`lib/dbTarget.js`). A developer machine uses the Cloud SQL Auth Proxy (§10).
How the database got here from SiteGround: `ref/archive/DB_MIGRATION_2026-10.md`.

**Outbound traffic** (Dropbox, RingCentral, IMAP/SMTP, webhooks) leaves Cloud Run
directly, from Google's shared address pool: **the app has no fixed egress IP**, so
nothing outside can allowlist it by address. Until 2026-10 it had one — a Serverless VPC
Access connector, a Cloud NAT and a reserved address, built because the previous
database host (SiteGround remote MySQL) accepted only allowlisted IPs. Cloud SQL made
that chain pointless and it was deleted (≈ $7–8/mo). If a fixed address is ever needed
again, §6 steps 2–4 rebuild it; the address will be a new one.

Front door: `app.4lsg.com` is a **Cloud Run domain mapping** (DNS CNAME →
`ghs.googlehosted.com`), and so are the firm's two public hosts, `4lsg.com` and
`www.4lsg.com` (§2). Uploads: GCS bucket `uploads.4lsg.com` served via DNS CNAME →
`c.storage.googleapis.com`.

## 2. Inventory (as of 2026-09-20; Cloud SQL rows, the NAT chain's removal and the comms archive 2026-10)

| Resource | Name / value | Notes |
|---|---|---|
| Cloud Run service | `svpcac`, us-east1 | 1 vCPU / 1 Gi, maxScale 6, **minScale unset (0 → cold starts)**, concurrency 80, timeout 900 s, port 8080 (http1), startup-cpu-boost on, default TCP startup probe, ingress all. Container name `apigcr-1`. No VPC connector: egress is direct (§1). Cloud SQL instance attached (annotation `run.googleapis.com/cloudsql-instances`). |
| Runtime/deploy SA | `618099140949-compute@developer.gserviceaccount.com` | Default compute SA does everything: runtime, build, deploy. Holds `roles/cloudsql.client` — the socket does not connect without it. Also `roles/iam.serviceAccountTokenCreator` **on itself** (V4 signed URLs with no key file, through the IAM Credentials API — `iamcredentials.googleapis.com` must stay enabled) and `roles/storage.objectUser` on the comms archive bucket (below). |
| Cloud SQL | instance `yc-mysql`, us-east1 (zonal), MySQL 8.4, Enterprise edition | Tier `db-custom-1-3840` (1 vCPU, 3.75 GB → InnoDB buffer pool ≈ 1.4 GB, which holds the whole ~0.9 GB database; the shared-core `db-g1-small` was measured and rejected — its 640 MB pool could not). 20 GB SSD, auto-increase. Daily backup 08:00 UTC, 7 kept; binary log on, 7 days of point-in-time recovery. Maintenance window Sunday 09:00 UTC. **Deletion protection on** (the backups live with the instance). Four database flags — §7. Connection name `lsg-api-425223:us-east1:yc-mysql`. Has a public IP with ONE authorized network (the Pabbly connector's address); everything else connects by IAM. Accounts: an app account (all privileges on the one database), a read-only account (SELECT only — the `user_ro` pool), a least-privilege report/assistant account (per-column SELECT on exactly the report manifest's tables — the `user_report` pool, provisioned/re-generated by `scripts/reportGrantUserProvision.js`), one for Pabbly bound to its address, and root. Names and passwords are in the private runbook / the service config, not here. |
| Cloud SQL commitment | spend-based CUD `yc-mysql-us-east1-1y`, us-east1, on the project's billing account | Bought 2026-10-27: **$0.05/h, discounted** ($36.00 per 30 days), 1 year, term 2026-10-27 → 2027-10-27 (console times). **Auto-renew off; not cancellable, and it cannot be lowered or moved to another region.** Covers the vCPU + RAM of every dedicated-core Cloud SQL instance in us-east1 billed to the account, at the 1-year rate (vCPU $0.030975/h, RAM $0.00525/GiB-h: 25% off). Storage, backups/snapshots, IPs and network stay on demand. Sized to `db-custom-1-3840`'s vCPU + RAM: $0.06755/h on demand × 0.75 = $0.0507/h; the form takes two decimals, so 0.05, and ≈ $0.65/mo of vCPU/RAM stays on demand. Resizing UP: the extra is billed on demand, the commitment is still fully used. A smaller or shared-core tier (not covered at all), a stopped instance or another region: the $36 is still owed. Before the term ends, decide the renewal; size it from Billing → Reports, the vCPU and RAM SKU rows only: cost ÷ the rows' billed hours (not calendar hours — the newest day posts late) × 0.75, rounded DOWN. |
| GCS (migration) | bucket `lsg-yc-migration`, us-east1 | Uniform access, public access prevented. Staging for `gcloud sql import` only; the Cloud SQL service account has objectViewer on it. Holds nothing in steady state — an object left here is a full copy of client data. |
| AR repo (app) | `us-east1/cloud-run-source-deploy` | Docker. **Cleanup policy since 2026-09-20** (see §4). Holds `apigcr/svpcac` images incl. the `:cache` tag. |
| AR repo (base) | `us-east1/svpcac-base` | Holds `base:1` (node:24-slim + chromium + fonts, ~330 MB). **Deliberately NO cleanup policy** — see Dockerfile.base header. |
| AR legacy | `gcr.io` (us, ~113 MB), `cloud-run-source-deploy` (us-central1, ~147 MB, 2024) | Unused, ≈$0.03/mo. Delete if confirmed unreferenced, or ignore. |
| Build trigger (active) | `rmgpgab-svpcac-us-east1-4LSGIT-apigcr--maulx`, id `deae68ad-1912-4a06-9db6-516dab663a64`, location **global** | GitHub App, `4LSGIT/apigcr` push `^main$`, builds `cloudbuild.yaml`, SA = default compute. Two disabled June-2026 triggers remain (buildpack `3a276457`, docker `8934804e`) — keep disabled or delete. |
| Cloud Scheduler | `process-jobs`, us-east1, `* * * * *`, tz America/Cancun | `POST https://svpcac-<PROJECT_NUMBER>.us-east1.run.app/process-jobs` with header `x-api-key: <yck_ write key>` (value lives in the job config; view with `gcloud scheduler jobs describe`, mint/rotate in the app). Deliberately targets the run.app URL, not the custom domain — **the URL embeds the project number, so it changes on a project rebuild**. attemptDeadline 900 s; retries backoff 5 s→300 s. Tz is DST-less EST; irrelevant at every-minute but don't copy the pattern for daily jobs (FIRM_TZ is America/Detroit). |
| Cloud Scheduler | `mailbox-ingest`, us-east1, `*/2 * * * *`, tz Etc/UTC (created 2026-10-09 at `*/5`; `*/2` since the step-6 kit, 2026-11 — failure streaks and quarantine are time-gated, so the cadence moves neither) | `POST https://svpcac-<PROJECT_NUMBER>.us-east1.run.app/mailbox-ingest` with header `x-api-key: <yck_ key>` — its OWN key (labelled "scheduler mailbox-ingest"), revocable without touching `process-jobs`. attemptDeadline 600 s; **no retries** (`--max-retry-attempts=0`): every tick is a retry, and the run's `GET_LOCK('mailbox_ingest:<db>')` would turn a retry into a skip. Run budget 100 s (`MAILBOX_INGEST_BUDGET_MS`; 240 s at `*/5`) sits inside the deadline and under the tick, so a backlog run ends before the next tick instead of turning it into a lock skip. Deliberately NOT folded into the `process-jobs` tick: own pause switch (`gcloud scheduler jobs pause mailbox-ingest`), an IMAP-appropriate cadence, and failure isolation (an IMAP stall can't hold `process-jobs` open). Emit kill switch is DB-side: `email_ingest_sources` row `mailbox-imap` `active=0`. |
| Cloud Tasks | queue `yc-jobs`, us-east1 | Referenced by env `CLOUD_TASKS_LOCATION`/`CLOUD_TASKS_QUEUE`. Carries every doorbell (`lib/taskQueue.js`): near-due scheduled jobs (`/process-job/:id`), domain events (`/process-domain-event/:id`) and, since 2026-10-27, every received webhook (`/process-hook-execution/:id`). A doorbell is never the authority — the `process-jobs` tick drains whatever one missed, so a paused queue means ~1 min latency, not loss. Config (read with `gcloud tasks queues describe`, 2026-12-19): max attempts 3, backoff 10 s→60 s (16 doublings), no max retry duration; 5 dispatches/s, burst 10, 5 concurrent. So a task that keeps failing is gone a minute or two after its scheduled time, and the app schedules no doorbell more than 90 s ahead (`ACCEL_WINDOW_MS`). Each task is named for its tenant and carries the tenant's id in a header the handler checks (`lib/doorbellTenant.js`); it goes to that tenant's `app_url` — `CLOUD_TASKS_TARGET_URL` is not set, and must stay unset once there is a second tenant (`lib/taskQueue.js` header). |
| Cloud Tasks | queue `yc-hook-spool`, us-east1 — **PAUSED by design** | The hook spool (`lib/hookSpool.js`): where `POST /hooks/:slug` parks webhooks while `MAINTENANCE_MODE=1`. Paused = capture, resumed = replay to `/internal/hook-replay`. max-concurrent-dispatches 1, **max-attempts -1 (unlimited)**, backoff 30 s→600 s (5 doublings), no max retry duration, 2 dispatches/s, log sampling 1.0 (read 2026-12-19). A spooled task never gives up: paused, it stays until the queue is resumed or Cloud Tasks' own 31-day lifetime ends it — so a task spooled before the tenant header existed can arrive weeks later, and is accepted on the implicit tenant only. Leave it paused between uses; a RUNNING state is only correct while draining after a maintenance window. Procedure: §9. |
| GCS | bucket `uploads.4lsg.com` (US multi-region) | Served via CNAME `uploads.4lsg.com → c.storage.googleapis.com` (HTTP path). |
| GCS (document storage, TEST) | bucket `lsg-yc-docs-twin1`, us-east1 | A test bucket, made 2026-12-28 with `scripts/storageSeam/d5_bucket.sh` (§6 step 10b): Standard class, uniform access, public access prevention enforced, soft delete 30 days, the runtime SA's `roles/storage.objectUser`, CORS for any origin (one rule, origin `*`, since 2026-12-29; Google answers its preflight with `access-control-allow-origin: *`). **No firm's documents are in it and the app does not know it.** `tests/gcsDocumentProvider.gcs.test.js` writes and deletes `doc/<uuid>` objects there when run by hand; it holds one object on purpose, `_d5/probe.txt`. To run that test from a developer machine, `user:stuart@4lsg.com` (the login `gcloud auth application-default login` uses on Fred's Mac) holds `roles/iam.serviceAccountTokenCreator` on the runtime SA since 2026-12-28 — it lets that login act as the runtime SA; remove it with `gcloud iam service-accounts remove-iam-policy-binding` when the test is no longer run. |
| GCS (document storage, tenant 1) | bucket `lsg-yc-docs-4lsg`, us-east1 | 4LSG's document bucket, made 2026-12-29 with `scripts/storageSeam/d5_bucket.sh` (§6 step 10b), same settings as the test bucket: Standard class, uniform access, public access prevention enforced, soft delete 30 days, the runtime SA's `roles/storage.objectUser`, CORS for any origin. The service knows it by env `DOC_BUCKET` (§5). **It is empty and nothing writes to it**: the app-owned storage provider is not registered, so no firm can select it (`ref/DOCUMENTS_V3_DESIGN.md`, D5). It holds one object on purpose, `_d5/probe.txt`. |
| GCS (comms archive) | bucket `lsg-yc-comms-archive`, us-east1 | Call recordings, MMS files, later email (`ref/COMMS_ARCHIVE_DESIGN.md` §4). Default class **Archive**, uniform access, public access prevention **enforced**, soft delete **30 days**. Deliberately NO retention policy, NO Bucket Lock, NO lifecycle rule, versioning off, Google-managed key: "keep ten years" is the absence of deletion, not a rule. The only bucket-level grant is the runtime SA's `roles/storage.objectUser` (create/get/list/delete/update/restore objects): create, get and list for the archive sweep (its pre-flight checks all three), delete for SU purge (`ref/COMMS_ARCHIVE_DESIGN.md` §8). The app serves its bytes only through 5-minute V4 signed URLs (design P5). Holds one non-client object on purpose: `_s0/probe.txt` (the signing check reads it; delete detection and any unregistered-object check skip `_s0/`). Created and checked by `scripts/commsArchive/s0_infra.sh`. Delete detection: the app's nightly job `comms_archive_verify` (`15 7 * * *` UTC) stats 1/7 of the archived objects each night (the whole slice, paged; a slice it cannot finish alerts `comms_archive_verify_incomplete`), so every object is checked every 7 days (within 14 if a night is missed, 21 if two), inside the 30-day soft-delete window while it is still restorable; it skips `_s0/`, alerts `comms_archive_missing`, and runs regardless of the archive kill switch. |
| Domain mapping | `app.4lsg.com` → svpcac | DNS: CNAME `app` → `ghs.googlehosted.com.` (DNS-only record at the DNS host; NOT proxied through Cloudflare — Express/GFE headers visible). |
| Domain mapping | `4lsg.com`, `www.4lsg.com` → svpcac | The firm's public hosts (`ref/archive/ORIGIN_SEPARATION_ROLLOUT.md`; the app serves only the public allowlist there, `routes/pageLanding.js`). DNS, read 2026-12-11: apex `A` → `216.239.32.21` / `.34.21` / `.36.21` / `.38.21`, `www` CNAME → `ghs.googlehosted.com.`; the zone's nameservers are the registrar's (`dns1` / `dns2.registrar-servers.com`), not Cloudflare's. Moving them behind the Cloudflare Worker: `ref/FRONT_DOOR_RUNBOOK.md`, "The firm's own hosts (4lsg.com, www)". |
| Secret Manager | **not used** | All config is plain env vars on the service (§5). `gcloud secrets list` prompts to enable the API — that's the tell. |
| Other SAs | `firebase-adminsdk-kg83l@…`, `local-fred@…` (Fred's local dev), appspot default | A `runapps` firebase-hosting integration (2024-07) is still annotated on the service — legacy, not in the serving path. |

**Steady-state bill (~monthly):** Cloud SQL ≈ **$41**: the commitment's $36.00 per
30 days for vCPU + RAM (≈ $36.50 a calendar month; on demand they would be $49.31 —
1 vCPU $30.15 + 3.75 GB $19.16), ≈ $0.65 of vCPU/RAM left on demand, 20 GB SSD $3.40,
backups and egress cents (list prices 2026-10-27) + AR ~$0.10–0.50 ≈ **$42/mo**.
Everything else (Cloud Run, Scheduler, Tasks, storage) has been within cents: before
Cloud SQL, the NAT chain was essentially the whole bill. Anything materially above that
= something regressed (check AR size first; then whether the Cloud SQL disk auto-grew;
then whether a "Compute Engine" or "Networking" line has reappeared — there should be
none; then whether the on-demand Cloud SQL vCPU/RAM has grown past cents — the
instance has outgrown the commitment).

### Uptime check (`GET /api/healthz`)

`GET /api/healthz` (`routes/api.healthz.js`, `lib/healthProbe.js`) is the route that
fails when the database is down: no auth, `Cache-Control: no-store`, **200
`{"status":"ok"}`** when `SELECT 1` on the database of the firm whose host was asked (the
platform's own on the platform's app host) answers within 3 s, **503
`{"status":"down"}`** otherwise — nothing else in either body, so a reader may go by the
status code or by a substring match on `"status":"ok"`. The answer is cached 15 s per
instance and per database with one probe in flight for each, so polling is never database load. It answers on the
app host only (a landing host gets its dead end, a portal host a 404, and a brand host on
someone else's site does not route the path to us); under `MAINTENANCE_MODE=1` it still
answers its own 200 / 503 (§9). Its 503 records no alert — the uptime check is the alert.
`GET /api/version` is NOT a health check: it catches a failed database read and still
answers 200.

The check exists: **`yc-app-healthz`**, created in the console 2026-12-21 (Monitoring →
Uptime checks) — HTTPS `app.4lsg.com/api/healthz`, every minute, 10 s timeout, 2xx and a
body containing `"status":"ok"`. Its alert policy, "YisraCase app or database down
(yc-app-healthz)", fires after 1 minute of failure and notifies the one channel the
project has, the email channel `4LSG IT`. Google sends that mail itself, so it does not
need the app; it does land in the firm's mailbox, so a channel outside it (a personal
address) is worth adding if that mailbox is read through the app. To recreate the check
from the CLI (flags taken from `gcloud monitoring uptime create --help`, SDK 573; this
command itself has not been run against the project):
```
gcloud monitoring uptime create yc-app-healthz --project=lsg-api-425223 \
  --resource-type=uptime-url --resource-labels=host=app.4lsg.com,project_id=lsg-api-425223 \
  --protocol=https --path=/api/healthz --period=1 --timeout=10 \
  --matcher-type=contains-string --matcher-content='"status":"ok"'
```
A check created that way has no alert: add one in the console (the check → Create alert).

## 3. Build pipeline (source of truth: `cloudbuild.yaml`, `Dockerfile`, `Dockerfile.base`)

- App image: `Dockerfile` — `FROM us-east1-docker.pkg.dev/lsg-api-425223/svpcac-base/base:1`,
  `npm ci --omit=dev`, `CMD node --enable-experimental-regexp-engine server.js` (the flag
  is load-bearing: CTA clicker-input patterns run on V8's linear-time engine; boot log
  `[CTA] linear regexp engine`), port 8080.
- Base image: `Dockerfile.base` — node:24-slim + chromium + fonts-liberation/dejavu (for
  pdfRenderService). Rebuild only for node/chromium security refreshes; **bump the tag**
  (`:2`, `:3`…) and update the `FROM` line in the same commit. Full build/push commands in
  its header comment.
- Layer caching: each build pulls `…apigcr/svpcac:cache` and builds with
  `--cache-from` under `DOCKER_BUILDKIT=0`; commits not touching `package*.json` skip npm.
  The `:cache` tag is retagged onto every new build's digest, so it always sits on the
  newest version and the keep-last-2 cleanup rule (§4) always protects it. If the policy
  is ever rewritten tag-based, do not reap `:cache` — builds degrade to ~5 min npm runs.
- **Known inefficiency:** the trigger lives in location *global*, so build VMs land in an
  arbitrary US region and pull the base + cache images cross-region from us-east1 —
  that's the "Artifact Registry Network Inter Region Egress NA→NA" billing SKU
  (~50 GiB ≈ $0.51 in Sep 2026). Fix when convenient by recreating the trigger in
  us-east1 (GitHub-App triggers can't be moved in place). Same settings: repo
  `4LSGIT/apigcr`, push `^main$`, `cloudbuild.yaml`, default compute SA.

## 4. Artifact Registry cleanup policy (and the Sept 2026 incident)

History: until 2026-08-30 the chromium apt layer lived in the app Dockerfile and was
re-pushed (~800 MB fresh blob) on every deploy — measured 4.1 GiB/day, repo reached
~150 GiB. The 2026-08-30 base-image split stopped the growth, but the cleanup policy
that fix assumed was **never applied**, so the accumulated images sat at ~168 GiB billing
$0.10/GiB-mo (~$10–17/mo) until the policy below was added on 2026-09-20.

Active policy on `cloud-run-source-deploy` (us-east1) only — never on `svpcac-base`:

```json
[
  {"name": "delete-older-than-1d", "action": {"type": "Delete"},
   "condition": {"tagState": "any", "olderThan": "1d"}},
  {"name": "keep-last-2", "action": {"type": "Keep"},
   "mostRecentVersions": {"keepCount": 2}}
]
```

Apply: `gcloud artifacts repositories set-cleanup-policies cloud-run-source-deploy
--location=us-east1 --policy=ar-cleanup.json --no-dry-run`. Keep beats Delete on
conflict; runs ~daily (first pass up to 24 h).

Why aggressive deletion is safe: **Cloud Run copies the container image into its own
storage at deploy time** — deleting images from AR never breaks the serving revision or
revision rollback. Rebuild-from-commit is the real rollback path anyway (~2 min).

Expected repo size in steady state: well under 1 GiB. If
`gcloud artifacts repositories describe cloud-run-source-deploy --location=us-east1 | grep Size`
shows multi-GiB growth again, the policy broke or was removed.

## 5. Runtime env vars (service `svpcac`)

Secret values: NAMES only here; live values on the service revision (see header for the
export command). Non-secret values inline.

- **DB (Cloud SQL over the socket):** `INSTANCE_CONNECTION_NAME`
  (`PROJECT:REGION:INSTANCE`), `database`, `user`, `password`, `user_ro`, `password_ro`,
  `user_report`, `password_report` (the least-privilege report/assistant account,
  `startup/dbReport.js`; unset = loud fallback to the `_ro` pool)
  (lowercase names are historical; keep them). With `INSTANCE_CONNECTION_NAME` set, both
  pools connect over `/cloudsql/<name>` — which exists only on a revision deployed with
  `--add-cloudsql-instances=<name>`; the flag and the variable go together, and
  `cloudbuild.yaml`'s image-only update carries both forward. **`host` is UNSET in
  prod**: it is the TCP fallback, read only when `INSTANCE_CONNECTION_NAME` is absent
  (that is how a developer machine connects, §10). Optional and unset:
  `INSTANCE_CONNECTION_NAME_RO` overrides the target for the readonly pool only, and
  `INSTANCE_CONNECTION_NAME_REPORT` (→ `_RO` → the main one) for the report pool.
  See `lib/dbTarget.js`.
- **App identity:** `ENVIRONMENT=production`, `APP_URL=https://app.4lsg.com`,
  `FIRM_TIMEZONE=America/Detroit`, `EMAIL_DOMAIN=@4lsg.com`,
  `EMAIL_DOMAINS=@4lsg.com,@metrodetroitbankruptcylaw.com`, `IT_EMAIL=it@4lsg.com`,
  `AUTO_EMAIL=automations@4lsg.com`, `FIRM_PHONE=2484179800`,
  `FIRM_EMAIL=office@4lsg.com`, `FIRM_URL=https://legalsolutions.group`,
  `FIRM_LOG=<hosted logo png URL>`
- **GCP wiring:** `GCS_BUCKET=uploads.4lsg.com`, `CLOUD_TASKS_LOCATION=us-east1`,
  `CLOUD_TASKS_QUEUE=yc-jobs`, `COMMS_ARCHIVE_BUCKET=lsg-yc-comms-archive` (both bucket
  names are read as the wired tenant's registry record, below — not as settings)
- **Maintenance (all UNSET in prod; set only on a maintenance revision — §9):**
  `MAINTENANCE_MODE=1` turns the gate on (`lib/maintenance.js`); optional
  `MAINTENANCE_MESSAGE` (text on the 503 page/JSON), `MAINTENANCE_RETRY_AFTER`
  (seconds, default 900), `CLOUD_TASKS_SPOOL_QUEUE` (default `yc-hook-spool`).
- **App secrets:** `API_KEY` (nothing reads it: its last mounted reader, the legacy
  `routes/dropbox.js`, went 2026-12-19 and the unmounted `routes/renaReminder.jsx`
  that named it 2026-12-24 — it can come off the service), `INTERNAL_API_KEY`, `JWT_SECRET`,
  `CREDENTIALS_ENCRYPTION_KEY`, `STREAK_ADMIN_PASSWORD`, `AITEST_KEY` (+`AITEST_ENABLED=1`)
- **RingCentral:** `RINGCENTRAL_CLIENT_ID`, `RINGCENTRAL_CLIENT_SECRET`,
  `RINGCENTRAL_API_KEY`, `RINGCENTRAL_REDIRECT_URI=https://app.4lsg.com/ringcentral/callback`.
  No code reads any of the four since `routes/ringcentral.js` was deleted (2026-12-24;
  RingCentral auth is a Connections credential) — all four can come off the service.
- **Dropbox:** `DROPBOX_APP_KEY`, `DROPBOX_APP_SECRET`, `DROPBOX_REFRESH_TOKEN`, plus
  legacy `DROPBOX_ACCESS_TOKEN` and `DROPBOX_TOKEN`. No code reads any of the five
  since `services/dropboxServiceLegacy.js` was deleted (2026-12-19; Dropbox auth is
  a Connections credential) — all five can come off the service.
- **AI / misc:** `GROQ_API_KEY`, `ANTHROPIC_API_KEY`, `BADGE_DEVICE_TOKEN`
- **Which tenant the service is, and token versions (both UNSET in production):**
  `IMPLICIT_TENANT_ID` is the registry id of the tenant this service is wired
  to by its environment (`lib/tenant.js`): unset or blank is 1; any other
  value must be a positive whole number written plainly, or the boot stops.
  It is changed only together with the registry row, in the order
  `ref/TENANCY_RUNBOOK.md` "Renumbering a tenant / the platform tenant" gives
  — set alone, the new revision is refused its registry load and never takes
  traffic. A shell that runs `scripts/tenants.js` needs the same value in its
  `.env`. `JWT_VERSION`: every staff token carries `ver` (1 when unset) and is
  refused when the variable is set to another number
  (`lib/auth.jwtOrApiKey.js`, `lib/auth.requireAuth.js`). Raising it acts on
  EVERY tenant of the service at once: every staff user is signed out, and
  every connected AI app stops — a grant records the version it was made
  under (1 while unset), is refused under another, and at its next token
  request is written revoked (`mcp_grants`, reason `jwt_version`;
  `services/mcpOauthTokens.js`), which setting the variable back does not
  undo: each person connects the app again. It does not end portal tokens,
  upload tickets, booking form signatures or elevation tokens.
- **Tenant registry (set in production: `MASTER_DATABASE`, `MASTER_DB_USER`,
  `MASTER_DB_PASSWORD`, `MASTER_CREDENTIALS_KEY` and `DOC_BUCKET`):**
  `MASTER_DATABASE` is the switch: set, the service reads its tenants from
  that schema before it listens (`lib/tenantRegistry.js`; three failed loads exit 1) and
  needs `MASTER_DB_USER` / `MASTER_DB_PASSWORD` (secret), an account with SELECT on that
  schema only, on the main pool's own target. Set the three together — the switch
  without its account stops the boot. Unsetting the switch is not a rollback
  once a second tenant is active: without it the service knows tenant 1 alone
  (`lib/tenantRegistry.js` `enabled()` is false, nothing is loaded, and
  `lib/tenant.js` keeps its one implicit tenant), so every other tenant is
  offline — no request is served from its schema and nothing runs for it. A
  host name of such a tenant is then a name no tenant claims, and
  `lib/frontDoor.js` judges it against tenant 1's host list alone: from the
  front door (modes `accept` and `enforce`) that is the unknown-host 421; it
  is never answered from the tenant's own data. The tenants' schemas and the
  registry are untouched, and setting the three again brings them back.
  `PLATFORM_APP_ZONE`
  is read by `scripts/ycMasterCreate.js` alone (the platform's app zone, to tell a
  platform host from a custom one); the service does not read it.
  `MASTER_CREDENTIALS_KEY` (secret; who uses it by hand when a tenant is made, and
  why no command yet proves the operator's copy is the service's: `ref/TENANCY_RUNBOOK.md`
  P6 / P6b) decrypts `yc_master.tenant_credentials`
  (`lib/masterCredentials.js`): canonical base64 of exactly 32 bytes. Unset, tenant 1
  is unaffected and every other tenant has no database (one alert); set but
  malformed, the boot stops; set to a wrong but well-formed key, each tenant and role
  alerts for itself at first use — there is no check of the key at boot. Losing it
  means re-entering every tenant's passwords; it is not derivable from anything else.
  `DOC_BUCKET` (not a secret; set in production since 2026-12-29) is the NAME of the environment-wired tenant's document
  bucket: `lib/tenant.js` puts it on that tenant's record (`docBucket`) when it has the
  shape `services/gcsDocumentProvider.js` exports; `tenantDb.docBucketFor()` answers it,
  and the document bucket provider is its one caller (not registered: no firm runs on it yet).
  Unset or blank, the wired tenant has no bucket there; a value of another shape is the same,
  with one log line and — when the registry is on — one `tenant_registry_bad_doc_bucket`
  alert, never a failed boot. Every other tenant's name is its registry row's
  `doc_bucket` (`ref/TENANCY_RUNBOOK.md` P8), never an env.
  `GCS_BUCKET` and `COMMS_ARCHIVE_BUCKET` (GCP wiring, above) are also the wired tenant's
  uploads and comms-archive bucket names on its registry record (`uploadsBucket`,
  `archiveBucket`; `tenantDb.uploadsBucketFor()` / `archiveBucketFor()`), judged the same
  way — a value that is no bucket name, or one name typed for two of the three, is that
  bucket missing from the record, one log line and one `tenant_registry_bad_bucket` alert.
  The record's two names are the ONLY source uploads and the comms archive read (the
  settings `gcs_bucket` and `comms_archive_bucket` are retired and a stored row does
  nothing), so an env name that is unset or cannot be kept stops the firm's uploads or its
  archive: the three env names stay set, and stay three different buckets. Moving the firm
  to another bucket is a change of the env name and a deploy.
- **Alerting:** `ALERT_LAST_RESORT_URL` (secret — the URL is the credential) — the
  last-resort webhook `lib/alertLastResort.js` posts a fixed, content-free JSON to when a
  CRITICAL alert's email and SMS both failed (the database down is the main case). A
  platform-level value: one receiver for the whole service, never per tenant, not an
  app_settings key. https only; unset = inert. The receiving flow must notify by a channel
  that is NOT our mailbox and NOT RingCentral, or it goes quiet with them. Test it with
  `node scripts/alertLastResortTest.js` (`--dry-run` first) from a checkout whose `.env`
  holds it. `ALERT_SINK` (not a secret; set to `platform` on the service since 2026-12-30) — exactly `platform` moves
  the operator's alerts to the platform tenant's database; unset, blank or anything else
  leaves them on the wired tenant's. Before setting it: `ref/TENANCY_RUNBOOK.md`, "Alert
  mail on the platform tenant" (the readiness gate, what to watch, the way back). Once it
  is set it is one more name the private export and any `--env-vars-file` JSON must carry:
  a rebuild from an older export, or a deploy with a file that lacks it, unsets it without
  an error and the sink is the wired tenant's again. `OPERATOR_NOTICES` (not a secret; set
  to `platform` on the service since 2026-12-31) — exactly `platform` makes the platform tenant the sender of the
  operator's notices (a session's alert, an issue report, a feature request: its mailbox,
  senders and phone line); unset, blank or anything else leaves them with the wired tenant.
  A switch of its own, set on another day than `ALERT_SINK`. Before setting it:
  `ref/TENANCY_RUNBOOK.md`, "Moving the operator's notices to the platform tenant" (the
  gate is `scripts/tenantNoticeReadiness.js`). The same export / `--env-vars-file` caution.

## 6. Rebuild runbook (dependency order)

Assumes fresh project or region. `P=lsg-api-425223 R=us-east1` (adjust if new project).

1. **APIs:** `gcloud services enable run.googleapis.com cloudbuild.googleapis.com
   artifactregistry.googleapis.com vpcaccess.googleapis.com compute.googleapis.com
   cloudscheduler.googleapis.com cloudtasks.googleapis.com storage.googleapis.com
   iam.googleapis.com logging.googleapis.com sqladmin.googleapis.com iamcredentials.googleapis.com`
2. **(Steps 2–4: only if the app must have a FIXED egress address.** It has none
   today and needs none — §1. Skip to 4a unless some outside service has to allowlist
   the app by IP. The address reserved here is a new one.) **Subnet**
   (connector-dedicated /28 on `default`):
   `gcloud compute networks subnets create vpc28 --network=default --region=$R --range=10.124.0.0/28`
3. **Static IP + router + NAT:**
   ```
   gcloud compute addresses create api-4lsg-ip --region=$R
   gcloud compute routers create crouter --network=default --region=$R
   gcloud compute routers nats create nat4lsg --router=crouter --region=$R \
     --nat-external-ip-pool=api-4lsg-ip \
     --nat-custom-subnet-ip-ranges=vpc28   # only the connector's subnet, primary range
   ```
4. **Connector:**
   ```
   gcloud compute networks vpc-access connectors create svpcac --region=$R \
     --subnet=vpc28 --subnet-project=$P \
     --machine-type=e2-micro --min-instances=2 --max-instances=10
   ```
   Then attach it: on a fresh rebuild add `--vpc-connector=svpcac
   --vpc-egress=all-traffic` to the step-7 command (`all-traffic` is what sends every
   outbound connection through the NAT). On a service that is already live, make it
   its own `--no-traffic --tag=…` revision and prove a database read through the
   tagged URL before moving traffic — the detach was done that way.
4a. **Cloud SQL** (the database; step 7 points the service at it). Restoring into a
   NEW instance from a backup of the old one replaces the create-and-load below —
   console → SQL → Backups → Restore.
   ```
   gcloud sql instances create yc-mysql --region=$R \
     --database-version=MYSQL_8_4 --edition=enterprise --tier=db-custom-1-3840 \
     --availability-type=zonal --storage-type=SSD --storage-size=20GB --storage-auto-increase \
     --backup-start-time=08:00 --enable-bin-log --retained-backups-count=7 --retained-transaction-log-days=7 \
     --maintenance-window-day=SUN --maintenance-window-hour=9 --deletion-protection \
     --database-flags='^~^sql_mode=NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION~lower_case_table_names=0~log_bin_trust_function_creators=on~default_time_zone=+00:00'
   gcloud sql databases create <database> --instance=yc-mysql \
     --charset=utf8mb4 --collation=utf8mb4_general_ci
   gcloud projects add-iam-policy-binding $P --role=roles/cloudsql.client \
     --member=serviceAccount:<PROJECT_NUMBER>-compute@developer.gserviceaccount.com
   ```
   `^~^` makes `~` the separator, because `sql_mode` contains commas. The flags and
   the database's default collation are load-bearing — §7. 20 GB rather than the 10 GB
   minimum because disk throughput scales with size.
   **Accounts:** set a generated root password (`gcloud sql users set-password root
   --host=% --instance=yc-mysql --password=…`), then create the app and read-only
   accounts with SQL as root through the Auth Proxy (§10): `CREATE USER` + `GRANT ALL
   PRIVILEGES ON <database>.*` for the app account, `CREATE USER` alone for the
   read-only one (`yc_ro`). Its rights are table by table and come once the data is in:
   `node scripts/roGrantsProvision.js`, then `--apply` (its header lists the
   environment names) grants it each table except the withheld ones, and gives the app
   account GRANT OPTION so the app grants later tables itself (`lib/roGrants.js`).
   Never `GRANT SELECT ON <database>.*` to it (the script's header has the undo). **Not `gcloud sql users create`** — it makes an account with
   near-superuser rights on every database. Generate the passwords (alphanumeric:
   dotenv cuts a value at `#`); never type one into a prompt.
   **Data:** `scripts/dbmigrate/` — `dump.sh` from the source, `gcloud sql import sql`
   for the data file, the trigger file applied as the app account, then `parity.js`.
   Order and reasons in its README.
5. **Artifact Registry + base image:** create both repos and apply the cleanup policy
   (§4) to `cloud-run-source-deploy` only; build and push `svpcac-base/base:1` per the
   commands in the `Dockerfile.base` header.
6. **Build trigger (console; GitHub App connect is interactive):** Cloud Build →
   Triggers → region **us-east1** → Connect repository (GitHub App) `4LSGIT/apigcr` →
   push `^main$`, type "Cloud Build configuration file" `cloudbuild.yaml`, SA = default
   compute. If the trigger id changes, update the `--labels=...gcb-trigger-id=` value in
   `cloudbuild.yaml` (cosmetic) and `_IMAGE` if the project changed.
7. **First deploy:** push to main (or `gcloud builds triggers run`). The build's
   `run services update` creates/updates the service image only; then apply the one-time
   service config:
   ```
   gcloud run services update svpcac --region=$R \
     --cpu=1 --memory=1Gi --max-instances=6 --concurrency=80 --timeout=900 \
     --port=8080 --cpu-boost \
     --add-cloudsql-instances=$P:$R:yc-mysql \
     --set-env-vars/--set-secrets ...   # fastest: edit the private svpcac.export.yaml
                                        # and `gcloud run services replace` it
   ```
   The export carries the Cloud SQL attachment too (annotation
   `run.googleapis.com/cloudsql-instances`); if the project or instance name changed,
   fix it there and in `INSTANCE_CONNECTION_NAME` together.
8. **Scheduler** (after the service exists — the URI embeds the NEW project number;
   mint a fresh `yck_` write key PER JOB in the app first):
   ```
   gcloud scheduler jobs create http process-jobs --location=$R \
     --schedule="* * * * *" --time-zone="America/Cancun" \
     --http-method=POST \
     --uri="https://svpcac-<PROJECT_NUMBER>.$R.run.app/process-jobs" \
     --headers=x-api-key=<yck_ write key> \
     --attempt-deadline=900s \
     --min-backoff=5s --max-backoff=300s --max-doublings=5

   gcloud scheduler jobs create http mailbox-ingest --location=$R \
     --schedule="*/2 * * * *" --time-zone="Etc/UTC" \
     --http-method=POST \
     --uri="https://svpcac-<PROJECT_NUMBER>.$R.run.app/mailbox-ingest" \
     --headers=x-api-key=<its own yck_ key> \
     --attempt-deadline=600s --max-retry-attempts=0
   ```
   **Before a second tenant exists, the two Scheduler keys need the `tick.fanout`
   scope.** One Scheduler tick serves every tenant: on the platform's host the
   app runs the pass once per tenant (`lib/tickFanOut.js`) — but only for the
   internal key or a machine key that holds `tick.fanout`. A key without it
   runs the implicit tenant only and raises a `tick_no_fanout` alert every
   tick. The app can GRANT the scope to a live key (a superuser's
   `PATCH /api/api-keys/:id {scopes}`); no re-mint and no change to the
   Scheduler job is needed. Three rules. READ FIRST what each key holds now
   (`GET /api/api-keys` lists id, label and scopes — never the key), because
   the PATCH replaces the whole list: keep every scope the key already has.
   ALWAYS THE PAIR — `route:/process-jobs` + `tick.fanout` on the one,
   `route:/mailbox-ingest` + `tick.fanout` on the other: a scoped key reaches
   only its `route:` scopes, so `tick.fanout` alone would lock the key out of
   its own tick (403), and an unscoped key that is given scopes never goes
   back to unscoped. NEVER PRINT A KEY: nothing in this step needs the key's
   value, only its id. Admin → API keys shows the result, but its scope
   picker offers routes and capabilities only — do not save a Scheduler key's
   scopes from that dialog, it would drop `tick.fanout`.
9. **Cloud Tasks:** the doorbell queue, then the hook spool, created then
   immediately paused (it stays paused — §9):
   ```
   gcloud tasks queues create yc-jobs --location=$R \
     --max-attempts=3 --min-backoff=10s --max-backoff=60s --max-doublings=16 \
     --max-dispatches-per-second=5 --max-concurrent-dispatches=5
   gcloud tasks queues create yc-hook-spool --location=$R \
     --max-concurrent-dispatches=1 --max-dispatches-per-second=2 \
     --max-attempts=-1 --min-backoff=30s --max-backoff=600s --max-doublings=5 \
     --log-sampling-ratio=1.0
   gcloud tasks queues pause yc-hook-spool --location=$R
   gcloud tasks queues describe yc-hook-spool --location=$R \
     --format='value(state,retryConfig.maxAttempts)'        # must print: PAUSED  -1
   ```
   `-1` = unlimited attempts, and it is load-bearing: Cloud Tasks **deletes** a task
   when its attempts run out, whatever the status code, so a finite budget would let
   any systematic replay failure empty the spool. If `describe` prints anything but
   `-1`, fix it (`gcloud tasks queues update … --max-attempts=-1`) before relying on it.
10. **GCS:** `gsutil mb -l US gs://uploads.4lsg.com` (domain-named bucket requires the
    domain be verified to the account) + grant the runtime SA object admin on it.
10a. **Comms archive:** `scripts/commsArchive/s0_infra.sh` is the runbook — upload it to Cloud
    Shell and run `precheck`, `bucket`, `iam`, `env`, `verify` in turn (each ends with one GO /
    NO-GO line naming the next; reruns are safe; `rollback` refuses once the bucket holds
    archive objects). What it does, if done by hand:
    ```
    gcloud storage buckets create gs://lsg-yc-comms-archive --location=$R --default-storage-class=ARCHIVE \
      --uniform-bucket-level-access --public-access-prevention --soft-delete-duration=30d
    gcloud storage buckets add-iam-policy-binding gs://lsg-yc-comms-archive \
      --member=serviceAccount:<PROJECT_NUMBER>-compute@developer.gserviceaccount.com --role=roles/storage.objectUser
    gcloud iam service-accounts add-iam-policy-binding <PROJECT_NUMBER>-compute@developer.gserviceaccount.com \
      --member=serviceAccount:<PROJECT_NUMBER>-compute@developer.gserviceaccount.com \
      --role=roles/iam.serviceAccountTokenCreator --condition=None
    gcloud services enable iamcredentials.googleapis.com
    ```
    plus `COMMS_ARCHIVE_BUCKET` on the service (a `--no-traffic --tag` revision, proven, then
    `update-traffic --to-latest`). The `--soft-delete-duration` is not optional: a new bucket
    gets 7 days by default.
10b. **A tenant's document bucket (the app-owned storage provider, `ref/DOCUMENTS_V3_DESIGN.md`):**
    `scripts/storageSeam/d5_bucket.sh` is the runbook. Two buckets were made with it: the
    test bucket `lsg-yc-docs-twin1` and tenant 1's `lsg-yc-docs-4lsg` (§2); §2 gains a row
    the day another firm's is created. One bucket
    per tenant (firm), named `lsg-yc-docs-<tenant>`; the script takes the name on every
    command, touches no other bucket and refuses any name without that prefix. Upload it to
    Cloud Shell and run `precheck <bucket>`, `bucket <bucket>`, `iam <bucket>`,
    `cors <bucket>`, `verify <bucket>` in turn (each ends with one GO /
    NO-GO line naming the next command, bucket included; reruns are safe; `status <bucket>`
    is read-only; `rollback <bucket> [cors|iam|bucket]` refuses once the bucket holds anything
    but the probe object `_d5/probe.txt`). It changes nothing on Cloud Run and does not tell
    the app about the bucket: the name is recorded for the tenant separately. What it does, if
    done by hand:
    ```
    gcloud storage buckets create gs://<bucket> --location=$R --default-storage-class=STANDARD \
      --uniform-bucket-level-access --public-access-prevention --soft-delete-duration=30d
    gcloud storage buckets add-iam-policy-binding gs://<bucket> \
      --member=serviceAccount:<PROJECT_NUMBER>-compute@developer.gserviceaccount.com --role=roles/storage.objectUser
    gcloud storage buckets update gs://<bucket> --cors-file=cors.json
    ```
    with `cors.json` one rule: `origin` `*` (any origin: the `cors` stage takes no origin, and
    puts this rule in the place of one that lists exact origins), `method` PUT, GET, HEAD,
    `responseHeader` Content-Type, x-goog-if-generation-match, x-goog-meta-yc-path,
    x-goog-meta-yc-name, x-goog-content-length-range, ETag, `maxAgeSeconds` 3600 — the
    browser PUTs a file's bytes straight to a V4 signed URL
    (`services/gcsDocumentProvider.js` `directUpload`), so the bucket must answer the page's
    preflight for every header that PUT carries. No origin is listed (Fred, 2026-12-29): the
    signed URL is the permission (made by the app for one new object, create-once, expiring,
    size-capped, with no cookie or login), and a list meant a hand-run command per bucket
    for every new host name. `tests/storageD5BucketCors.test.js` fails when
    the provider sends a header the script's rule lacks, or the rule's origin is not `*`. Versioning is off: the 30-day soft delete is
    the grace period. The runtime SA's right to sign as itself and the IAM Credentials API
    are step 10a's and shared by every bucket; the `iam` stage adds them only where they
    are missing, and `rollback` never removes them. The dry-run harness (the real gcloud
    CLI against a stub API) is `scripts/storageSeam/d5_harness/`.
11. **Domain mapping + DNS:**
    `gcloud beta run domain-mappings create --service=svpcac --domain=app.4lsg.com --region=$R`,
    then at the DNS host: CNAME `app` → `ghs.googlehosted.com.` (DNS-only), CNAME
    `uploads` → `c.storage.googleapis.com.`
12. **Smoke:** app loads over `https://app.4lsg.com`; DB queries succeed (with
    `INSTANCE_CONNECTION_NAME` set there is no fallback to `host`, so a working query
    proves the Cloud SQL attachment + the `cloudsql.client` role); a mailbox poll
    succeeds (proves outbound connections); if steps 2–4 were done, an outbound-IP
    check from inside the app equals the reserved IP;
    scheduler tick processes a job; a `mailbox-ingest` tick advances
    `mailboxes.ingest_state.<folder>.checked_at`; a test push deploys end-to-end.

## 7. Gotchas

- **The app has no fixed egress IP** (§1). An integration that wants "your server's
  IP address" to allowlist cannot be given one without rebuilding §6 steps 2–4
  (≈ $7–8/mo). Prefer a credential over an allowlist.
- **The Cloud SQL socket needs no VPC connector.** Proven here by running production
  without one.
- **Removing a connector from a script needs `--vpc-egress=private-ranges-only` with
  `--clear-vpc-connector`.** With egress `all-traffic`, gcloud asks for confirmation
  before clearing it, and with prompts disabled it refuses instead (after reading the
  service, before sending anything). Given explicitly, the egress change is applied first
  and the clear then removes both settings, so the revision ends up with neither.
- **Cloud SQL: `--database-flags` REPLACES the whole set.** Changing or adding one flag
  means restating all of them, or the others silently reset to defaults:
  `sql_mode=NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION`,
  `lower_case_table_names=0`, `log_bin_trust_function_creators=on`,
  `default_time_zone=+00:00`. Same for `--authorized-networks`: it replaces the list.
  Some flag changes restart the instance.
- **`sql_mode` is an explicit choice, not a default.** MySQL 8.4's default is strict +
  `ONLY_FULL_GROUP_BY`; the app relies on both being absent, so an instance created
  without the flag breaks case listing and case inserts on day one. Check the server
  value with `SELECT @@GLOBAL.sql_mode` from a mysql client — a query run through the
  app shows one extra mode, `IGNORE_SPACE`, which the mysql2 driver requests per
  connection and which must NOT be copied into the flag.
- **The database's default collation is `utf8mb4_general_ci`**, not the 8.4 default.
  Existing tables name their collation; a new table created without one inherits the
  database default, and a mismatch surfaces later as "Illegal mix of collations".
- **No server-wide query time limit, and none wanted as an instance flag.**
  `max_execution_time` is 0. The previous host had none either: its dump ran
  multi-minute SELECTs as the app's account, uninterrupted. The read-only API and
  reports set their own per-session limit; nothing else has one, so a runaway SELECT
  runs until its connection closes. A server-wide limit is the wrong cure: it also
  interrupts `mysqldump` and SQL exports in the middle of a table (error 3024;
  reproduced on a local server). If the app ever needs a ceiling, set it per session
  in the pool (`startup/db.js`).
- **Read server settings from a mysql client with `@@GLOBAL`, never through the app.**
  The app's connections carry session values of their own, and twice one was taken for
  the server's: `IGNORE_SPACE` in `sql_mode` (the mysql2 driver adds it), and a 30 s
  `max_execution_time` (the read-only API sets it on its own connections).
- **`wait_timeout` is 28800 s** (the previous host: 60 s). The pool's 30 s idle
  recycling in `startup/db.js` was sized for the old value and is merely conservative
  now.
- **After any instance restart the buffer pool is cold** (weekly maintenance window, a
  tier or flag change): first-touch scans of the big log tables take seconds for a
  few minutes. Not a fault.
- **No phpMyAdmin.** Ad-hoc SQL: Cloud SQL Studio in the console, or a local client
  through the Auth Proxy (§10). An 8.4 `mysql` client on the proxy's plain-TCP port
  needs `--get-server-public-key` (otherwise `ERROR 2061 … requires secure
  connection`); the Node driver does that exchange by itself.
- **Triggers are owned by the app account** (no host-specific DEFINER). Create new
  ones logged in as that account, or name it in the DEFINER clause: a trigger whose
  definer does not exist fails every write to its table.
- **Deploys don't carry config.** `cloudbuild.yaml` updates `--image` only. Env/scaling
  changes made in console persist silently and exist nowhere else — that's what the
  private `svpcac.export.yaml` snapshot is for. Re-export after intentional changes.
- **minScale is 0.** Every scale-from-zero is a cold start and a cold MySQL pool.
  min-instances=1 has been repeatedly considered; costs roughly the price of one
  always-on instance minus request-time overlap. Decide deliberately, not by default.
- **`svpcac-base` must never get a cleanup policy**; `base:N` tags are immutable by
  convention (bump, don't overwrite).
- Old triggers `3a276457` (buildpack) and `8934804e` (docker) exist disabled — re-enabling
  the buildpack one would bypass the Dockerfile/base-image pipeline entirely.
- **An env-only `gcloud run services update` pins the image to a digest.** gcloud swaps the
  image tag for the current revision's `…@sha256:` digest on every update that does not
  pass `--image`. Harmless (the next Cloud Build deploy sets a tag again), but a revision
  diff shows it.
- **A `--no-traffic` revision pins traffic.** The service stops following LATEST and holds
  100% on the old revision until `update-traffic --to-latest`; a Cloud Build deploy in
  between gets no traffic. `s0_infra.sh env` refuses to start, and refuses to move traffic,
  while a build runs.
- **Comms archive deletes are soft for 30 days, and Archive class bills 365 days.** A
  deleted object stays restorable for 30 days (`gcloud storage restore`) and cannot be
  destroyed sooner except by setting soft delete to 0 first (the policy at deletion time
  applies). Deleting an object younger than 365 days bills the early-deletion remainder:
  cents, expected on purge.
- **`gcloud storage sign-url` probes the URL it signs** (one extra request to
  `<bucket>.storage.googleapis.com`), so it needs network to storage, not just to the IAM
  Credentials API.
- Scheduler tz `America/Cancun` ≠ `FIRM_TZ` (Detroit observes DST, Cancun doesn't).
  Harmless at `* * * * *`; wrong template for anything daily. `mailbox-ingest` uses
  `Etc/UTC` — the pattern to copy for new cadence jobs.

## 8. Re-capture (drift check — safe to run any time, no prompts)

```bash
P=lsg-api-425223; R=us-east1
{
echo "== run yaml";  gcloud run services describe svpcac --region=$R --project=$P --format=export
echo "== connector"; gcloud compute networks vpc-access connectors list --region=$R --project=$P   # expect: none
echo "== routers";   gcloud compute routers list --project=$P                                       # expect: none
echo "== addresses"; gcloud compute addresses list --project=$P                                     # expect: none
echo "== ar";        gcloud artifacts repositories list --project=$P
echo "== ar policy"; gcloud artifacts repositories describe cloud-run-source-deploy --location=$R --project=$P
echo "== triggers";  gcloud builds triggers list --project=$P --region=global; \
                     gcloud builds triggers list --project=$P --region=$R
echo "== scheduler"; gcloud scheduler jobs list --location=$R --project=$P; \
                     for j in process-jobs mailbox-ingest; do \
                       gcloud scheduler jobs describe $j --location=$R --project=$P; done
echo "== tasks";     gcloud tasks queues list --location=$R --project=$P
echo "== domains";   gcloud beta run domain-mappings list --region=$R --project=$P
echo "== sql";       gcloud sql instances describe yc-mysql --project=$P \
                       --format='yaml(databaseVersion,region,gceZone,state,connectionName,settings.tier,settings.edition,settings.availabilityType,settings.dataDiskSizeGb,settings.dataDiskType,settings.storageAutoResize,settings.databaseFlags,settings.backupConfiguration,settings.maintenanceWindow,settings.deletionProtectionEnabled,settings.ipConfiguration.authorizedNetworks)'; \
                     gcloud sql users list --instance=yc-mysql --project=$P; \
                     gcloud storage ls gs://lsg-yc-migration/
echo "== comms archive"; gcloud storage buckets describe gs://lsg-yc-comms-archive --raw --project=$P \
                       --format='json(location,storageClass,iamConfiguration,softDeletePolicy,retentionPolicy,lifecycle,versioning,encryption)'; \
                     gcloud storage buckets get-iam-policy gs://lsg-yc-comms-archive --project=$P; \
                     gcloud iam service-accounts get-iam-policy $(gcloud projects describe $P --format='value(projectNumber)')-compute@developer.gserviceaccount.com
} 2>&1 | tee /tmp/infra_dump.txt
```

Diff the output against this file during docs review; divergences get fixed here or
filed in scratch `ns=docs`. `bash s0_infra.sh status` answers the same for the comms archive
in one read-only pass. The `== run yaml` section contains secret values, and the
`== sql` section the instance's address, an allowlisted address and the account names
— never commit the dump. `gcloud storage ls` should print nothing (§2).

## 9. Maintenance mode (write freeze)

For work that needs the data to stand still (a database move). One env var on a
revision; the code is inert without it. Design and rationale: `lib/maintenance.js`,
`lib/hookSpool.js`, `routes/internal/hookReplay.js`.

**What `MAINTENANCE_MODE=1` does.** Every route answers `503` + `Retry-After` (an HTML
page for a browser navigation, JSON otherwise) — staff, portal, booking pages, API keys,
both scheduler ticks, Cloud Tasks pushes, e-sign webhooks. The one door left open is
`POST /hooks/:slug`: that receiver answers 200 even when its own pipeline fails, so
closing it — or leaving it running against a frozen database — would lose RingCentral /
Quo events, website leads and Calendly bookings silently. Instead it authenticates the
event as usual and stores it as a task on `yc-hook-spool`. If the event cannot be stored
it answers 503, so the sender retries. `GET /api/healthz` also stays open: it writes nothing
and answers whether the database does (§2, Uptime check), so a planned freeze does not
page whoever watches the uptime check. Boot also skips the custom-field reconcile (DDL).

**What it does not do.** It cannot stop a writer that never passes through Express:
anything holding MySQL credentials directly (Pabbly's MySQL steps, a local dev `.env`).
Switch those off by hand. And run the maintenance revision on the **read-only DB user**
(`user`/`password` = the `user_ro`/`password_ro` values) so a stray write anywhere in
the app fails instead of landing in a database that is about to be left behind.

**Enter.** First quiet the app's own callers — not required for safety (they would
just collect 503s) but it keeps the scheduler from logging a failure a minute:
```
gcloud scheduler jobs pause process-jobs   --location=$R
gcloud scheduler jobs pause mailbox-ingest --location=$R
gcloud tasks queues pause yc-jobs          --location=$R
gcloud tasks queues describe yc-hook-spool --location=$R \
  --format='value(state,retryConfig.maxAttempts)'                    # must print: PAUSED  -1
```
Then one revision. `^@^` makes `@` the separator because values may contain commas —
if a value contains `@`, pick another character that appears in none of them
(`^#^…#…`). The alternative that avoids the separator question: write the complete
variable set to a JSON file and deploy with `--env-vars-file`. That flag REPLACES every
variable on the revision, so the file must hold all of them, each value a string — a name
left out is unset, silently when unset is a valid setting (`ALERT_SINK`: the operator's
alerts move back to the wired tenant's store).
```
gcloud run services update svpcac --region=$R \
  --update-env-vars='^@^MAINTENANCE_MODE=1@user=<user_ro value>@password=<password_ro value>'
```
The boot log must show `[maintenance] MAINTENANCE_MODE=1` and
`[hookSpool] ready — queue yc-hook-spool (us-east1) exists and is PAUSED`. A
`not PAUSED` / `NOT FOUND` / `NOT CONFIGURED` line there means captured webhooks are
not safe — fix it before relying on the window. Then prove it with a real hit: POST to
a test hook, expect 200, and see the task with
`gcloud tasks list --queue=yc-hook-spool --location=$R`.

During the window the app cannot record alerts (read-only DB user), so a failed
capture shows **only in the Cloud Run log** — search for `could NOT spool`. The sender
got a 503 for each one and will retry.

**Leave** — order matters: the app first, the queue second.
```
gcloud run services update svpcac --region=$R \
  --remove-env-vars=MAINTENANCE_MODE \
  --update-env-vars='^@^user=<app user>@password=<app password>'     # plus any new DB target
# confirm the app answers normally, THEN:
gcloud scheduler jobs resume process-jobs   --location=$R
gcloud scheduler jobs resume mailbox-ingest --location=$R
gcloud tasks queues resume yc-jobs          --location=$R
gcloud tasks queues resume yc-hook-spool    --location=$R
gcloud tasks list --queue=yc-hook-spool --location=$R                # drains to empty
gcloud tasks queues pause yc-hook-spool --location=$R                # park it for next time
```
Resuming early is harmless but pointless: the gate 503s `/internal/hook-replay` too, so
tasks just retry. **A queue that does not drain is the signal that something is wrong**
— a task leaves it only when the replay route answers 2xx. Look at one with
`gcloud tasks describe <task> --queue=yc-hook-spool --location=$R --response-view=full`
(shows the stored event and the last attempt's status), fix the cause, and it goes
through on its next retry (at most 10 minutes later).

**Replay semantics.** One task = one captured event, replayed through the normal hook
pipeline with its original `received_at`, plus `meta.spooled`, `meta.spool_id` and
`meta.replayed_at` in `hook_executions.raw_input`. Redelivery is a no-op (keyed on
`spool_id`). Events replay one at a time in roughly arrival order (Cloud Tasks does not
guarantee order). A captured event whose hook was deleted in the meantime — with no
`_catchall` hook — is dropped: a `spool_replay_dropped` system alert, and the full
payload written to the Cloud Run log (search `DROPPED spooled event`). The tasks carry
the internal API key, so rotating it twice between capture and replay makes every
replay 401 (one rotation is covered by the previous-key slot); the tasks wait in the
queue until the key they carry is valid again.

**Limits.** An event over ~900 KB cannot be stored in one task → the sender gets 503
for the whole window. An event between 512 KB and 900 KB is captured but cannot replay
until the pipeline's oversized-payload handling is fixed (`hookService.recordExecution`
cuts the JSON text at 512 KB, which a JSON column rejects — the same event is dropped by the live
receiver today); it stays in the queue, visibly. Largest hook payload on record: 24 KB.
Tasks are kept 31 days.

## 10. Local development against Cloud SQL

A developer machine has no `/cloudsql` socket. It connects through the **Cloud SQL Auth
Proxy**: a local process that listens on `127.0.0.1:3306` and tunnels to the instance
using the developer's own Google login. No IP allowlist, no database port open to the
internet, nothing to update when the laptop changes networks.

**One-time setup (new machine or new developer).**

1. Install the proxy: `brew install cloud-sql-proxy` (macOS). Other systems: one
   binary from the `GoogleCloudPlatform/cloud-sql-proxy` releases page, on `PATH` under
   that name.
2. Give the proxy credentials: `gcloud auth application-default login` (browser; signs
   in as you). This is separate from `gcloud auth login` — the proxy reads the
   application-default credentials, not the CLI's. A `GOOGLE_APPLICATION_CREDENTIALS`
   line in `.env` (a service-account key for the app's own Google calls) would
   otherwise outrank that login; `ensure-sql-proxy.js` starts the proxy without it,
   so the tunnel is always yours. A proxy started by hand from a shell that has it
   set connects as the service account instead.
3. The Google account needs **`roles/cloudsql.client`** on the project. A project
   Owner already has it. Anyone else, granted once by an Owner:
   ```
   gcloud projects add-iam-policy-binding lsg-api-425223 \
     --member=user:<their Google account> --role=roles/cloudsql.client
   ```
   That role only lets the proxy open the tunnel. Logging in to MySQL still takes a
   database account and its password.
4. `.env` (never committed):
   ```
   host=127.0.0.1
   DEV_SQL_PROXY_INSTANCE=lsg-api-425223:us-east1:yc-mysql
   database=…
   user=…
   password=…
   user_ro=…
   password_ro=…
   ```
   Do **not** put `INSTANCE_CONNECTION_NAME` in a local `.env`: it means "use the
   `/cloudsql` socket", which exists only on Cloud Run.
5. `git config core.hooksPath .githooks` (the pre-commit hook; `CLAUDE.md` →
   Commands & gates).

**Day to day there is nothing to start by hand.** `scripts/ensure-sql-proxy.js` starts
the proxy when it is not already listening, from three places: `npm run dev` (the
`predev` script), `npm run db:ref` / `db:ref:check`, and the pre-commit hook (both via
`scripts/dump-schema.js`). It is opt-in through `DEV_SQL_PROXY_INSTANCE`: a machine
without that line, CI and Cloud Run are untouched. The proxy is left running on
purpose — the next commit finds it there in about a millisecond.

**Listening is not working.** The proxy opens its port before it has talked to Google.
With expired credentials, or an account without the role, it starts, reports "ready
for new connections", accepts every connection and drops it without a byte — which a
MySQL client reports as `PROTOCOL_CONNECTION_LOST` / "The server closed the
connection", with no hint of the cause. And **a running proxy keeps the credentials it
started with**: signing in again does nothing until it is restarted. So the script
checks that a database actually answers through the port (the MySQL server speaks
first; one byte proves credentials, role, instance name and network together):

- a proxy it starts is always checked; one that does not connect is stopped again and
  the reason is read out of its log, with the command that fixes it;
- when a connection through an already-running proxy fails (`db:ref`, the hook), or
  on `npm run dev` / `npm run db:proxy`, the running one is checked too. A dead proxy
  that was started from here is replaced — that is what picks up fresh credentials.
  One started by hand is left alone and named as the problem: stop it yourself.

| | |
|---|---|
| `npm run db:proxy` | Start it, or check that the running one really reaches the database; replaces a dead one. |
| `npm run db:proxy:stop` | Stop the one started from here. |
| its output | `yc-sql-proxy.log` in the system temp dir; the path is printed when it starts. |

**When it does not work, the message says which of these it is:**

- `"cloud-sql-proxy" is not installed` → step 1.
- `Google credentials are missing or have expired` (the proxy logged `invalid_grant`,
  a reauthentication error, or `could not find default credentials`) → step 2 again,
  then rerun. Application-default credentials expire; expect this every so often.
- `The Google account you signed in with … may not connect to Cloud SQL` (the proxy
  logged `403` / `NOT_AUTHORIZED`) → step 3. Check which account step 2 signed in:
  it is the browser's choice, not `gcloud config`'s.
- `refused the API call for lack of a quota project` →
  `gcloud auth application-default set-quota-project lsg-api-425223`. (Sign-in
  warns `Cannot find a quota project to add to ADC` when gcloud has no default
  project on that machine; `gcloud config set project lsg-api-425223` before
  signing in avoids it.)
- `Google does not know the instance` → the `DEV_SQL_PROXY_INSTANCE` line.
- `something is listening on 127.0.0.1:3306 but no database answers through it, and
  it was not started from here` → a hand-started proxy with stale credentials, or a
  local MySQL on the port. Stop it — the port is fixed because `startup/db.js` and
  `scripts/dump-schema.js` pass `host` and no port.
- An ordinary MySQL error (`ER_ACCESS_DENIED_ERROR` …) means the tunnel is fine and
  the database login in `.env` is not.

In the pre-commit hook any of these prints `skipped: …` and **the commit goes through
anyway** — by design (a commit made offline must not be blocked). That commit did not
refresh `ref/database.sql`; `npm run db:ref` once the proxy works does. `npm run dev`
stops instead: the app is useless without a database.

**This is the production database.** A local `npm run dev` reads and writes live
client data; there is no staging copy. A local process that keeps writing during a
maintenance window (§9) is exactly the writer maintenance mode cannot stop — stop it,
or run `npm run db:proxy:stop`, first.

**Ad-hoc SQL as root or with a mysql client:** run a second proxy on another port —
`cloud-sql-proxy lsg-api-425223:us-east1:yc-mysql --port 3307` — then
`mysql --get-server-public-key -h127.0.0.1 -P3307 -u<account> -p`.
