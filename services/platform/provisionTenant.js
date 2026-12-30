// services/platform/provisionTenant.js
//
/**
 * Creating a tenant (tenancy T8e): an ordered list of named, idempotent
 * STEPS run on ONE admin connection, each recorded in the control plane's
 * ledger (`<registry>.tenant_provisioning_steps`, made by
 * scripts/ycMasterProvisioningLedger.js). scripts/tenants.js is the thin
 * command line over it; a console button or a purchase flow would call the
 * same functions. The request-serving app never calls this: it holds no
 * account that may create a database (ref/TENANCY_RUNBOOK.md).
 *
 * A STEP is { name, check(ctx) → { state: 'done' | 'todo' | 'problem', text },
 * run(ctx) → detail }. check() reads the REAL state, never the ledger alone,
 * so a step is skipped only when its result is there; run() does only what is
 * missing; after run() the check must answer 'done' or the run stops. The
 * ledger is the record (and what tells "a schema this run started" from "a
 * schema someone else owns"), not the authority.
 *
 *   validate   the request, by the rules lib/tenant.js enforces at every
 *              registry load (its exported `rules` — one copy). Never tenant
 *              1 (by its slug or its database), never a tenant whose ledger
 *              says `abandoned`
 *   registry   the `tenants` row, status 'provisioning', and its
 *              `tenant_hosts` rows, status 'pending' (kept and ignored by the
 *              loader until activate()). THE FIRST SECOND ROW ends the app's
 *              one-tenant allowance on every running instance within a minute
 *              (lib/tenant.js, currentOrOnly): a CHECK says so as a warning
 *              and goes on; an apply is refused unless the caller says
 *              allowSecondRow. A host name tenant 1's own `hosts` table
 *              holds, in any status, is refused; so is a database name that
 *              already exists as a schema
 *   database   CREATE DATABASE (utf8mb4 / utf8mb4_general_ci). A schema of
 *              that name this ledger did not start is a problem, never adopted
 *   schema     the statements of services/platform/schemaTemplate.js, one by
 *              one, the count written to the ledger after each — a run that
 *              stopped is resumed at the statement it stopped at (the first
 *              statement a run sends may be there already: it ran, and the
 *              run died before the ledger counted it); a dump that
 *              changed in between is a problem (the half-built schema is
 *              dropped by hand)
 *   seed       the rows a tenant cannot start without (SEED below) — typed
 *              here or generated here, never read from another schema —
 *              and the request's hosts in the tenant's OWN `hosts` table,
 *              status 'active': lib/publicHosts.js reads that table, and a
 *              tenant with no active row there is answered 503 on every
 *              request whatever the registry says. They are active from this
 *              step on; that serves nobody until activate() turns the
 *              registry's rows live, the registry being what gives a host to
 *              a tenant
 *   verify     object counts against the template, no `test` table, every
 *              seeded row, at least one active row in the tenant's own
 *              `hosts`, the earlier steps' ledger rows
 * An APPLY first runs every step's check and writes nothing when any of them
 * says `problem` (the tenants row is not inserted ahead of a step that is
 * known to fail), then takes a named lock (one apply per registry at a time).
 * Then, each its own verb: accountStatements() PRINTS the CREATE USER / GRANT
 * text of the tenant's three accounts (nothing here writes MySQL's grant
 * tables); storeCredentials() proves that each account logs in to the
 * tenant's database, then encrypts their passwords into `tenant_credentials`
 * (lib/masterCredentials.js) and records step `credentials` — CHECK by
 * default, like every verb; activate() turns the tenant and its hosts live
 * and records `activate`; suspend() and reactivation through activate();
 * operatorLogin() gives the seeded operator user of a live tenant a password
 * and enables it (ledger step `operator_login`); setDocBucket() writes or
 * clears the NAME of a tenant's document bucket on its registry row (ledger
 * step `doc_bucket`) — the one writer of `tenants.doc_bucket` besides the
 * registry step, which writes it when the request names one;
 * setUploadsBucket() and setArchiveBucket() do the same for
 * `tenants.uploads_bucket` and `tenants.archive_bucket` (ledger steps of
 * those names), and are their ONLY writers — the registry step takes no name
 * for either. All three are setBucket() with the kind fixed.
 *
 * Never: ALTER or DROP, a statement without a time limit, a secret in the
 * ledger or in a log line (the ledger's `detail` is built from counts, ids
 * and an error's CODE — never its text), a row copied from another schema.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { rules } = require('../../lib/tenant');
const { createCredentials, setPasswordHash, personWithHash } = require('../../lib/userSecrets');
const { buildTemplate, TIMEZONE_KEY, SYSTEM_USER, LEFT_OUT_TABLE } = require('./schemaTemplate');
// platform | custom for a host name: the registry script's own rule (it loads nothing but `path`)
const { kindOf, grantNaming, grantDb, cannotSee } = require('../../scripts/ycMasterCreate');

const LEDGER = 'tenant_provisioning_steps';
const STEP_NAMES = Object.freeze(['validate', 'registry', 'database', 'schema', 'seed', 'verify']);
const CREDENTIAL_ROLES = Object.freeze(['app', 'ro', 'report']);
const STATEMENT_MS = 60_000;
const LOCK_WAIT_S = 5;
const DEFAULT_MASTER = 'yc_master';
const DUMP_PATH = path.join(__dirname, '..', '..', 'ref', 'database.sql');
const SYSTEM_SCHEMAS = Object.freeze(['mysql', 'sys', 'information_schema', 'performance_schema']);
const OPERATOR_USER = 1;
const OPERATOR_USERNAME = 'operator';
// The operator's password (operatorLogin). The app's own rule is 4 characters at least (routes/auth.password.js,
// routes/admin.users.js MIN_PASSWORD_LEN); a superuser's, set from a command line, is held to more. bcrypt reads the
// first 72 BYTES of a password and nothing after them: a longer one is refused, never cut.
const OPERATOR_PASSWORD_MIN = 16;
const OPERATOR_PASSWORD_MAX_BYTES = 72;
const BCRYPT_ROUNDS = 12;                // the cost of every staff password: routes/auth.password.js, routes/admin.users.js
const OPERATOR_STEP = 'operator_login';
const DOC_BUCKET_STEP = 'doc_bucket';
const UPLOADS_BUCKET_STEP = 'uploads_bucket';
const ARCHIVE_BUCKET_STEP = 'archive_bucket';
const NO_BUCKET_COLUMN = (masterDb) => `the registry ${masterDb} has no tenants.doc_bucket column — add it first: node scripts/ycMasterDocBucket.js${masterDb === DEFAULT_MASTER ? '' : ` --database ${masterDb}`}`;
const ACCOUNT_RE = /^[A-Za-z0-9_]{1,32}$/;
const ACCOUNT_HOST_RE = /^[A-Za-z0-9_.%~-]{1,255}$/;
const EMAIL_RE = /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/;
// A statement of the template that ran before the run stopped, met again at the resume point.
const ALREADY_THERE = Object.freeze(['ER_TABLE_EXISTS_ERROR', 'ER_TRG_ALREADY_EXISTS', 'ER_MULTIPLE_PRI_KEY', 'ER_DUP_KEYNAME', 'ER_FK_DUP_NAME', 'ER_CHECK_CONSTRAINT_DUP_NAME']);

const SECOND_ROW_WARNING = `this would be the registry's SECOND tenant row: within about a minute every running instance stops answering tenant ${rules.IMPLICIT_ID} to code that names no tenant (NO_TENANT at every no-ambient site, for the life of each process). The no-ambient list must be empty first (AI_CONTEXT §40). To go on knowingly: --i-know-second-row`;

const q = (name) => '`' + String(name).replace(/`/g, '``') + '`';
// A database-level GRANT's schema name is written as THIS server reads it — asked of the server each time
// (scripts/ycMasterCreate.js grantNaming / grantDb), never assumed: with partial_revokes = 0 `_` is a wildcard
// (`a_b`.* also covers `axb`) and is escaped; with 1 the name is literal and the escaped text names no schema.
// The read-only account's grants are lib/roGrants.js's, and its alone: which tables it reads (classify), how a grant is
// written (grantStatements). The accounts printed here leave a tenant's database in the state
// scripts/roGrantsProvision.js --apply leaves the service's own, so the service's upkeep (roGrants.reconcile, at
// boot and before a read-only query) finds nothing to do and nothing too much.
const failure = (code, text) => Object.assign(new Error(text), { code });
const LOCKED = 'another run holds the provisioning lock of this registry — wait for it, then run again';

// fn() under the registry's named lock (not waited for) → { locked: true } when another connection holds it, else
// { value }. The lock is the operator scripts' (scripts/ycMasterProvisioningLedger.js): a server-wide name on the
// REGISTRY's schema, taken on a connection that has no default database — not one of the app's per-database locks
// (lib/dbLock.js), which this code, never run by the app, does not take.
const withLock = (ctx, fn) => require('../../scripts/ycMasterProvisioningLedger').withRegistryLock(ctx.send, ctx.masterDb, fn);

function isTimeZone(zone) {
  if (typeof zone !== 'string' || !/^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+)*$/.test(zone)) return false;
  // never a zone lib/firmTime.js isValidZone would refuse: the app would then have no zone for this tenant (tests/tenantProvisioning.rules.test.js)
  try { new Intl.DateTimeFormat('en-US', { timeZone: zone }); return true; } catch (_) { return false; }
}

const coded = (code, text) => Object.assign(new Error(text), { code });

/**
 * Does the SERVER know the zone? A name JavaScript accepts is not a name
 * MySQL accepts: CONVERT_TZ gives NULL for one its time-zone tables lack
 * (a stock server has none loaded), and every statement that converts with
 * the tenant's zone would then store or compare NULL.
 */
async function engineKnowsZone(ctx, zone) {
  const [r] = await ctx.send("SELECT CONVERT_TZ(NOW(), '+00:00', ?) IS NOT NULL AS ok", [zone]);
  return Number(r.ok) === 1;
}
const ZONE_UNKNOWN = (zone) => `the database server does not know the time zone ${zone} (CONVERT_TZ gives NULL) — are its named time zones loaded? Nothing is seeded with a zone the server cannot convert`;

/** Of these names, one that is tenant 1's whatever the registry says: a row of its OWN `hosts` table (any status), or the host of its `app_url` setting. → problem text or null */
async function ownedByTenantOne(ctx, hostnames) {
  if (!hostnames.length) return null;
  const [one] = await ctx.send(`SELECT db_name FROM ${ctx.m}.\`tenants\` WHERE id = ?`, [rules.IMPLICIT_ID]);
  if (!one) return `the registry has no tenant ${rules.IMPLICIT_ID} — create it first: node scripts/ycMasterCreate.js`;
  const [own] = await ctx.send('SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = ? AND table_name = ?', [one.db_name, 'hosts']);
  if (Number(own.n) !== 1) return `tenant ${rules.IMPLICIT_ID}'s database has no \`hosts\` table to check the host names against`;
  // a name stored with a trailing dot or in another case is the same name to a browser
  const ownHosts = await ctx.send(`SELECT hostname FROM ${q(one.db_name)}.\`hosts\` WHERE TRIM(TRAILING '.' FROM LOWER(hostname)) IN (?)`, [hostnames]);
  if (ownHosts.length) return `host ${String(ownHosts[0].hostname).toLowerCase().replace(/\.$/, '')} is one of tenant ${rules.IMPLICIT_ID}'s own hosts (its \`hosts\` table)`;
  // … and the host of its app_url setting, which it answers on whether or not a hosts row names it
  const [settings] = await ctx.send('SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = ? AND table_name = ?', [one.db_name, 'app_settings']);
  if (Number(settings.n) !== 1) return `tenant ${rules.IMPLICIT_ID}'s database has no \`app_settings\` table to check the host names against`;
  const [appUrl] = await ctx.send(`SELECT \`value\` FROM ${q(one.db_name)}.\`app_settings\` WHERE \`key\` = ?`, ['app_url']);
  const appHost = hostOfUrl(appUrl && appUrl.value);
  if (appHost && hostnames.includes(appHost)) return `host ${appHost} is the host of tenant ${rules.IMPLICIT_ID}'s app_url setting`;
  return null;
}

/** Is `name` a document bucket name? The shape is the storage provider's own, one copy (services/gcsDocumentProvider.js BUCKET_SHAPE). */
function isBucketName(name) {
  const shape = require('../gcsDocumentProvider').BUCKET_SHAPE;           // lazy: the provider is loaded by the verbs that name a bucket, no other
  if (!(shape instanceof RegExp)) throw failure('NO_BUCKET_SHAPE', 'services/gcsDocumentProvider.js exports no BUCKET_SHAPE');
  return typeof name === 'string' && shape.test(name);
}
const BAD_BUCKET_NAME = 'the document bucket name is not one the storage provider accepts (services/gcsDocumentProvider.js BUCKET_SHAPE: the platform\'s bucket prefix, lower-case letters, digits and hyphens, 63 characters at most)';

/** Does the registry's `tenants` table have its doc_bucket column (scripts/ycMasterDocBucket.js)? Read-only. */
async function bucketColumnThere(ctx) {
  const [r] = await ctx.send('SELECT COUNT(*) AS n FROM information_schema.columns WHERE table_schema = ? AND table_name = ? AND column_name = ?', [ctx.masterDb, 'tenants', 'doc_bucket']);
  return Number(r.n) === 1;
}

