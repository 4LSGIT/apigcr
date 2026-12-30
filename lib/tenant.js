// lib/tenant.js
//
/**
 * The tenant spine (tenancy P0, slice T1): what a tenant IS inside this
 * process, the registry that hands tenants out, and the ambient that says
 * which tenant the running code is working for. ref/plans.md "YC 3.0 —
 * Tenancy plan" holds the ten invariants; this module is where 4 and 5 start.
 *
 * A TENANT is a frozen object the registry made: { id, slug }.
 *   id    immutable positive integer. The implicit tenant's is env IMPLICIT_TENANT_ID, else 1.
 *   slug  a short lower-case label for logs, keys and names. Never a
 *         database name, never a hostname.
 * Identity is the object itself. isTenant(x) is true ONLY for an object this
 * registry created (a WeakSet) — never for a look-alike built from a request:
 * `{ id: 1, slug: '…' }` typed by a caller is not a tenant, and nothing that
 * opens a connection (lib/tenantDb.js) accepts it.
 *
 * THE REGISTRY has two sources (T8a). IMPLICIT, the only one unless the
 * process is told otherwise: ONE tenant, built from the environment at load —
 * id env IMPLICIT_TENANT_ID (default 1), slug TENANT_SLUG (default '4lsg'; a value that is not a slug throws
 * at load, so a bad deploy fails its boot instead of serving). And the
 * control-plane database `yc_master`, read by lib/tenantRegistry.js when env
 * MASTER_DATABASE names it: that module loads the rows and hands them to
 * apply() below, which it reaches through claimRegistry() — given to ONE
 * caller per process, so nothing else can register a tenant.
 *
 * IMPLICIT AND PLATFORM are two notions (R0). The IMPLICIT tenant is the one
 * the service's environment is wired to: its schema is env `database`, its
 * database accounts the env logins, its slug env TENANT_SLUG, and its ID env
 * IMPLICIT_TENANT_ID (unset = 1), read once at load. The PLATFORM tenant is
 * the tenant with id 1 (rules.PLATFORM_ID), the operator's control tenant:
 * platform() answers it. While the implicit id is 1 they are the same object.
 * With another implicit id, row 1 of the registry is an ORDINARY tenant in
 * every rule below — its credentials are read, its tenant_hosts names
 * resolve to it, a fault of its own sets only it aside, it may be absent
 * or hold another slug than `platform` (platform() is then null: only the
 * row 1 NAMED `platform` is the operator's) — and everything this header says of "the
 * implicit tenant" is said of the implicit id's row. One slug rule ties the
 * two: only id 1 may hold the slug `platform` (platform_slug sets any other
 * row aside). A new site says which notion it means — implicit() for the
 * environment's identity, platform() for the operator's tenant — and never
 * compares a tenant id to a literal 1 (tests/tenantSpine.sweep.test.js).
 *
 * OBJECTS AND RECORDS. A tenant object is made ONCE per id and never changes
 * or goes away: identity (=== implicit(), a WeakMap key, a cache key by t.id)
 * survives every reload. What a reload may change lives BESIDE the object:
 * record(t) → a frozen snapshot { dbName, status, credentialRef, docBucket,
 * uploadsBucket, archiveBucket,
 * hosts: [{ hostname, role, kind }] }, a new one per load, or null once the
 * tenant's row is gone or set aside. The implicit tenant is made at load from env, as
 * before, with a record built from env (dbName = env `database`, status
 * 'active', no hosts); a registry load replaces that record and must find
 * the implicit id under the same slug, or the whole load is refused.
 *
 * docBucket is the NAME of the tenant's document bucket, or null: it has
 * none. It lives on the platform's registry (`tenants.doc_bucket`, written by
 * scripts/tenants.js alone) and not in the tenant's own settings, which a
 * firm's superuser can write. For every tenant but the implicit one it is the row's value.
 * THE IMPLICIT TENANT's is env DOC_BUCKET (unset or blank = null) and its row's column
 * is not read, as its database accounts are the environment's. A name is
 * kept only when it has the shape services/gcsDocumentProvider.js exports
 * (BUCKET_SHAPE, required when a record is built, never at this module's
 * load). A value that cannot be kept NEVER refuses a load and never sets a
 * tenant aside — the tenant stays live WITHOUT a bucket, and apply() names
 * it in `bucketFaults` for the loader to alert: bad_doc_bucket (not that
 * shape), duplicate_doc_bucket (two rows hold one name: neither gets it),
 * doc_bucket_is_implicit (the name the implicit tenant's environment holds),
 * bad_doc_bucket_env (the implicit tenant's env value), doc_bucket_shape_unread (the
 * shape could not be loaded: nobody gets a bucket).
 *
 * uploadsBucket and archiveBucket are the NAMES of the tenant's uploads
 * bucket and of its comms-archive bucket, or null, held the same way and for
 * the same reason (`tenants.uploads_bucket`, `tenants.archive_bucket`,
 * written by scripts/tenants.js alone). THE IMPLICIT TENANT's are env
 * GCS_BUCKET and env COMMS_ARCHIVE_BUCKET, read once at load, and its row's
 * columns are not read. Their shape is Google Cloud Storage's own rule for a
 * bucket name (BUCKET_NAME_RE below, this module's — nothing is loaded for
 * it), not the document bucket's prefix: an uploads bucket may be named as a
 * host is. A value that cannot be kept costs that bucket and nothing else,
 * and apply() names it in `storageBucketFaults` ({ id, column, rule }):
 * bad_<column>, duplicate_<column>, <column>_is_implicit, bad_<column>_env,
 * duplicate_<column>_env.
 *
 * ONE NAME, ONE HOLDER, ONE KIND, across the three columns and the implicit
 * tenant's three env names together. A name two cells carry — two rows of
 * one column, two columns of one row, or one row's document bucket and
 * another's uploads bucket — is kept for NEITHER (duplicate_<column> on
 * each). A row that names a bucket the implicit tenant's environment names,
 * for ANY kind, does not get it (<column>_is_implicit). An env name typed
 * for two kinds is kept for neither (duplicate_<column>_env: a document
 * bucket that is also the uploads bucket would hand out one firm's files
 * under two sets of rules).
 * record() has ONE production reader, lib/tenantDb.js (sweep-pinned): is
 * the tenant live, and which database is its own. It never carries a
 * credential.
 *
 * LIVE. A tenant is live while its row says 'active' or 'suspended'. all()
 * and byId() answer live tenants only; active() the 'active' ones (the tick
 * fan-out: a suspended firm's jobs do not run). A row in 'provisioning', a
 * row that disappeared, or a row set aside for a fault of its own, is a
 * tenant OBJECT that is not live: isTenant() is still true for it and run()
 * still enters it. The implicit tenant is always 'active': a load that says otherwise
 * is refused (suspended, it would drop out of the fan-out — its own jobs and
 * the platform's digest — as soon as a second tenant is live).
 *
 * A LOAD IS ALL OR NOTHING. apply() checks every row first — every check
 * runs before the first change — and then either installs the load or throws
 * having changed nothing (error code TENANT_REGISTRY_REFUSED, with `rule`
 * and, where there is one, `tenantId` — never a row's text).
 *   THE WHOLE LOAD IS REFUSED for a fault nobody can pin on one other
 *   tenant: any fault in the implicit tenant's row or hosts (it must be present,
 *   'active', under the implicit slug and — when env `database` is set — in
 *   that database); an unusable or repeated id; the same slug, db_name or
 *   host name on two rows; a host naming a tenant the load does not carry;
 *   a slug that changed for an id this process knows, or a new id under a
 *   slug a known object holds.
 *   ONE TENANT IS SET ASIDE (quarantined) for a fault of its own row or
 *   hosts, and the rest of the load is installed: a slug that is not a slug
 *   or is reserved (a name of RESERVED_SLUGS, or one ending `-portal`), a `db_name` that is not lower-case ASCII [a-z0-9_] of at
 *   most DB_NAME_MAX characters (no two may differ only by case, none may
 *   carry the ':' of a lock name — lib/dbLock.js suffixes every named lock
 *   with the schema), an unknown status, a host of its own that is not in
 *   normal form or of an unknown role / kind / status. A tenant set aside is
 *   NOT LIVE for that load — no record (record(t) is null), no hosts —
 *   exactly like a tenant whose row went: if it was live, it is in `left`.
 *   Its OBJECT is still made when its id and slug are usable, so the count
 *   that ends the one-tenant answer (below) moves all the same; with a slug
 *   that is bad or reserved no object is made (an object's slug can never be
 *   corrected afterwards, and no code can run for a tenant that has none).
 * Why not refuse everything: a load that is refused keeps a RUNNING instance
 * on its last good registry, but a NEW instance has no last good one and
 * exits — after a scale to zero one bad row of one tenant would be every
 * tenant down.
 *
 * SLUGS ARE PER PROCESS. An object's slug is fixed when it is made, so a
 * slug that is renamed, or reused under another id, refuses every load on
 * the instances that already know it (they stay on their last good
 * registry) while a new instance accepts it. Never rename or reuse a slug;
 * if it happened, restart every instance.
 *
 * WHOSE NAME IS IT (T8c). ownerOfHost(host) answers from the last installed
 * load, synchronously and with no I/O — it is asked once or twice per
 * request, before anything may await:
 *   { kind: 'tenant', tenant }  an ACTIVE tenant_hosts row of a non-implicit
 *                               tenant whose own row is 'active';
 *   { kind: 'held', tenantId }  the name is in tenant_hosts for a
 *                               non-implicit tenant id and may not be served:
 *                               the tenant is 'provisioning', 'suspended' or
 *                               set aside, or the host row is not active (or
 *                               has a fault of its own);
 *   { kind: 'none' }            everything else — INCLUDING every
 *                               tenant_hosts row of the implicit tenant.
 * The implicit tenant is never resolved from tenant_hosts: its served names stay its
 * own `hosts` table and its app_url, judged by the front door as before; its
 * rows here only reserve the names. So apply() keeps, beside the records,
 * the name of EVERY host row of every non-implicit tenant it read, served or
 * not (a record carries the active rows of a tenant that is not set aside,
 * and a tenant set aside has no record at all — its names would read 'none',
 * and 'none' is served as the implicit tenant). A row whose name is not in normal form
 * is kept under its lower-case spelling when THAT is a host name; one that
 * is no host name at all (an IP literal, `localhost`, a port) is not kept —
 * no request for a real name can match it, and `127.0.0.1` held would refuse
 * the app's own loopback calls. The asked name is compared lower-case,
 * without a port or trailing dots.
 * This function does not say who SERVES a request: that is
 * lib/frontDoor.js (tenantVerdict — the gate and the entry), which also
 * knows what this module cannot: whether the request came through the door,
 * and the implicit tenant's own host list. There is no resolveHost and no default: a
 * name that is held is refused there, never handed to the implicit tenant (invariant 5).
 *
 * THE AMBIENT is an AsyncLocalStorage (the pattern of lib/domainEvents.js's
 * loop guard). run(tenant, fn) enters it; current() reads it (null outside);
 * must() reads it or throws NO_TENANT. Everything fn starts — awaits, timers,
 * promises still running after fn returned — sees the tenant. What does NOT
 * inherit it: a callback that fires from an event source created OUTSIDE the
 * run. The one that matters is the request stream: a body reader that calls
 * next() from the stream's own 'end' / 'close' event MAY continue in the
 * CONNECTION's context, not the middleware's, with the ambient entered before
 * it gone. Measured (tests/tenantChain.test.js, "who keeps it"):
 * lib/multipartBody.js, lib/rawBodyFallback.js and a route that pipes the
 * request into busboy itself lose it when they attach as the request arrives
 * (headers and body in one socket write or in two, alike) and keep it when
 * they attach only after the whole body is already there — so the outcome
 * depends on what ran before the reader; express.json, express.urlencoded
 * and multer keep it regardless. That is why server.js enters the ambient
 * twice, unconditionally — after the front door and again after its parsers
 * — and why a route that reads the request stream itself re-enters with
 * run(req.tenant, …) in its callback before it reads the ambient.
 * req.tenant is a property of the request and survives everything.
 *
 * THE OTHER HAZARD: the ambient can be WRONG, not just null. A long-lived
 * resource created lazily INSIDE one request — a timer, a pooled socket, a
 * forked child, a limiter's queue — captures that request's tenant, and the
 * callbacks it fires later run in it: must() there returns another request's
 * tenant and does not throw. Continuations of a promise or an await are safe
 * (they belong to whoever awaits). A single-flight cache loader runs in its
 * FIRST caller's context, so a cache is keyed and loaded by an EXPLICIT
 * tenant argument, never by current() inside the loader. (A timer and a
 * single-flight loader are pinned in tests/tenant.test.js.)
 *
 * A run inside a run is allowed and the inner tenant wins until it returns
 * (the cron tick loops over tenants inside one request — T7).
 *
 * WHO READS THE AMBIENT: lib/tenantDb.js tenantFor(), as the source after
 * a tenant its caller names and the db handle it was given (T4: one function
 * for services/reportService.js and every cache that is handed a db); and
 * (T3) the two config caches, lib/firmConfig.js and lib/publicHosts.js,
 * through currentOrOnly() below — which is for those two, tenantFor()'s
 * last resort and (T8d-1) lib/tenantDefaults.js alone; and (T7) lib/taskQueue.js and
 * lib/hookSpool.js, through ambientOrSoleOrNull() — whose task a doorbell or
 * a spooled event is. The exact lists are in
 * tests/tenantSpine.sweep.test.js; later slices open that guard one consumer
 * at a time.
 */
