// tests/tenantSpine.sweep.test.js
//
/**
 * Tenancy P0 — who may reach the tenant spine, and who may open a pool.
 * A source sweep over lib/, routes/, services/, startup/ and server.js. Every
 * list below is EXACT: a slice that adds a consumer edits the list, in the
 * same commit, deliberately. That is the point of the guard.
 *
 * 1. WHO REQUIRES THE SPINE (T1 shipped it dark; T2 and T3 opened it this far):
 *      lib/tenant     ← lib/tenantDb.js, lib/platformDb.js, server.js,
 *                       startup/init.js (the per-tenant boot loop),
 *                       lib/firmConfig.js and lib/publicHosts.js (T3: the two
 *                       config caches, keyed by tenant), lib/frontDoor.js
 *                       (T3: the implicit tenant, by name),
 *                       routes/api.assets.js (T3: re-enters the request's
 *                       tenant in its upload callbacks),
 *                       routes/api.readonly.js (isTenant, for the front-door
 *                       echo's `tenant` field)
 *                       routes/admin.platform.js (PC2: is this request the
 *                       implicit tenant's; it also requires lib/tenantDb for
 *                       a tenant's health read, and lib/tenantRegistry for
 *                       health() and masterDb(), the one door to the
 *                       control-plane pool outside the loader)
 *      lib/tenantDb   ← lib/platformDb.js, server.js, startup/init.js,
 *                       routes/pageLanding.js, routes/api.readonly.js,
 *                       services/reportService.js, lib/firmConfig.js,
 *                       lib/publicHosts.js, lib/hookCredentialHeaders.js
 *                       (T4: tenantFor, whose union of header names),
 *                       lib/roGrants.js (tenantOf: whose read-only grants an
 *                       alert is about)
 *      lib/platformDb ← server.js, startup/init.js, lib/responseObserver.js,
 *                       lib/errorMiddleware.js, lib/appBuild.js (T3: the
 *                       build floor is a platform value), lib/healthProbe.js
 *                       (GET /api/healthz: is the platform database up),
 *                       lib/operatorNotice.js (T8d-3: a notice to the
 *                       platform operator is sent through the operator's
 *                       database — the wired tenant's by wiredDb(), or since
 *                       R3 the platform tenant's as platformNow() hands it),
 *                       lib/roGrants.js (its own alerts)
 * 2. WHO READS THE AMBIENT: tenant.current() / must() — only
 *    lib/tenantDb.js, in tenantFor() (T4: the one "tenant of this handle"
 *    helper; services/reportService.js reportTenant() calls it strictly and
 *    no longer requires lib/tenant); tenant.currentOrOnly()
 *    (T3) — only the two config caches, lib/firmConfig.js and
 *    lib/publicHosts.js, and (T4) tenantFor()'s last line, on the exact lines
 *    listed, and never inside a loader. lib/platformDb.js never does — the
 *    tenant is an argument, or the implicit one by name. The no-ambient tally is turned
 *    on by server.js alone (tenant.countNoAmbient).
 * 3. WHO READS req.tenant — the handle that needs no require — line by line:
 *    routes/pageLanding.js (its pool lookup), lib/brandedPage.js (its pool
 *    lookup, for the one page sent before req.db exists), routes/api.readonly.js (the
 *    read-only pool, twice, the two pools of its grants look, and the
 *    front-door echo's `tenant` field),
 *    lib/responseObserver.js and
 *    lib/errorMiddleware.js (the alert's context), routes/api.assets.js (the
 *    re-entry), and since T6 the token sites: every mint, verify and MAC
 *    route hands its request's tenant to lib/tokenTenant.js or to a function
 *    that takes one (the lines in PROP_READERS; which call takes it is
 *    tests/tokenTenant.sweep.test.js). No other `.tenant`
 *    property, ['tenant'] key or `{ tenant } = req` exists.
 * 4. WHO REQUIRES A POOL MODULE (startup/db, dbReadonly, dbReport): only
 *    lib/tenantDb.js (and startup/dbReport.js its own read-only fallback).
 *    server.js requires none and holds no pool.
 *    T8b: WHO BUILDS A POOL — lib/dbPoolFactory.js, required by those three
 *    startup modules and lib/tenantDb.js alone; mysql2's createPool is called
 *    there and in startup/dbMaster.js, nowhere else under lib/ routes/
 *    services/ startup/. A tenant's credentials come from lib/tenantRegistry.js
 *    alone (tenantDb.claimCredentials), the cipher (lib/masterCredentials.js)
 *    is required by those two, and its key env is named in that one file.
 *    PLATFORM CONFIG (T3, H1): firmConfig.platformCfg() has four callers,
 *    lib/frontDoor.js and the three readers of the operator's two process
 *    switches (lib/job_executor.js, routes/api.hooks.js,
 *    routes/pageLanding.js); the three front_door_* keys are named by three files;
 *    and no test or script reads one through cfg() — it throws, and a gated
 *    suite CI skips would hide that.
 * 5. TESTS: a test that calls one of the four factories whose default is a
 *    real lookup (pageHostMiddleware, responseObserver, errorMiddleware,
 *    startup/init) either names every lookup in the call or mocks the pool
 *    modules that default could create. See the limits at the test.
 *
 * 6. T7 (doorbells and ticks): lib/taskQueue.js and lib/hookSpool.js require
 *    lib/tenant for ONE call, tenant.ambientOrSoleOrNull() — whose task it is;
 *    lib/doorbellTenant.js asks lib/tokenTenant.js (ofHolder) for the request's
 *    tenant behind every task check and both ticks, and raises on the platform sink; lib/tickFanOut.js
 *    runs a tick per registry tenant (tenant.all / run, tenantDb.getDb) and
 *    raises there too. Who calls what, and the handlers' list, is
 *    tests/doorbellTenant.sweep.test.js.
 *
 * 7. T8c (the resolver): there is no resolveHost. lib/tenant.ownerOfHost is
 *    called by lib/frontDoor.js alone and soleOrNull by it (tenantVerdict — the
 *    gate and the entry), by lib/platformDb.js and, for the boot grace of its
 *    fallback, by lib/operatorNotice.js (R3); the entry, frontDoor.tenantEntry, by server.js alone;
 *    lib/loopbackTenant.js headersFor by the three loopback callers alone, each
 *    of which fetches 127.0.0.1 and nothing else; tenant.probeNoAmbient by
 *    routes/api.readonly.js alone.
 *
 * Mutation-checked by jest exit code (T1 and T2 reports; T8c's rows in its report).
 *
 * Run: npx jest tests/tenantSpine.sweep.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DIRS = ['lib', 'routes', 'services', 'startup'];

// A require / import of a module whose last path segment is tenant, tenantDb or platformDb.
const REQ = /(?:require|import)\s*\(\s*['"`]([^'"`]*\/)?(tenant|tenantDb|platformDb)(?:\.js)?['"`]\s*\)/g;
// import … from '…/tenant'
const FROM = /from\s+['"`]([^'"`]*\/)?(tenant|tenantDb|platformDb)(?:\.js)?['"`]/g;

const REQUIRERS = {
  // T8c: lib/loopbackTenant.js (isTenant: who a self-call may be made for), routes/api.readonly.js (also the no-ambient probe)
  // R0: services/platform/migrateTenants.js and tenantOverview.js read rules.IMPLICIT_ID alone (which tenant is the environment-wired one)
  // T8d-5: services/platform/schemaDrift.js reads rules.IMPLICIT_ID alone, for the reference's name in its texts
  // R1: routes/api.firmData.js asks isPlatform(req.tenant) alone (the shell's `platform` fact)
  // H1: lib/roGrants.js asks implicit() alone (whose read-only credential is the environment's)
  tenant: ['lib/alerting.js', 'lib/doorbellTenant.js', 'lib/firmConfig.js', 'lib/frontDoor.js', 'lib/hookSpool.js', 'lib/loopbackTenant.js', 'lib/operatorNotice.js', 'lib/platformDb.js', 'lib/publicHosts.js', 'lib/roGrants.js', 'lib/taskQueue.js', 'lib/tenantDb.js', 'lib/tenantDefaults.js', 'lib/tenantRegistry.js', 'lib/tickFanOut.js', 'lib/tokenTenant.js', 'routes/admin.apiKeys.js', 'routes/admin.platform.js', 'routes/api.assets.js', 'routes/api.firmData.js', 'routes/api.readonly.js', 'server.js', 'services/fieldDefReconciler.js', 'services/platform/migrateTenants.js', 'services/platform/provisionTenant.js', 'services/platform/schemaDrift.js', 'services/platform/tenantOverview.js', 'startup/init.js'],
  // TB2: routes/api.assets.js, routes/api.videos.js, services/storageService.js (uploadsBucketFor) and services/commsArchiveService.js (archiveBucketFor): whose bucket, from the registry
  tenantDb: ['lib/alerting.js', 'lib/brandedPage.js', 'lib/firmConfig.js', 'lib/hookCredentialHeaders.js', 'lib/internal_functions/db.js', 'lib/platformDb.js', 'lib/portalCardEngine.js', 'lib/publicHosts.js', 'lib/roGrants.js', 'lib/tenantRegistry.js', 'lib/tickFanOut.js', 'routes/admin.apiKeys.js', 'routes/admin.apiTester.js', 'routes/admin.dbConsole.js', 'routes/admin.platform.js', 'routes/api.assets.js', 'routes/api.readonly.js', 'routes/api.videos.js', 'routes/pageLanding.js', 'server.js', 'services/availabilityService.js', 'services/brandService.js', 'services/calendarTypeService.js', 'services/casey/notes.js', 'services/commsArchiveService.js', 'services/documentSourceService.js', 'services/documentSyncService.js', 'services/eventService.js', 'services/fieldDefReconciler.js', 'services/fieldDefService.js', 'services/gcsDocumentProvider.js', 'services/hostRouteService.js', 'services/oauthService.js', 'services/phoneIngestService.js', 'services/reportService.js', 'services/storageService.js', 'services/videoService.js', 'startup/init.js'],
  // T8a: lib/tenantRegistry.js raises its own alerts there (a load that failed, a tenant that left) — codes and ids only
  // T8b: lib/tenantDb.js raises its own (a refused account, an unusable credential, a retired pool cut) — code, tenant id, role
  // T8c: lib/frontDoor.js raises one alert there (a name tenant 1 and another tenant both hold) — ids only
  // lib/roGrants.js raises its own there (an object withheld that is not on the list, an account that holds too much) — table names, tenant id
  platformDb: ['lib/alerting.js', 'lib/appBuild.js', 'lib/doorbellTenant.js', 'lib/errorMiddleware.js', 'lib/frontDoor.js', 'lib/guestCode.js', 'lib/healthProbe.js', 'lib/operatorNotice.js', 'lib/responseObserver.js', 'lib/roGrants.js', 'lib/tenantDb.js', 'lib/tenantRegistry.js', 'lib/tickFanOut.js', 'server.js', 'startup/init.js'],
};

// A require of one of the pool modules, any spelling of the path: the three tenant pools and (T8a) the
// control-plane pool startup/dbMaster.
const POOL_REQ = /(?:require|import)\s*\(\s*['"`][^'"`]*startup\/(db|dbReadonly|dbReport|dbMaster)(?:\.js)?['"`]\s*\)/g;
// …and, from inside startup/ itself, the sibling form require('./db').
const POOL_REQ_SIBLING = /(?:require|import)\s*\(\s*['"`]\.\/(db|dbReadonly|dbReport|dbMaster)(?:\.js)?['"`]\s*\)/g;
const POOL_REQUIRERS = {
  // lib/tenantDb.js ALONE (T3 removed lib/firmConfig.js's and lib/publicHosts.js's lazy captures).
  db: ['lib/tenantDb.js'],
  dbReadonly: ['lib/tenantDb.js', 'startup/dbReport.js'],     // dbReport's own fallback to the read-only pool
  dbReport: ['lib/tenantDb.js'],
  // T8a: the registry's own pool — the loader alone, lazily, and only when MASTER_DATABASE is set.
  // Not a tenant's pool: lib/tenantDb.js never hands it out.
  dbMaster: ['lib/tenantRegistry.js'],
};

// req.tenant readers: file → the exact code lines (trimmed) that name a .tenant property.
const PROP_READERS = {
  'routes/pageLanding.js': [
    'function pageHostMiddleware({ readyWaitMs = HOSTS_READY_WAIT_MS, getDb = (req) => tenantDb.getDb(req.tenant), query } = {}) {',
  ],
  // a brand's address asking for /docReq is answered before req.db exists (lib/shellFraming.js publicPage), as the landing pages are
  'lib/brandedPage.js': [
    "async function render(req, filePath, { getDb = (r) => require('./tenantDb').getDb(r.tenant) } = {}) {",
  ],
  'routes/api.readonly.js': [
    'db: req.db, roDb: () => tenantDb.getRoDb(req.tenant),',
    'const poolsOf = (req) => ({ db: tenantDb.getDb(req.tenant), roDb: () => tenantDb.getRoDb(req.tenant) });',
    'db: req.db, roDb: () => tenantDb.getRoDb(req.tenant),',
    'host_kind: frontDoor.kindOfHostFor(req.tenant, host),',   // the kind of the host among the hosts of the tenant the request was entered as
    'tenant: tenant.isTenant(req.tenant) ? { id: req.tenant.id, slug: req.tenant.slug } : null,',
  ],
  // og:url / canonical name a host only when it is one of the request's OWN tenant's (lib/frontDoor.js kindOfHostFor)
  'lib/shellMeta.js': [
    'const kind = frontDoor.kindOfHostFor(req.tenant, host);',
  ],
  // T8d-3: one place raises a 5xx for both emitters (raise5xx) — whose request it was decides what the platform sink is told
  'lib/errorMiddleware.js': [
    'const tenantOfReq = (req) => (req.tenant ? { id: req.tenant.id, slug: req.tenant.slug } : null);',
    'const who = sink.about(req.tenant);',
    "sink.raise(req.tenant, verdict === 'final' ? suppressed : full, coded, seams);",
  ],
  // E2: a superuser-only setting's step-up — the elevation token is judged against the request's tenant
  'routes/api.appSettings.js': [
    "if (stepupEnabled() && !verifyElevationToken(req.headers['x-su-elevation'], req.auth.userId, req.tenant)) {",
  ],
  // T3: the upload's busboy callbacks run in the connection's context — the route re-enters the tenant itself
  'routes/api.assets.js': [
    'const inTenant = (fn) => (...args) => (req.tenant ? tenant.run(req.tenant, fn, ...args) : fn(...args));',
  ],
  // T6: a token or MAC is judged against the request's tenant, handed in by name (lib/tokenTenant.js;
  // which call takes it is tests/tokenTenant.sweep.test.js)
  'lib/tokenTenant.js': [
    'const t = holder == null ? undefined : holder.tenant;',
  ],
  'lib/auth.superuser.js': [
    'if (verifyElevationToken(req.headers["x-su-elevation"], req.auth.userId, req.tenant)) {',
  ],
  // T4: the caches that answer per tenant are handed the request's tenant by name — the machine-key
  // lookup (auth, and the self-revoke page), the key mint and scope edit (tick.fanout is judged by
  // it), the hook receiver's credential-header union; lib/tenantDb.tenantFor reads the tenant its
  // caller named off its options
  'lib/auth.jwtOrApiKey.js': [
    'const rec = await apiKeys.lookup(req.db, apiKey, req.tenant);',
    'await fc.prime(req.tenant);',
  ],
  'lib/tenantDb.js': [
    'const named = opts && opts.tenant !== undefined && opts.tenant !== null ? opts.tenant : null;',
  ],
  // PC2, R1: the platform operator's routes exist on the platform tenant alone — the one question asked of the request's tenant
  'routes/admin.platform.js': [
    'if (tenant.isPlatform(req.tenant)) return next();',
  ],
  // R1: the shell's `platform` fact — the same question, for what the launcher offers
  'routes/api.firmData.js': [
    'platform: tenant.isPlatform(req.tenant)',
  ],
  'routes/admin.apiKeys.js': [
    'const out = await apiKeys.createKey(req.db, label, req.auth.userId, req.body?.scopes, req.body?.ttlMinutes, req.tenant);',
    'const { before, after } = await apply(req.db, id, req.body || {}, req.tenant);',
    'const { hadPrevious } = await rotateInternal(req.db, req.tenant);',
  ],
  'routes/api.hooks.js': [
    'headers: stripSensitiveHeaders(req.headers, hook, await configuredHeaderNames(db, req.tenant)),',
  ],
  'routes/api.keySelfRevoke.js': [
    'const rec = await apiKeys.lookup(req.db, machine, req.tenant);',
  ],
  'routes/admin.elevate.js': [
    'const token = mintElevationToken(req.auth.userId, req.tenant, passwordVersion);',
  ],
  'routes/api.documents.js': [
    'const claim = tickets.verify(b.ticket, req.tenant);   // throws 400 on anything wrong',
  ],
  'routes/api.mail.js': [
    "&& !(!stepupEnabled() || verifyElevationToken(req.headers['x-su-elevation'], uid, req.tenant))) {",
    "&& !(!stepupEnabled() || verifyElevationToken(req.headers['x-su-elevation'], uid, req.tenant))) {",
  ],
  'routes/api.mailboxes.js': [
    "return !stepupEnabled() || verifyElevationToken(req.headers['x-su-elevation'], req.auth.userId, req.tenant);",
  ],
  'routes/api.codeBox.js': [
    "if (stepupEnabled() && !verifyElevationToken(req.headers['x-su-elevation'], me, req.tenant)) {",
  ],
  'routes/api.mcpOauthConnections.js': [
    "if (!stepupEnabled() || verifyElevationToken(req.headers['x-su-elevation'], req.auth.userId, req.tenant)) return true;",
  ],
  'routes/api.mcpOauthConsent.js': [
    "const elevated = needsStepup ? elevationPasswordVersion(req.headers['x-su-elevation'], userId, req.tenant) : null;",
  ],
  'routes/api.phoneComms.js': [
    "return !stepupEnabled() || verifyElevationToken(req.headers['x-su-elevation'], req.auth.userId, req.tenant);",
  ],
  'routes/booking.js': [
    'sig: signTs(ts, req.tenant),',
    'if (!Number.isFinite(ts) || !sigValid(ts, body.sig, req.tenant)) {',
  ],
  'routes/mcp.js': [
    "db: req.db, app: req.app, auth: req.auth, tenant: req.tenant, rawKey: req.get('x-readonly-api-key'), ip: req.ip || null,",
    "db: req.db, app: req.app, auth: req.auth, tenant: req.tenant, ip: getClientIp(req) || null,   // the address the audit rows use (front-door aware)",
  ],
  'routes/portal.auth.js': [
    'identifier, pin, trustDevice, ip, tenant: req.tenant,',
  ],
  // storage-seam D5c-2d: a client's upload ticket is checked against the request's tenant (lib/uploadTicket.js verify)
  'routes/api.checklists.js': [
    "({ entry: keyedFile } = await uploadKeys.presented(req.db, req.tenant, ticket, { door: 'docreq', caseId: kase.case_id }));",
    "const keyedFiles = await uploadKeys.presentedAll(req.db, req.tenant, tickets, { door: 'docreq', caseId: kase.case_id });",
  ],
  'routes/portal.docs.js': [
    'ticket === undefined ? { batch, file, comment } : { batch, file, comment, ticket, tenant: req.tenant },',
    '(ctx.tickets ? portalDocs.sendUploadNotifications(req.db, ctx, { tenant: req.tenant }) : portalDocs.sendUploadNotifications(req.db, ctx))',
  ],
  'services/casey/loop.js': [
    'const cb = contextBlock({ auth, headers: ctx.headers, tenant: ctx.tenant, now: now(), context: sanitizeContext(context) });',
  ],
  'services/casey/tools/index.js': [
    'tenant: req.tenant,   // T6: an elevation token is judged against the tenant of the request',
  ],
  'services/casey/tools/whoami.js': [
    "const elevated = su && (!stepupEnabled() || verifyElevationToken((ctx.headers || {})['x-su-elevation'], auth.userId, ctx.tenant));",
  ],
  // T8c: the registry's answer for a name ({ kind: 'tenant', tenant }) and the entry's verdict — not a
  // request's property; the entry HANDS server.js the tenant, and server.js sets req.tenant
  'lib/frontDoor.js': [
    "return owner.kind === 'tenant' ? owner.tenant.id : owner.tenantId;",
    "return { kind: 'tenant', tenant: owner.tenant, via: 'host' };",
    "if (first.kind === 'implicit' || (first.kind === 'tenant' && first.tenant === registry().implicit())) return enter(first.tenant);",
    'const t = verdict.tenant;',
    "if (again.kind !== 'tenant' || again.tenant !== t) return unavailable('tenant_changed_while_waiting', t);",
  ],
  // T8c: the three loopback callers say whose call it is (lib/loopbackTenant.js)
  'services/casey/tools/api_get.js': [
    'Object.assign(headers, loopbackTenant.headersFor(ctx.tenant));   // T8c: whose call this is — nothing when ctx names no registry tenant',
  ],
  'services/casey/tools/issueReportPost.js': [
    'Object.assign(headers, loopbackTenant.headersFor(ctx.tenant));   // T8c: whose call this is — nothing when ctx names no registry tenant',
  ],
  'services/mcp/tools.js': [
    'Object.assign(headers, loopbackTenant.headersFor(ctx.tenant));   // T8c: whose call this is — nothing when ctx names no registry tenant',
  ],
  // MCP OAuth P1b-5: the internal token of a connection's loopback read is minted for the request's tenant
  'services/mcp/grantTools.js': [
    "return { ...ctx, headers: { authorization: `Bearer ${mint(ctx.auth, ctx.tenant)}`, 'user-agent': String(ctx.userAgent || 'yisracase-mcp').slice(0, 255) } };",
  ],
};
// Files that may NAME req.tenant in comments (checked line by line; code lines there still count).
const PROP_IN_COMMENTS = ['lib/tenant.js', 'lib/tokenTenant.js', 'lib/platformDb.js', 'lib/responseObserver.js', 'lib/errorMiddleware.js', 'routes/pageLanding.js', 'routes/api.readonly.js', 'services/reportService.js'];

function walk(dir, out) {
  for (const ent of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    if (ent.name === 'node_modules') continue;
    const rel = dir + '/' + ent.name;
    if (ent.isDirectory()) walk(rel, out);
    else if (/\.(js|cjs|mjs)$/.test(ent.name)) out.push(rel);
  }
  return out;
}

// The handle that needs no require: a `.tenant` property, a ['tenant'] key, or
// `tenant` destructured out of a request.
const PROP = [
  /\.\s*tenant\b/,
  /\[\s*['"`]tenant['"`]\s*\]/,
  /\{[^{}]*\btenant\b[^{}]*\}\s*=\s*(?:req|request)\b/,
];
const propRead = (line) => PROP.some((re) => re.test(line));
const isCommentLine = (line) => /^\s*(\/\/|\*|\/\*)/.test(line);

function sweep() {
  const files = [...DIRS.flatMap((d) => walk(d, [])), 'server.js'];
  const found = { tenant: [], tenantDb: [], platformDb: [], prop: {}, pools: { db: [], dbReadonly: [], dbReport: [], dbMaster: [] } };
  for (const rel of files) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    if (rel !== 'server.js') {
      const commentsOk = PROP_IN_COMMENTS.includes(rel);
      src.split('\n').forEach((line) => {
        if (!propRead(line)) return;
        if (commentsOk && isCommentLine(line)) return;
        (found.prop[rel] = found.prop[rel] || []).push(line.trim());
      });
    }
    for (const re of rel.startsWith('startup/') ? [POOL_REQ, POOL_REQ_SIBLING] : [POOL_REQ]) {
      re.lastIndex = 0;
      let pm;
      while ((pm = re.exec(src))) {
        if (!found.pools[pm[1]].includes(rel)) found.pools[pm[1]].push(rel);
      }
    }
    for (const re of [REQ, FROM]) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(src))) {
        if (!found[m[2]].includes(rel)) found[m[2]].push(rel);
      }
    }
  }
  return { files, found };
}

const { files, found } = sweep();

test('the sweep reads the tree it claims to (not an empty walk)', () => {
  expect(files.length).toBeGreaterThan(300);
  for (const must of ['lib/tenant.js', 'lib/tenantDb.js', 'lib/frontDoor.js', 'routes/api.hooks.js', 'services/hookService.js', 'startup/init.js', 'startup/db.js', 'server.js']) {
    expect(files).toContain(must);
  }
  // nested directories are walked
  expect(files.some((f) => f.split('/').length > 2)).toBe(true);
});

test('the patterns see every way of loading the module', () => {
  const hit = (s) => { REQ.lastIndex = 0; FROM.lastIndex = 0; return REQ.test(s) || FROM.test(s); };
  for (const s of [
    "require('./tenant')", 'require("../lib/tenant")', "require('../../lib/tenant.js')", "require( '../lib/tenantDb' )",
    'require(`../lib/tenant`)', "await import('../lib/tenant.js')", "import t from '../lib/tenantDb.js'",
  ]) expect(hit(s)).toBe(true);
  for (const s of ["require('./tenantish')", "require('../lib/multitenant')", "require('./tenants')", "'../lib/tenant'"]) {
    expect(hit(s)).toBe(false);
  }
});

test.each(Object.keys(REQUIRERS))('lib/%s is required by exactly the listed files', (mod) => {
  expect(found[mod].sort()).toEqual(REQUIRERS[mod]);
});

test.each(Object.keys(POOL_REQUIRERS))('startup/%s is required by exactly the listed files — a pool is opened nowhere else', (mod) => {
  expect(found.pools[mod].sort()).toEqual(POOL_REQUIRERS[mod]);
});

test('the pool pattern sees every spelling of the path, and only the three pool modules', () => {
  const hit = (s) => { POOL_REQ.lastIndex = 0; return POOL_REQ.test(s); };
  for (const s of ['require("./startup/db")', "require('../startup/db')", "require('../../startup/dbReadonly.js')", 'require(`../startup/dbReport`)', "await import('../startup/db.js')"]) {
    expect([s, hit(s)]).toEqual([s, true]);
  }
  for (const s of ["require('./startup/init')", "require('../lib/dbTarget')", "require('../startup/dbx')", "'../startup/db'", "require('./db')"]) {
    expect([s, hit(s)]).toEqual([s, false]);
  }
  const sib = (s) => { POOL_REQ_SIBLING.lastIndex = 0; return POOL_REQ_SIBLING.test(s); };
  expect(sib('require("./dbReadonly")')).toBe(true);
  expect(sib("require('./db')")).toBe(true);
  expect(sib("require('./dbTarget')")).toBe(false);
  // the sibling form is really found where it exists today
  expect(found.pools.dbReadonly).toContain('startup/dbReport.js');
});

test('server.js requires no pool module and holds no pool: no `db` binding, no startup/db text at all', () => {
  const src = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  expect(src).not.toMatch(/startup\/db/);
  expect(src).not.toMatch(/\b(const|let|var)\s+(db|pool)\b/);
  const code = src.split('\n').filter((l) => !isCommentLine(l)).join('\n');
  // the only `db` left in code is the property req.db (and the words of a boot log line)
  expect(code.match(/(?<![.\w"])db\b/g)).toBeNull();
  expect(code.match(/\(db\)|\(db,/g)).toBeNull();
});

test('the property patterns see every way of reading the tenant off a request', () => {
  for (const s of [
    'const t = req.tenant;', 'getDb(req.tenant)', 'request.tenant.id', 'ctx.req . tenant', "req['tenant']", 'req["tenant"]',
    'const { tenant } = req;', 'const { db, tenant: t } = req;', 'let { tenant, body } = request;', 'res.locals.tenant',
  ]) expect([s, propRead(s)]).toEqual([s, true]);
  for (const s of ["const tenant = require('./tenant');", 'tenant.run(t, fn)', 'x.tenants', 'x.tenantId', 'const { tenant } = opts;', "'req.tenants'"]) {
    expect([s, propRead(s)]).toEqual([s, false]);
  }
  expect(isCommentLine(' * run(req.tenant, …)')).toBe(true);
  expect(isCommentLine('  // req.tenant')).toBe(true);
  expect(isCommentLine('  x = req.tenant; // why')).toBe(false);
});

test('req.tenant (or any .tenant property) is read by exactly the listed lines under lib/ routes/ services/ startup/', () => {
  expect(found.prop).toEqual(PROP_READERS);
  // the comment allowance is not dead: lib/tenant.js names it, in comments only
  const header = fs.readFileSync(path.join(ROOT, 'lib/tenant.js'), 'utf8').split('\n');
  expect(header.some((l) => isCommentLine(l) && propRead(l))).toBe(true);
  expect(found.prop['lib/tenant.js']).toBeUndefined();
});

test('the ambient is read by lib/tenantDb.js alone, in tenantFor() — and services/reportService.js asks it strictly, first', () => {
  const readers = [];
  for (const rel of files) {
    if (rel === 'lib/tenant.js') continue;
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    if (!REQUIRERS.tenant.includes(rel)) continue;
    const code = src.split('\n').filter((l) => !isCommentLine(l)).join('\n');
    const hits = code.match(/\btenants?\.(current|must)\s*\(/g);
    if (hits) readers.push([rel, hits]);
  }
  // T8d-3: server.js's two process guards read it too — a guard has no request and no handle, and what the
  // platform sink may be told depends on whose work the fault surfaced in (lib/platformDb.js about())
  expect(readers).toEqual([['lib/tenantDb.js', ['tenants.current(', 'tenants.must(']], ['server.js', ['tenant.current(', 'tenant.current(']]]);
  const tdb = fs.readFileSync(path.join(ROOT, 'lib/tenantDb.js'), 'utf8');
  const helper = tdb.slice(tdb.indexOf('function tenantFor(handle, what, opts) {'), tdb.indexOf('\n}\n', tdb.indexOf('function tenantFor(handle, what, opts) {')));
  expect(helper).toMatch(/const ambient = tenants\.current\(\);/);
  // the last resort, one line: strict → must(), else the counted one-tenant answer
  expect(helper).toMatch(/return opts && opts\.strict \? tenants\.must\(\) : tenants\.currentOrOnly\('tenantFor:' \+ what, opts && \(opts\.caller \|\| opts\.from\)\);$/);
  expect(tdb.match(/\btenants\.(current|must|currentOrOnly)\s*\(/g)).toHaveLength(3);
  const svc = fs.readFileSync(path.join(ROOT, 'services/reportService.js'), 'utf8');
  const fn = svc.slice(svc.indexOf('function reportTenant(db) {'), svc.indexOf('\n}\n', svc.indexOf('function reportTenant(db) {')));
  expect(fn).toBe('function reportTenant(db) {\n  return tenantDb.tenantFor(db, "reportService.execute", { strict: true });');
  expect(svc).not.toMatch(/require\(["']\.\.\/lib\/tenant["']\)/);
  // and execute asks it FIRST — before its first await
  expect(svc).toMatch(/async function execute\(db, opts = \{\}\) \{\n  const forTenant = reportTenant\(db\);/);
});

// ─────────────────────────────────────────────────────────────────────────────
// T3: the config caches. currentOrOnly() — the ambient, or the registry's only
// tenant — is for lib/firmConfig.js and lib/publicHosts.js alone, at the
// exact lines below; their LOADERS take the tenant as an argument and read no
// ambient (a single-flight load runs in its first caller's context).
const codeOf = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8').split('\n').filter((l) => !isCommentLine(l)).join('\n');
const between = (code, from, to) => {
  const a = code.indexOf(from);
  const b = code.indexOf(to, a + from.length);
  if (a < 0 || b < 0) throw new Error(`not found: ${a < 0 ? from : to}`);
  return code.slice(a, b);
};

test('tenant.currentOrOnly is called by the two config caches, tenantDb.tenantFor, tenantDefaults and operatorNotice alone, at exactly these lines', () => {
  const callers = {};
  for (const rel of files) {
    if (rel === 'lib/tenant.js') continue;
    const lines = codeOf(rel).split('\n').filter((l) => /currentOrOnly/.test(l)).map((l) => l.trim());
    if (lines.length) callers[rel] = lines;
  }
  expect(callers).toEqual({
    'lib/firmConfig.js': [
      "return valueFor(tenant.currentOrOnly('cfg:' + key), key);",
      "const who = t === undefined ? tenant.currentOrOnly('cfg:' + key) : mustBeTenant(t);",   // rowState — lib/firmTime.js's door (T8d-2)
      "return tenant.currentOrOnly('cfg:callerIsWired') === tenant.implicit();",   // H1: the legacy code path is the wired tenant's alone
      "stateOf(t === undefined ? tenant.currentOrOnly('cfg.invalidate') : mustBeTenant(t)).cacheAt = 0;",
      "const who = t === undefined ? tenant.currentOrOnly('cfg.prime') : mustBeTenant(t);",
      "const who = t === undefined ? tenant.currentOrOnly('cfg.ensureLoaded') : mustBeTenant(t);",
      "const who = t === undefined ? tenant.currentOrOnly('cfg.dbHandle') : mustBeTenant(t);",
    ],
    'lib/publicHosts.js': [
      "ambient[name] = (...args) => forTenant(tenant.currentOrOnly('hosts:' + name))[name](...args);",
      "ambient[name] = (t) => forTenant(t === undefined ? tenant.currentOrOnly('hosts:' + name) : t)[name]();",
    ],
    // T4: the last resort of a cache that was handed a db nobody can name a tenant for
    'lib/tenantDb.js': [
      "return opts && opts.strict ? tenants.must() : tenants.currentOrOnly('tenantFor:' + what, opts && (opts.caller || opts.from));",
    ],
    'lib/operatorNotice.js': ["const t = tenant.currentOrOnly('operatorNotice', asOperator);"],   // T8d-3: whose notice it is — the operator's own, or another tenant's to name
    // T8d-1: whose literal default — the same call as the cfg() read beside the literal
    'lib/tenantDefaults.js': [
      "return tenant.currentOrOnly('default:' + what, entry);",
    ],
  });
});

test('the loaders take the tenant as an argument: no ambient read inside refresh(t), its callbacks, or any reader bound to a tenant', () => {
  const AMBIENT = /\b(current|must|currentOrOnly)\s*\(/;
  const fc = codeOf('lib/firmConfig.js');
  const fcLoader = between(fc, 'function refresh(t) {', 'function cfg(key) {');
  expect(fcLoader).toContain('db = st.db || tenantDb.getDb(t);');
  expect(fcLoader).toContain('function valueFor(t, key) {');
  expect(fcLoader).not.toMatch(AMBIENT);
  // platformCfg names the implicit tenant; it never asks who is calling
  expect(between(fc, 'function platformCfg(key) {', '\n}\n')).toContain('return valueFor(tenant.implicit(), key);');
  expect(between(fc, 'function platformCfg(key) {', '\n}\n')).not.toMatch(AMBIENT);
  const ph = codeOf('lib/publicHosts.js');
  const phLoader = between(ph, 'function refresh(t) {', 'const READER_NAMES = [');
  expect(phLoader).toContain('db = st.db || tenantDb.getDb(t);');
  expect(phLoader).toContain('function readersFor(t) {');
  expect(phLoader).toContain('function forTenant(t) {');
  expect(phLoader).not.toMatch(AMBIENT);
  // and neither file holds module-level cache state any more
  for (const code of [fc, ph]) expect(code).not.toMatch(/^let (cache|cacheAt|inflight|dbRef|appCache|portalCache|firstDone)\b/m);
});

test('the front door reads PLATFORM config by name: platformCfg and forTenant(implicit) — never cfg(), never an ambient host reader', () => {
  const fd = codeOf('lib/frontDoor.js');
  expect(fd).not.toMatch(/\.cfg(List|Json)?\s*\(/);
  expect(fd).not.toMatch(/\b(current|must|currentOrOnly)\s*\(/);
  expect(fd.match(/platformCfg\('[^']+'\)/g).sort()).toEqual(
    ["platformCfg('app_url')", "platformCfg('front_door_mode')", "platformCfg('front_door_secret')", "platformCfg('front_door_secret_prev')"]);
  expect(fd).toContain("return publicHosts().forTenant(require('./tenant').implicit());");
  // the module itself (the ambient readers) is used for normalize() and forTenant() only
  expect([...new Set(fd.match(/publicHosts\(\)\.\w+/g))].sort()).toEqual(['publicHosts().forTenant', 'publicHosts().normalize']);
  // every host-list read goes through hosts(): the named reader
  expect([...new Set(fd.match(/\b(?:hosts\(\)|ph)\.\w+/g))].sort())
    .toEqual(['hosts().isReady', 'hosts().ready', 'ph.appHosts', 'ph.isPortal', 'ph.list', 'ph.portalHosts']);
  // T8c: ONE read of another tenant's reader, by name — the entry asks whether THAT tenant's first load is
  // over (isReady / ready), whether the list holds a row at all (listKnown: list / appHosts / portalHosts,
  // counted) and, T8d-3, whether the request's own name is a row of it (listHolds: the same three readers,
  // compared with the name the entry was entered by); the tenant comes from the verdict, never the ambient. Its
  // settings are asked for by name too: firmConfig.ensureLoaded(t), nothing read from them here.
  // kindOfHostFor(t, host) is the second: the kind of a host among the hosts of a tenant its CALLER names (a
  // request already entered) — that tenant's readers and its own app_url (cfgFor), never the platform's. It is
  // not called from inside this file: the gate and the entry judge with kindOfHost and the entry's own reads.
  expect(fd.match(/publicHosts\(\)\.forTenant\(.*?\);/g)).toEqual(["publicHosts().forTenant(require('./tenant').implicit());", 'publicHosts().forTenant(t);', 'publicHosts().forTenant(t);']);
  expect(fd).toContain('const own = publicHosts().forTenant(t);   // THAT tenant\'s list, by name');
  expect([...new Set(fd.match(/\bown\.\w+/g))].sort()).toEqual(['own.appHosts', 'own.isPortal', 'own.list']);
  expect(between(fd, 'function kindOfHostFor(t, host) {', '\n}\n')).toContain("if (!listKnown(own)) return 'unknown';");
  const forFn = between(fd, 'function kindOfHostFor(t, host) {', '\n}\n');
  expect(forFn).not.toMatch(/\bhosts\(\)|\bappUrlHost\(|platformCfg/);          // nothing of the platform's past the implicit-tenant line
  expect(forFn.match(/\bkindOfHost\(/g)).toEqual(['kindOfHost(']);
  expect(forFn).toContain('if (t === reg.implicit()) return kindOfHost(host);');
  expect(fd.match(/\bkindOfHostFor\b/g)).toHaveLength(2);                        // the definition and the export: no caller in here
  expect(fd).toContain('const list = publicHosts().forTenant(t);       // THAT tenant\'s list, by name');
  expect([...new Set(fd.match(/\blist\.\w+/g))].sort()).toEqual(['list.appHosts', 'list.isReady', 'list.list', 'list.portalHosts', 'list.ready']);
  expect(fd).toContain('return list.list().length > 0 || list.appHosts().length > 0 || list.portalHosts().length > 0;');
  expect(fd.match(/firmConfig\(\)\.\w+\([^)]*\)/g).sort()).toEqual(["firmConfig().cfgFor(t, 'app_url')", "firmConfig().ensureLoaded(t)", "firmConfig().platformCfg('app_url')", "firmConfig().platformCfg('front_door_mode')"]);
});

test('platformCfg has four callers (the front door, and the three readers of the operator\'s two process switches), and the three front_door_* keys are named in code by three files only', () => {
  const callers = [];
  const namers = [];
  for (const rel of files) {
    const code = codeOf(rel);
    if (/platformCfg\s*\(/.test(code) && rel !== 'lib/firmConfig.js') callers.push(rel);
    if (/['"`]front_door_(mode|secret|secret_prev)['"`]/.test(code) || /\bfront_door_(mode|secret|secret_prev)\s*:/.test(code)) namers.push(rel);
  }
  // tests/operatorSwitches.tenants.test.js pins which key each of the last three reads
  expect(callers.sort()).toEqual(['lib/frontDoor.js', 'lib/job_executor.js', 'routes/api.hooks.js', 'routes/pageLanding.js']);
  // lib/firmConfig.js (REGISTRY + the platform list), lib/frontDoor.js (the reader), lib/settingsRegistry.js (the editor's definitions)
  expect(namers.sort()).toEqual(['lib/firmConfig.js', 'lib/frontDoor.js', 'lib/settingsRegistry.js']);
});

test('no test and no script reads a front_door_* key through cfg() / cfgList() / cfgJson() — it throws; platformCfg() is the reader', () => {
  const walk = (dir, out = []) => {
    for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const rel = `${dir}/${e.name}`;
      if (e.isDirectory()) walk(rel, out);
      else if (e.name.endsWith('.js')) out.push(rel);
    }
    return out;
  };
  const READ = /\bcfg(?:List|Json)?\s*\(\s*['"`]front_door_/;
  const hits = [];
  // this file is left out: it holds the pattern's own examples
  const scanned = [...walk('tests'), ...walk('scripts')].filter((f) => f !== 'tests/tenantSpine.sweep.test.js');
  for (const rel of scanned) {
    fs.readFileSync(path.join(ROOT, rel), 'utf8').split('\n').forEach((line) => {
      if (READ.test(line) && !isCommentLine(line)) hits.push(`${rel}: ${line.trim()}`);
    });
  }
  // the one allowed line asserts the THROW
  expect(hits).toEqual(["tests/tenantConfigCaches.test.js: expect(() => fc.cfg('front_door_mode')).toThrow(/is platform config/);"]);
  // the sweep sees the gated twins (CI skips them) and the pattern sees every spelling
  expect(scanned).toContain('tests/frontDoorScript.mysql.test.js');
  expect(scanned.some((f) => f.startsWith('scripts/'))).toBe(true);
  for (const s of ["firmConfig.cfg('front_door_secret')", 'cfg("front_door_mode")', 'fc.cfgList( `front_door_secret_prev`)', "cfgJson('front_door_mode')"]) expect([s, READ.test(s)]).toEqual([s, true]);
  for (const s of ["platformCfg('front_door_mode')", "cfg('app_url')", "settings({ front_door_mode: 'off' })"]) expect([s, READ.test(s)]).toEqual([s, false]);
});

test('the no-ambient tally is turned on by server.js alone, at load, before anything that could read config', () => {
  const callers = [];
  for (const rel of files) {
    if (rel === 'lib/tenant.js') continue;
    if (/\bcountNoAmbient\s*\(/.test(codeOf(rel))) callers.push(rel);
  }
  expect(callers).toEqual(['server.js']);
  const srv = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  expect(srv.match(/tenant\.countNoAmbient\(true\);/g)).toHaveLength(1);
  // directly after lib/tenant is required — before the boot's first database
  // call, the first middleware, the host prime and startup/init (requiring a
  // module reads no config: no module-scope cfg() exists)
  expect(srv).toMatch(/const tenant = require\("\.\/lib\/tenant"\);\ntenant\.countNoAmbient\(true\);/);
  const before = srv.slice(0, srv.indexOf('tenant.countNoAmbient(true);')).split('\n').filter((l) => !isCommentLine(l)).join('\n');
  expect(before).not.toMatch(/app\.use\(|platformDb\(\)|wiredDb\(\)|\.prime\(|startup\/init|cfg\(/);
});

test('the build floor is read from lib/platformDb: appBuild takes no handle, and its two callers pass none', () => {
  const ab = codeOf('lib/appBuild.js');
  // R2a: by the name wiredDb — the operator's setting is the wired tenant's row, and does not move with the alert sink
  expect(ab).toContain('const db = testDb || require("./platformDb").wiredDb();');
  expect(ab).toMatch(/function refreshMinBuild\(legacy\) \{\n  refuseHandle\(legacy, 'refreshMinBuild'\);/);
  expect(ab).toMatch(/async function getMinBuild\(legacy\) \{\n  refuseHandle\(legacy, 'getMinBuild'\);/);
  const calls = {};
  for (const rel of files) {
    if (rel === 'lib/appBuild.js') continue;
    const hits = codeOf(rel).match(/\b(?:refreshMinBuild|getMinBuild)\([^)]*\)/g);
    if (hits) calls[rel] = hits;
  }
  expect(calls).toEqual({ 'routes/api.version.js': ['getMinBuild()'], 'server.js': ['refreshMinBuild()'] });
});

test('lib/platformDb.js names the sink\'s owner in ONE function — the implicit tenant — and reads no ambient', () => {
  const src = fs.readFileSync(path.join(ROOT, 'lib/platformDb.js'), 'utf8');
  const code = src.split('\n').filter((l) => !isCommentLine(l)).join('\n');
  expect(code).not.toMatch(/\.(current|must)\s*\(/);
  // R2a: the sink's handle is its owner's, and the owner is sinkOwner()'s answer (tests/alertSinkOwner.sweep.test.js)
  expect(code).toContain('function platformDb() {\n  return tenantDb.getDb(sinkOwner());\n}');
  // R2c: the platform tenant while env ALERT_SINK says so and it can be written to, else the implicit tenant — one line
  expect(code).toContain('function sinkOwner() {\n  if (ownerForTest !== null) return ownerForTest();\n  return (wantsPlatform() && platformIfThere()) || tenant.implicit();\n}');
});

test('lib/tenantDb.js: the getters never read the ambient — the tenant is their argument; only tenantFor() does', () => {
  const src = codeOf('lib/tenantDb.js');
  const getters = between(src, 'function check(tenant, fnName) {', 'function mismatch(');
  expect(getters).not.toMatch(/\.(current|must|currentOrOnly)\s*\(/);
  // T8b: byId / record — is this tenant live, and which database is its own (the registry's answer, never a caller's)
  expect(getters.match(/tenants\.\w+/g).sort()).toEqual(['tenants.byId', 'tenants.byId', 'tenants.implicit', 'tenants.implicit', 'tenants.implicit', 'tenants.isTenant', 'tenants.record', 'tenants.record', 'tenants.record']);
  // + one record: bucketFor — a bucket (document, uploads, comms-archive) of the tenant tenantFor() answers, strictly
  expect(src.match(/tenants\.\w+/g).sort()).toEqual(['tenants.byId', 'tenants.byId', 'tenants.current', 'tenants.currentOrOnly', 'tenants.implicit', 'tenants.implicit', 'tenants.implicit', 'tenants.isTenant', 'tenants.isTenant', 'tenants.must', 'tenants.record', 'tenants.record', 'tenants.record', 'tenants.record']);
});

test('server.js is handed the tenant once (the entry) and enters twice; it reads the ambient in its two process guards alone; every database it touches is asked for by tenant or is the platform sink', () => {
  const src = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const code = src.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
  // tenant.all: the host list is primed per registry tenant at load (T3)
  // T8c: no tenant.resolveHost — the tenant is what lib/frontDoor.js's entry hands in
  // T8d-3: tenant.current — the two process guards, each once
  expect(code.match(/\btenant\.\w+/g)).toEqual(['tenant.countNoAmbient', 'tenant.run', 'tenant.run', 'tenant.all', 'tenant.current', 'tenant.current']);
  expect(code.match(/tenant\.current\(\)/g)).toHaveLength(2);
  expect(code).toContain('process.on("unhandledRejection", (reason) => {\n    try {\n      const who = platformSink.about(tenant.current());');
  expect(code).toContain('process.on("uncaughtException", (err) => {\n    try {\n      const who = platformSink.about(tenant.current());');
  expect(code.match(/\bfrontDoor\.\w+/g)).toEqual(['frontDoor.tenantEntry']);
  expect(code).toContain('const enterTenant = frontDoor.tenantEntry();\napp.use((req, res, next) => {\n  enterTenant(req, res, (t) => {\n    req.tenant = t;\n    tenant.run(req.tenant, next);\n  });\n});');
  expect(code).toContain('for (const t of tenant.all()) require("./lib/publicHosts").prime(t);');
  // req.tenant: assigned once, handed to run twice, and to tenantDb once (req.db)
  expect(code.match(/req\.tenant\b[^\n]*/g)).toEqual([
    'req.tenant = t;',
    'req.tenant, next);',
    'req.tenant, next));',
    'req.tenant);',
  ]);
  expect(code.match(/\btenantDb\.\w+\([^)]*\)/g)).toEqual(['tenantDb.getDb(req.tenant)']);
  // the build floor is a platform value: no handle is passed (T3)
  expect(code.match(/appBuild\.refreshMinBuild\([^)]*\)/g)).toEqual(['appBuild.refreshMinBuild()']);
  // platformDb(): the two process guards (`alert(platformDb(), who.full ? {` — T8d-3: the alert with its
  // text, or the coded one; neither guard writes to a tenant's own database, so no platformSink.raise) and ONE bare
  // statement at load, above everything, so a pool module that throws stops
  // the boot (tests/serverBoot.failFast.test.js). Its value is never kept.
  // R2a: the bare statement asks for the WIRED tenant's pool by name (wiredDb) — the environment's database, whoever owns the sink
  expect(code.match(/[^\n]*(?:platformDb|wiredDb)\(\)[^\n]*/g)).toEqual(['wiredDb();', '      alert(platformDb(), who.full ? {', '      alert(platformDb(), who.full ? {']);
  expect(code.match(/platformSink\.\w+/g)).toEqual(['platformSink.codeOf', 'platformSink.codeOf', 'platformSink.about', 'platformSink.about']);
  expect(code.indexOf('\nwiredDb();\n')).toBeGreaterThan(-1);
  expect(code.indexOf('\nwiredDb();\n')).toBeLessThan(code.indexOf('const app = express();'));
  expect(code).not.toMatch(/=\s*(?:platformDb|wiredDb)\(/);
  expect(code.match(/\.(current|must)\s*\(/g)).toEqual(['.current(', '.current(']);   // T8d-3: the two guards, above
  // req.db: assigned once, from the request's tenant
  expect(code.match(/req\.db\s*=[^;]*;/g)).toEqual(['req.db = tenantDb.getDb(req.tenant);']);
});