/** Is `name` a storage bucket name by Google's own rule (lib/tenant.js rules.isBucketName — the shape of the uploads and comms-archive buckets)? */
const isStorageBucketName = (name) => rules.isBucketName(name);
const BAD_STORAGE_BUCKET_NAME = (noun) => `the ${noun} name is not a bucket name Google Cloud Storage accepts (lib/tenant.js BUCKET_NAME_RE: 3 to 63 lower-case letters, digits, hyphens and underscores, or such parts joined by dots, 222 characters at most; starting and ending with a letter or digit; not goog…; not an IP address)`;
const NO_STORAGE_COLUMNS = (masterDb) => `the registry ${masterDb} has no tenants.uploads_bucket / archive_bucket columns — add them first: node scripts/ycMasterStorageBuckets.js${masterDb === DEFAULT_MASTER ? '' : ` --database ${masterDb}`}`;
/**
 * The three kinds of bucket a registry row names, by the key the set verbs use. `env` is the name the service's
 * environment holds the WIRED tenant's under; `stays` is why a name is never swapped in one step.
 */
const BUCKETS = Object.freeze({
  doc: Object.freeze({ column: 'doc_bucket', step: DOC_BUCKET_STEP, noun: 'document bucket', flag: '--doc-bucket', env: 'DOC_BUCKET', stays: 'its documents stay where they are', isName: isBucketName, badName: BAD_BUCKET_NAME, noColumn: NO_BUCKET_COLUMN }),
  uploads: Object.freeze({ column: 'uploads_bucket', step: UPLOADS_BUCKET_STEP, noun: 'uploads bucket', flag: '--uploads-bucket', env: 'GCS_BUCKET', stays: 'the files in it stay where they are', isName: isStorageBucketName, badName: BAD_STORAGE_BUCKET_NAME('uploads bucket'), noColumn: NO_STORAGE_COLUMNS }),
  archive: Object.freeze({ column: 'archive_bucket', step: ARCHIVE_BUCKET_STEP, noun: 'comms-archive bucket', flag: '--archive-bucket', env: 'COMMS_ARCHIVE_BUCKET', stays: 'the recordings and mail in it stay where they are', isName: isStorageBucketName, badName: BAD_STORAGE_BUCKET_NAME('comms-archive bucket'), noColumn: NO_STORAGE_COLUMNS }),
});
const BUCKET_COLUMNS = Object.freeze(Object.values(BUCKETS).map((k) => k.column));
// The columns a kind's set verb needs: the uploads and comms-archive columns arrive in ONE statement, so a registry
// holding one of the two is not one that script made — neither is written (as the loader, status and the overview read neither).
const STORAGE_PAIR = Object.freeze([BUCKETS.uploads.column, BUCKETS.archive.column]);
const columnsNeeded = (kind) => (kind === 'doc' ? [BUCKETS.doc.column] : STORAGE_PAIR);

/** Which of the bucket columns the registry's `tenants` table has (a registry made before one lacks it). Read-only. */
async function bucketColumnsThere(ctx) {
  const rows = await ctx.send('SELECT column_name AS c FROM information_schema.columns WHERE table_schema = ? AND table_name = ? AND column_name IN (?)', [ctx.masterDb, 'tenants', BUCKET_COLUMNS]);
  const have = rows.map((r) => String(r.c));
  return BUCKET_COLUMNS.filter((c) => have.includes(c));
}

/**
 * ONE NAME, ONE HOLDER, ONE KIND: why `name` cannot become tenant `tenantId`'s bucket of this kind — a row that
 * holds it already, in the kind's own column (another tenant's) or in ANOTHER bucket column (any tenant's, this
 * one's included) — or null. The kind's own column is asked first, so two tenants after one name read as before.
 * A registry made before a column is not asked for it.
 */
async function bucketHeld(ctx, kind, name, tenantId) {
  const k = BUCKETS[kind];
  const there = await bucketColumnsThere(ctx);
  if (there.includes(k.column)) {
    const [r] = await ctx.send(`SELECT id FROM ${ctx.m}.\`tenants\` WHERE ${k.column} = ? AND id <> ?`, [name, tenantId == null ? 0 : tenantId]);
    if (r) return `the ${k.noun} ${name} already belongs to tenant ${Number(r.id)} — no two tenants share a bucket`;
  }
  for (const other of Object.values(BUCKETS)) {
    if (other.column === k.column || !there.includes(other.column)) continue;
    const [r] = await ctx.send(`SELECT id FROM ${ctx.m}.\`tenants\` WHERE ${other.column} = ? ORDER BY id LIMIT 1`, [name]);
    if (r) return `the name ${name} is already the ${other.noun} of tenant ${Number(r.id)} — one bucket has one holder and one kind, so it cannot be a ${k.noun} too`;
  }
  return null;
}

/** The host of a URL, lower-cased and without a trailing dot; null when the value is not a URL (nothing to compare). */
function hostOfUrl(value) {
  try { return new URL(String(value == null ? '' : value).trim()).hostname.toLowerCase().replace(/\.$/, '') || null; } catch (_) { return null; }
}

/**
 * Of these names, one ANOTHER tenant holds: a registry row of another tenant
 * in any status, or a row of tenant 1's own `hosts` table. Asked again at
 * every write that gives a tenant a name or turns one live — the request
 * entry does not close this overlap on an instance whose tenant-1 list has
 * not loaded, so the write paths must. → problem text or null
 */
async function heldElsewhere(ctx, hostnames, tenantId) {
  if (!hostnames.length) return null;
  const others = await ctx.send(`SELECT hostname, tenant_id FROM ${ctx.m}.\`tenant_hosts\` WHERE hostname IN (?) AND tenant_id <> ? ORDER BY hostname`, [hostnames, tenantId]);
  if (others.length) return `host ${others[0].hostname} already belongs to tenant ${others[0].tenant_id}`;
  return ownedByTenantOne(ctx, hostnames);
}

/**
 * The request in checked form, or what is wrong with it. Nothing is guessed:
 * a name that is not already in normal form is refused, not corrected.
 * input: { slug, dbName, hosts: [{ hostname, role }], timezone, id?, alertRecipients?, docBucket? }
 * → { request, problems: [text] }
 */
function validateRequest(input, { platformZone } = {}) {
  const problems = [];
  const r = input && typeof input === 'object' ? input : {};
  const slug = r.slug;
  if (typeof slug !== 'string' || !rules.SLUG_RE.test(slug)) problems.push('the slug is not one DNS label of lower-case [a-z0-9-] starting with a letter or digit');
  else if (rules.RESERVED_SLUGS.includes(slug)) problems.push(`the slug "${slug}" is reserved (lib/tenant.js RESERVED_SLUGS)`);
  else if (rules.isReservedSlug(slug)) problems.push(`the slug "${slug}" ends in "${rules.RESERVED_SLUG_SUFFIX}": on the platform's zone that name is a tenant's client portal (<slug>${rules.RESERVED_SLUG_SUFFIX}), never a tenant's own name — choose a slug that does not end so`);
  const dbName = r.dbName;
  if (typeof dbName !== 'string' || !rules.DB_NAME_RE.test(dbName)) problems.push('the database name is not lower-case [a-z0-9_]');
  else if (dbName.length > rules.DB_NAME_MAX) problems.push(`the database name is longer than ${rules.DB_NAME_MAX} characters`);
  else if (SYSTEM_SCHEMAS.includes(dbName)) problems.push(`"${dbName}" is a schema of the server itself`);
  const zone = platformZone == null ? '' : String(platformZone);
  if (!rules.HOST_RE.test(zone)) problems.push('the platform app zone (env PLATFORM_APP_ZONE) is not set to a host name in normal form — a host on it is kind \'platform\', any other \'custom\'');
  const hosts = [];
  const list = Array.isArray(r.hosts) ? r.hosts : [];
  for (const h of list) {
    const hostname = h && h.hostname;
    const role = h && h.role;
    if (typeof hostname !== 'string' || !rules.HOST_RE.test(hostname)) { problems.push(`host "${String(hostname).slice(0, 80)}" is not a host name in normal form (lower-case labels, two at least, no port, not an IP address)`); continue; }
    if (!rules.HOST_ROLES.includes(role)) { problems.push(`host ${hostname}: role must be one of ${rules.HOST_ROLES.join(' / ')}`); continue; }
    if (hosts.some((x) => x.hostname === hostname)) { problems.push(`host ${hostname} is named twice`); continue; }
    hosts.push({ hostname, role, kind: rules.HOST_RE.test(zone) ? kindOf(hostname, zone) : null });
  }
  if (!hosts.some((h) => h.role === 'app')) problems.push('at least one host of role app is needed: the first one is the tenant\'s app_url');
  if (!isTimeZone(r.timezone)) problems.push('the time zone is not an IANA zone name (Area/City) — there is no default: a default would be another firm\'s zone');
  let id = null;
  if (r.id !== undefined && r.id !== null) {
    // While the implicit tenant is tenant 1 no id at or below it is given out, as before. Once it is another id,
    // id 1 is the platform tenant's alone (slug `platform`), and the implicit id is never given to a second tenant.
    const implicitIsPlatform = rules.IMPLICIT_ID === rules.PLATFORM_ID;
    if (implicitIsPlatform) {
      if (!Number.isSafeInteger(r.id) || r.id <= rules.IMPLICIT_ID) problems.push(`the tenant id must be a whole number above ${rules.IMPLICIT_ID}`);
      else id = r.id;
    } else if (!Number.isSafeInteger(r.id) || r.id < 1) problems.push('the tenant id must be a positive whole number');
    else if (r.id === rules.IMPLICIT_ID) problems.push(`tenant id ${rules.IMPLICIT_ID} is the environment-wired tenant's — it is not created or changed here`);
    else if (r.id === rules.PLATFORM_ID && slug !== rules.PLATFORM_SLUG) problems.push(`tenant id ${rules.PLATFORM_ID} is the platform tenant's: only the slug "${rules.PLATFORM_SLUG}" takes it`);
    else id = r.id;
  }
  if (slug === rules.PLATFORM_SLUG && id !== rules.PLATFORM_ID) {
    problems.push(rules.IMPLICIT_ID === rules.PLATFORM_ID
      ? `the slug "${rules.PLATFORM_SLUG}" is the platform tenant's, which holds id ${rules.PLATFORM_ID} — and id ${rules.PLATFORM_ID} is the environment-wired tenant here (env IMPLICIT_TENANT_ID is unset or ${rules.PLATFORM_ID}), so it cannot be created`
      : `the slug "${rules.PLATFORM_SLUG}" is the platform tenant's: it is created with --id ${rules.PLATFORM_ID}`);
  }
  const alertRecipients = r.alertRecipients == null ? '' : String(r.alertRecipients).trim();
  if (alertRecipients !== '' && !alertRecipients.split(',').every((a) => EMAIL_RE.test(a.trim()))) problems.push('the alert recipients are not a comma-separated list of email addresses');
  // the document bucket is optional: one is usually made after the tenant, and set then (setDocBucket)
  const docBucket = r.docBucket === undefined || r.docBucket === null ? null : r.docBucket;
  if (docBucket !== null && !isBucketName(docBucket)) problems.push(BAD_BUCKET_NAME);
  const request = problems.length ? null : Object.freeze({ slug, dbName, hosts: Object.freeze(hosts.map(Object.freeze)), timezone: r.timezone, id, alertRecipients, docBucket, appUrl: `https://${hosts.find((h) => h.role === 'app').hostname}` });
  return { request, problems };
}

// ── the connection: every statement bounded, every name written out ────────
function sender(conn) {
  return async (sql, params) => (await conn.query({ sql, values: params || [], timeout: STATEMENT_MS }))[0];
}

async function ledgerRows(ctx) {
  if (ctx.tenantId == null) return new Map();
  const rows = await ctx.send(`SELECT step, status, detail FROM ${ctx.m}.${q(LEDGER)} WHERE tenant_id = ?`, [ctx.tenantId]);
  return new Map(rows.map((r) => [r.step, { status: r.status, detail: typeof r.detail === 'string' ? JSON.parse(r.detail) : r.detail }]));
}

/**
 * Write one ledger row. `detail` is MERGED into what the row holds (a key set
 * to null is removed), so a failure's code does not erase a resumed step's
 * progress; null keeps it as it is.
 */
async function mark(ctx, step, status, detail = null) {
  const done = status === 'running' ? null : 1;
  await ctx.send(
    `INSERT INTO ${ctx.m}.${q(LEDGER)} (tenant_id, step, status, started_at, finished_at, detail)
     VALUES (?, ?, ?, UTC_TIMESTAMP(), IF(? IS NULL, NULL, UTC_TIMESTAMP()), ?)
     ON DUPLICATE KEY UPDATE status = VALUES(status),
       started_at = IF(VALUES(finished_at) IS NULL, VALUES(started_at), started_at),
       finished_at = VALUES(finished_at), detail = IF(VALUES(detail) IS NULL, detail, JSON_MERGE_PATCH(COALESCE(detail, JSON_OBJECT()), VALUES(detail)))`,
    [ctx.tenantId, step, status, done, detail == null ? null : JSON.stringify(detail)]);
}

/** null, or the sentence that says this connection's account cannot see the registry (so cannot say it is absent). Read-only. */
async function registryUnseen(conn, { masterDb = DEFAULT_MASTER } = {}) {
  context(conn, { masterDb });                                            // the name's shape
  return cannotSee({ query: (sql, values) => conn.query({ sql, values, timeout: STATEMENT_MS }) }, masterDb);
}

/**
 * Is the tenant THIS PROCESS takes for the environment-wired one (lib/tenant.js: env IMPLICIT_TENANT_ID, unset = 1)
 * the one the registry puts in this shell's schema (env `database`)? → problem text, or null. Read-only.
 * Every verb here judges by that id — which tenant has no stored credentials, is never suspended, owns the hosts no
 * other tenant may take — so a shell that lacks IMPLICIT_TENANT_ID after the renumbering would treat the platform
 * tenant as the wired one and the wired one as ordinary. A registry that puts this shell's schema under ANOTHER id is
 * always a problem. Beyond that, while the implicit id is 1 a shell with no `database`, or a registry with no row 1
 * (or no `tenants` table yet), is not judged here: each verb says its own. With another implicit id the claim is
 * proven or the verb is refused. No schema's name is put in the text.
 * WHAT IT DOES NOT CHECK: while the implicit id is 1, a shell with NO `database` in its environment is judged by
 * nothing — the holder rule needs the schema's name — so such a shell, run after the renumbering without
 * IMPLICIT_TENANT_ID, would take the platform tenant (row 1) for the wired one. scripts/tenants.js loads `.env`,
 * which names `database` wherever the app runs; a shell built by hand with only the admin_* values is the gap.
 */