'use strict';

const { AsyncLocalStorage } = require('async_hooks');

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
// THE PLATFORM TENANT holds id 1 and, once it is a row of its own, the slug
// `platform`: the operator's control tenant. Until the cutover it is the
// implicit tenant itself (see IMPLICIT AND PLATFORM in the header).
const PLATFORM_ID = 1;
const PLATFORM_SLUG = 'platform';
const DEFAULT_SLUG = '4lsg';

/**
 * The implicit tenant's id: env IMPLICIT_TENANT_ID, read ONCE at load like the
 * slug. Unset or blank = 1. Anything else must be a positive whole number
 * written plainly (`3` — no sign, no leading zero, no fraction, no exponent)
 * that is a safe integer, or the module throws at load: a bad deploy fails
 * its boot, it never serves as tenant 1 by a silent default.
 */
function implicitIdFromEnv() {
  const raw = process.env.IMPLICIT_TENANT_ID;
  if (raw === undefined || String(raw).trim() === '') return PLATFORM_ID;
  const text = String(raw).trim();
  const n = /^[1-9][0-9]{0,15}$/.test(text) ? Number(text) : NaN;
  if (!Number.isSafeInteger(n)) throw new Error('env IMPLICIT_TENANT_ID must be a positive whole number written plainly (for example 3), or unset: the implicit tenant\'s id cannot be read');
  return n;
}
const IMPLICIT_ID = implicitIdFromEnv();