// ─────────────────────────────────────────────────────────────────────────────
// 5. Tests and the default lookups.
//
// Since T2 the four factories take no pool: called WITHOUT their lookup
// option(s) they ask lib/tenantDb / lib/platformDb, which create the real pool
// module — on a dev machine a pool aimed at the Cloud SQL proxy, i.e.
// production. `makeErrorMiddleware({})` did exactly that (T2 review).
//
// The rule, per call found in tests/*.test.js: the call's arguments name every
// lookup option of that factory, OR the file jest.mock()s every pool module
// the factory's defaults can create.
//
// LIMITS — this is a sweep of source text, not of behaviour: it sees a call
// made through `const x = require('../<module>')`, an inline
// `require('../<module>')(…)` and `.pageHostMiddleware(…)`; it does not see a
// factory reached through a re-export, a wrapper in tests/helpers, or a seam
// object built elsewhere and spread in (a call like that fails the rule, and
// is settled by mocking the pool modules). What ran is a different check:
// the T2 report records which suites loaded a real pool module, before and
// after, with a recorder in the three modules.
const FACTORIES = [
  { mod: 'routes/pageLanding', member: 'pageHostMiddleware', keys: ['getDb'], pools: ['db'] },
  { mod: 'lib/responseObserver', keys: ['platformDb'], pools: ['db'] },
  { mod: 'lib/errorMiddleware', keys: ['platformDb'], pools: ['db'] },
  { mod: 'startup/init', keys: ['getDb', 'getRoDb', 'getReportDb', 'platformDb'], pools: ['db', 'dbReadonly', 'dbReport'] },
];