async function wiredTenantProblem(conn, { masterDb = DEFAULT_MASTER, database } = {}) {
  const ctx = context(conn, { masterDb });
  const implicitId = rules.IMPLICIT_ID;
  const strict = implicitId !== rules.PLATFORM_ID;
  const shellDb = database === undefined || database === null ? '' : String(database).trim();
  let row;
  let holder;
  try {
    [row] = await ctx.send(`SELECT db_name FROM ${ctx.m}.\`tenants\` WHERE id = ?`, [implicitId]);
    if (shellDb) [holder] = await ctx.send(`SELECT id FROM ${ctx.m}.\`tenants\` WHERE db_name = ? AND id <> ?`, [shellDb, implicitId]);
  } catch (err) {
    if (!strict) return null;                                             // no registry to read: the verb says so itself
    return `the registry ${masterDb} could not be read to check IMPLICIT_TENANT_ID = ${implicitId} against it (${String((err && err.code) || 'ERROR')})`;
  }
  // The registry puts this shell's schema under ANOTHER id: that tenant is the wired one, whatever this shell says.
  if (holder) return `the registry ${masterDb} puts the schema this shell's environment names in \`database\` under tenant ${Number(holder.id)}, and this shell takes tenant ${implicitId} for the environment-wired one: set IMPLICIT_TENANT_ID=${Number(holder.id)} in this shell, as the service has it`;
  if (!strict) {
    if (!row || !shellDb || String(row.db_name) === shellDb) return null;
    return `tenant ${implicitId} on the registry ${masterDb} is not in the schema this shell's environment names in \`database\`: this is not the server the registry was made for — or the environment-wired tenant no longer holds id ${implicitId} and this shell lacks IMPLICIT_TENANT_ID`;
  }
  if (!row) return `the registry ${masterDb} has no tenant ${implicitId}, and this shell's IMPLICIT_TENANT_ID says that is the environment-wired tenant`;
  if (!shellDb) return `this shell's environment names no \`database\`, so IMPLICIT_TENANT_ID = ${implicitId} cannot be checked against the registry ${masterDb}`;
  if (String(row.db_name) !== shellDb) return `tenant ${implicitId} on the registry ${masterDb} is not in the schema this shell's environment names in \`database\`: IMPLICIT_TENANT_ID does not name the environment-wired tenant`;
  return null;
}

/** The registry's tables this code needs, or the reason it cannot work. Read-only. */
async function registryFault(ctx) {
  const rows = await ctx.send(
    'SELECT table_name AS t FROM information_schema.tables WHERE table_schema = ? AND table_name IN (?)',
    [ctx.masterDb, ['tenants', 'tenant_hosts', 'tenant_credentials', LEDGER]]);
  const have = rows.map((r) => r.t);
  if (!have.includes('tenants') || !have.includes('tenant_hosts') || !have.includes('tenant_credentials')) {
    // not seen is not absent: an account without a right on the registry is shown none of it
    return await registryUnseen(ctx.conn, { masterDb: ctx.masterDb }) || `the registry ${ctx.masterDb} is not there — create it first: node scripts/ycMasterCreate.js`;
  }
  if (!have.includes(LEDGER)) return `the registry ${ctx.masterDb} has no ledger table — create it first: node scripts/ycMasterProvisioningLedger.js`;
  return null;
}

async function tenantBySlug(ctx, slug) {
  const rows = await ctx.send(`SELECT id, slug, db_name, status FROM ${ctx.m}.\`tenants\` WHERE slug = ?`, [slug]);
  return rows.length ? { id: Number(rows[0].id), slug: rows[0].slug, db_name: rows[0].db_name, status: rows[0].status } : null;
}

async function schemaExists(ctx, name) {
  const rows = await ctx.send('SELECT COUNT(*) AS n FROM information_schema.schemata WHERE schema_name = ?', [name]);
  return Number(rows[0].n) === 1;
}

async function objectCounts(ctx, name) {
  const [t] = await ctx.send("SELECT COALESCE(SUM(table_type = 'BASE TABLE'), 0) AS tables, COALESCE(SUM(table_type = 'VIEW'), 0) AS views FROM information_schema.tables WHERE table_schema = ?", [name]);
  const [g] = await ctx.send('SELECT COUNT(*) AS n FROM information_schema.triggers WHERE trigger_schema = ?', [name]);
  return { tables: Number(t.tables), triggers: Number(g.n), views: Number(t.views) };
}
const sameCounts = (a, b) => !!a && !!b && a.tables === b.tables && a.triggers === b.triggers && a.views === b.views;

// ── SEED: what a tenant's database holds before anyone has logged in ──────
// Each value is typed here, taken from the request, a code default
// (lib/settingsRegistry.js `default`) or generated — never another tenant's.
// These rows are what verify asks for, for as long as the tenant lives. The
// STARTER rows (./tenantStarter.js — closed days, the folder tree, one
// pipeline, one appointment type) are written beside them once and are the
// tenant's to change or delete: verify never asks for them.
function seedSettings(ctx) {
  const registry = require('../../lib/settingsRegistry');                 // lazy: the registry pulls half of lib/
  return [
    // the tenant's own address: Cloud Tasks call back on it, every link is built on it
    { key: 'app_url', value: ctx.request.appUrl, fixed: true },
    // a FRESH app-to-self key: without a row a tenant other than 1 gets no Cloud Tasks (no env fallback)
    { key: 'internal_api_key', secret: true, generate: () => require('../../lib/apiKeys').generateKey('yci_') },
    { key: 'internal_api_key_prev', secret: true, value: '' },             // the rotation of routes/admin.apiKeys.js needs both rows
    { key: 'storage_provider', value: String(registry.defaultOf('storage_provider') || '') },
    { key: TIMEZONE_KEY, value: ctx.request.timezone, fixed: true },       // read by the contacts trigger of the template
    { key: 'alert_recipients', value: ctx.request.alertRecipients },       // blank = alerts are recorded, nobody is mailed
    { key: 'alert_from_email', value: '' },
    { key: 'alert_critical_sms_to', value: '' },
    { key: 'alert_cooldown_hours', value: '6' },
    { key: 'alert_email_min_severity', value: 'error' },
    { key: 'operator_access', value: '1' },                                // the firm's standing consent to operator support; read by nothing yet
  ];
}
// users 0 = the Automations user (task_from 0 joins to it; the contacts trigger logs as it):
// 'authorized' as in tenant 1, and unable to log in — no password, no email to reset one through.
// Its user_type is 0, as tenant 1's is: 0 = the automations pseudo-user, 1 = a person, 2 = an AI
// user. With 1 it would be counted as a person wherever only the kind of a row is asked.
// users 1 = the OPERATOR superuser: seeded DISABLED and without a password — it cannot log
// in until operatorLogin() below gives it one and enables it (ref/TENANCY_RUNBOOK.md, P7).
// Each has its user_secrets row (no hash, no link): a users row without one is what the
// coming drop of the users copies refuses on.
const ENABLED = 'authorized';            // users.user_auth of someone who may sign in — the Automations user's below
const DISABLED = 'disabled';
// mcp_grants.approved_by (AI user B1): who approved a connection that acts as an AI user. operatorState asks for it.
const APPROVER_COLUMN = 'approved_by';
const APPROVER_MIGRATION = 'scripts/aiUserB1Migrate.js';
const SEED_USERS = Object.freeze([
  Object.freeze({ user: SYSTEM_USER, username: 'automations', user_type: 0, user_real_name: 'Automations', user_name: 'Automations', user_fname: 'Automations', user_lname: '', user_initials: 'AU', user_auth: 'authorized', ringcentral: 0, roles: 'automation' }),
  Object.freeze({ user: OPERATOR_USER, username: OPERATOR_USERNAME, user_type: 1, user_real_name: 'Platform Operator', user_name: 'Operator', user_fname: 'Platform', user_lname: 'Operator', user_initials: 'OP', user_auth: 'disabled', ringcentral: 0, roles: 'su' }),
]);

/**
 * fn(conn) inside ONE transaction of the provisioning connection: committed
 * when it returns, rolled back when it throws (and the throw goes on).
 * `conn` is that connection in the shape lib/userSecrets.js writes on —
 * query(sql, values) → [rows].
 */
async function withTransaction(ctx, fn) {
  const conn = { query: async (sql, values) => [await ctx.send(sql, values)] };
  await ctx.send('START TRANSACTION');
  try {
    const r = await fn(conn);
    await ctx.send('COMMIT');
    return r;
  } catch (err) {
    await ctx.send('ROLLBACK').catch(() => {});
    throw err;
  }
}

/**
 * A seeded users row that is there under its own username with another
 * user_type than the seed gives: SAID, never a fault and never rewritten —
 * a tenant seeded before the Automations user was given type 0 holds 1 there,
 * and must go on verifying, activating and suspending as it did.
 * rows: [{ u, username, user_type }] → one plain line per such row.
 */
function seedUserNotes(rows) {
  const notes = [];
  for (const u of SEED_USERS) {
    const row = rows.find((r) => Number(r.u) === u.user);
    if (!row || row.username !== u.username) continue;
    if (Number(row.user_type) !== u.user_type) notes.push(`users row ${u.user} (${u.username}) has user_type ${Number(row.user_type)}; the seed gives ${u.user_type} — left as it is: this code never changes a row`);
  }
  return notes;
}

async function seedState(ctx) {
  const db = ctx.request.dbName;
  const missing = { settings: [], users: [], secrets: [], hosts: [] };
  const problems = [];
  const tables = await ctx.send("SELECT table_name AS t FROM information_schema.tables WHERE table_schema = ? AND table_name IN ('app_settings', 'users', 'user_secrets', 'hosts')", [db]);
  if (tables.length !== 4) return { ready: false, missing, problems, notes: [] };
  const wanted = seedSettings(ctx);
  const rows = await ctx.send(`SELECT \`key\` AS k, \`value\` AS v FROM ${q(db)}.\`app_settings\` WHERE \`key\` IN (?)`, [wanted.map((s) => s.key)]);
  const have = new Map(rows.map((r) => [r.k, r.v]));
  for (const s of wanted) {
    if (!have.has(s.key)) { missing.settings.push(s); continue; }
    if (s.fixed && s.value !== undefined && have.get(s.key) !== s.value) problems.push(`setting ${s.key} holds another value than this request gives — this code never changes a row`);
    if (s.generate && String(have.get(s.key) || '') === '') problems.push(`setting ${s.key} is blank`);
  }
  const users = await ctx.send(`SELECT \`user\` AS u, username, user_type FROM ${q(db)}.\`users\` WHERE \`user\` IN (?)`, [SEED_USERS.map((u) => u.user)]);
  const notes = seedUserNotes(users);
  const haveUser = new Map(users.map((r) => [Number(r.u), r.username]));
  for (const u of SEED_USERS) {
    if (!haveUser.has(u.user)) missing.users.push(u);
    else if (haveUser.get(u.user) !== u.username) problems.push(`users row ${u.user} is not the seeded ${u.username} user`);
  }
  // Every users row has its user_secrets row (lib/userSecrets.js): the app reads credentials there, and a row with
  // no hash is "no password — cannot sign in". The one statement here that names that table, and it only reads.
  const withRow = new Set((await ctx.send(`SELECT \`user\` AS u FROM ${q(db)}.\`user_secrets\` WHERE \`user\` IN (?)`, [SEED_USERS.map((u) => u.user)])).map((r) => Number(r.u)));
  for (const u of SEED_USERS) {
    if (!withRow.has(u.user)) missing.secrets.push(u.user);
    // a credentials row waiting for a user that is not there would become the seeded user's — whatever it holds
    else if (!haveUser.has(u.user)) problems.push(`user_secrets holds a row for user ${u.user} and users has no such row — this code never changes a row`);
  }
  // the tenant's own `hosts` table (lib/publicHosts.js): a row per host of the request; a row someone switched off stays off
  const wanted_hosts = ctx.request.hosts || [];
  if (wanted_hosts.length) {
    const own = await ctx.send(`SELECT hostname, role FROM ${q(db)}.\`hosts\` WHERE hostname IN (?)`, [wanted_hosts.map((h) => h.hostname)]);
    const roleOf = new Map(own.map((r) => [String(r.hostname).toLowerCase(), r.role]));
    for (const h of wanted_hosts) {
      if (!roleOf.has(h.hostname)) missing.hosts.push(h);
      else if (roleOf.get(h.hostname) !== h.role) problems.push(`the tenant's own hosts row ${h.hostname} has role ${roleOf.get(h.hostname)}, not ${h.role} — this code never changes a row`);
    }
  }
  return { ready: true, missing, problems, notes };
}