const DB_NAME_RE = /^[a-z0-9_]+$/;
// MySQL allows a schema name of 64 characters, and ALSO limits a named lock
// to 64: lib/dbLock.js names every lock `<base>:<DATABASE()>`, so the schema
// name spends the lock name's room. Half is kept for the base: with 32 here a
// base of up to 31 characters stays readable (unhashed) in
// performance_schema; a longer whole name is hashed, never refused. The same
// number is in the CHECK on tenants.db_name and in scripts/ycMasterCreate.js.
const DB_NAME_MAX = 32;
// A host name in normal form: lower-case labels, at least TWO, the last not
// all digits — so no port, no trailing dot, no `localhost` and no IP literal
// (a row naming 127.0.0.1 would claim the app's loopback calls to itself).
// The same rule is in scripts/ycMasterCreate.js and in the CHECK on
// tenant_hosts.hostname (pinned against each other in
// tests/ycMasterCreate.mysql.test.js).
const HOST_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?![0-9]+$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
// A storage bucket's name as Google Cloud Storage takes one: 3 to 63
// characters of lower-case letters, digits, `-` and `_`, or several such
// parts joined by dots (222 characters at most in all, 63 in a part); each
// part starts and ends with a letter or digit; not `goog…`; not four numbers
// with dots (an IP address). Every repeat is bounded and the dots fix where a
// part ends, so the match is linear in the text (timed in
// tests/tenantStorageBuckets.rules.test.js). The same rule is the CHECK on
// tenants.uploads_bucket and tenants.archive_bucket (scripts/ycMasterCreate.js
// STORAGE_BUCKET_CHECK, pinned against this one in that suite).
const BUCKET_NAME_MAX = 222;
const BUCKET_NAME_RE = /^(?=.{3,222}$)(?!goog)(?![0-9]{1,63}(?:\.[0-9]{1,63}){3}$)[a-z0-9](?:[a-z0-9_-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9_-]{0,61}[a-z0-9])?)*$/;
/** Is `name` a storage bucket name (BUCKET_NAME_RE)? A value that is not text, or longer than a name can be, is not read at all. */
function isBucketName(name) {
  return typeof name === 'string' && name.length <= BUCKET_NAME_MAX && BUCKET_NAME_RE.test(name);
}
// The bucket columns of `tenants`, the record field each fills and the env
// name that holds the IMPLICIT tenant's instead of its row. The document
// bucket's shape is the storage provider's (bucketShape below); the other
// two take any storage bucket name.
const BUCKET_KINDS = Object.freeze([
  Object.freeze({ column: 'doc_bucket', field: 'docBucket', env: 'DOC_BUCKET' }),
  Object.freeze({ column: 'uploads_bucket', field: 'uploadsBucket', env: 'GCS_BUCKET' }),
  Object.freeze({ column: 'archive_bucket', field: 'archiveBucket', env: 'COMMS_ARCHIVE_BUCKET' }),
]);
const STORAGE_KINDS = Object.freeze(BUCKET_KINDS.filter((k) => k.column !== 'doc_bucket'));
const STATUSES = Object.freeze(['provisioning', 'active', 'suspended']);
const LIVE_STATUSES = Object.freeze(['active', 'suspended']);
const HOST_ROLES = Object.freeze(['app', 'public', 'portal']);
const HOST_KINDS = Object.freeze(['platform', 'custom']);
const HOST_STATUSES = Object.freeze(['active', 'pending', 'off']);
// A slug is also the tenant's label on the platform's app zone
// (`<slug>.<zone>`), so the names the platform answers on itself are refused
// for every tenant but the implicit one. Config, not data: extend it here.
const RESERVED_SLUGS = Object.freeze(['www', 'app', 'api', 'portal', 'mail', 'admin', 'autoconfig']);
// A tenant's client portal answers on `<slug>-portal.<zone>`, so a slug that
// ENDS so would put one tenant's app name on another tenant's portal name
// (tenant `a-portal`'s app host is tenant `a`'s portal host). Refused like a
// reserved name, to every tenant but the implicit one. No host is ever READ
// as a slug — a request's tenant is the owner of a `tenant_hosts` row — so
// this is a rule about which names may be handed out, not about parsing.
const RESERVED_SLUG_SUFFIX = '-portal';
/** Is `slug` (already a slug by SLUG_RE) a name no tenant but the implicit one may hold? `platform` has its own rule. */
function isReservedSlug(slug) {
  return RESERVED_SLUGS.includes(slug) || slug.endsWith(RESERVED_SLUG_SUFFIX);
}

const made = new WeakSet();          // every tenant object this registry created
const byIdMap = new Map();           // id → tenant — every OBJECT ever made, live or not; never shrinks
const records = new Map();           // id → the tenant's current record (frozen); absent = its row is gone
// hostname → { tenantId, active } for EVERY tenant_hosts name of a non-implicit
// tenant in the last installed load, served or not (see WHOSE NAME IS IT). A
// new Map per load, swapped in whole; empty until a load is installed.
let hostOwners = new Map();
const als = new AsyncLocalStorage();

/** Build and register one tenant. The only way a tenant comes to exist. */
function make({ id, slug }) {
  if (!Number.isSafeInteger(id) || id < 1) throw new TypeError('tenant id must be a positive integer');
  if (typeof slug !== 'string' || !SLUG_RE.test(slug)) throw new TypeError('tenant slug must match ' + SLUG_RE);
  if (byIdMap.has(id)) throw new Error(`tenant id ${id} is already registered`);
  for (const t of byIdMap.values()) {
    if (t.slug === slug) throw new Error(`tenant slug ${slug} is already registered`);
  }
  const t = Object.freeze({ id, slug });
  made.add(t);
  byIdMap.set(id, t);
  return t;
}

