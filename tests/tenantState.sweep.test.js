// tests/tenantState.sweep.test.js
//
/**
 * Tenancy T4b — NEW process-wide state is a decision, not an accident.
 *
 * A source sweep over lib/, routes/, services/, startup/ and server.js for
 * mutable state declared at module scope, in the two shapes every cache T4
 * converted had:
 *   - an EMPTY collection:  const|let|var x = new Map() | Set() | WeakMap() | WeakSet()
 *   - a reassignable:       let x …
 * The list below is EXACT. A slice that adds one of these fails here until it
 * adds its row and says what the state is:
 *   T — tenant data, held by tenant (key, slot or state per tenant id), or a
 *       limiter whose every key goes through lib/rateLimiter.tenantKey
 *   P — the process's own: a client, a test seam, a memo of code or files, a
 *       log-dedup set, a generation counter, a platform (pre-tenant) value,
 *       a bucket keyed by client IP
 *   O — OPEN: holds or throttles by something a tenant owns and is NOT keyed
 *       by tenant. Each O row is named in ref/plans.md, Where P0 stands;
 *       adding one needs the same.
 *
 * WHAT THIS IS NOT. It cannot tell whether a new Map holds database rows: it
 * makes the author classify it, which is the point where the question gets
 * asked. And it does not see state in other shapes — an object literal used
 * as a cache (`const cache = {}`), a collection built with initial entries,
 * state hung on a function or on module.exports, state inside a factory
 * (lib/rateLimiter.makeLimiter's buckets: tests/tenantCaches.sweep.test.js
 * pins how every limiter is keyed), or a class instance. The T rows are the
 * ones T4's suites prove with two tenants; P rows were classified by reading
 * the declaration and its uses, not by a two-tenant test.
 *
 * Run: npx jest tests/tenantState.sweep.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
function walk(dir) {
  const out = [];
  for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) out.push(...walk(rel));
    else if (e.name.endsWith('.js')) out.push(rel);
  }
  return out;
}
const FILES = [...['lib', 'routes', 'services', 'startup'].flatMap(walk), 'server.js'].sort();
const DECL = /^(?:const|let|var) ([A-Za-z_$][\w$]*)\s*=\s*new (?:Map|Set|WeakMap|WeakSet)\(\s*\)|^let ([A-Za-z_$][\w$]*)\s*(?:=|;)/gm;

const STATE = {
  'lib/alertLastResort.js': { lastSentAt: 'P', tenantSentAt: 'T', unsetLogged: 'P' },   // T8d-3: the platform's slot, and one per tenant id (tests/alertLastResort.tenants.test.js)
  'lib/apiKeys.js': { cache: 'T', touched: 'T' },
  'lib/appBuild.js': { mtime: 'P', minCache: 'P', minInflight: 'P', testDb: 'P', viaPlatformDb: 'P' },
  'lib/auth.jwtOrApiKey.js': { lastForcedRefreshAt: 'T' },
  'lib/auth.superuser.js': { hits: 'T', limitCache: 'P' },
  'lib/bookShell.js': { cached: 'P' },
  'lib/caseyPrompt.js': { built: 'P' },
  'lib/caseyWebLookup.js': { defaultsCompiled: 'P' },
  'lib/errorMiddleware.js': { stormState: 'T' },   // T8d-3: keyed `t<id>:<route code>` for every tenant but the implicit one, whose key stays the bare routeKey (tests/alertSplit.twoTenants.test.js)
  'lib/firmConfig.js': { states: 'T', viaTenantDb: 'P' },
  'lib/firmTime.js': { known: 'P' },   // which zone STRINGS are valid — a fact about the runtime, the same for every tenant; never a tenant's zone
  // T8c: overlapAlerted — claiming tenant ids already alerted (the platform's alert, once per process);
  // refusalLogged — the throttle of the gate's own refusal log line
  'lib/frontDoor.js': { lastMode: 'P', warnedAt: 'P', noted: 'P', notShown: 'P', notShownAt: 'P', overlapAlerted: 'P', refusalLogged: 'P' },
  'lib/guestCode.js': { activeTotal: 'P', alertSink: 'P' },   // T8d-3: a resolver asked at each alert, not a handle kept from boot; the alert is the platform's fact — lane, counts, thresholds (tests/guestCodeAlertSink.test.js)
  'lib/healthProbe.js': { last: 'P', inflight: 'P', others: 'T', testDb: 'P', viaPlatformDb: 'P' },
  'lib/hookCredentialHeaders.js': { unions: 'T' },
  'lib/hookSpool.js': { client: 'P', projectIdPromise: 'P' },
  // T8c: nonce — this PROCESS's proof for its calls to itself, the same for every tenant by design
  'lib/loopbackTenant.js': { nonce: 'P' },
  'lib/internal_functions/db.js': { _schemaCache: 'T' },
  // T8b: the control plane's ONE key, read once — it encrypts every tenant's database password, and is no tenant's
  'lib/masterCredentials.js': { state: 'P', key: 'P' },
  // T8d-3: another tenant's budget of operator notices — keyed `t<tenant id>:<kind>`
  // R3: fallback — the notices' fallback in use and what was told of it (a code, times); saidEnv — the value of env
  // OPERATOR_NOTICES last said as not understood. Who the operator is, is no tenant's own fact.
  'lib/operatorNotice.js': { fallback: 'P', saidEnv: 'P', spent: 'T' },
  // R2a: a test seam — a function answering in sinkOwner()'s place, null outside a test (tests/alertSinkOwner.seam.test.js); whose database the sink is, is no tenant's own fact
  // R2c: choosing — sinkOwner() is deciding (a question asked meanwhile is answered the wired tenant); fallback — the
  // fallback in use and what was told of it (a code, times); saidEnv — the value of env ALERT_SINK last said as not
  // understood. One alert sink per process: none is a tenant's own fact
  'lib/platformDb.js': { ownerForTest: 'P', choosing: 'P', fallback: 'P', saidEnv: 'P' },
  'lib/portalCardEngine.js': { _alertedCardKeys: 'T' },
  'lib/publicHosts.js': { states: 'T', loadTimeoutMs: 'P', viaTenantDb: 'P', readers: 'T' },
  // looks — when each tenant's read-only pool was last looked at and what was alerted: a WeakMap keyed by that pool
  'lib/roGrants.js': { looks: 'T' },
  'lib/routeCatalog.js': { cache: 'P' },
  'lib/safeCodeRunner.js': { modulePromise: 'P' },   // the engine module on its capped memory, one per throwaway child; each run gets its own runtime (tests/safeCodeMemory.test.js)
  'lib/taskQueue.js': { client: 'P', projectIdPromise: 'P', warnedOff: 'T', warnedNoTenant: 'P' },
  // T8c: hostOwners — whose name is it, of the one registry
  // implicitBucket — tenant 1's document bucket once env DOC_BUCKET has been judged: the platform's own value, read from the environment
  'lib/tenant.js': { made: 'P', byIdMap: 'P', records: 'P', hostOwners: 'P', implicitBucket: 'P', registryClaimed: 'P', counting: 'P' },
  // T8b: credentials / pools / deniedAlerted are KEYED by tenant id (one entry per tenant, read by that id alone); the rest is the platform's
  'lib/tenantDb.js': { handedOut: 'P', credentials: 'P', pools: 'P', retiring: 'P', deniedAlerted: 'P', noKey: 'P', credentialsClaimed: 'P', retireTimer: 'P', installFailed: 'P' },
  // T8d-1: `${tenant id}:${what}` already logged as having no default
  'lib/tenantDefaults.js': { warned: 'T' },
  // T8a: ONE registry per process — which tenants exist is the platform's, not a tenant's
  // storageAlerts — the same for the uploads and comms-archive buckets (`<column>:<tenant id>` → the rule): alert dedup, never a bucket name
  // bucketAlerts — which document-bucket alerts this process has raised (the column not there yet; a tenant id → the rule): alert dedup, never a bucket name
  'lib/tenantRegistry.js': { hooks: 'P', hooked: 'P', aside: 'P', credentialFaults: 'P', bucketAlerts: 'P', storageAlerts: 'P', implicitRowsAlerted: 'P', noKeyAlerted: 'P', siftFailed: 'P', timer: 'P', inflight: 'P', failures: 'P', quietAlertedAt: 'P', loads: 'P', lastLoadAt: 'P', lastOkAt: 'P', lastErrorCode: 'P', liveCount: 'P', docBucketColumn: 'P', testDb: 'P', viaMaster: 'P' },   // PC2: what health() says about the loading — times, a code, counts; no row of any tenant
  'lib/tickFanOut.js': { failures: 'T' },
  'routes/admin.apiTester.js': { schemaReady: 'T' },
  'routes/admin.dbConsole.js': { schemaReady: 'T' },
  // E1: the sends to the operator in flight in this process — keyed `t<tenant id>:alert:<alert id>` (rateLimiter.tenantKey of the request)
  'routes/admin.systemAlerts.js': { sending: 'T' },
  'routes/api.alertIt.js': { hits: 'T' },
  'routes/api.commTags.js': { createLimited: 'T' },
  'routes/api.commsArchive.js': { purgeLimited: 'T', mintLimited: 'T', searchLimited: 'T', resummarizeLimited: 'T', redoLimited: 'T', failedPw: 'T' },
  'routes/api.mail.js': { sendLimited: 'T' },
  'routes/api.mailProvider.js': { readLimited: 'T', addLimited: 'T', createLimited: 'T' },
  'routes/api.mailboxes.js': { passwordLimited: 'T', receivingLimited: 'T', receivingReadLimited: 'T' },
  'routes/api.phoneComms.js': { sendLimited: 'T' },
  'routes/badge-ask-route.js': { lastWav: 'O' },
  // T8d-1: a one-entry memo of PARSING, keyed by the raw setting string it was parsed from and compared with it on
  // every call, synchronously — equal text gives the equal parse whoever asked, and the default for a blank
  // setting is decided per call (lib/tenantDefaults.js), never stored. Two tenants with different lists re-parse
  // (and re-log) in turn: slower, never wrong.
  'routes/logs.js': { _domainsRaw: 'P', _domainsParsed: 'P' },
  'routes/mailboxIngest.js': { staffRunLimited: 'T' },   // its key IS the request's tenant id: 'staff:' + doorbellTenant.hostTenant(req).id
  'routes/manuals.js': { searchIndexCache: 'P' },
  'routes/pageLanding.js': { rlBuckets: 'P' },
  'routes/videoLanding.js': { TEMPLATE_CACHE: 'P' },
  'services/availabilityService.js': { _freeBusyCache: 'T' },
  'services/brandService.js': { cache: 'T', generation: 'P' },
  'services/calendarService.js': { asked: 'P' },   // the outside calendar's public dates, the same for every firm
  'services/calendarTypeService.js': { _states: 'T', _warnedUnmapped: 'P', _warnedCollisions: 'P' },
  'services/casey/knowledge.js': { cache: 'P' },
  'services/casey/notes.js': { cache: 'T' },
  'services/closedDaysService.js': { asked: 'P' },   // the same dates, and sunsets by ZIP code
  'services/closedHours.js': { known: 'T' },
  'services/commsArchiveService.js': { _storageOverride: 'P' },
  'services/ctaService.js': { patternCache: 'P' },
  'services/documentSourceService.js': { providers: 'P', _configuredBy: 'T' },
  'services/gcsDocumentProvider.js': { _storageOverride: 'P' },   // the test seam for the library client; the bucket NAME is read per call for the handle's tenant, else the ambient one (strict)
  'services/documentSyncService.js': { _inventoryCache: 'T' },
  // NO_SETTING (T8d-1): a sentinel for "the setting is blank", never handed out and never written to
  // _domainsRaw / _domainsSet: as routes/logs.js above
  'services/emailIngestService.js': { NO_SETTING: 'P', _domainsRaw: 'P', _domainsSet: 'P' },
  'services/entitlementService.js': { registryKeys: 'P' },
  'services/esignInlineImageService.js': { _fetch: 'P', _lookup: 'P' },
  'services/esignService.js': { _suffixGenerator: 'P', _logHook: 'P' },
  'services/eventService.js': { _lastGcalAlertAt: 'T' },
  'services/fieldDefReconciler.js': { _slots: 'T' },
  'services/fieldDefService.js': { _genAll: 'P', _gens: 'T', _cache: 'T', _colCache: 'T', _cfColumnWarned: 'P' },
  'services/formPdfService.js': { _logoCache: 'P' },
  'services/hostRouteService.js': { states: 'T', generation: 'P', noTenantLogged: 'P' },
  'services/oauthService.js': { inFlightRefreshes: 'T' },
  'services/pdfRenderService.js': { _puppeteer: 'P', _browser: 'P', _launching: 'P', _idleTimer: 'P', _queue: 'P', _resolvedPath: 'P' },
  'services/phoneIngestService.js': { _firmNumberCache: 'T' },
  // PC2.5: the one schema read out on a pool, a WeakMap keyed by THAT pool, emptied as the read settles (tests/schemaDrift.rules.test.js)
  'services/platform/schemaDrift.js': { readsOut: 'T' },
  // PC2.5 driftCache: a tenant's last schema-drift result (table, column and index names of its schema and tenant 1's, counts), by tenant id, ten minutes, bounded;
  // read only by the platform operator's route on tenant 1 (tests/tenantOverview.rules.test.js)
  'services/platform/tenantOverview.js': { healthInFlight: 'T', driftCache: 'T' },   // PC2: the one health question out on a tenant's pool, a WeakMap keyed by THAT pool (lib/tenantDb.js hands one pool to one tenant), emptied as the read settles (tests/tenantOverview.rules.test.js, and the real pool in tests/tenantOverview.mysql.test.js)
  'services/videoService.js': { _jsonOverlapsSupported: 'O', eventLookupFailing: 'T' },
};

function found() {
  const out = {};
  for (const f of FILES) {
    const names = [...fs.readFileSync(path.join(ROOT, f), 'utf8').matchAll(DECL)].map((m) => m[1] || m[2]);
    if (names.length) out[f] = names;
  }
  return out;
}

test('the sweep reads real files and sees both shapes', () => {
  expect(FILES.length).toBeGreaterThan(300);
  const probe = 'const a = new Map();\nlet b = null;\nlet c;\n  let inner = 1;\nconst d = new Set([1]);\nconst e = {};\nconst f = new WeakMap( );\n';
  expect([...probe.matchAll(DECL)].map((m) => m[1] || m[2])).toEqual(['a', 'b', 'c', 'f']);
});

test('every mutable module-scope declaration is in the list, in order — a new one is classified in the same commit', () => {
  const got = found();
  const want = Object.fromEntries(Object.entries(STATE).map(([f, o]) => [f, Object.keys(o)]));
  expect(got).toEqual(want);
});

test('every row is T, P or O', () => {
  for (const [f, o] of Object.entries(STATE)) for (const [n, c] of Object.entries(o)) expect([f, n, ['T', 'P', 'O'].includes(c)]).toEqual([f, n, true]);
});

test('the OPEN rows are exactly these — one more is a report, one fewer is a conversion', () => {
  const open = [];
  for (const [f, o] of Object.entries(STATE)) for (const [n, c] of Object.entries(o)) if (c === 'O') open.push(`${f}:${n}`);
  expect(open.sort()).toEqual([
    'routes/badge-ask-route.js:lastWav',                 // the last capture, served back to whoever asks
    'services/videoService.js:_jsonOverlapsSupported',   // a fact about ONE database's engine, asked once per process (T4 spec: not in T4b)
  ]);
});