async function verifyFaults(ctx, { counts: compareCounts = true } = {}) {
  const db = ctx.request.dbName;
  const faults = [];
  if (!await schemaExists(ctx, db)) return ['the schema does not exist'];
  const led = await ledgerRows(ctx);
  for (const name of STEP_NAMES.slice(0, -1)) if (!led.has(name) || led.get(name).status !== 'done') faults.push(`ledger: step ${name} is not done`);
  const counts = await objectCounts(ctx, db);
  const built = led.has('schema') && led.get('schema').detail ? led.get('schema').detail : null;
  if (compareCounts && (!built || !sameCounts(counts, built))) faults.push(`the schema holds ${counts.tables} tables / ${counts.triggers} triggers / ${counts.views} views, not what the schema step built`);
  const [left] = await ctx.send('SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = ? AND table_name = ?', [db, LEFT_OUT_TABLE]);
  if (Number(left.n) !== 0) faults.push(`the schema holds a \`${LEFT_OUT_TABLE}\` table`);
  const seed = await seedState(ctx);
  // what is said and is no fault (seedUserNotes): kept for the caller to print
  ctx.seedNotes = seed.notes;
  if (!seed.ready) faults.push('app_settings or users is missing');
  for (const s of seed.missing.settings) faults.push(`setting ${s.key} is missing`);
  for (const u of seed.missing.users) faults.push(`users row ${u.user} is missing`);
  for (const id of seed.missing.secrets) if (!seed.missing.users.some((u) => u.user === id)) faults.push(`users row ${id} has no credentials row (user_secrets)`);
  for (const h of seed.missing.hosts) faults.push(`host ${h.hostname} is missing from the tenant's own hosts table`);
  faults.push(...seed.problems);
  if (seed.ready) {
    // what lib/publicHosts.js loads: with no such row the request entry answers 503 for this tenant on every host
    const [live] = await ctx.send(`SELECT COUNT(*) AS n FROM ${q(db)}.\`hosts\` WHERE role IN ('public', 'app', 'portal') AND status = 'active'`);
    if (Number(live.n) < 1) faults.push('the tenant\'s own hosts table holds no active row — every request on its hosts would be answered 503');
    const [zone] = await ctx.send(`SELECT CONVERT_TZ(UTC_TIMESTAMP(), 'UTC', (SELECT \`value\` FROM ${q(db)}.\`app_settings\` WHERE \`key\` = ?)) IS NOT NULL AS ok`, [TIMEZONE_KEY]);
    if (!Number(zone.ok)) faults.push(`the server does not know the tenant's time zone (setting ${TIMEZONE_KEY}) — are its named time zones loaded?`);
  }
  return faults;
}

const STEPS = Object.freeze([
  {
    name: 'validate',
    what: () => 'validate the request',
    async check(ctx) {
      if (ctx.requestProblems.length) return { state: 'problem', text: ctx.requestProblems.join('; ') };
      if (ctx.request.dbName === ctx.masterDb) return { state: 'problem', text: 'the tenant database and the registry schema are the same name' };
      if (!await engineKnowsZone(ctx, ctx.request.timezone)) return { state: 'problem', text: ZONE_UNKNOWN(ctx.request.timezone) };
      if (ctx.request.docBucket !== null && !await bucketColumnThere(ctx)) return { state: 'problem', text: NO_BUCKET_COLUMN(ctx.masterDb) };
      const [one] = await ctx.send(`SELECT slug, db_name FROM ${ctx.m}.\`tenants\` WHERE id = ?`, [rules.IMPLICIT_ID]);
      if (one && (one.slug === ctx.request.slug || String(one.db_name).toLowerCase() === ctx.request.dbName)) return { state: 'problem', text: `that slug or database is tenant ${rules.IMPLICIT_ID}'s — tenant ${rules.IMPLICIT_ID} is not created or changed here` };
      if ((await ledgerRows(ctx)).has('abandoned')) return { state: 'problem', text: `tenant ${ctx.tenantId} was abandoned (its ledger says so): its slug and id stay used and it is not built again` };
      if (ctx.validated) return { state: 'done' };       // this run judged it; its ledger row waits for the tenants row
      const led = await ledgerRows(ctx);
      return { state: led.has('validate') && led.get('validate').status === 'done' ? 'done' : 'todo' };
    },
    async run(ctx) { ctx.validated = true; return {}; },
  },
  {
    name: 'registry',
    what: (ctx) => `insert tenant ${ctx.tenantId} (${ctx.request.slug}, ${ctx.request.dbName}, provisioning${ctx.request.docBucket === null ? '' : `, document bucket ${ctx.request.docBucket}`}) and ${ctx.request.hosts.length} host row(s), pending`,
    async check(ctx) {
      const { request } = ctx;
      const rows = await ctx.send(`SELECT id, slug, db_name, status FROM ${ctx.m}.\`tenants\` ORDER BY id`);
      const hostRows = await ctx.send(`SELECT hostname, tenant_id, role, kind, status FROM ${ctx.m}.\`tenant_hosts\` WHERE hostname IN (?)`, [request.hosts.map((h) => h.hostname)]);
      const byName = new Map(hostRows.map((r) => [r.hostname, r]));
      const mine = rows.find((r) => r.slug === request.slug);
      const one = rows.find((r) => Number(r.id) === rules.IMPLICIT_ID);
      if (!one) return { state: 'problem', text: `the registry has no tenant ${rules.IMPLICIT_ID} — create it first: node scripts/ycMasterCreate.js` };
      if (mine && Number(mine.id) === rules.IMPLICIT_ID) return { state: 'problem', text: `that slug is tenant ${rules.IMPLICIT_ID}'s — tenant ${rules.IMPLICIT_ID} is not created or changed here` };
      // tenant 1 serves the hosts of its own `hosts` table whatever the registry says: none of them, in any status
      const ownHost = await ownedByTenantOne(ctx, request.hosts.map((h) => h.hostname));
      if (ownHost) return { state: 'problem', text: ownHost };
      if (request.docBucket !== null) {
        // the validate step has seen the column; the UNIQUE key is what holds at the write
        const held = await bucketHeld(ctx, 'doc', request.docBucket, mine ? Number(mine.id) : null);
        if (held !== null) return { state: 'problem', text: held };
        if (mine) {
          const [row] = await ctx.send(`SELECT doc_bucket FROM ${ctx.m}.\`tenants\` WHERE id = ?`, [Number(mine.id)]);
          if (!row || row.doc_bucket !== request.docBucket) {
            return { state: 'problem', text: `tenant ${mine.id} (${mine.slug}) exists ${row && row.doc_bucket ? `with the document bucket ${row.doc_bucket}` : 'without a document bucket'}, not ${request.docBucket} — this code never changes a row; a bucket is given to a tenant that exists with: node scripts/tenants.js set-doc-bucket ${mine.slug} --doc-bucket <name>` };
          }
        }
      }
      if (!mine) {
        const taken = rows.find((r) => String(r.db_name).toLowerCase() === request.dbName);
        if (taken) return { state: 'problem', text: `tenant ${taken.id} already holds the database name ${request.dbName}` };
        if (request.id !== null && rows.some((r) => Number(r.id) === request.id)) return { state: 'problem', text: `tenant id ${request.id} is taken` };
        if (hostRows.length) return { state: 'problem', text: `host ${hostRows[0].hostname} already belongs to tenant ${hostRows[0].tenant_id}` };
        if (await schemaExists(ctx, request.dbName)) return { state: 'problem', text: `a schema named ${request.dbName} already exists — never adopted; pick another name or remove it by hand` };
        if (rows.length === 1 && !ctx.allowSecondRow) {
          if (ctx.apply) return { state: 'problem', text: SECOND_ROW_WARNING };
          ctx.warn(SECOND_ROW_WARNING);
        }
        ctx.tenantId = request.id !== null ? request.id : Math.max(...rows.map((r) => Number(r.id))) + 1;
        ctx.missingHosts = request.hosts;
        ctx.insertTenant = true;
        return { state: 'todo' };
      }
      if (mine.db_name !== request.dbName) return { state: 'problem', text: `tenant ${mine.id} (${mine.slug}) exists in database ${mine.db_name}, not ${request.dbName}` };
      if (request.id !== null && Number(mine.id) !== request.id) return { state: 'problem', text: `the slug ${mine.slug} is tenant ${mine.id}, not ${request.id}` };
      ctx.tenantId = Number(mine.id);
      ctx.insertTenant = false;
      ctx.missingHosts = [];
      for (const h of request.hosts) {
        const r = byName.get(h.hostname);
        if (!r) { ctx.missingHosts.push(h); continue; }
        if (Number(r.tenant_id) !== ctx.tenantId) return { state: 'problem', text: `host ${h.hostname} already belongs to tenant ${r.tenant_id}` };
        if (r.role !== h.role || r.kind !== h.kind) return { state: 'problem', text: `host ${h.hostname} exists with other values (${r.role}, ${r.kind}); expected (${h.role}, ${h.kind})` };
      }
      return { state: ctx.missingHosts.length ? 'todo' : 'done' };
    },
    async run(ctx) {
      await ctx.send('START TRANSACTION');
      try {
        // asked again at the write, inside its transaction: the check above ran before the first write of this run
        const held = await heldElsewhere(ctx, ctx.missingHosts.map((h) => h.hostname), ctx.tenantId);
        if (held) throw coded('HOST_HELD_ELSEWHERE', held);
        // the column is named only when a bucket is given: a registry made before the column takes every other request
        if (ctx.insertTenant && ctx.request.docBucket !== null) await ctx.send(`INSERT INTO ${ctx.m}.\`tenants\` (id, slug, db_name, status, doc_bucket) VALUES (?, ?, ?, 'provisioning', ?)`, [ctx.tenantId, ctx.request.slug, ctx.request.dbName, ctx.request.docBucket]);
        else if (ctx.insertTenant) await ctx.send(`INSERT INTO ${ctx.m}.\`tenants\` (id, slug, db_name, status) VALUES (?, ?, ?, 'provisioning')`, [ctx.tenantId, ctx.request.slug, ctx.request.dbName]);
        for (const h of ctx.missingHosts) await ctx.send(`INSERT INTO ${ctx.m}.\`tenant_hosts\` (hostname, tenant_id, role, kind, status) VALUES (?, ?, ?, ?, 'pending')`, [h.hostname, ctx.tenantId, h.role, h.kind]);
        await ctx.send('COMMIT');
      } catch (err) {
        await ctx.send('ROLLBACK').catch(() => {});
        throw err;
      }
      return { tenant_id: ctx.tenantId, hosts: ctx.request.hosts.length, ...(ctx.insertTenant && ctx.request.docBucket !== null ? { doc_bucket: ctx.request.docBucket } : {}) };
    },
  },
  {
    name: 'database',
    what: (ctx) => `create schema ${ctx.request.dbName}`,
    async check(ctx) {
      if (!await schemaExists(ctx, ctx.request.dbName)) return { state: 'todo' };
      const led = await ledgerRows(ctx);
      if (!led.has('database')) return { state: 'problem', text: `a schema named ${ctx.request.dbName} already exists and this ledger did not start it — never adopted; pick another name or remove it by hand` };
      return { state: 'done' };
    },
    async run(ctx) {
      await ctx.send(`CREATE DATABASE ${q(ctx.request.dbName)} DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci`);
      return {};
    },
  },
  {
    name: 'schema',
    what: (ctx) => `load the schema template (${ctx.template.statements.length} statements: ${ctx.template.counts.tables} tables, ${ctx.template.counts.triggers} triggers, ${ctx.template.counts.views} view(s))`,
    async check(ctx) {
      const db = ctx.request.dbName;
      if (!await schemaExists(ctx, db)) return { state: 'todo' };
      const led = (await ledgerRows(ctx)).get('schema');
      const counts = await objectCounts(ctx, db);
      if (!led) {
        if (counts.tables + counts.triggers + counts.views !== 0) return { state: 'problem', text: `schema ${db} holds objects this ledger did not create` };
        return { state: 'todo' };
      }
      const detail = led.detail || {};
      if (led.status === 'done') {
        // a tenant that has been activated has had migrations since: its counts are its own, not the template's
        if (!ctx.lived && !sameCounts(counts, detail)) return { state: 'problem', text: `schema ${db} no longer holds what the schema step built (${counts.tables} tables / ${counts.triggers} triggers / ${counts.views} views)` };
        return { state: 'done' };
      }
      if (detail.hash && detail.hash !== ctx.template.hash) {
        return { state: 'problem', text: `ref/database.sql changed after ${detail.applied || 0} of ${detail.of || '?'} statements had run — the half-built schema ${db} cannot be resumed: drop it by hand, delete its ledger rows (database, schema), run again` };
      }
      ctx.schemaApplied = Number(detail.applied) || 0;
      return { state: 'todo' };
    },
    async run(ctx) {
      const { statements, counts, hash } = ctx.template;
      const from = ctx.schemaApplied || 0;
      let first = true;                    // the first statement of the template this run really sends
      const [before] = await ctx.send('SELECT @@SESSION.sql_mode AS mode, @@SESSION.time_zone AS zone, @@SESSION.collation_connection AS coll');
      await ctx.send(`USE ${q(ctx.request.dbName)}`);
      try {
        for (let i = 0; i < statements.length; i += 1) {
          const s = statements[i];
          if (s.kind === 'set') { await ctx.send(s.sql); continue; }      // session state: every run needs it again
          if (i < from) continue;
          try {
            await ctx.send(s.sql);
          } catch (err) {
            // only the ONE statement at the resume point may have run already (DDL is atomic; the ledger is written
            // after it) — also when that is statement 0: the run died right after its first CREATE
            if (!(first && ALREADY_THERE.includes(err && err.code))) throw err;
          }
          first = false;
          await mark(ctx, 'schema', 'running', { applied: i + 1, of: statements.length, hash });
        }
      } finally {
        await ctx.send('SET SESSION sql_mode = ?, time_zone = ?, foreign_key_checks = 1', [before.mode, before.zone]).catch(() => {});
        await ctx.send(`SET NAMES utf8mb4 COLLATE ${String(before.coll).replace(/[^A-Za-z0-9_]/g, '')}`).catch(() => {});
      }
      return { applied: statements.length, of: statements.length, hash, ...counts };
    },
  },
  {
    name: 'seed',
    what: () => `seed ${SEED_USERS.length} users (Automations 0, the operator ${OPERATOR_USER} — disabled, no password — each with its credentials row), the settings a tenant starts with, its own hosts rows and — in the first seed of the database only — the starter rows (two settings, one intake pipeline, one appointment type)`,
    async check(ctx) {
      const s = await seedState(ctx);
      if (s.problems.length) return { state: 'problem', text: s.problems.join('; ') };
      for (const n of s.notes) if (ctx.note) ctx.note(n);
      ctx.seedMissing = s.missing;
      return { state: s.ready && !s.missing.settings.length && !s.missing.users.length && !s.missing.secrets.length && !s.missing.hosts.length ? 'done' : 'todo' };
    },
    async run(ctx) {
      const db = ctx.request.dbName;
      const { settings, users, secrets, hosts } = ctx.seedMissing;
      const starter = require('./tenantStarter');
      let started = null;
      const [before] = await ctx.send('SELECT @@SESSION.sql_mode AS mode');
      // users.user is AUTO_INCREMENT: without this mode a row written as 0 is stored under the next number
      await ctx.send("SET SESSION sql_mode = 'NO_AUTO_VALUE_ON_ZERO'");
      // lib/userSecrets.js names its tables without a schema: this connection's default is the tenant's from here on
      await ctx.send(`USE ${q(db)}`);
      try {
        await withTransaction(ctx, async (conn) => {
          for (const u of users) {
            const cols = Object.keys(u);
            await ctx.send(`INSERT INTO ${q(db)}.\`users\` (${cols.map(q).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, cols.map((c) => u[c]));
          }
          // the credentials row of each seeded user, made by the app's own writer: no hash, no link. Only for a
          // user that has none — the writer would put NULL over a password someone has since been given.
          for (const id of secrets) await createCredentials(conn, id, null);
          if (settings.some((s) => s.key === TIMEZONE_KEY) && !await engineKnowsZone(ctx, ctx.request.timezone)) throw coded('ZONE_UNKNOWN_TO_SERVER', ZONE_UNKNOWN(ctx.request.timezone));
          for (const s of settings) {
            await ctx.send(`INSERT INTO ${q(db)}.\`app_settings\` (\`key\`, \`value\`, is_secret, is_editable) VALUES (?, ?, ?, 0)`, [s.key, s.generate ? s.generate() : s.value, s.secret ? 1 : 0]);
          }
          const held = await heldElsewhere(ctx, hosts.map((h) => h.hostname), ctx.tenantId);
          if (held) throw coded('HOST_HELD_ELSEWHERE', held);
          // the first public host of a tenant that has no primary yet is the one its links are minted on
          let [{ n: primaries }] = await ctx.send(`SELECT COUNT(*) AS n FROM ${q(db)}.\`hosts\` WHERE role = 'public' AND is_primary = 1 AND brand_id IS NULL`);
          for (const h of hosts) {
            const primary = h.role === 'public' && Number(primaries) === 0 ? 1 : 0;
            if (primary) primaries = 1;
            await ctx.send(`INSERT INTO ${q(db)}.\`hosts\` (hostname, role, is_primary, redirect_to_primary, brand_id, status) VALUES (?, ?, ?, 0, NULL, 'active')`, [h.hostname, h.role, primary]);
          }
          // THE STARTER (./tenantStarter.js): written ONCE, by the run that inserts EVERY seed user — the first
          // seed of this database — and in its transaction. A later run of this step (a host added, a setting or
          // ONE seed user put back) never comes here: by then a table the tenant emptied is the tenant's answer.
          // verify asks for none of it.
          if (users.length === SEED_USERS.length) {
            const plan = await starter.pending(ctx.send, db);
            if (plan.problems.length) throw coded('STARTER_NOT_READY', plan.problems.join('; '));
            started = { rows: await starter.write(ctx.send, db, plan) };
          }
        });
      } finally {
        await ctx.send('SET SESSION sql_mode = ?', [before.mode]).catch(() => {});
      }
      return { settings: settings.map((s) => s.key), users: users.map((u) => u.user), credentials_rows: secrets.length, own_hosts: hosts.length, ...(started ? { starter_rows: started.rows } : {}) };
    },
  },
  {
    name: 'verify',
    what: () => 'verify the schema, the seeded rows and the ledger',
    async check(ctx) {
      // done only while it still holds: a tenant that lost something since is verified AGAIN
      // (after the steps before this one have put back what they can), and that run says what is wrong
      const led = (await ledgerRows(ctx)).get('verify');
      if (!led || led.status !== 'done') return { state: 'todo' };
      return (await verifyFaults(ctx, { counts: !ctx.lived })).length ? { state: 'todo' } : { state: 'done' };
    },
    async run(ctx) {
      const faults = await verifyFaults(ctx, { counts: !ctx.lived });
      if (faults.length) throw failure('VERIFY_FAILED', faults.join('; '));
      return await objectCounts(ctx, ctx.request.dbName);
    },
  },
]);