function freezeRecord({ dbName = null, status = 'active', credentialRef = null, docBucket = null, uploadsBucket = null, archiveBucket = null, hosts = [] } = {}) {
  return Object.freeze({
    dbName,
    status,
    credentialRef,
    docBucket,
    uploadsBucket,
    archiveBucket,
    hosts: Object.freeze(hosts.map((h) => Object.freeze({ hostname: h.hostname, role: h.role, kind: h.kind }))),
  });
}

function isLive(t) {
  const r = records.get(t.id);
  return !!r && LIVE_STATUSES.includes(r.status);
}

function envDatabase() {
  const raw = process.env.database;
  return raw === undefined || String(raw).trim() === '' ? null : String(raw).trim();
}

function slugFromEnv() {
  const raw = process.env.TENANT_SLUG;
  if (raw === undefined || String(raw).trim() === '') return DEFAULT_SLUG;
  return String(raw).trim();          // not a slug → make() throws at load
}

function envDocBucket() {
  const raw = process.env.DOC_BUCKET;
  return raw === undefined || String(raw).trim() === '' ? null : String(raw).trim();
}

/** An env name's value as typed (trimmed), or null: unset or blank. */
function envText(name) {
  const raw = process.env[name];
  return raw === undefined || String(raw).trim() === '' ? null : String(raw).trim();
}

const IMPLICIT = make({ id: IMPLICIT_ID, slug: slugFromEnv() });
// The slug `platform` belongs to tenant 1 alone (apply() holds every row to
// it): an implicit tenant that is not tenant 1 cannot carry it.
if (IMPLICIT_ID !== PLATFORM_ID && IMPLICIT.slug === PLATFORM_SLUG) {
  throw new Error(`env TENANT_SLUG is ${PLATFORM_SLUG}, which only tenant ${PLATFORM_ID} may hold, and env IMPLICIT_TENANT_ID says this process is tenant ${IMPLICIT_ID}`);
}
const ENV_DATABASE = envDatabase();   // read once, at load, like the slug
const ENV_DOC_BUCKET = envDocBucket(); // as typed; judged later (implicitDocBucket), never at load
// The implicit tenant's three bucket names as its environment types them, by
// column: read once, at load. Null = that env name is unset or blank.
const ENV_BUCKETS = Object.freeze({ doc_bucket: ENV_DOC_BUCKET, uploads_bucket: envText('GCS_BUCKET'), archive_bucket: envText('COMMS_ARCHIVE_BUCKET') });
/** Does the environment type this column's name for another kind too? Such a name is kept for neither. */
function envShared(column) {
  const name = ENV_BUCKETS[column];
  return name !== null && Object.keys(ENV_BUCKETS).some((c) => c !== column && ENV_BUCKETS[c] === name);
}
/** Why the implicit tenant's uploads or comms-archive bucket (by column) cannot be kept: a rule, or null — it is kept, or its env name is unset. */
function implicitStorageFault(column) {
  const name = ENV_BUCKETS[column];
  if (name === null) return null;
  if (!isBucketName(name)) return `bad_${column}_env`;
  return envShared(column) ? `duplicate_${column}_env` : null;
}
// The implicit tenant's uploads and comms-archive buckets: the env name when it can be kept, else null. Judged
// here, at load — the shape is this module's own — and logged once, by a code, never the value.
const IMPLICIT_STORAGE = Object.freeze(Object.fromEntries(STORAGE_KINDS.map((k) => {
  const rule = implicitStorageFault(k.column);
  if (rule !== null) console.error(`[tenant] env ${k.env} cannot be used (${rule}): tenant ${IMPLICIT_ID} has no ${k.column}`);
  return [k.field, rule === null ? ENV_BUCKETS[k.column] : null];
})));
records.set(IMPLICIT_ID, freezeRecord({ dbName: ENV_DATABASE, ...IMPLICIT_STORAGE }));
// The implicit tenant's document bucket once env DOC_BUCKET has been judged: a name, or
// null. undefined = not judged yet — the shape is a service's export, and no
// service is loaded while this module loads.
let implicitBucket;

/** services/gcsDocumentProvider.js BUCKET_SHAPE, or null when it cannot be had. Never throws. */
function bucketShape() {
  try {
    const shape = require('../services/gcsDocumentProvider').BUCKET_SHAPE;   // lazy require: a service, never at load
    return shape instanceof RegExp ? shape : null;
  } catch (_) {
    return null;
  }
}

/**
 * The implicit tenant's bucket: env DOC_BUCKET when it has the shape, else null. Judged
 * on the first call that can read the shape, and kept; a value that is
 * refused is logged once, by a code — never the value.
 */
function implicitDocBucket() {
  if (implicitBucket !== undefined) return implicitBucket;
  if (ENV_DOC_BUCKET === null) { implicitBucket = null; return null; }
  const shape = bucketShape();
  if (shape === null) return null;                 // not judged: asked again next time (apply() names it for the loader)
  const shared = envShared('doc_bucket');          // typed for another kind too: kept for neither
  implicitBucket = shape.test(ENV_DOC_BUCKET) && !shared ? ENV_DOC_BUCKET : null;
  if (implicitBucket === null) console.error(`[tenant] env DOC_BUCKET ${shape.test(ENV_DOC_BUCKET) ? 'is also the name of another kind of bucket (duplicate_doc_bucket_env)' : 'is not a document bucket name (bad_doc_bucket_env)'}: tenant ${IMPLICIT_ID} has no document bucket`);
  return implicitBucket;
}

/** True only for an object this registry created. */
function isTenant(x) {
  return typeof x === 'object' && x !== null && made.has(x);
}

/** The one tenant of implicit mode: the tenant the service's environment is wired to. */
function implicit() {
  return IMPLICIT;
}

/**
 * The platform tenant — the tenant with id 1 (see IMPLICIT AND PLATFORM in
 * the header): the implicit tenant itself while the implicit id is 1,
 * whatever its slug; otherwise the registry's row 1 while it is LIVE AND its
 * slug is `platform`, else null (no such row, not loaded yet, 'provisioning',
 * set aside — or a row 1 under any other slug, which is an ordinary tenant:
 * a customer that happens to hold id 1 on an install wired to another id is
 * never the operator). Never a default: a caller that gets null has no
 * platform tenant to work for. The slug rule lives HERE, not in a caller, so
 * no reader of the platform tenant can leave it out.
 */
function platform() {
  if (IMPLICIT_ID === PLATFORM_ID) return IMPLICIT;
  const t = byId(PLATFORM_ID);
  return t !== null && t.slug === PLATFORM_SLUG ? t : null;
}

/**
 * Is `t` the platform tenant: a registry tenant, and platform() itself?
 * False for everything while there is no platform tenant (platform() null) —
 * never the implicit tenant by default. The one question the operator's
 * console asks of a request (routes/admin.platform.js) and the shell's
 * `platform` fact answers (routes/api.firmData.js).
 */
function isPlatform(t) {
  const p = platform();
  return p !== null && isTenant(t) && t === p;
}