// The text between the parenthesis at `open` and its match.
function argsAt(src, open) {
  let depth = 0;
  for (let i = open; i < src.length; i += 1) {
    if (src[i] === '(') depth += 1;
    else if (src[i] === ')') { depth -= 1; if (depth === 0) return src.slice(open + 1, i); }
  }
  return null;
}

// Is the position inside a quoted string on its line, or on a comment line?
function inStringOrComment(src, at) {
  const lineStart = src.lastIndexOf('\n', at - 1) + 1;
  const before = src.slice(lineStart, at);
  if (isCommentLine(before) || /\/\/|^\s*\*/.test(before)) return true;
  return ((before.match(/'/g) || []).length % 2 === 1) || ((before.match(/`/g) || []).length % 2 === 1);
}

function factoryCalls(src) {
  const calls = [];
  for (const f of FACTORIES) {
    const esc = f.mod.replace(/[/.]/g, '\\$&');
    const starts = [];
    if (f.member) {
      for (const m of src.matchAll(new RegExp(`\\b${f.member}\\s*\\(`, 'g'))) starts.push(m.index + m[0].length - 1);
    } else {
      for (const m of src.matchAll(new RegExp(`require\\(\\s*['"\`]\\.\\./${esc}(?:\\.js)?['"\`]\\s*\\)\\s*\\(`, 'g'))) starts.push(m.index + m[0].length - 1);
      for (const b of src.matchAll(new RegExp(`(?:const|let|var)\\s+(\\w+)\\s*=\\s*require\\(\\s*['"\`]\\.\\./${esc}(?:\\.js)?['"\`]\\s*\\)\\s*;`, 'g'))) {
        for (const m of src.matchAll(new RegExp(`(?<![.\\w])${b[1]}\\s*\\(`, 'g'))) starts.push(m.index + m[0].length - 1);
      }
    }
    for (const open of starts) {
      if (inStringOrComment(src, open)) continue;
      const args = argsAt(src, open);
      if (args === null) continue;
      calls.push({ factory: f, args, named: f.keys.every((k) => new RegExp(`\\b${k}\\b`).test(args)) });
    }
  }
  return calls;
}

const mocksPool = (src, pool) => new RegExp(`jest\\.(?:mock|doMock)\\(\\s*['"\`]\\.\\./startup/${pool}['"\`]`).test(src);

function unsafeCalls(src) {
  return factoryCalls(src)
    .filter((c) => !c.named && !c.factory.pools.every((p) => mocksPool(src, p)))
    .map((c) => `${c.factory.member || c.factory.mod}(${c.args.replace(/\s+/g, ' ').slice(0, 60)})`);
}

test('the test-call sweep sees each call form, and tells a named lookup from a default one', () => {
  const bad = (src) => unsafeCalls(src);
  expect(bad("const mk = require('../lib/errorMiddleware');\napp.use(mk({}));")).toEqual(['lib/errorMiddleware({})']);
  expect(bad("const mk = require('../lib/errorMiddleware');\napp.use(mk());")).toEqual(['lib/errorMiddleware()']);
  expect(bad("const mk = require('../lib/errorMiddleware');\napp.use(mk({ platformDb: () => ({}) }));")).toEqual([]);
  expect(bad("jest.mock('../startup/db', () => ({}));\nconst mk = require('../lib/errorMiddleware');\napp.use(mk());")).toEqual([]);
  expect(bad("app.use(require('../lib/responseObserver')());")).toEqual(['lib/responseObserver()']);
  expect(bad("app.use(pageLanding.pageHostMiddleware({ readyWaitMs: 5 }));")).toEqual(['pageHostMiddleware({ readyWaitMs: 5 })']);
  expect(bad("app.use(pageLanding.pageHostMiddleware({ getDb: () => db }));")).toEqual([]);
  // init needs all four lookups named, or all three pool modules mocked
  expect(bad("await require('../startup/init')({ getDb, platformDb });")).toEqual(['startup/init({ getDb, platformDb })']);
  expect(bad("await require('../startup/init')({ getDb, getRoDb, getReportDb, platformDb });")).toEqual([]);
  expect(bad("jest.mock('../startup/db', () => ({}));\nconst init = require('../startup/init');\nawait init(seams);")).toEqual(['startup/init(seams)']);
  expect(bad("jest.mock('../startup/db', () => ({}));\njest.mock('../startup/dbReadonly', () => ({}));\njest.mock('../startup/dbReport', () => ({}));\nconst init = require('../startup/init');\nawait init(seams);")).toEqual([]);
  // a pin of server.js's own text, and a comment, are not calls
  expect(bad("at('app.use(require(\"./routes/pageLanding\").pageHostMiddleware());')")).toEqual([]);
  expect(bad(" * mounts pageHostMiddleware() with NO arguments")).toEqual([]);
  expect(bad("const makeErrorMiddleware = require('../lib/errorMiddleware');\nconst cap = makeErrorMiddleware.STORM_CAP;")).toEqual([]);
});

test('a test that turns on the production lookup of a config cache (viaTenantDb / viaPlatformDb) mocks startup/db', () => {
  const offenders = [];
  let users = 0;
  for (const rel of walk('tests', [])) {
    if (!/\.test\.js$/.test(rel) || rel === 'tests/tenantSpine.sweep.test.js') continue;
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    if (!/\bvia(TenantDb|PlatformDb)\s*:\s*true/.test(src)) continue;
    users += 1;
    if (!mocksPool(src, 'db')) offenders.push(rel);
  }
  expect(offenders).toEqual([]);
  expect(users).toBeGreaterThan(0);
});

test('no test calls a factory on its default lookup without the pool modules mocked', () => {
  const offenders = {};
  let seen = 0;
  const byFactory = {};
  for (const rel of walk('tests', [])) {
    if (!/\.test\.js$/.test(rel) || rel === 'tests/tenantSpine.sweep.test.js') continue;
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    for (const c of factoryCalls(src)) { seen += 1; byFactory[c.factory.mod] = (byFactory[c.factory.mod] || 0) + 1; }
    const bad = unsafeCalls(src);
    if (bad.length) offenders[rel] = bad;
  }
  expect(offenders).toEqual({});
  // not vacuous: every factory is really called from tests
  expect(Object.keys(byFactory).sort()).toEqual(FACTORIES.map((f) => f.mod).sort());
  expect(seen).toBeGreaterThan(20);
});

// ── T8a: the registry's write side and its records ──────────────────────────
describe('T8a: who may register a tenant, and who reads a record', () => {
  const files = [...DIRS.flatMap((d) => walk(d, [])), 'server.js'];
  const src = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
  const codeLines = (rel, re) => src(rel).split('\n').map((l) => l.trim()).filter((l) => re.test(l) && !/^(\/\/|\*|\/\*)/.test(l));
  const where = (re) => Object.fromEntries(files.map((f) => [f, codeLines(f, re)]).filter(([, l]) => l.length));

  test('claimRegistry is called by lib/tenantRegistry.js alone, on one line; nothing else can reach apply()', () => {
    expect(where(/claimRegistry/)).toEqual({
      'lib/tenant.js': [
        'function claimRegistry() {',
        "if (registryClaimed) throw new Error('tenant.claimRegistry: the registry is already claimed');",
        'const api = { isTenant, implicit, platform, all, active, byId, record, claimRegistry, ownerOfHost, soleOrNull, run, current, must, currentOrOnly, ambientOrSoleOrNull, countNoAmbient, noAmbientSites, probeNoAmbient };',
      ],
      'lib/tenantRegistry.js': ['const port = tenant.claimRegistry();'],
    });
    // apply is not exported: the only door is the claim
    expect(Object.keys(require('../lib/tenant'))).not.toContain('apply');
    expect(where(/\.apply\(\{/)).toEqual({ 'lib/tenantRegistry.js': ['const res = port.apply({ tenants, hosts });'] });
  });

  test('tenant.record() has ONE production reader: lib/tenantDb.js (T8b) — is the tenant live, which database is its own, and which document bucket', () => {
    expect(where(/\b(?:tenant|tenants)\.record\(/)).toEqual({
      'lib/tenantDb.js': [
        'const liveTenant = (tenant) => tenants.byId(tenant.id) === tenant && tenants.record(tenant) !== null;',
        'const rec = t ? tenants.record(t) : null;',
        'const dbName = tenants.record(tenant).dbName;',
        'const rec = tenants.record(tenantFor(handle, what, { strict: true }));',
      ],
    });
    expect(where(/\brecord\(/)['lib/tenant.js']).toEqual(['function record(t) {']);
  });

  test('T8b: a pool is BUILT in lib/dbPoolFactory.js alone (and the control-plane pool in startup/dbMaster.js); the factory has four requirers', () => {
    expect(Object.keys(where(/require\(\s*['"`][^'"`]*\/dbPoolFactory(?:\.js)?['"`]\s*\)/)).sort()).toEqual(['lib/tenantDb.js', 'startup/db.js', 'startup/dbReadonly.js', 'startup/dbReport.js']);
    expect(Object.keys(where(/\bcreatePool\s*\(/)).sort()).toEqual(['lib/dbPoolFactory.js', 'startup/dbMaster.js']);
    // lib/sqlGuard.js takes mysql2's format() to write a statement's values in — it builds nothing and connects to nothing
    expect(Object.keys(where(/require\(\s*['"`]mysql2(?:\/promise)?['"`]\s*\)/)).sort()).toEqual(['lib/dbPoolFactory.js', 'lib/sqlGuard.js', 'startup/dbMaster.js']);
    expect(where(/require\(\s*['"`]mysql2(?:\/promise)?['"`]\s*\)/)['lib/sqlGuard.js']).toEqual(['return require("mysql2").format(String(sql || ""), Array.isArray(params) ? params : [], false, "Z");']);
    expect(where(/\bcreateConnection\s*\(/)['lib/sqlGuard.js']).toBeUndefined();
    // each startup module calls ITS builder once; lib/tenantDb.js picks one by role
    expect(where(/\bbuild(?:Main|Readonly|Report)\(/)).toEqual({
      'lib/dbPoolFactory.js': ['function buildMain({ target, user, password, database, tag = \'\', onConnectError } = {}) {', 'function buildReadonly(settings = {}) {', 'function buildReport(settings = {}) {'],
      'startup/db.js': ['const promisePool = buildMain({'],
      'startup/dbReadonly.js': ['const promisePool = buildReadonly({'],
      'startup/dbReport.js': ['const promisePool = buildReport({'],
    });
    expect(where(/factory\[build\]\(/)).toEqual({ 'lib/tenantDb.js': ['const handle = factory[build]({'] });
  });

  test('T8b: a tenant\'s credentials have one source (the loader) and one cipher; the key env is named in one file', () => {
    expect(where(/claimCredentials\(/)).toEqual({
      'lib/tenantDb.js': ['function claimCredentials() {'],
      'lib/tenantRegistry.js': ["const credentialPort = require('./tenantDb').claimCredentials();"],
    });
    expect(Object.keys(where(/require\(\s*['"`][^'"`]*\/masterCredentials(?:\.js)?['"`]\s*\)/)).sort()).toEqual(['lib/tenantDb.js', 'lib/tenantRegistry.js']);
    expect(Object.keys(where(/process\.env\.MASTER_CREDENTIALS_KEY/))).toEqual(['lib/masterCredentials.js']);
    // decrypt has one caller in the app — at pool open; the one writer is provisioning (storeCredentials, run by hand, T8e)
    expect(where(/\.decrypt\(c\.passwordEnc/)).toEqual({ 'lib/tenantDb.js': ["password = require('./masterCredentials').decrypt(c.passwordEnc, { tenantId: tenant.id, role, username: c.username });   // lazy require"] });
    expect(Object.keys(where(/\bpassword_enc\b/)).sort()).toEqual(['lib/tenantRegistry.js', 'services/platform/provisionTenant.js']);
  });

  test('tenant.active() has two callers: the tick fan-out, and the platform sweep\'s schema drift watch (PC2.5: the tenants whose schemas are compared with tenant 1\'s — ids and slugs handed on, never a record)', () => {
    expect(where(/\b(?:tenant|tenants)\.active\(/)).toEqual({
      'lib/alerting.js': ['const others = tenants.active().filter((t) => t !== tenants.implicit());'],
      // R2c: the alert sink is the platform tenant's only while its sweep runs — a suspended tenant's does not
      'lib/platformDb.js': ["if (!tenant.active().includes(p)) return 'not_active';"],
      'lib/tickFanOut.js': ["if (mayFanOut(req)) return tenants.active();   // a suspended firm's jobs do not run (T8a)"],
    });
  });

  test('lib/tenantRegistry is required by server.js, startup/init.js and the platform operator\'s route alone; boot() and enabled() are server.js\'s', () => {
    expect(Object.keys(where(/require\(\s*['"`][^'"`]*\/tenantRegistry(?:\.js)?['"`]\s*\)/)).sort()).toEqual(['routes/admin.platform.js', 'server.js', 'startup/init.js']);
    // PC2: the route reads the loader's health and takes the control-plane handle from it — nothing else of it
    expect(codeLines('routes/admin.platform.js', /registry\(\)/)).toEqual([
      'masterPool: registry().masterDb(),',
      'registryHealth: registry().health,',
      "if (!registry().health().enabled) return res.json({ registry: { enabled: false }, tenants: [] });",
      "const out = registry().health().enabled ? await service().detail(slug, { fresh: req.query.fresh === '1' }) : null;",
    ]);
    expect(where(/\.masterDb\(/)).toEqual({ 'routes/admin.platform.js': ['masterPool: registry().masterDb(),'] });
    expect(Object.keys(where(/tenantRegistry\.(?:boot|enabled|refresh)\(/))).toEqual(['server.js']);
    expect(codeLines('server.js', /tenantRegistry\./)).toEqual([
      'tenantRegistry.onAdded((t) => require("./lib/publicHosts").prime(t));',
      'if (!tenantRegistry.enabled()) {',
      'tenantRegistry.boot().then(listen, (err) => {',
    ]);
  });

  test('the switch is read in two files: the loader and its pool', () => {
    expect(Object.keys(where(/MASTER_DATABASE|MASTER_DB_USER|MASTER_DB_PASSWORD/)).sort()).toEqual(['lib/tenantRegistry.js', 'startup/dbMaster.js']);
  });
});

// ── T8c: the resolver ───────────────────────────────────────────────────────
describe('T8c: who decides which tenant a request is entered as', () => {
  const files = [...DIRS.flatMap((d) => walk(d, [])), 'server.js'];
  const src = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
  const codeLines = (rel, re) => src(rel).split('\n').map((l) => l.trim()).filter((l) => re.test(l) && !/^(\/\/|\*|\/\*)/.test(l));
  const where = (re) => Object.fromEntries(files.map((f) => [f, codeLines(f, re)]).filter(([, l]) => l.length));

  test('there is no resolveHost: not exported, not called, not defined', () => {
    expect(require('../lib/tenant').resolveHost).toBeUndefined();
    expect(where(/resolveHost/)).toEqual({});
  });

  test('the registry\'s answer for a name (ownerOfHost) is read by lib/frontDoor.js alone; the one-tenant answer (soleOrNull) by it, lib/platformDb.js about() and the two fallbacks\' boot grace', () => {
    expect(where(/\bownerOfHost\(/)).toEqual({
      'lib/frontDoor.js': ['const owner = registry().ownerOfHost(name);'],
      'lib/tenant.js': ['function ownerOfHost(host) {'],
    });
    expect(where(/\bsoleOrNull\(/)).toEqual({
      'lib/frontDoor.js': [
        "if (st.claimedDoor && reg.soleOrNull() === null) return { kind: 'unavailable', reason: 'door_claim_unverified' };",
        "if (reg.soleOrNull() === null && onLoopback()) return refusal('loopback_call_names_no_tenant');",
      ],
      // R3: the same boot state for the operator's notices — no platform tenant before the registry's first load is not yet a fallback to alert on
      'lib/operatorNotice.js': ["const booting = reason === 'settings_not_loaded' || (reason === 'no_platform_tenant' && tenant.soleOrNull() !== null);"],
      // T8d-3: what the platform sink may be told of a fault nobody owns — the same count currentOrOnly uses, asked without the tally
      // R2c: before the registry's first load (one tenant object) a missing platform tenant is not yet a fallback to alert on
      'lib/platformDb.js': [
        "const say = reason === 'no_platform_tenant' && tenant.soleOrNull() !== null ? console.warn : console.error;",
        "if (reason === 'no_platform_tenant' && tenant.soleOrNull() !== null && lasted < FALLBACK_BOOT_GRACE_MS) return;   // no load yet",
        'if (t === null || t === undefined) return { full: tenant.soleOrNull() !== null, tenantId: null };',
      ],
      'lib/tenant.js': ['function soleOrNull() {'],
    });
  });

  test('the entry (frontDoor.tenantEntry) is called by server.js alone, once; the verdict is taken by the gate and the entry alone', () => {
    expect(where(/\btenantEntry\(/)).toEqual({
      'lib/frontDoor.js': ['function tenantEntry({ loopback = isLoopback, readyWaitMs = READY_WAIT_MS } = {}) {'],
      'server.js': ['const enterTenant = frontDoor.tenantEntry();'],
    });
    expect(where(/\btenantVerdict\(/)).toEqual({
      'lib/frontDoor.js': [
        'function tenantVerdict(req, { loopback = isLoopback } = {}) {',
        'const first = tenantVerdict(req, { loopback });',       // the entry: at once,
        'verdict = tenantVerdict(req, { loopback });',           //   again when tenant 1's list was waited for,
        'const again = tenantVerdict(req, { loopback });   // the registry may have moved while this request waited',   //   and again before a non-implicit tenant is entered
        'const verdict = tenantVerdict(req, { loopback: onLoopback });',     // the gate
      ],
    });
    expect(where(/\btenantHostOf\(/)).toEqual({
      'lib/frontDoor.js': ['function tenantHostOf(req) {', 'const name = tenantHostOf(req);', 'const name = tenantHostOf(req);'],   // tenantVerdict, and the entry's own-list check (T8d-3)
    });
    // every tenant refusal is the ONE answer: the unknown-host 421 (and it is the only writer of that header)
    expect(where(/res\.set\(REFUSAL_HEADER\b/)).toEqual({
      'lib/frontDoor.js': ['res.set(REFUSAL_HEADER, REFUSAL_UNKNOWN_HOST);'],     // refuseMisdirected: the gate's unknown host and every tenant refusal
    });
  });

  test('the self-call pair is sent by the three loopback callers alone, each to 127.0.0.1 and nowhere else; the proof is judged in one place', () => {
    const callers = ['services/casey/tools/api_get.js', 'services/casey/tools/issueReportPost.js', 'services/mcp/tools.js'];
    expect(Object.keys(where(/require\(\s*['"`][^'"`]*\/loopbackTenant(?:\.js)?['"`]\s*\)/)).sort()).toEqual(['lib/frontDoor.js', ...callers]);
    expect(Object.keys(where(/\bheadersFor\(ctx\.tenant\)/)).sort()).toEqual(callers);
    expect(Object.keys(where(/loopbackTenant\.headersFor\(/)).sort()).toEqual(callers);
    expect(where(/\.proves\(/)).toEqual({
      'lib/frontDoor.js': ["const proven = require('./loopbackTenant').proves(h[TENANT_PROOF_HEADER]);   // lazy require (see LOAD ORDER)"],
    });
    for (const f of callers) {
      const code = src(f).split('\n').filter((l) => !isCommentLine(l)).join('\n');
      // one fetch, never following a redirect, and its URL is the loopback address this file spells
      expect([f, code.match(/\bfetch\)\(/g)]).toEqual([f, ['fetch)(']]);
      expect([f, (code.match(/redirect: 'manual'/g) || []).length]).toEqual([f, 1]);
      expect([f, code.match(/https?:\/\/[^`'"\s]*/g)]).toEqual([f, ['http://127.0.0.1:${ctx.port}${path}', 'http://127.0.0.1:${ctx.port}/api/issue-reports', 'http://127.0.0.1:${ctx.port}${p}${queryString(input.query)}'].filter((u) => code.includes(u))]);
      expect(code.match(/https?:\/\/[^`'"\s]*/g)).toHaveLength(1);
    }
    // the two header names are spelled in two files, and they agree
    const lt = require('../lib/loopbackTenant');
    const fdoor = require('../lib/frontDoor');
    expect([fdoor.TENANT_HEADER, fdoor.TENANT_PROOF_HEADER]).toEqual([lt.HEADER, lt.PROOF_HEADER]);
    expect([lt.HEADER, lt.PROOF_HEADER]).toEqual(['x-yc-tenant', 'x-yc-tenant-proof']);
    expect(Object.keys(where(/['"`]x-yc-tenant(?:-proof)?['"`]/)).sort()).toEqual(['lib/frontDoor.js', 'lib/hookCredentialHeaders.js', 'lib/loopbackTenant.js']);
    // …hookCredentialHeaders names the PROOF only, in its list of headers never stored or forwarded
    expect(where(/['"`]x-yc-tenant(?:-proof)?['"`]/)['lib/hookCredentialHeaders.js']).toHaveLength(1);
    expect(where(/['"`]x-yc-tenant(?:-proof)?['"`]/)['lib/hookCredentialHeaders.js'][0]).toMatch(/^'x-yc-tenant-proof',/);
  });

  test('the no-ambient probe (tenant.probeNoAmbient) has one caller: the session-key route', () => {
    expect(where(/\bprobeNoAmbient\(/)).toEqual({
      'lib/tenant.js': ['function probeNoAmbient() {'],
      'routes/api.readonly.js': ['const tally = tenant.probeNoAmbient();'],
    });
    expect(codeLines('routes/api.readonly.js', /no-ambient-probe"/)).toEqual([
      'const what = "POST /api/readonly/no-ambient-probe";',
      'router.post("/api/readonly/no-ambient-probe", readonlyApiKeyAuth, requireKeyScope("sql.ro"), noAmbientProbe);',
    ]);
    // it is not a path `enforce` lets through without the door
    expect(require('../lib/frontDoor').isDirectPath('/api/readonly/no-ambient-probe')).toBe(false);
  });
});