function context(conn, { masterDb = DEFAULT_MASTER, log = console.log } = {}) {
  if (!/^[a-z0-9_]{1,64}$/.test(String(masterDb))) throw failure('BAD_MASTER', `the registry schema name "${masterDb}" is not lower-case [a-z0-9_] (1-64)`);
  return { conn, send: sender(conn), masterDb, m: q(masterDb), log, tenantId: null };
}

/**
 * CHECK (default: SELECTs only) or apply. → { ok, tenantId, steps: [{ name,
 * state }], ran: [names], pending: number of steps left, warnings: [text] }. Logs one line per
 * step; the caller prints the GO / NO-GO line from the result (`problem` is
 * the reason of a NO-GO).
 */
async function provision(conn, input, { apply = false, masterDb = DEFAULT_MASTER, platformZone = null, allowSecondRow = false, dumpPath = DUMP_PATH, log = console.log, wired = null } = {}) {
  const ctx = context(conn, { masterDb, log });
  const v = validateRequest(input, { platformZone });
  ctx.request = v.request;
  ctx.requestProblems = v.problems;
  ctx.allowSecondRow = !!allowSecondRow;
  const out = { ok: false, tenantId: null, steps: [], ran: [], pending: 0, problem: null, warnings: [] };
  if (v.problems.length) {
    for (const p of v.problems) log(`  ✗ ${p}`);
    out.problem = `${v.problems.length} problem(s) in the request`;
    return out;
  }
  // the command line's shell: is it wired to the tenant it says it is (wiredTenantProblem) — the first thing READ
  if (wired) {
    const wrong = await wiredTenantProblem(conn, { masterDb, database: wired.database });
    if (wrong) { out.problem = wrong; out.wired = true; return out; }
  }
  const notReady = await registryFault(ctx);
  if (notReady) { log(`  ✗ ${notReady}`); out.problem = 'the registry is not ready'; return out; }
  ctx.template = buildTemplate(fs.readFileSync(dumpPath, 'utf8'));
  // the row may exist already (a run being resumed): the ledger is read by its id
  const existing = await tenantBySlug(ctx, ctx.request.slug);
  if (existing) ctx.tenantId = existing.id;
  ctx.lived = !!existing && existing.status !== 'provisioning';      // active or suspended: it has been in use
  ctx.apply = !!apply;
  ctx.warn = (text) => { if (!out.warnings.includes(text)) { out.warnings.push(text); log(`  ! WARNING: ${text}`); } };
  // said once and counted nowhere: a note is no warning and refuses nothing
  const noted = new Set();
  ctx.note = (text) => { if (!noted.has(text)) { noted.add(text); log(`  note: ${text}`); } };
  // EVERY step's check before anything is written: one that says `problem` stops the run here
  for (const step of STEPS) {
    const c = await step.check(ctx);
    out.tenantId = ctx.tenantId;
    if (c.state === 'problem') {
      log(`  ✗ ${step.name}: ${c.text}`);
      out.steps.push({ name: step.name, state: 'problem' });
      out.problem = `step ${step.name}`;
      return out;
    }
    if (apply) continue;
    if (c.state === 'done') log(`  = ${step.name}: done`);
    else { log(`  would: ${step.what(ctx)}`); out.pending += 1; }
    out.steps.push({ name: step.name, state: c.state });
  }
  if (!apply) { out.ok = true; return out; }
  const held = await withLock(ctx, () => applySteps(ctx, out, log));
  if (held.locked) { log(`  ✗ ${LOCKED}`); out.problem = 'the provisioning lock is held'; }
  return out;
}

/** The apply half of provision(): each step checked again, run when it is not done, checked again. Fills `out`. */
async function applySteps(ctx, out, log) {
  const apply = true;
  const unrecorded = [];                 // steps finished before the tenants row existed (the ledger's foreign key)
  let lockSet = false;
  for (const step of STEPS) {
    let c = await step.check(ctx);
    out.tenantId = ctx.tenantId;
    if (c.state === 'problem') {
      log(`  ✗ ${step.name}: ${c.text}`);
      out.steps.push({ name: step.name, state: 'problem' });
      out.problem = `step ${step.name}`;
      return out;
    }
    if (c.state === 'done') {
      // a run that stopped between a step's result and its ledger row: the result is there, the record is written now
      if (apply && ctx.tenantId != null && await tenantBySlug(ctx, ctx.request.slug)) {
        const led = (await ledgerRows(ctx)).get(step.name);
        if (!led || led.status !== 'done') await mark(ctx, step.name, 'done', { code: null });
      }
      log(`  = ${step.name}: done`);
      out.steps.push({ name: step.name, state: 'done' });
      continue;
    }
    if (!lockSet) { await ctx.send(`SET SESSION lock_wait_timeout = ${LOCK_WAIT_S}`); lockSet = true; }
    const rowThere = !!(await tenantBySlug(ctx, ctx.request.slug));
    try {
      if (rowThere) await mark(ctx, step.name, 'running');
      const detail = await step.run(ctx);
      if (rowThere || await tenantBySlug(ctx, ctx.request.slug)) {
        for (const u of unrecorded.splice(0)) await mark(ctx, u.name, 'done', u.detail);
        await mark(ctx, step.name, 'done', { ...(detail || {}), code: null });
      } else unrecorded.push({ name: step.name, detail: detail || {} });
    } catch (err) {
      const code = err && err.code ? String(err.code).slice(0, 64) : 'ERROR';
      if (rowThere) await mark(ctx, step.name, 'failed', { code }).catch(() => {});
      // these three build their own text (names and counts): an engine's text is never printed
      log(`  ✗ ${step.name}: failed (${code})${['VERIFY_FAILED', 'HOST_HELD_ELSEWHERE', 'ZONE_UNKNOWN_TO_SERVER'].includes(code) ? ` — ${err.message}` : ''}`);
      out.steps.push({ name: step.name, state: 'failed' });
      out.problem = `step ${step.name} failed (${code})`;
      out.failed = true;
      return out;
    }
    c = await step.check(ctx);            // the end state, read again
    if (c.state !== 'done') {
      log(`  ✗ ${step.name}: ran, and its result is not there${c.text ? ` (${c.text})` : ''}`);
      out.steps.push({ name: step.name, state: 'problem' });
      out.problem = `step ${step.name} did not hold`;
      out.failed = true;
      return out;
    }
    log(`  ✓ ${step.name}: ${step.what(ctx)}`);
    out.steps.push({ name: step.name, state: 'done' });
    out.ran.push(step.name);
  }
  out.tenantId = ctx.tenantId;
  out.ok = true;
  return out;
}

/** The account names of a tenant: `<prefix><id>_<role>`. */
function accountNames(tenantId, prefix = 'yc_t') {
  const names = {};
  for (const role of CREDENTIAL_ROLES) {
    names[role] = `${prefix}${tenantId}_${role}`;
    if (!ACCOUNT_RE.test(names[role])) throw failure('BAD_ACCOUNT', 'the account prefix must give names of 1-32 characters of [A-Za-z0-9_]');
  }
  return names;
}

/**
 * `conn`, read as lib/roGrants.js reads a connection that has `dbName` selected: its one question about where it is
 * (whoIs) is answered with `dbName`, every other statement goes to the server as it is. The operator's connection
 * has no database selected and a CHECK sends SELECTs only, so it is not given one with USE. If roGrants asks in
 * other words, the answer comes from the server (no database) and roGrants refuses: nothing is printed.
 */
function asDatabase(conn, dbName) {
  return {
    query: async (sql, values) => {
      if (sql === 'SELECT DATABASE() AS db, CURRENT_USER() AS user') {
        const [[me]] = await conn.query({ sql: 'SELECT CURRENT_USER() AS user', timeout: STATEMENT_MS });
        return [[{ db: dbName, user: me.user }]];
      }
      return conn.query({ sql, values, timeout: STATEMENT_MS });
    },
  };
}

/**
 * The CREATE USER / GRANT statements of a tenant's three accounts — TEXT, for
 * a person to run as root; nothing here runs them. Each account is granted on
 * the tenant's own schema only. The ro account is granted each table by name,
 * the tables lib/roGrants.js withholds left out; the app account may pass its rights on this schema on. The report account's per-column grants are
 * those of scripts/reportGrantUserProvision.js (the report manifest), built
 * from the tenant's schema — so they exist only once the schema does.
 * → { names: { app, ro, report }, statements: [text], notes: [text] }
 */