/** Every LIVE tenant ('active' or 'suspended'), by id. A fresh frozen array. */
function all() {
  return Object.freeze([...byIdMap.values()].filter(isLive).sort((a, b) => a.id - b.id));
}

/** Every 'active' tenant, by id — all() without the suspended ones. A fresh frozen array. */
function active() {
  return Object.freeze(all().filter((t) => records.get(t.id).status === 'active'));
}

/** The LIVE tenant with this id (an integer, exactly), else null. */
function byId(id) {
  if (!Number.isSafeInteger(id) || !byIdMap.has(id)) return null;
  const t = byIdMap.get(id);
  return isLive(t) ? t : null;
}

/** The tenant's current record (see OBJECTS AND RECORDS), or null once its row is gone. */
function record(t) {
  if (!isTenant(t)) throw new TypeError('tenant.record: not a tenant from the registry');
  // The record made at this module's load could not judge env DOC_BUCKET (see
  // implicitDocBucket): it is judged here, once, and that record replaced.
  if (t === IMPLICIT && implicitBucket === undefined) {
    const name = implicitDocBucket();
    const r = records.get(IMPLICIT_ID);
    if (r && r.docBucket !== name) records.set(IMPLICIT_ID, freezeRecord({ ...r, docBucket: name }));
  }
  return records.get(t.id) || null;
}

// ── the registry's rows → objects and records ─────────────────────────────
function refused(rule, tenantId) {
  const err = new Error(`tenant registry refused: ${rule}${tenantId === undefined ? '' : ` (tenant ${tenantId})`}`);
  err.code = 'TENANT_REGISTRY_REFUSED';
  err.rule = rule;
  if (tenantId !== undefined) err.tenantId = tenantId;
  return err;
}

const idOrUndefined = (v) => (Number.isSafeInteger(v) && v > 0 ? v : undefined);

/**
 * Install one whole load: `tenants` rows { id, slug, db_name, status,
 * credential_ref, doc_bucket, uploads_bucket, archive_bucket (each absent =
 * null) } and `hosts` rows { hostname,
 * tenant_id, role, kind, status }. Checks everything first (see A LOAD IS
 * ALL OR NOTHING) and
 * throws before it changes anything. Synchronous: no reader sees half of it.
 * Returns { made, left, live, quarantined, bucketFaults, storageBucketFaults }: the tenant objects
 * this load created (any status), the tenants that were live before it and
 * are not now, all(), [{ id, rule }] for each tenant set aside by a fault of
 * its own, and [{ id, rule }] for each tenant whose document bucket could not
 * be kept (it has none; it is not set aside — see OBJECTS AND RECORDS), and
 * [{ id, column, rule }] for each uploads or comms-archive bucket that could
 * not be kept.
 */
function apply({ tenants: rows, hosts: hostRows } = {}) {
  if (!Array.isArray(rows) || !Array.isArray(hostRows)) throw refused('not_rows');
  const next = new Map();            // id → { slug, slugUsable, dbName, status, credentialRef, hosts: [] }
  const faults = new Map();          // id → the first rule that sets this tenant aside
  // A fault of ONE tenant's own row or hosts: the implicit tenant's refuses the load, another's sets that tenant aside.
  const fault = (id, rule) => {
    if (id === IMPLICIT_ID) throw refused(rule, id);
    if (!faults.has(id)) faults.set(id, rule);
  };
  const seenId = new Set();
  const seenSlug = new Set();
  const seenDb = new Set();
  for (const r of rows) {
    if (r === null || typeof r !== 'object') throw refused('bad_row');
    const id = r.id;
    if (!Number.isSafeInteger(id) || id < 1) throw refused('bad_id');
    if (seenId.has(id)) throw refused('duplicate_id', id);
    seenId.add(id);
    const known = byIdMap.get(id);
    let slugUsable = false;
    if (typeof r.slug !== 'string' || !SLUG_RE.test(r.slug)) fault(id, 'bad_slug');
    else {
      if (seenSlug.has(r.slug)) throw refused('duplicate_slug', id);
      seenSlug.add(r.slug);
      if (known && known.slug !== r.slug) throw refused(id === IMPLICIT_ID ? 'implicit_slug' : 'slug_changed', id);
      if (!known) for (const t of byIdMap.values()) if (t.slug === r.slug) throw refused('slug_taken', id);
      if (id !== IMPLICIT_ID && isReservedSlug(r.slug)) fault(id, 'reserved_slug');
      else if (id !== PLATFORM_ID && r.slug === PLATFORM_SLUG) fault(id, 'platform_slug');
      else slugUsable = true;
    }
    if (typeof r.db_name !== 'string' || !DB_NAME_RE.test(r.db_name)) fault(id, 'bad_db_name');
    else if (r.db_name.length > DB_NAME_MAX) fault(id, 'db_name_too_long');
    else {
      if (seenDb.has(r.db_name)) throw refused('duplicate_db_name', id);
      seenDb.add(r.db_name);
    }
    if (!STATUSES.includes(r.status)) fault(id, 'bad_status');
    if (r.credential_ref !== null && r.credential_ref !== undefined && typeof r.credential_ref !== 'string') fault(id, 'bad_credential_ref');
    next.set(id, { slug: r.slug, slugUsable, dbName: r.db_name, status: r.status, credentialRef: r.credential_ref == null ? null : r.credential_ref, docBucket: r.doc_bucket == null ? null : r.doc_bucket, uploadsBucket: r.uploads_bucket == null ? null : r.uploads_bucket, archiveBucket: r.archive_bucket == null ? null : r.archive_bucket, hosts: [] });
  }
  const one = next.get(IMPLICIT_ID);
  if (!one) throw refused('implicit_missing', IMPLICIT_ID);
  if (one.status !== 'active') throw refused('implicit_not_active', IMPLICIT_ID);
  if (ENV_DATABASE !== null && one.dbName !== ENV_DATABASE) throw refused('implicit_db_name', IMPLICIT_ID);
  const seenHost = new Set();
  // In name order, whatever order the rows came in: the FIRST fault names a
  // tenant set aside, and the loader alerts again when that name changes.
  const nameOf = (h) => (h !== null && typeof h === 'object' && typeof h.hostname === 'string' ? h.hostname : '');
  const ordered = [...hostRows].sort((a, b) => (nameOf(a) < nameOf(b) ? -1 : nameOf(a) > nameOf(b) ? 1 : 0));
  const owners = new Map();          // hostname → { tenantId, active }: every non-implicit tenant's names (ownerOfHost)
  const misspelt = [];               // [lower-case name, tenant id] of rows not in normal form, added last
  for (const h of ordered) {
    if (h === null || typeof h !== 'object') throw refused('bad_host_row');
    const owner = idOrUndefined(h.tenant_id);
    if (owner === undefined || !next.has(owner)) throw refused('host_unknown_tenant', owner);
    if (typeof h.hostname !== 'string' || !HOST_RE.test(h.hostname)) {
      fault(owner, 'host_not_normal');
      if (typeof h.hostname === 'string') misspelt.push([h.hostname.trim().toLowerCase(), owner]);
      continue;
    }
    if (seenHost.has(h.hostname)) throw refused('duplicate_host', owner);
    seenHost.add(h.hostname);
    // Held from here on, whatever else is wrong with the row or its tenant.
    const claim = { tenantId: owner, active: false };
    if (owner !== IMPLICIT_ID) owners.set(h.hostname, claim);
    if (!HOST_ROLES.includes(h.role)) { fault(owner, 'bad_host_role'); continue; }
    if (!HOST_KINDS.includes(h.kind)) { fault(owner, 'bad_host_kind'); continue; }
    if (!HOST_STATUSES.includes(h.status)) { fault(owner, 'bad_host_status'); continue; }
    if (h.status === 'active') {
      claim.active = true;
      next.get(owner).hosts.push({ hostname: h.hostname, role: h.role, kind: h.kind });
    }
  }
  // A misspelt name never displaces a row in normal form, and is never served.
  for (const [name, owner] of misspelt) {
    if (owner !== IMPLICIT_ID && HOST_RE.test(name) && !owners.has(name)) owners.set(name, { tenantId: owner, active: false });
  }
  // ── buckets: a name that cannot be kept costs the bucket, never the tenant or the load ──
  const bucketFaults = new Map();    // id → rule (the document bucket)
  const storageFaults = [];          // { id, column, rule } (the uploads and comms-archive buckets)
  const shape = bucketShape();
  const implicitName = implicitDocBucket();
  if (ENV_DOC_BUCKET !== null && implicitName === null) bucketFaults.set(IMPLICIT_ID, shape === null ? 'doc_bucket_shape_unread' : shape.test(ENV_DOC_BUCKET) ? 'duplicate_doc_bucket_env' : 'bad_doc_bucket_env');
  for (const k of STORAGE_KINDS) {
    const rule = implicitStorageFault(k.column);
    if (rule !== null) storageFaults.push({ id: IMPLICIT_ID, column: k.column, rule });
  }
  // One name, one holder, one kind: counted over the three columns together.
  const holders = new Map();         // name → how many cells (any bucket column) of rows other than the implicit tenant's carry it
  for (const [id, n] of next) {
    if (id === IMPLICIT_ID) continue;
    for (const k of BUCKET_KINDS) if (typeof n[k.field] === 'string') holders.set(n[k.field], (holders.get(n[k.field]) || 0) + 1);
  }
  // The names the implicit tenant's environment types, for any kind, kept or not: no row gets one of them.
  // Lower-cased too: a bucket's real name is lower-case, so an env name typed in another case still reserves it.
  const envNames = new Set(Object.values(ENV_BUCKETS).filter((v) => v !== null).flatMap((v) => [v, v.toLowerCase()]));
  const judged = new Map();          // id → [[field, name or null]]: written only after every cell is judged
  for (const [id, n] of next) {
    if (id === IMPLICIT_ID) { judged.set(id, [['docBucket', implicitName], ...STORAGE_KINDS.map((k) => [k.field, IMPLICIT_STORAGE[k.field]])]); continue; }     // the environment's; its row's columns are not read
    const kept = [];
    for (const k of BUCKET_KINDS) {
      const name = n[k.field];
      if (name === null) continue;
      const isDoc = k.column === 'doc_bucket';
      let rule = null;
      if (isDoc && shape === null) rule = 'doc_bucket_shape_unread';
      else if (isDoc ? (typeof name !== 'string' || !shape.test(name)) : !isBucketName(name)) rule = `bad_${k.column}`;
      else if (holders.get(name) > 1) rule = `duplicate_${k.column}`;
      else if (envNames.has(name)) rule = `${k.column}_is_implicit`;
      if (rule === null) continue;
      if (isDoc) bucketFaults.set(id, rule); else storageFaults.push({ id, column: k.column, rule });
      kept.push([k.field, null]);
    }
    judged.set(id, kept);
  }
  for (const [id, list] of judged) for (const [field, name] of list) next.get(id)[field] = name;
  // ── nothing above changed anything; nothing below can throw ──
  const before = all();
  const madeNow = [];
  for (const [id, n] of [...next.entries()].sort((a, b) => a[0] - b[0])) {
    if (!byIdMap.has(id) && n.slugUsable) madeNow.push(make({ id, slug: n.slug }));
    if (faults.has(id)) { records.delete(id); continue; }       // set aside: no record, no hosts
    n.hosts.sort((a, b) => (a.hostname < b.hostname ? -1 : 1));
    records.set(id, freezeRecord(n));
  }
  for (const id of [...records.keys()]) if (!next.has(id)) records.delete(id);
  for (const claim of owners.values()) Object.freeze(claim);
  hostOwners = owners;                // with the records, in the same synchronous step
  const live = all();
  return {
    made: Object.freeze(madeNow),
    left: Object.freeze(before.filter((t) => !live.includes(t))),
    live,
    quarantined: Object.freeze([...faults.entries()].sort((a, b) => a[0] - b[0]).map(([id, rule]) => Object.freeze({ id, rule }))),
    // a tenant set aside has no record at all: its bucket is not a second alert
    bucketFaults: Object.freeze([...bucketFaults.entries()].filter(([id]) => !faults.has(id)).sort((a, b) => a[0] - b[0]).map(([id, rule]) => Object.freeze({ id, rule }))),
    storageBucketFaults: Object.freeze(storageFaults.filter((f) => !faults.has(f.id)).sort((a, b) => a.id - b.id || (a.column < b.column ? -1 : 1)).map((f) => Object.freeze(f))),
  };
}

let registryClaimed = false;

/**
 * The registry's write side — { apply } — for lib/tenantRegistry.js, ONCE:
 * a second call throws, so no other module can register a tenant or rewrite
 * a record in a process whose loader has claimed it (and the callers are
 * sweep-pinned: tests/tenantSpine.sweep.test.js).
 */
function claimRegistry() {
  if (registryClaimed) throw new Error('tenant.claimRegistry: the registry is already claimed');
  registryClaimed = true;
  return Object.freeze({ apply });
}

const OWNER_NONE = Object.freeze({ kind: 'none' });

/**
 * Whose name `host` is, by the last installed load (see WHOSE NAME IS IT in
 * the header): { kind: 'tenant', tenant } | { kind: 'held', tenantId } |
 * { kind: 'none' }. `host` is a name lib/frontDoor.js settled on — never a
 * header read here. Synchronous, no I/O, never throws. With no load
 * installed (MASTER_DATABASE unset) every name is 'none'.
 */
function ownerOfHost(host) {
  if (typeof host !== 'string' || hostOwners.size === 0) return OWNER_NONE;
  const claim = hostOwners.get(host.trim().toLowerCase().replace(/:\d+$/, '').replace(/\.+$/, ''));
  if (!claim) return OWNER_NONE;
  const t = byIdMap.get(claim.tenantId);
  const r = records.get(claim.tenantId);
  // Served only by a tenant whose own row is 'active': a suspended tenant is
  // live (its tokens, its ticks' absence) but its names are held.
  if (claim.active && t && r && r.status === 'active') return Object.freeze({ kind: 'tenant', tenant: t });
  return Object.freeze({ kind: 'held', tenantId: claim.tenantId });
}