async function accountStatements(conn, { tenantId, dbName, userHost = '%', prefix = 'yc_t' }) {
  if (!ACCOUNT_HOST_RE.test(userHost)) throw failure('BAD_ACCOUNT', 'the account host is not an account host');
  const names = accountNames(tenantId, prefix);
  const account = (role) => `'${names[role]}'@'${userHost}'`;
  const statements = [];
  // first, and before anything is built: how this server reads a schema name in a GRANT. Unread → it throws
  // (PARTIAL_REVOKES_UNREAD) and nothing is printed.
  const naming = await grantNaming({ query: (sql) => conn.query({ sql, timeout: STATEMENT_MS }) });
  const notes = [naming.text];
  for (const role of CREDENTIAL_ROLES) statements.push(`CREATE USER ${account(role)} IDENTIFIED BY '<a new password for the ${role} account>';`);
  // app: WITH GRANT OPTION — the service, signed in as this account, grants the read-only account a table a later
  // migration adds (lib/roGrants.js reconcile). MySQL cannot limit the option to SELECT: the account can pass on any
  // right it holds on THIS database, and holds none on another.
  statements.push(`GRANT ALL PRIVILEGES ON ${grantDb(dbName, naming.literal)}.* TO ${account('app')} WITH GRANT OPTION;`);
  // ro: SELECT on each table and view lib/roGrants.js classifies as readable, whole, from the schema AS IT IS (the
  // classification reads column names and view definitions, which only a built schema has). Nothing on the database.
  const roGrants = require('../../lib/roGrants');                         // lazy: its own requires load the guard's lists
  const full = await roGrants.seenBy(asDatabase(conn, dbName));
  if (full.db !== dbName) throw failure('RO_GRANTS_OTHER_DATABASE', `lib/roGrants.js looked at ${full.db}, not ${dbName}`);
  const cls = roGrants.classify(full);
  for (const sql of roGrants.grantStatements(cls.tables, dbName, account('ro'))) statements.push(`${sql};`);
  if (!full.tables.length) notes.push(`the ro account has NO grant yet: ${dbName} has no tables — print again once the schema step is done`);
  else {
    notes.push(`the ro account is granted ${cls.tables.length} table(s) and view(s) one by one; not granted (lib/roGrants.js): ${cls.withheld.map((w) => (w.why === 'listed' ? w.name : `${w.name} (${w.why})`)).join(', ') || 'none'}. A table added to ${dbName} later is granted by the service itself, as the app account`);
    const missing = roGrants.WITHHELD.filter((t) => !full.tables.some((n) => n.toLowerCase() === t));
    if (missing.length) notes.push(`${dbName} has no table ${missing.join(', ')} — the schema step is not done: print again once it is`);
  }
  const report = require('../../scripts/reportGrantUserProvision');       // lazy: a script module, loaded for its two pure builders
  const { plan, errors } = await report.buildPlan({ query: (sql, params) => conn.query({ sql, values: params, timeout: STATEMENT_MS }) }, dbName);
  if (errors.length) notes.push(`the report account's grants are NOT complete: ${errors.length} table(s) of the report manifest are missing from ${dbName} — print again once the schema step is done`);
  statements.push(...report.grantStatements(plan, dbName, account('report')));
  return { names, statements, notes };
}

async function credentialRoles(ctx, tenantId) {
  const rows = await ctx.send(`SELECT role FROM ${ctx.m}.\`tenant_credentials\` WHERE tenant_id = ? ORDER BY role`, [tenantId]);
  return rows.map((r) => r.role);
}

/**
 * Encrypt and store the three accounts' passwords. CHECK by default: the
 * input is judged, each account is PROVEN to log in to the tenant's database
 * (`login`, scripts/tenants.js connectLogin — a password that does not open the account is
 * never stored), and what an apply would store or replace is said; nothing is
 * written. credentials: { app: { username, password }, ro: {…}, report: {…} }
 * — all three, each time. `cipher` is lib/masterCredentials.js (encrypt /
 * decrypt bound to the row: tenant id, role, username). An apply upserts the
 * three rows, reads them back and decrypts them INSIDE the transaction (a
 * row that does not decrypt to what was given rolls all three back), and
 * records ledger step `credentials`. → { ok, problem, tenantId, pending }
 */
async function storeCredentials(conn, { slug, credentials, cipher, login, apply = false, masterDb = DEFAULT_MASTER, log = console.log } = {}) {
  const ctx = context(conn, { masterDb, log });
  const t = await tenantBySlug(ctx, String(slug || ''));
  if (!t) return { ok: false, problem: `no tenant with the slug "${String(slug || '').slice(0, 63)}"`, tenantId: null };
  if (t.id === rules.IMPLICIT_ID) return { ok: false, problem: `tenant ${rules.IMPLICIT_ID} keeps its credentials in the service's environment — it has no row`, tenantId: t.id };
  if (!cipher || typeof cipher.encrypt !== 'function' || typeof cipher.decrypt !== 'function') return { ok: false, problem: 'no credential cipher (lib/masterCredentials.js)', tenantId: t.id };
  if (typeof login !== 'function') return { ok: false, problem: 'no way to prove that the accounts log in', tenantId: t.id };
  const given = credentials && typeof credentials === 'object' ? credentials : {};
  for (const role of CREDENTIAL_ROLES) {
    const c = given[role];
    if (!c || typeof c.username !== 'string' || !ACCOUNT_RE.test(c.username)) return { ok: false, problem: `the ${role} account's name is missing or not 1-32 characters of [A-Za-z0-9_]`, tenantId: t.id };
    if (typeof c.password !== 'string' || c.password === '') return { ok: false, problem: `the ${role} account's password is missing`, tenantId: t.id };
  }
  ctx.tenantId = t.id;
  // the proof: each account, with the password given, opens the tenant's database
  for (const role of CREDENTIAL_ROLES) {
    try {
      await login({ user: given[role].username, password: given[role].password, database: t.db_name });
    } catch (err) {
      if (err && err.code === 'GRANT_IS_A_PATTERN') return { ok: false, problem: `the ${role} account ${given[role].username} holds a database-level grant whose schema name this server reads as a PATTERN (${String(err.scope || '').slice(0, 80)}): it reaches every schema whose name fits, not ${t.db_name} alone — as root, revoke it and grant again from the text provision prints on this server; nothing was written`, tenantId: t.id };
      return { ok: false, problem: `the ${role} account ${given[role].username} does not log in to ${t.db_name} with the password given (${err && err.code ? String(err.code).slice(0, 64) : 'ERROR'}) — nothing was written`, tenantId: t.id };
    }
    log(`  ✓ ${role}: account ${given[role].username} logs in to ${t.db_name}`);
  }
  const have = await credentialRoles(ctx, t.id);
  for (const role of CREDENTIAL_ROLES) log(`  ${apply ? 'will' : 'would'}: ${have.includes(role) ? 'REPLACE the stored' : 'store the'} ${role} credential (account ${given[role].username})`);
  log(`  tenant ${t.id} (${t.slug}) is ${t.status}${t.status === 'provisioning' ? '' : ' — the service takes the stored rows at its next registry load and then retires this tenant\'s open pools (also when the same password is stored again: each store writes a new ciphertext); a retired pool finishes its work and the next ask opens a new one'}`);
  if (!apply) return { ok: true, problem: null, tenantId: t.id, pending: 1 };
  const rows = [];
  try {
    for (const role of CREDENTIAL_ROLES) rows.push([role, given[role].username, cipher.encrypt(given[role].password, { tenantId: t.id, role, username: given[role].username })]);
  } catch (err) {
    return { ok: false, problem: `the cipher refused (${err && err.code ? err.code : 'ERROR'})`, tenantId: t.id };
  }
  const held = await withLock(ctx, async () => {
    await ctx.send(`SET SESSION lock_wait_timeout = ${LOCK_WAIT_S}`);
    await mark(ctx, 'credentials', 'running');
    await ctx.send('START TRANSACTION');
    let good = false;
    try {
      for (const [role, username, enc] of rows) {
        await ctx.send(`INSERT INTO ${ctx.m}.\`tenant_credentials\` (tenant_id, role, username, password_enc) VALUES (?, ?, ?, ?)
          ON DUPLICATE KEY UPDATE username = VALUES(username), password_enc = VALUES(password_enc)`, [t.id, role, username, enc]);
      }
      // read back before the commit: each row decrypts, for its own row, to what was given
      const back = await ctx.send(`SELECT role, username, password_enc FROM ${ctx.m}.\`tenant_credentials\` WHERE tenant_id = ?`, [t.id]);
      good = back.length === CREDENTIAL_ROLES.length;
      for (const r of back) {
        try { if (cipher.decrypt(r.password_enc, { tenantId: t.id, role: r.role, username: r.username }) !== (given[r.role] || {}).password) good = false; } catch (_) { good = false; }
      }
      await ctx.send(good ? 'COMMIT' : 'ROLLBACK');
    } catch (err) {
      await ctx.send('ROLLBACK').catch(() => {});
      await mark(ctx, 'credentials', 'failed', { code: err && err.code ? String(err.code).slice(0, 64) : 'ERROR' }).catch(() => {});
      return { ok: false, problem: `the rows were not written (${err && err.code ? err.code : 'ERROR'})`, tenantId: t.id };
    }
    if (!good) {
      await mark(ctx, 'credentials', 'failed', { code: 'READ_BACK' }).catch(() => {});
      return { ok: false, problem: 'the rows did not decrypt to what was given — rolled back, nothing was written', tenantId: t.id };
    }
    await mark(ctx, 'credentials', 'done', { roles: [...CREDENTIAL_ROLES] });
    for (const role of CREDENTIAL_ROLES) log(`  ✓ ${role}: stored for account ${given[role].username}`);
    return { ok: true, problem: null, tenantId: t.id, pending: 0 };
  });
  return held.locked ? { ok: false, problem: LOCKED, tenantId: t.id } : held.value;
}

/** What stands between a tenant and `active`: [] when nothing does. Read-only. */
async function activationFaults(ctx, t) {
  const faults = [];
  const led = await ledgerRows(ctx);
  if (led.has('abandoned')) faults.push('the tenant was abandoned (its ledger says so)');
  for (const name of [...STEP_NAMES, 'credentials']) if (!led.has(name) || led.get(name).status !== 'done') faults.push(`ledger: step ${name} is not done`);
  const roles = await credentialRoles(ctx, t.id);
  for (const role of CREDENTIAL_ROLES) if (!roles.includes(role)) faults.push(`no stored credential for the ${role} account`);
  const hosts = await ctx.send(`SELECT hostname, role, status FROM ${ctx.m}.\`tenant_hosts\` WHERE tenant_id = ?`, [t.id]);
  if (!hosts.some((h) => h.role === 'app' && h.status !== 'off')) faults.push('no app host row');
  // tenant 1 may have been given one of these names since they were reserved
  const held = await heldElsewhere(ctx, hosts.filter((h) => h.status !== 'off').map((h) => h.hostname), t.id);
  if (held) faults.push(held);
  return { faults, hosts };
}

/**
 * provisioning → active (its 'pending' hosts → active), or suspended → active.
 * CHECK by default. Refuses unless the ledger is complete (every step and
 * `credentials`) and all three credentials are stored. → { ok, changed, problem, tenantId }
 */
async function activate(conn, { slug, apply = false, masterDb = DEFAULT_MASTER, log = console.log } = {}) {
  const ctx = context(conn, { masterDb, log });
  const t = await tenantBySlug(ctx, String(slug || ''));
  if (!t) return { ok: false, changed: false, problem: `no tenant with the slug "${String(slug || '').slice(0, 63)}"`, tenantId: null };
  if (t.id === rules.IMPLICIT_ID) return { ok: false, changed: false, problem: `tenant ${rules.IMPLICIT_ID} is not managed here`, tenantId: t.id };
  ctx.tenantId = t.id;
  const { faults, hosts } = await activationFaults(ctx, t);
  // the tenant's database as it is NOW (the request's own values are not known here: presence only)
  ctx.request = { dbName: t.db_name, appUrl: undefined, timezone: undefined, alertRecipients: '' };
  // the object counts are compared with what the schema step built for the FIRST activation only:
  // a tenant that has lived has had migrations, and must still come back from suspended
  if (!faults.length) faults.push(...await verifyFaults(ctx, { counts: t.status === 'provisioning' }));
  if (faults.length) {
    for (const f of faults) log(`  ✗ ${f}`);
    return { ok: false, changed: false, problem: `${faults.length} thing(s) missing`, tenantId: t.id };
  }
  for (const n of ctx.seedNotes || []) log(`  note: ${n}`);
  const pending = hosts.filter((h) => h.status === 'pending');
  if (t.status === 'active' && !pending.length) { log('  = active already'); return { ok: true, changed: false, problem: null, tenantId: t.id, pending: 0 }; }
  log(`  ${apply ? 'will' : 'would'}: set tenant ${t.id} (${t.slug}) ${t.status} → active${pending.length ? ` and ${pending.length} host row(s) pending → active` : ''}`);
  if (!apply) return { ok: true, changed: false, problem: null, tenantId: t.id, pending: 1 };
  const held = await withLock(ctx, async () => {
    await ctx.send(`SET SESSION lock_wait_timeout = ${LOCK_WAIT_S}`);
    await mark(ctx, 'activate', 'running');
    await ctx.send('START TRANSACTION');
    try {
      const held = await heldElsewhere(ctx, hosts.filter((h) => h.status !== 'off').map((h) => h.hostname), t.id);
      if (held) throw coded('HOST_HELD_ELSEWHERE', held);
      await ctx.send(`UPDATE ${ctx.m}.\`tenants\` SET status = 'active' WHERE id = ? AND status = ?`, [t.id, t.status]);
      await ctx.send(`UPDATE ${ctx.m}.\`tenant_hosts\` SET status = 'active' WHERE tenant_id = ? AND status = 'pending'`, [t.id]);
      await ctx.send('COMMIT');
    } catch (err) {
      await ctx.send('ROLLBACK').catch(() => {});
      await mark(ctx, 'activate', 'failed', { code: err && err.code ? String(err.code).slice(0, 64) : 'ERROR' }).catch(() => {});
      return { ok: false, changed: false, problem: `not written (${err && err.code ? err.code : 'ERROR'})`, tenantId: t.id };
    }
    const now = await tenantBySlug(ctx, t.slug);
    const left = await ctx.send(`SELECT COUNT(*) AS n FROM ${ctx.m}.\`tenant_hosts\` WHERE tenant_id = ? AND status = 'pending'`, [t.id]);
    if (!now || now.status !== 'active' || Number(left[0].n) !== 0) {
      await mark(ctx, 'activate', 'failed', { code: 'READ_BACK' }).catch(() => {});
      return { ok: false, changed: true, problem: 'the end state is not active', tenantId: t.id };
    }
    await mark(ctx, 'activate', 'done', { hosts: pending.length });
    log(`  ✓ tenant ${t.id} (${t.slug}) is active`);
    return { ok: true, changed: true, problem: null, tenantId: t.id, pending: 0 };
  });
  return held.locked ? { ok: false, changed: false, problem: LOCKED, tenantId: t.id } : held.value;
}

/** active → suspended (live, its scheduled jobs do not run). CHECK by default. Never tenant 1: a load that finds it not active is refused whole. */
async function suspend(conn, { slug, apply = false, masterDb = DEFAULT_MASTER, log = console.log } = {}) {
  const ctx = context(conn, { masterDb, log });
  const t = await tenantBySlug(ctx, String(slug || ''));
  if (!t) return { ok: false, changed: false, problem: `no tenant with the slug "${String(slug || '').slice(0, 63)}"`, tenantId: null };
  if (t.id === rules.IMPLICIT_ID) return { ok: false, changed: false, problem: `tenant ${rules.IMPLICIT_ID} cannot be suspended: every registry load would be refused (implicit_not_active)`, tenantId: t.id };
  if (t.status === 'suspended') { log('  = suspended already'); return { ok: true, changed: false, problem: null, tenantId: t.id, pending: 0 }; }
  if (t.status !== 'active') return { ok: false, changed: false, problem: `tenant ${t.id} is ${t.status}, not active`, tenantId: t.id };
  log(`  ${apply ? 'will' : 'would'}: set tenant ${t.id} (${t.slug}) active → suspended`);
  if (!apply) return { ok: true, changed: false, problem: null, tenantId: t.id, pending: 1 };
  const held = await withLock(ctx, async () => {
    await ctx.send(`SET SESSION lock_wait_timeout = ${LOCK_WAIT_S}`);
    await ctx.send(`UPDATE ${ctx.m}.\`tenants\` SET status = 'suspended' WHERE id = ? AND status = 'active'`, [t.id]);
    const now = await tenantBySlug(ctx, t.slug);
    if (!now || now.status !== 'suspended') return { ok: false, changed: false, problem: 'the end state is not suspended', tenantId: t.id };
    log(`  ✓ tenant ${t.id} (${t.slug}) is suspended`);
    return { ok: true, changed: true, problem: null, tenantId: t.id, pending: 0 };
  });
  return held.locked ? { ok: false, changed: false, problem: LOCKED, tenantId: t.id } : held.value;
}

/** What is wrong with a password for the operator, or null. It is never cut, trimmed or changed. */
function operatorPasswordFault(password) {
  if (typeof password !== 'string' || password === '') return 'no password arrived';
  // a line break inside it is two lines, not one; a control character is not typed at a sign-in page
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(password)) return 'the password holds a line break or a control character — one line, no more';
  // typed at a sign-in page these are lost or never seen: a pasted space at an end, a character that shows nothing
  if (/^\s|\s$/.test(password)) return 'the password begins or ends with white space';
  if (/[\u200b-\u200d\u2060\ufeff]/.test(password)) return 'the password holds a character that shows nothing (zero-width, or a byte-order mark)';
  if ([...password].length < OPERATOR_PASSWORD_MIN) return `the password is shorter than ${OPERATOR_PASSWORD_MIN} characters`;
  if (Buffer.byteLength(password, 'utf8') > OPERATOR_PASSWORD_MAX_BYTES) return `the password is longer than ${OPERATOR_PASSWORD_MAX_BYTES} bytes — bcrypt reads no further, and it is never cut`;
  return null;
}

/**
 * The seeded operator of a tenant's database as it is NOW, by SELECTs that
 * name the schema. → { problems: [text], enabled, hasHash, version }
 */
async function operatorState(ctx, db) {
  const problems = [];
  const out = { problems, enabled: false, hasHash: false, version: 0 };
  const [person] = await ctx.send(`SELECT username, roles, user_auth, password_version, email, recovery_email FROM ${q(db)}.\`users\` WHERE \`user\` = ?`, [OPERATOR_USER]);
  if (!person) { problems.push(`users row ${OPERATOR_USER} is missing from ${db}`); return out; }
  if (person.username !== OPERATOR_USERNAME) problems.push(`users row ${OPERATOR_USER} is not the seeded ${OPERATOR_USERNAME} user`);
  if (String(person.roles || '') !== 'su') problems.push(`users row ${OPERATOR_USER} does not hold the role su and no other`);
  // a forgotten-password link is mailed to recovery_email, else email (lib/resetAddress.js): the seeded operator has
  // neither, and one that has been given an address could be taken over through it
  for (const column of ['email', 'recovery_email']) {
    if (String(person[column] == null ? '' : person[column]).trim() !== '') problems.push(`users row ${OPERATOR_USER} has an address in its ${column} column — a reset link for the operator would be mailed there; the seeded operator has none`);
  }
  const auth = String(person.user_auth || '');
  out.enabled = auth.startsWith(ENABLED);       // what the sign-in route asks (routes/auth.login.js)
  if (!out.enabled && auth !== DISABLED) problems.push(`users row ${OPERATOR_USER} is neither ${DISABLED} nor ${ENABLED}`);
  out.version = Number(person.password_version) || 0;
  // a flag, never the value
  const [row] = await ctx.send(`SELECT (password_hash IS NOT NULL) AS has_hash FROM ${q(db)}.\`user_secrets\` WHERE \`user\` = ?`, [OPERATOR_USER]);
  if (!row) problems.push(`users row ${OPERATOR_USER} has no credentials row — the seed step writes it: run the tenant's provision command again with --apply`);
  else out.hasHash = !!Number(row.has_hash);
  // A new password ends the AI-app connections made under the old one (services/mcpOauthTokens.js replacePassword).
  // That code is the app's, on the app's pool; here a live connection is a reason to stop, never one to leave standing.
  const [live] = await ctx.send(`SELECT COUNT(*) AS n FROM ${q(db)}.\`mcp_grants\` WHERE user_id = ? AND revoked_at IS NULL`, [OPERATOR_USER]);
  if (Number(live.n) > 0) problems.push(`the operator holds ${Number(live.n)} live AI-app connection(s) made under its present password — end them in the app (or change the password there, which ends them) first`);
  // The same for a connection that acts as an AI user and that the operator APPROVED (mcp_grants.approved_by): a
  // password changed in the app ends those too (replacePassword), and this verb ends nothing. Judged as the app
  // judges it — a grant that is not revoked, its row read WHOLE and its approver asked of approverOf — so no
  // statement here names the column. A schema that has no such column yet is not "nobody approved anything":
  // it is not known, and the verb stops and says what is owed.
  const [column] = await ctx.send('SELECT COUNT(*) AS n FROM information_schema.columns WHERE table_schema = ? AND table_name = ? AND column_name = ?', [db, 'mcp_grants', APPROVER_COLUMN]);
  if (!column || Number(column.n) !== 1) {
    problems.push(`it cannot be told whether the operator approved a connection that acts as an AI user: mcp_grants in ${db} has no ${APPROVER_COLUMN} column — run ${APPROVER_MIGRATION} on this tenant first`);
    return out;
  }
  const { approverOf } = require('../mcpOauthTokens');                    // lazy: the app's own rule, needed by this verb alone
  const open = await ctx.send(`SELECT * FROM ${q(db)}.\`mcp_grants\` WHERE revoked_at IS NULL`);
  // The probe and this read are two statements: a row that came back WITHOUT the property was read from a table
  // that lost the column in between, and approverOf would read it as approved by nobody.
  if (open.some((g) => !g || !Object.prototype.hasOwnProperty.call(g, APPROVER_COLUMN))) {
    problems.push(`it cannot be told whether the operator approved a connection that acts as an AI user: a mcp_grants row read from ${db} carries no ${APPROVER_COLUMN} — the column was there a moment before; run this again`);
    return out;
  }
  const approved = open.filter((g) => approverOf(g) === OPERATOR_USER).length;
  if (approved > 0) problems.push(`the operator approved ${approved} live connection(s) that act as an AI user — end them in the app first: the operator signed in ends them (or changes the password there, which ends them); without the operator's sign-in, a superuser of the tenant who disables the operator on the Users page ends them too`);
  return out;
}

/**
 * Let the platform operator sign in to a tenant: the seeded operator user
 * (users row OPERATOR_USER) gets the password given — bcrypt, the cost of
 * every staff password — and, when it is disabled, is enabled. CHECK by
 * default (SELECTs only). Never tenant 1; only a tenant that is active or
 * suspended (before that no host answers for it). Refuses a users row
 * OPERATOR_USER that is not the seeded operator with the role su alone, one
 * that has been given an email or recovery address, one without its
 * credentials row, an operator that holds a live AI-app connection or that
 * approved a live one acting as an AI user, and a schema whose mcp_grants
 * cannot say who approved a connection (no approved_by column).
 * An apply holds the registry's lock and writes in ONE transaction, the hash
 * through lib/userSecrets.js setPasswordHash (the hash, no reset link,
 * password_version + 1 — and only if password_version is still what the
 * check read), then reads back as the sign-in route reads
 * (personWithHash) and compares the password given with the stored hash.
 * The password is never logged and never in the ledger.
 * → { ok, changed, problem, tenantId, pending } — and `unknown: true` when
 * the COMMIT itself failed: the rows may or may not be there.
 */
async function operatorLogin(conn, { slug, password, apply = false, masterDb = DEFAULT_MASTER, log = console.log } = {}) {
  const ctx = context(conn, { masterDb, log });
  const t = await tenantBySlug(ctx, String(slug || ''));
  if (!t) return { ok: false, changed: false, problem: `no tenant with the slug "${String(slug || '').slice(0, 63)}"`, tenantId: null };
  if (t.id === rules.IMPLICIT_ID) return { ok: false, changed: false, problem: `tenant ${rules.IMPLICIT_ID} has no seeded operator: its people sign in, and change a password, in the app`, tenantId: t.id };
  if (t.status !== 'active' && t.status !== 'suspended') return { ok: false, changed: false, problem: `tenant ${t.id} is ${t.status}, not active or suspended — no host answers for it yet: activate it first`, tenantId: t.id };
  const fault = operatorPasswordFault(password);
  if (fault) return { ok: false, changed: false, problem: fault, tenantId: t.id };
  ctx.tenantId = t.id;
  const db = t.db_name;
  const state = await operatorState(ctx, db);
  if (state.problems.length) {
    for (const p of state.problems) log(`  ✗ ${p}`);
    return { ok: false, changed: false, problem: `${state.problems.length} thing(s) in the way`, tenantId: t.id };
  }
  const will = apply ? 'will' : 'would';
  log(`  ${will}: set the operator's password (users row ${OPERATOR_USER}, "${OPERATOR_USERNAME}", in ${db})${state.hasHash ? ' — the password it has now is REPLACED' : ''}`);
  if (!state.enabled) log(`  ${will}: enable the operator (user_auth ${DISABLED} → ${ENABLED})`);
  const changes = state.enabled ? 1 : 2;
  if (!apply) return { ok: true, changed: false, problem: null, tenantId: t.id, pending: changes };
  const bcrypt = require('bcrypt');                                       // lazy: a native module, needed by this verb alone
  const hash = await bcrypt.hash(password, BCRYPT_ROUNDS);
  const codeOf = (err) => (err && err.code ? String(err.code).slice(0, 64) : 'ERROR');
  const held = await withLock(ctx, async () => {
    await ctx.send(`SET SESSION lock_wait_timeout = ${LOCK_WAIT_S}`);
    await mark(ctx, OPERATOR_STEP, 'running');
    // lib/userSecrets.js names its tables without a schema: this connection's default is the tenant's from here on
    await ctx.send(`USE ${q(db)}`);
    let written;
    let body = false;                      // the transaction's own statements all ran: only its COMMIT is left
    try {
      written = await withTransaction(ctx, async (conn) => {
        // the users row is locked first, by the writer; false = password_version moved since the check: nothing written
        if (!await setPasswordHash(conn, OPERATOR_USER, hash, { version: state.version })) return false;
        // asked again under that lock: the row is still the operator's, and nothing connected meanwhile
        const again = await operatorState(ctx, db);
        if (again.problems.length || again.enabled !== state.enabled) throw coded('OPERATOR_CHANGED', 'the operator row changed while this ran');
        if (!state.enabled) await ctx.send(`UPDATE ${q(db)}.\`users\` SET user_auth = ? WHERE \`user\` = ? AND username = ? AND user_auth = ?`, [ENABLED, OPERATOR_USER, OPERATOR_USERNAME, DISABLED]);
        body = true;
        return true;
      });
    } catch (err) {
      if (body) {
        // the COMMIT was sent and did not answer: the server may have done it
        await mark(ctx, OPERATOR_STEP, 'failed', { code: 'COMMIT_UNKNOWN' }).catch(() => {});
        return { ok: false, changed: false, unknown: true, problem: `the COMMIT failed (${codeOf(err)}): it is NOT known whether the rows were written — run the CHECK to read them`, tenantId: t.id };
      }
      await mark(ctx, OPERATOR_STEP, 'failed', { code: codeOf(err) }).catch(() => {});
      return { ok: false, changed: false, problem: `not written (${codeOf(err)})`, tenantId: t.id };
    }
    if (!written) {
      await mark(ctx, OPERATOR_STEP, 'failed', { code: 'OPERATOR_CHANGED' }).catch(() => {});
      return { ok: false, changed: false, problem: 'not written (OPERATOR_CHANGED): the operator\'s password changed while this ran', tenantId: t.id };
    }
    // the end state, read as the sign-in route reads it, and judged as it judges
    // (the rows are committed by now: a failure from here on says so, and never "nothing was changed")
    let good;
    try {
      const now = await personWithHash({ query: async (sql, values) => [await ctx.send(sql, values)] }, { username: OPERATOR_USERNAME }, ['user', 'user_auth', 'roles', 'password_version']);
      good = !!now && Number(now.user) === OPERATOR_USER && String(now.roles || '') === 'su' && String(now.user_auth || '').startsWith(ENABLED)
        && Number(now.password_version) === state.version + 1
        && typeof now.password_hash === 'string' && await bcrypt.compare(password, now.password_hash);
    } catch (err) {
      await mark(ctx, OPERATOR_STEP, 'failed', { code: 'READ_BACK' }).catch(() => {});
      return { ok: false, changed: true, problem: `the rows WERE written and the read-back failed (${codeOf(err)}): the end state is not proven — run the CHECK to read them`, tenantId: t.id };
    }
    if (!good) {
      await mark(ctx, OPERATOR_STEP, 'failed', { code: 'READ_BACK' }).catch(() => {});
      return { ok: false, changed: true, problem: 'the end state is not an operator that can sign in with the password given', tenantId: t.id };
    }
    await mark(ctx, OPERATOR_STEP, 'done', { user: OPERATOR_USER, enabled: !state.enabled, replaced: state.hasHash, code: null });
    log(`  ✓ the operator's password is set${state.hasHash ? ' (replaced)' : ''}${state.enabled ? '' : ' and the operator is enabled'}`);
    return { ok: true, changed: true, problem: null, tenantId: t.id, pending: 0 };
  });
  return held.locked ? { ok: false, changed: false, problem: LOCKED, tenantId: t.id } : held.value;
}