/**
 * The registry's ONLY tenant while this process has made exactly one tenant
 * object, else null. For lib/frontDoor.js alone (the request entry: a
 * loopback call that names no tenant is the implicit tenant's only while
 * there is nothing to choose between). Not counted in the no-ambient tally:
 * it is asked where there is never an ambient.
 */
function soleOrNull() {
  return byIdMap.size === 1 ? IMPLICIT : null;
}

/** Run fn(...args) with `tenant` as the ambient tenant; returns what fn returns. */
function run(tenant, fn, ...args) {
  if (!isTenant(tenant)) throw new TypeError('tenant.run: not a tenant from the registry');
  if (typeof fn !== 'function') throw new TypeError('tenant.run: fn must be a function');
  return als.run(tenant, fn, ...args);
}

/** The ambient tenant, or null when the running code is in none. */
function current() {
  return als.getStore() || null;
}

/** The ambient tenant; throws (code NO_TENANT) when there is none. */
function must() {
  const t = als.getStore();
  if (!t) {
    const err = new Error('No tenant in context: this code ran outside tenant.run() — enter it from the request\'s tenant or the job\'s trusted tenant identity');
    err.code = 'NO_TENANT';
    throw err;
  }
  return t;
}

// ── no ambient, one tenant ────────────────────────────────────────────────
// currentOrOnly() is for the two config caches (lib/firmConfig.js,
// lib/publicHosts.js) and for lib/tenantDb.js tenantFor() — one line, the
// last resort of a cache that was handed a db nobody can name a tenant for —
// and for lib/tenantDefaults.js (T8d-1: whose literal default, decided by the
// same call as the cfg() read beside it), and nothing else: the config caches' ~70 requirers read synchronously, some
// from code no request ever entered (module load, a boot step, a timer made
// at load).
//
// It is NOT a default tenant. It answers without an ambient only while the
// registry holds exactly ONE tenant — while there is nothing to choose
// between, so the answer cannot be the wrong tenant's. The day a second
// tenant is registered the same call THROWS NO_TENANT, for every caller, and
// no tenant is ever picked for a caller that named none (invariant 5).
//
// "Holds one" counts tenant OBJECTS EVER MADE in this process, not live
// tenants, and so it never goes back to one (T8a). A second row in ANY
// status — 'provisioning' included — ends the answer for the life of the
// process, from the first load that carries it. Counting live tenants would
// answer the WRONG tenant twice over: code working for a tenant that is still
// being provisioned would be handed the implicit tenant, and so would work still in
// flight for a tenant whose row has just gone. So: INSERTING A `tenants` ROW
// IS THE PRODUCTION SWITCH. Within one refresh (≤ 60 s) every instance throws
// NO_TENANT at every no-ambient site — the list below must be empty, and its
// log proven to fire, BEFORE the first second row is inserted, not before
// that tenant is activated. Instances pick the row up on their own timers, so
// for up to one refresh they differ.
//
// Every such answer is COUNTED by call site, so the list of code that will
// throw on that day exists before it: one log line per NEW site
// (`[tenant] no ambient: <file>:<fn>`), a bounded in-memory tally
// (noAmbientSites()). Finding the site costs a stack capture, so a site is
// looked for on the first calls of each (reader, argument) hint the caller
// passes — cheap to recognise, a Map lookup — and after that on one call in
// SAMPLE_EVERY, which still finds a second site behind a busy hint.
//
// The tally is OFF unless the process turns it on: server.js calls
// countNoAmbient(true) at load, and nothing else does (sweep-pinned). A script
// that loads the config caches is one tenant's by construction and reads
// config bare all day — counting there would only print noise on its stdout.
// Under jest the call is ignored (suites load server.js); a test turns the
// tally on through the test seam.
// (jest's source maps also rename stack frames, so a site's NAME is proven in
// a plain node child: tests/fixtures/noAmbientSites.fixture.js.)
const NO_AMBIENT_MAX_SITES = 200;
const NO_AMBIENT_MAX_HINTS = 500;
const CAPTURE_FIRST = 8;             // stacks captured for the first calls of a hint
const SAMPLE_EVERY = 256;            // then one call in this many
const STACK_DEPTH = 14;
const ROOT = require('path').resolve(__dirname, '..') + require('path').sep;
// Frames that are the mechanism, not the caller.
// taskQueue and hookSpool are here since T7: they ask ambientOrSoleOrNull on
// behalf of whoever enqueues, and that caller is the site to list.
// tenantDb is here since T4: tenantFor() asks on behalf of a cache that was
// handed a db. The site to list is the code that CALLED the cache: the cache
// says where it ends, with its public function (`caller` — frames above it
// are dropped) or its file (`from` — every frame of that file is skipped). A
// cache that says neither is listed itself.
// firmTime is here since T8d-2: firmTz() asks, through firmConfig, on behalf
// of the code that needs the firm's zone.
const OWN_FRAMES = /[\\/]lib[\\/](tenant|tenantDb|firmConfig|firmTime|publicHosts|taskQueue|hookSpool)\.js$/;
const noAmbient = { sites: new Map(), hints: new Map(), overflow: 0, calls: 0 };
let counting = false;

/**
 * `<file relative to the repo>:<function>` of the first frame that is not ours.
 * `entry` is the exported function the read came in through: the capture
 * starts above it, and a function that is NOT on the stack captures nothing
 * (every site then reads `(unknown)`).
 */
function callSite(entry, skipFile) {
  const holder = {};
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = STACK_DEPTH;
  try { Error.captureStackTrace(holder, entry); } finally { Error.stackTraceLimit = limit; }
  for (const line of String(holder.stack || '').split('\n').slice(1)) {
    const m = /^\s*at (?:(.*?) \()?(.*?):\d+:\d+\)?$/.exec(line);
    if (!m) continue;
    const file = m[2];
    if (!file || file.startsWith('node:') || OWN_FRAMES.test(file) || file === skipFile) continue;
    const rel = file.startsWith(ROOT) ? file.slice(ROOT.length) : file;
    return `${rel.replace(/\\/g, '/')}:${m[1] || '<anonymous>'}`;
  }
  return '(unknown)';
}

function noteNoAmbient(hint, entry) {
  noAmbient.calls += 1;
  const key = hint === undefined ? '' : String(hint);
  let seen = noAmbient.hints.get(key);
  if (seen === undefined) {
    if (noAmbient.hints.size >= NO_AMBIENT_MAX_HINTS) { noAmbient.overflow += 1; return; }
    seen = 0;
  }
  seen += 1;
  noAmbient.hints.set(key, seen);
  if (seen > CAPTURE_FIRST && seen % SAMPLE_EVERY !== 0) return;
  const site = typeof entry === 'string' ? callSite(currentOrOnly, entry) : callSite(entry);
  const n = noAmbient.sites.get(site);
  if (n !== undefined) { noAmbient.sites.set(site, n + 1); return; }
  if (noAmbient.sites.size >= NO_AMBIENT_MAX_SITES) { noAmbient.overflow += 1; return; }
  noAmbient.sites.set(site, 1);
  console.log(`[tenant] no ambient: ${site}`);
}