/**
 * Write the NAME of one of a tenant's buckets on its registry row, or — with
 * `clear` — take it away. `kind` is a key of BUCKETS: doc (the document
 * bucket), uploads, archive (the comms-archive bucket); setDocBucket,
 * setUploadsBucket and setArchiveBucket below are this function with the kind
 * fixed. CHECK by default (SELECTs only). The bucket itself is made elsewhere
 * (the storage runbooks); this records which one is the tenant's, where the
 * tenant's own superuser cannot write. Never the environment-wired tenant
 * (its bucket is the service's env name; its row's column is not read).
 * Refused: a name that is not the kind's shape, a name ANY row holds in ANY
 * of the bucket columns — one bucket has one holder and one kind (the UNIQUE
 * key holds one column at the write, the CHECK one row; two rows in two
 * columns is held here and by lib/tenant.js at every load) — a NAME for a
 * tenant whose ledger says `abandoned` (clearing one is allowed: it frees the
 * name), a registry without the column, and a CHANGE from one name to
 * another — what is in a bucket stays in it, so the old name is cleared
 * first, in its own run, by someone who has read that. Clearing is never
 * implied: it takes `clear`, and `clear` takes no name.
 * An apply holds the registry's lock, writes ONE row only while it still
 * holds what the check read, reads it back and records the kind's ledger
 * step (`doc_bucket`, `uploads_bucket`, `archive_bucket` — a record, no step
 * of the build). The service reads the row at its next registry load —
 * within about a minute on every instance.
 * → { ok, changed, problem, tenantId, pending }
 */
async function setBucket(conn, kind, { slug, name, clear = false, apply = false, masterDb = DEFAULT_MASTER, log = console.log } = {}) {
  const k = BUCKETS[kind];
  if (!k) throw failure('NO_BUCKET_KIND', 'setBucket: the kind is doc, uploads or archive');
  const col = k.column;
  const ctx = context(conn, { masterDb, log });
  const t = await tenantBySlug(ctx, String(slug || ''));
  if (!t) return { ok: false, changed: false, problem: `no tenant with the slug "${String(slug || '').slice(0, 63)}"`, tenantId: null };
  const no = (problem) => ({ ok: false, changed: false, problem, tenantId: t.id });
  if (t.id === rules.IMPLICIT_ID) return no(`tenant ${rules.IMPLICIT_ID}'s ${k.noun} is the service's ${k.env} (its environment) — its registry row is not read for it`);
  const named = name !== undefined && name !== null;
  if (clear && named) return no(`--clear takes no name: give ${k.flag} <name> to set one, or --clear alone to take the bucket away`);
  if (!clear && !named) return no(`no bucket name: give ${k.flag} <name>, or --clear to take the tenant's bucket away (never implied)`);
  if (named && !k.isName(name)) return no(k.badName);
  ctx.tenantId = t.id;
  const there = await bucketColumnsThere(ctx);
  if (!columnsNeeded(kind).every((c) => there.includes(c))) return no(k.noColumn(masterDb));
  // an abandoned tenant is given nothing; a name it still holds can be taken away, so that the name is free again
  if (!clear && (await ledgerRows(ctx)).has('abandoned')) return no(`tenant ${t.id} was abandoned (its ledger says so)`);
  const want = clear ? null : name;
  const [row] = await ctx.send(`SELECT ${col} FROM ${ctx.m}.\`tenants\` WHERE id = ?`, [t.id]);
  const have = row && row[col] != null ? String(row[col]) : null;
  if (have === want) {
    log(`  = ${want === null ? `no ${k.noun} already` : `the ${k.noun} is ${want} already`}`);
    return { ok: true, changed: false, problem: null, tenantId: t.id, pending: 0 };
  }
  if (have !== null && want !== null) return no(`tenant ${t.id} (${t.slug}) holds the ${k.noun} ${have}: a bucket is never swapped for another in one step — ${k.stays}. Clear it first (--clear), then set the new name`);
  if (want !== null) {
    const held = await bucketHeld(ctx, kind, want, t.id);
    if (held !== null) return no(held);
  }
  const will = apply ? 'will' : 'would';
  if (want === null) log(`  ${will}: CLEAR the ${k.noun} of tenant ${t.id} (${t.slug}), now ${have} — the bucket and what is in it are not touched; the tenant (${t.status}) has no ${k.noun} until a name is set again`);
  else log(`  ${will}: set the ${k.noun} of tenant ${t.id} (${t.slug}) to ${want}`);
  if (!apply) return { ok: true, changed: false, problem: null, tenantId: t.id, pending: 1 };
  const codeOf = (err) => (err && err.code ? String(err.code).slice(0, 64) : 'ERROR');
  // a failed set records its code and NO bucket: the row's detail is merged, and a name an earlier run wrote there is not this run's
  const failed = (code) => mark(ctx, k.step, 'failed', { code, bucket: null, cleared: null }).catch(() => {});
  const held = await withLock(ctx, async () => {
    await ctx.send(`SET SESSION lock_wait_timeout = ${LOCK_WAIT_S}`);
    await mark(ctx, k.step, 'running');
    let touched;
    try {
      // under the lock, asked again: a name another run gave to another column of another row since the check is one no key refuses
      if (want !== null) {
        const taken = await bucketHeld(ctx, kind, want, t.id);
        if (taken !== null) {
          await failed('NAME_TAKEN');
          return no(`not written (NAME_TAKEN): ${taken}`);
        }
      }
      // only while the row still holds what the check read (<=> compares NULL as a value)
      const r = await ctx.send(`UPDATE ${ctx.m}.\`tenants\` SET ${col} = ? WHERE id = ? AND ${col} <=> ?`, [want, t.id, have]);
      touched = Number(r.affectedRows);
    } catch (err) {
      await failed(codeOf(err));
      if (err && err.code === 'ER_DUP_ENTRY') return no(`not written (ER_DUP_ENTRY): another tenant took the ${k.noun} ${want} while this ran`);
      return no(`not written (${codeOf(err)})`);
    }
    const [now] = await ctx.send(`SELECT ${col} FROM ${ctx.m}.\`tenants\` WHERE id = ?`, [t.id]);
    const stored = now && now[col] != null ? String(now[col]) : null;
    if (touched !== 1 || stored !== want) {
      await failed(touched === 1 ? 'READ_BACK' : 'ROW_CHANGED');
      if (touched !== 1) return no(`not written (ROW_CHANGED): the row's ${k.noun} changed while this ran`);
      return { ok: false, changed: true, problem: 'the row WAS written and does not read back as what was given', tenantId: t.id };
    }
    await mark(ctx, k.step, 'done', { bucket: want, cleared: want === null, code: null });
    log(`  ✓ ${want === null ? `the ${k.noun} is cleared` : `the ${k.noun} is ${want}`} (written and read back)`);
    log(`  tenant ${t.id} (${t.slug}) is ${t.status} — the service reads the row at its next registry load, within about a minute on every instance`);
    return { ok: true, changed: true, problem: null, tenantId: t.id, pending: 0 };
  });
  return held.locked ? { ok: false, changed: false, problem: LOCKED, tenantId: t.id } : held.value;
}

/** The document bucket: setBucket with the kind fixed (the name arrives as `docBucket`, as it always did). */
function setDocBucket(conn, { docBucket, ...rest } = {}) {
  return setBucket(conn, 'doc', { ...rest, name: docBucket });
}
/** The uploads bucket (`tenants.uploads_bucket`, ledger step `uploads_bucket`). */
function setUploadsBucket(conn, { uploadsBucket, ...rest } = {}) {
  return setBucket(conn, 'uploads', { ...rest, name: uploadsBucket });
}
/** The comms-archive bucket (`tenants.archive_bucket`, ledger step `archive_bucket`). */
function setArchiveBucket(conn, { archiveBucket, ...rest } = {}) {
  return setBucket(conn, 'archive', { ...rest, name: archiveBucket });
}

/** Every tenant row with its host count. Read-only. */
async function list(conn, { masterDb = DEFAULT_MASTER } = {}) {
  const ctx = context(conn, { masterDb });
  return ctx.send(
    `SELECT t.id, t.slug, t.db_name, t.status,
            (SELECT COUNT(*) FROM ${ctx.m}.\`tenant_hosts\` h WHERE h.tenant_id = t.id AND h.status = 'active') AS active_hosts,
            (SELECT COUNT(*) FROM ${ctx.m}.\`tenant_hosts\` h WHERE h.tenant_id = t.id) AS hosts
       FROM ${ctx.m}.\`tenants\` t ORDER BY t.id`);
}

/**
 * One tenant: its row, hosts, ledger and which credential roles are stored (never a value). Read-only.
 * `docBucket` is the row's bucket name or null; `docBucketColumn` false = this registry has no such column yet.
 * `uploadsBucket` / `archiveBucket` and `storageBucketColumns` say the same of the two columns added after it.
 */
async function status(conn, { slug, masterDb = DEFAULT_MASTER, seedNotes = false } = {}) {
  const ctx = context(conn, { masterDb });
  const t = await tenantBySlug(ctx, String(slug || ''));
  if (!t) return null;
  ctx.tenantId = t.id;
  const hosts = await ctx.send(`SELECT hostname, role, kind, status FROM ${ctx.m}.\`tenant_hosts\` WHERE tenant_id = ? ORDER BY hostname`, [t.id]);
  const led = await ledgerRows(ctx);
  const steps = [...STEP_NAMES, 'credentials', 'activate'].map((name) => ({ name, status: led.has(name) ? led.get(name).status : 'not started' }));
  // ledger rows that are a record and no step of the build: shown when there, waited on by nothing
  const records = [OPERATOR_STEP, DOC_BUCKET_STEP, UPLOADS_BUCKET_STEP, ARCHIVE_BUCKET_STEP].filter((name) => led.has(name)).map((name) => ({ name, status: led.get(name).status }));
  const docBucketColumn = await bucketColumnThere(ctx);
  let docBucket = null;
  if (docBucketColumn) {
    const [row] = await ctx.send(`SELECT doc_bucket FROM ${ctx.m}.\`tenants\` WHERE id = ?`, [t.id]);
    docBucket = row && row.doc_bucket != null ? String(row.doc_bucket) : null;
  }
  // the uploads and comms-archive buckets: both columns or neither (scripts/ycMasterStorageBuckets.js adds them together)
  const there = await bucketColumnsThere(ctx);
  const storageBucketColumns = there.includes(BUCKETS.uploads.column) && there.includes(BUCKETS.archive.column);
  let uploadsBucket = null;
  let archiveBucket = null;
  if (storageBucketColumns) {
    const [row] = await ctx.send(`SELECT uploads_bucket, archive_bucket FROM ${ctx.m}.\`tenants\` WHERE id = ?`, [t.id]);
    uploadsBucket = row && row.uploads_bucket != null ? String(row.uploads_bucket) : null;
    archiveBucket = row && row.archive_bucket != null ? String(row.archive_bucket) : null;
  }
  // the seeded users rows of the tenant's own schema, where there is one to read: said, never a fault (seedUserNotes).
  // Only when ASKED (the status verb): every other verb reads this status too, and some must not read a tenant's schema.
  // A note is a courtesy: a read that fails for any reason (a users table without the column, a view that no
  // longer holds, a schema this account may not read) gives no note — it is never why status fails.
  let notes = [];
  if (seedNotes) {
    try {
      const [there] = await ctx.send("SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = ? AND table_name = 'users'", [t.db_name]);
      if (Number(there.n) === 1) notes = seedUserNotes(await ctx.send(`SELECT \`user\` AS u, username, user_type FROM ${q(t.db_name)}.\`users\` WHERE \`user\` IN (?)`, [SEED_USERS.map((u) => u.user)]));
    } catch (_err) { notes = []; }
  }
  return { tenant: t, hosts, steps, records, credentialRoles: await credentialRoles(ctx, t.id), docBucket, docBucketColumn, uploadsBucket, archiveBucket, storageBucketColumns, notes };
}

module.exports = Object.freeze({
  provision, validateRequest, accountStatements, accountNames, storeCredentials, activate, suspend, operatorLogin, setDocBucket, setUploadsBucket, setArchiveBucket, list, status, registryUnseen, wiredTenantProblem,
  STEPS, STEP_NAMES, CREDENTIAL_ROLES, LEDGER, DEFAULT_MASTER, SECOND_ROW_WARNING, SEED_USERS, OPERATOR_USER, OPERATOR_USERNAME, OPERATOR_STEP, DOC_BUCKET_STEP, UPLOADS_BUCKET_STEP, ARCHIVE_BUCKET_STEP, BUCKETS, kindOf,
});