/**
 * The ambient tenant; with none, the registry's ONLY tenant (counted — see
 * above), and a throw (code NO_TENANT) when the registry holds more than one.
 * `hint` names the read cheaply (e.g. 'cfg:email_it'); it only steers when a
 * stack is captured. `entry` (lib/tenantDb.tenantFor and lib/tenantDefaults.js pass one) says
 * where the asker ends: a FUNCTION the read came in through (the site listed
 * is its caller; it must be on the synchronous stack — one that is not lists
 * the read as (unknown)), or a FILE path (the site listed is the first frame
 * outside that file, an `async` frame included).
 */
function currentOrOnly(hint, entry) {
  const t = als.getStore();
  if (t) return t;
  if (byIdMap.size !== 1) {
    const err = new Error(`No tenant in context, and the registry holds ${byIdMap.size} tenants: this read ran outside tenant.run() — enter it from the request's tenant or the job's trusted tenant identity`);
    err.code = 'NO_TENANT';
    throw err;
  }
  if (counting) {
    try { noteNoAmbient(hint, typeof entry === 'function' || typeof entry === 'string' ? entry : currentOrOnly); } catch (_) { /* the tally must never break a read */ }
  }
  return IMPLICIT;
}

/**
 * For lib/taskQueue.js and lib/hookSpool.js ALONE (T7), which must never throw
 * where they ask: the ambient tenant; else, while the registry holds exactly
 * one tenant, that tenant — counted through the same tally as currentOrOnly,
 * under `hint`; else NULL. It is NOT currentOrOnly: with two tenants and no
 * ambient this answers null (the caller then creates no task) where that one
 * throws NO_TENANT. Never throws.
 */
function ambientOrSoleOrNull(hint) {
  const t = als.getStore();
  if (t) return t;
  if (byIdMap.size !== 1) return null;
  if (counting) {
    try { noteNoAmbient(hint, ambientOrSoleOrNull); } catch (_) { /* the tally must never break a caller */ }
  }
  return IMPLICIT;
}

/**
 * Turn the no-ambient tally on (or off) for this process. For server.js, at
 * load. Ignored under jest — see the comment above.
 */
function countNoAmbient(on) {
  if (process.env.JEST_WORKER_ID !== undefined) return;
  counting = !!on;
}

const PROBE_HINT = 'probe:no-ambient';

/**
 * The positive control of the tally (T8c), for ONE caller — the session-key
 * route POST /api/readonly/no-ambient-probe. It makes one real
 * currentOrOnly(PROBE_HINT) call OUTSIDE any ambient (the store is left for
 * that call alone), so the real count and the real `[tenant] no ambient:`
 * line fire exactly as they would for a read that forgot its tenant, and
 * answers what the tally now holds for that hint: { hint, counting, answered
 * (a tenant id, or null), code (null, or NO_TENANT once the registry holds
 * two), hint_calls, site, site_stacks }. `site` is the caller this probe was
 * listed under — null when no stack was captured for this call (after the
 * first calls of a hint only one in SAMPLE_EVERY is) or the tally is off.
 * Nothing else changes state. Never throws.
 */
function probeNoAmbient() {
  let answered = null;
  let code = null;
  let site = null;
  try {
    const t = als.exit(() => currentOrOnly(PROBE_HINT));
    answered = t ? t.id : null;
  } catch (err) {
    code = (err && err.code) || 'error';
  }
  try { site = counting ? callSite(probeNoAmbient) : null; } catch (_) { site = null; }
  const stacks = site === null ? undefined : noAmbient.sites.get(site);
  return {
    hint: PROBE_HINT,
    counting,
    answered,
    code,
    hint_calls: noAmbient.hints.get(PROBE_HINT) || 0,
    site: stacks === undefined ? null : site,
    site_stacks: stacks === undefined ? 0 : stacks,
  };
}

/** The tally so far: { calls, overflow, sites: [[site, stacks seen], …] }, busiest first. A copy. */
function noAmbientSites() {
  return {
    calls: noAmbient.calls,
    overflow: noAmbient.overflow,
    sites: [...noAmbient.sites.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)),
  };
}

// The row rules apply() enforces, for the code that WRITES registry rows
// (services/platform/provisionTenant.js): one copy, so a row provisioning
// accepts is a row a load accepts. Read-only — nothing here registers a tenant.
const rules = Object.freeze({ SLUG_RE, DB_NAME_RE, DB_NAME_MAX, HOST_RE, STATUSES, LIVE_STATUSES, HOST_ROLES, HOST_KINDS, HOST_STATUSES, RESERVED_SLUGS, RESERVED_SLUG_SUFFIX, isReservedSlug, IMPLICIT_ID, PLATFORM_ID, PLATFORM_SLUG, BUCKET_NAME_RE, BUCKET_NAME_MAX, isBucketName, BUCKET_KINDS });

const api = { isTenant, implicit, platform, all, active, byId, record, claimRegistry, ownerOfHost, soleOrNull, run, current, must, currentOrOnly, ambientOrSoleOrNull, countNoAmbient, noAmbientSites, probeNoAmbient };
api.rules = rules;
api.isPlatform = isPlatform;

// Test seam — registers further tenants so a suite can prove two tenants never
// see each other. It is NOT a production path: the export does not exist
// unless jest is running the process (tests/tenant.test.js pins its absence).
if (process.env.NODE_ENV === 'test' && process.env.JEST_WORKER_ID !== undefined) {
  // add: register a tenant — { id, slug } and, optionally, record: its record
  // fields (default: status 'active', nothing else). setRecord: [tenant,
  // fields] replaces a tenant's record; [tenant, null] removes it (its row is
  // gone). countNoAmbient: turn the no-ambient tally on/off (the public
  // countNoAmbient() is ignored under jest). resetNoAmbient: empty the tally.
  api._test = function _test({ add, setRecord, countNoAmbient: count, resetNoAmbient } = {}) {
    if (count !== undefined) counting = !!count;
    if (resetNoAmbient) { noAmbient.sites.clear(); noAmbient.hints.clear(); noAmbient.overflow = 0; noAmbient.calls = 0; }
    if (setRecord) {
      const [t, fields] = setRecord;
      if (!isTenant(t)) throw new TypeError('tenant._test: setRecord takes a registry tenant');
      if (fields === null) records.delete(t.id); else records.set(t.id, freezeRecord(fields));
    }
    if (!add) return null;
    const t = make({ id: add.id, slug: add.slug });
    records.set(t.id, freezeRecord(add.record));
    return t;
  };
}

// Frozen: nothing can swap isTenant or ownerOfHost for a more agreeable one.
module.exports = Object.freeze(api);
