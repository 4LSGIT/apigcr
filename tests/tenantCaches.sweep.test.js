// tests/tenantCaches.sweep.test.js
//
/**
 * Tenancy T4a — the auth path's process-wide caches and throttles are keyed
 * by tenant, and by ONE of two doors. A source sweep over lib/, routes/,
 * services/, startup/ and server.js; every list is EXACT — a slice that adds
 * a caller edits the list in the same commit.
 *
 *  1. lib/tenantDb.tenantFor — "the tenant of this handle" — has exactly the
 *     listed callers, each asking before its first await.
 *  2. lib/rateLimiter.tenantKey — the tenant of a throttle bucket keyed by a
 *     row id — has exactly the listed callers; in the four files T4a keyed,
 *     no limiter is called with a bare id.
 *  3. lib/apiKeys.js: every read and write of `cache` and `touched` goes
 *     through a slot built from the tenant; nothing else at module scope
 *     holds per-key state.
 *  4. lib/hookCredentialHeaders.js: no process-wide union is left — state
 *     lives in `unions`, by tenant id; the loader reads on the db it was
 *     handed and reads no ambient.
 *  5. lib/auth.jwtOrApiKey.js: the refresh-on-miss throttle is a Map read and
 *     written by the tenant's slot.
 *
 *  6. T4b, first cut: the write-schema cache of update_db / insert_db, the
 *     field-definition caches, the calendar type registry and the configured
 *     storage provider hold nothing outside a tenant's slot.
 *
 * Behaviour is tests/tenantCaches.auth.test.js (two tenants, colliding keys)
 * and tests/tenantKeys.chain.test.js (the real server.js).
 * Mutation-checked by jest exit code (T4a report).
 *
 * Run: npx jest tests/tenantCaches.sweep.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
/** Source with comments removed (block comments, then whole-line and trailing // comments). */
function codeOf(rel) {
  return read(rel)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((l) => l.replace(/^\s*\/\/.*$/, '').replace(/\s\/\/ .*$/, ''))
    .join('\n');
}
function walk(dir) {
  const out = [];
  for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) out.push(...walk(rel));
    else if (e.name.endsWith('.js')) out.push(rel);
  }
  return out;
}
const SERVER_FILES = [...['lib', 'routes', 'services', 'startup'].flatMap(walk), 'server.js'].sort();
const linesWhere = (rel, re) => codeOf(rel).split('\n').filter((l) => re.test(l)).map((l) => l.trim());
function callers(re) {
  const out = {};
  for (const f of SERVER_FILES) {
    const lines = linesWhere(f, re);
    if (lines.length) out[f] = lines;
  }
  return out;
}

test('the sweep reads real files, and its comment stripper keeps code', () => {
  expect(SERVER_FILES.length).toBeGreaterThan(300);
  expect(codeOf('lib/apiKeys.js')).toContain('const cache   = new Map();');
  expect(codeOf('lib/apiKeys.js')).not.toContain('CACHING');
});

describe('lib/tenantDb.tenantFor', () => {
  test('exactly these callers', () => {
    expect(callers(/tenantFor\(/)).toEqual({
      'lib/alerting.js': ['return tenantDb.tenantFor(db, what);'],   // T8d-3: whose delivery an alert on a handle nobody handed out is (_ownerOf)
      'lib/hookCredentialHeaders.js': ["const t = require('./tenantDb').tenantFor(db, 'hookCredentialHeaders.configuredHeaderNames', { tenant, caller: configuredHeaderNames });"],
      'lib/internal_functions/db.js': ["return require('../tenantDb').tenantFor(db, fnName, { caller });"],
      'lib/portalCardEngine.js': ["try { slot = `${require('./tenantDb').tenantFor(db, 'portalCardEngine.fireRefusalAlert').id}:${cardKey}`; }"],
      'lib/tenantDb.js': ['function tenantFor(handle, what, opts) {', 'const rec = tenants.record(tenantFor(handle, what, { strict: true }));'],   // bucketFor (docBucketFor, uploadsBucketFor, archiveBucketFor): the tenant whose bucket is asked for
      'routes/admin.apiKeys.js': ["const t = require('../lib/tenantDb').tenantFor(db, 'admin.apiKeys.rotateInternal', { tenant: forTenant });"],
      'routes/admin.apiTester.js': ["const tid = require('../lib/tenantDb').tenantFor(db, 'admin.apiTester.ensureSchema').id;"],
      'routes/admin.dbConsole.js': ["const tid = require('../lib/tenantDb').tenantFor(db, 'admin.dbConsole.ensureSchema').id;"],
      'services/availabilityService.js': ["const cacheKey = _freeBusyCacheKey(require('../lib/tenantDb').tenantFor(db, 'availability.fetchGcalBusy').id, providerId, cals, from, to);"],
      'services/brandService.js': ["const slot = `${require('../lib/tenantDb').tenantFor(db, 'brandService.getCached').id}:${n}`;"],
      'services/calendarTypeService.js': ["const t = require('../lib/tenantDb').tenantFor(db, 'calendarTypeService.' + what, { tenant, from: __filename });"],
      'services/casey/notes.js': ["const tid = require('../../lib/tenantDb').tenantFor(db, 'caseyNotes.current').id;"],
      'services/documentSourceService.js': ["const _tenantOf = (db, what, opts) => require('../lib/tenantDb').tenantFor(db, 'documentSource.' + what, opts);"],
      'services/documentSyncService.js': ["const tid = require('../lib/tenantDb').tenantFor(db, 'documentSync.folderInventory').id;"],
      'services/eventService.js': ["try { slot = `${require('../lib/tenantDb').tenantFor(db, 'eventService.alertGcalFailure').id}:${kind}`; }"],
      'services/fieldDefReconciler.js': ["try { t = require('../lib/tenantDb').tenantFor(db, 'fieldDefReconciler.scheduleReconcile'); }"],
      'services/fieldDefService.js': [
        "const _who = (db, what) => require('../lib/tenantDb').tenantFor(db, 'fieldDefService.' + what, { from: __filename });",
        "const t = require('../lib/tenantDb').tenantFor(null, 'fieldDefService.bump', { tenant });",
      ],
      'services/hostRouteService.js': ["try { t = require('../lib/tenantDb').tenantFor(db, 'hostRouteService.lookup'); }"],
      'services/oauthService.js': ["const slot = `${require('../lib/tenantDb').tenantFor(db, 'oauthService.refreshTokens').id}:${credentialId}`;"],
      'services/phoneIngestService.js': ["const tid = require('../lib/tenantDb').tenantFor(db, 'phoneIngest.firmNumbers').id;"],
      'services/reportService.js': ['return tenantDb.tenantFor(db, "reportService.execute", { strict: true });'],
      'services/videoService.js': ["try { tid = require('../lib/tenantDb').tenantFor(db, 'videoService.viewEventPayload').id; } catch (_) {  }"],
    });
  });

  test('a cache asks BEFORE its first await, so the ambient read is its caller\'s', () => {
    const src = codeOf('lib/hookCredentialHeaders.js');
    const fn = src.slice(src.indexOf('async function configuredHeaderNames(db, tenant) {'), src.indexOf('function invalidateConfiguredHeaderNames'));
    expect(fn.indexOf('tenantFor(')).toBeGreaterThan(-1);
    expect(fn.indexOf('tenantFor(')).toBeLessThan(fn.indexOf('await '));
    expect(fn.indexOf('tenantFor(')).toBeLessThan(fn.indexOf('(async () =>'));       // never inside the single-flight loader
  });

  test('only strict callers skip the one-tenant answer: tenantDb.js (bucketFor, under its three getters) and reportService.js', () => {
    expect(Object.keys(callers(/tenantFor\([^\n]*strict:\s*true/))).toEqual(['lib/tenantDb.js', 'services/reportService.js']);
  });

  test('docBucketFor (a tenant\'s document bucket, from the registry) has ONE caller: the bucket provider, before the first await of every call', () => {
    // storage-seam D5c: whose BUCKET — the handle's tenant, else the ambient one, asked strictly inside docBucketFor
    expect(callers(/docBucketFor\(/)).toEqual({
      'lib/tenantDb.js': ['function docBucketFor(handle, what) {'],
      'services/gcsDocumentProvider.js': ["const name = require('../lib/tenantDb').docBucketFor(db, 'gcsDocumentProvider.bucket');"],
    });
  });

  test('uploadsBucketFor and archiveBucketFor (the registry\'s names) are asked by the readers of an uploads or comms-archive bucket — these lines, and nothing else (tenancy TB2)', () => {
    // Whose BUCKET — the handle's tenant, else the ambient one, asked strictly inside the getter. A reader with a db
    // hands it over (the request's, or its caller's); the archive service holds none and asks for the ambient tenant.
    expect(callers(/(?:uploads|archive)BucketFor\(/)).toEqual({
      'lib/tenantDb.js': ['function uploadsBucketFor(handle, what) {', 'function archiveBucketFor(handle, what) {'],
      'routes/api.assets.js': ["if (require('../lib/tenantDb').uploadsBucketFor(req.db, 'api.assets.upload')) return false;"],
      'routes/api.videos.js': ["const bucketName = require('../lib/tenantDb').uploadsBucketFor(req.db, 'api.videos.uploadAsset');"],
      'services/commsArchiveService.js': ["const name = require('../lib/tenantDb').archiveBucketFor(null, 'commsArchive.bucket');"],
      'services/storageService.js': ["const bucketName = require('../lib/tenantDb').uploadsBucketFor(db, 'storageService.bucket');"],
    });
    // every use of the Cloud Storage client's bucket() in the app: the name is always one a registry getter gave
    expect(callers(/\.bucket\(/)).toEqual({
      'routes/api.videos.js': ['const bucket  = storage.bucket(bucketName);'],
      'services/commsArchiveService.js': [
        '_storage().bucket(bucket).iam.testPermissions([...REQUIRED_PERMISSIONS]),',
        '_storage().bucket(bucket).getFiles({ prefix, autoPaginate: false, maxResults: 10 }),',
        'const file = _storage().bucket(bucket).file(objectName);',
        'const file = _storage().bucket(bucket).file(objectName);',
        'const src = _storage().bucket(bucket).file(objectName).createReadStream({ start: 0, end: want - 1, validation: false });',
        'const src = _storage().bucket(bucket).file(objectName).createReadStream({ validation: false });',
        'const [yes] = await _bounded(_storage().bucket(bucket).file(objectName).exists(),',
        'await _bounded(_storage().bucket(bucket).file(objectName).delete({ ignoreNotFound: true }),',
        'const [url] = await _storage().bucket(bucket).file(objectName).getSignedUrl({',
      ],
      'services/gcsDocumentProvider.js': ['const _bucket = (db) => _storage().bucket(bucketName(db));'],
      'services/storageService.js': ['await storage.bucket(bucketName).file(gcsName).save(buffer, {', 'const bucket  = storage.bucket(bucketName);', 'await storage.bucket(bucketName).file(objectName).delete();'],
    });
    // the two routes ask in the route's own synchronous frame, before a byte of the body is read
    const assets = codeOf('routes/api.assets.js');
    const dispatch = assets.slice(assets.indexOf('function dispatchUpload('), assets.indexOf('function handleMultipart('));
    expect(dispatch.match(/if \(noBucket\(req, res\)\) return;/g)).toHaveLength(2);
    expect(dispatch.indexOf('if (noBucket(req, res)) return;')).toBeLessThan(dispatch.indexOf('handleMultipart(req'));
    expect(dispatch.lastIndexOf('if (noBucket(req, res)) return;')).toBeLessThan(dispatch.indexOf('handleBase64(req'));
    expect(dispatch.lastIndexOf('if (noBucket(req, res)) return;')).toBeGreaterThan(dispatch.indexOf('handleMultipart(req'));
    expect(assets.match(/\bdb:\s+req\.db,/g)).toHaveLength(2);        // putStream and putBuffer are each handed the request's db
    const videos = codeOf('routes/api.videos.js');
    const upload = videos.slice(videos.indexOf("router.post('/api/videos/upload-asset'"));
    expect(upload.indexOf('uploadsBucketFor(')).toBeGreaterThan(-1);
    expect(upload.indexOf('uploadsBucketFor(')).toBeLessThan(upload.indexOf('Busboy('));
    expect(upload.indexOf('uploadsBucketFor(')).toBeLessThan(upload.indexOf('req.pipe('));
    // all three answer through ONE strict read of the record
    expect(callers(/\bbucketFor\(/)).toEqual({
      'lib/tenantDb.js': ['function bucketFor(handle, what, field) {', "return bucketFor(handle, what, 'docBucket');", "return bucketFor(handle, what, 'uploadsBucket');", "return bucketFor(handle, what, 'archiveBucket');"],
    });
  });
});

describe('lib/rateLimiter.tenantKey', () => {
  test('exactly these callers — every one hands it the REQUEST', () => {
    const found = callers(/tenantKey\(/);
    expect(found).toEqual({
      'lib/auth.jwtOrApiKey.js': ['const refreshSlot = require("./rateLimiter").tenantKey(req, "yci-refresh");'],
      'lib/auth.mcp.js': ['? grantAuditLimited(tenantKey(req, `mcp-refused-g:${grantId}`))', ': junkAuditLimited(tenantKey(req, `mcp-refused-ip:${ip}`));'],
      'lib/auth.superuser.js': ['const { ok, limit, retryInMs } = rateLimitCheck(tool, require("./rateLimiter").tenantKey(req, req.auth.userId));'],
      'lib/rateLimiter.js': ['function tenantKey(req, key) {'],
      'routes/admin.systemAlerts.js': ['const key = tenantKey(req, `alert:${id}`);'],
      'routes/api.aiInbox.js': [
        "if (callLimited(tenantKey(req, `ai-inbox-u${userId}`))) { res.status(429).json({ status: 'error', code: 'slow_down', message: SLOW_DOWN }); return null; }",
        "if (flagLimited(tenantKey(req, `ai-inbox-flag-u${userId}`))) return res.status(429).json({ status: 'error', code: 'flag_limit', message: FLAG_LIMIT });",
      ],
      'routes/api.alertIt.js': ['const rl = rateLimitCheck(tenantKey(req, rootKeyId));'],
      'routes/api.casey.js': ['if (turnLimited(tenantKey(req, `u${req.auth.userId}`))) {'],
      'routes/api.commTags.js': ['if (createLimited(tenantKey(req, `u${req.auth.userId}`))) {'],
      'routes/api.commsArchive.js': [
        'const slot = pwReserve(tenantKey(req, uid));',
        'if (purgeLimited(tenantKey(req, `u${req.auth.userId}`))) {',
        'if (mintLimited(tenantKey(req, `u${req.auth.userId}`))) {',
        'if (resummarizeLimited(tenantKey(req, `u${req.auth.userId}`))) {',
        'if (details.apply && redoLimited(tenantKey(req, `u${req.auth.userId}`))) {',
        'if (searchLimited(tenantKey(req, `u${req.auth.userId}`))) {',
      ],
      'routes/api.checklists.js': [
        'keyGenerator: (req) => tenantKey(req, getClientIp(req)),',
        'keyGenerator: (req) => tenantKey(req, getClientIp(req)),',
        'keyGenerator: (req) => tenantKey(req, getClientIp(req)),',
        'keyGenerator: (req) => tenantKey(req, getClientIp(req)),',
      ],
      'routes/api.emailIngest.js': ['keyGenerator:    (req) => tenantKey(req, getClientIp(req)),'],
      'routes/api.esign.js': ['keyGenerator: (req) => tenantKey(req, `esign:${getClientIp(req)}`),'],
      'routes/api.ext.forms.js': [
        'if (linkId && perCaseLimited(tenantKey(req, linkId))) return tooMany(res);',
        'if (perCaseDraftLimited(tenantKey(req, caseId))) return tooMany(res);',
      ],
      'routes/api.hooks.js': ['keyGenerator: (req) => tenantKey(req, `${req.params.slug}:${getClientIp(req)}`),'],
      'routes/api.issueReports.js': ['if (limited(tenantKey(req, rlKey))) {'],
      'routes/api.mail.js': [
        'if (sendLimited(tenantKey(req, `u${uid}`))) {',
        'if (sendLimited(tenantKey(req, `u${uid}`))) {',
      ],
      'routes/api.mailProvider.js': ['if (readLimited(tenantKey(req, `u${req.auth.userId}`))) {', 'if (addLimited(tenantKey(req, `u${req.auth.userId}`))) {', 'if (createLimited(tenantKey(req, `u${req.auth.userId}`))) {'],
      'routes/api.mailboxes.js': ['const mayAsk = () => !receivingReadLimited(tenantKey(req, `u${req.auth.userId}`));', 'if (receivingLimited(tenantKey(req, `u${req.auth.userId}`))) {', 'if (passwordLimited(tenantKey(req, `${req.auth.userId}:${ctx.id}`))) {'],
      'routes/api.mcpOauthConnections.js': ["if (pageLimited(tenantKey(req, `mcp-connections-${a.userId}`))) { fail(res, 429, 'slow_down', 'Too many tries. Wait a minute.'); return null; }"],
      'routes/api.mcpOauthConsent.js': ["if (consentLimited(tenantKey(req, `mcp-consent-${a.userId}`))) { fail(res, 429, 'slow_down', 'Too many tries. Wait a minute.'); return null; }"],
      'routes/api.phoneComms.js': ['if (sendLimited(tenantKey(req, `u${uid}`))) {'],
      'routes/mcpOauth.js': [
        "const client = await svc.resolveClient(req.db, clientId, checked, undefined, () => !fetchLimited(tenantKey(req, 'mcp-oauth-doc')));",
        "if (tokenLimited(tenantKey(req, slot))) { oauthError(res, 429, 'slow_down', 'too many token requests; wait a minute'); return null; }",
        "const limitGrant = (grantId) => grantLimited(tenantKey(req, `mcp-grant-${grantId}`));",
      ],
      // T8c: the no-ambient probe, once a minute per root key of a tenant
      'routes/api.readonly.js': ['if (probeLimited(tenantKey(req, req.auth.rootKeyId ?? req.auth.keyId))) {'],
      'routes/api.redirects.js': ['keyGenerator: (req) => tenantKey(req, getClientIp(req)),'],
      'routes/api.reports.js': [
        'if (draftLimited(tenantKey(req, String(req.auth.userId)))) {',
        'if (previewLimited(tenantKey(req, String(req.auth.userId)))) {',
      ],
      'lib/ownPassword.js': ["if (tooMany(tenantKey(req, `own-password-${user.user}`))) return 'limited';"],
      'routes/mcp.js': ["if (limited(tenantKey(req, grant ? `g:${grant.id}` : `k:${req.auth.rootKeyId ?? req.auth.keyId}`))) return res.status(429).json({ error: `Too many MCP requests — 60 a minute per ${grant ? 'connection' : 'key'}` });"],
    });
    for (const [f, lines] of Object.entries(found)) {
      if (f === 'lib/rateLimiter.js') continue;
      for (const l of lines) expect([f, /tenantKey\(req, /.test(l)]).toEqual([f, true]);
    }
  });

  test('it takes the tenant from the request through lib/tokenTenant — no ambient, no req.tenant read of its own', () => {
    const src = codeOf('lib/rateLimiter.js');
    const fn = src.slice(src.indexOf('function tenantKey(req, key) {'), src.indexOf('module.exports'));
    expect(fn).toMatch(/const t = require\('\.\/tokenTenant'\)\.ofHolder\(req\);\n\s*return `t\$\{t \? t\.id : 0\}:\$\{key\}`;/);
    expect(src).not.toMatch(/\.tenant\b|current\(|currentOrOnly|must\(/);
  });

  test('in the four files T4a keyed, no limiter, reservation or rate check is called without it', () => {
    const CALL = /\b(\w*[lL]imited|rateLimitCheck|pwReserve)\(/;
    const DEFINITION = /^(async )?function |^(let|const) \w+ = makeLimiter\(|^router\._reset\w+ = /;
    for (const f of ['lib/auth.mcp.js', 'lib/auth.superuser.js', 'routes/api.alertIt.js', 'routes/api.commsArchive.js', 'routes/mcp.js']) {
      const bare = linesWhere(f, CALL).filter((l) => !DEFINITION.test(l) && !/tenantKey\(req, /.test(l));
      expect([f, bare]).toEqual([f, []]);
    }
  });
});

describe('lib/apiKeys.js', () => {
  test('every read and write of the two maps goes through a slot built from the tenant', () => {
    expect(linesWhere('lib/apiKeys.js', /\b(cache|touched)\.\w+\(/)).toEqual([
      'const hit = cache.get(slot);',
      'cache.set(slot, { rec, exp, at: Date.now() });',
      'for (const [k, at] of touched) if (at < cutoff) touched.delete(k);',
      'if (touched.size > TOUCHED_MAX) touched.clear();',
      'const last = touched.get(slot) || 0;',
      'touched.set(slot, Date.now());',
      'cache.clear();',
    ]);
    expect(linesWhere('lib/apiKeys.js', /\bconst slot = /)).toEqual(['const slot = `${t.id}:${h}`;', 'const slot = `${t.id}:${id}`;']);
  });

  test('lookup resolves its tenant ARGUMENT first — before the hash, the cache and the db — and answers null without one', () => {
    const src = codeOf('lib/apiKeys.js');
    const fn = src.slice(src.indexOf('async function lookup(db, rawKey, tenant) {'), src.indexOf('function touchLastUsed('));
    expect(fn).toMatch(/const t = tokenTenant\.ofHolder\(\{ tenant \}\);\n\s*if \(!t\) \{\n\s*console\.error\('\[apiKeys\] lookup without a registry tenant — refused'\);\n\s*return null;\n\s*\}/);
    expect(fn.indexOf('ofHolder(')).toBeLessThan(fn.indexOf('hashKey('));
    expect(fn.indexOf('ofHolder(')).toBeLessThan(fn.indexOf('cache.get('));
    expect(fn.indexOf('ofHolder(')).toBeLessThan(fn.indexOf('db.query('));
    expect(src).not.toMatch(/current\(|currentOrOnly|must\(|require\('\.\/tenant'\)/);       // never the ambient
  });

  test('its two callers hand it the request\'s tenant; module-scope state is the two maps and nothing else', () => {
    expect(callers(/apiKeys\.lookup\(/)).toEqual({
      'lib/auth.jwtOrApiKey.js': ['const rec = await apiKeys.lookup(req.db, apiKey, req.tenant);'],
      'routes/api.keySelfRevoke.js': ['const rec = await apiKeys.lookup(req.db, machine, req.tenant);'],
    });
    expect(linesWhere('lib/apiKeys.js', /^(const|let|var) \w+\s*=\s*new (Map|Set|WeakMap)\(/)).toEqual([
      'const cache   = new Map();',
      'const touched = new Map();',
    ]);
    expect(linesWhere('lib/apiKeys.js', /^let /)).toEqual([]);
  });

  test('the mint and the scope edit hand the request\'s tenant to the validator that judges the fan-out scope', () => {
    expect(linesWhere('lib/apiKeys.js', /machineKeyScopes\(/)).toEqual([
      'function machineKeyScopes(scopes, tenant) {',
      'const list = machineKeyScopes(scopes, tenant);',
      'const list = machineKeyScopes(scopes, tenant);',
    ]);
    expect(linesWhere('routes/admin.apiKeys.js', /apiKeys\.(createKey|setScopes)\(|await apply\(/)).toEqual([
      'const out = await apiKeys.createKey(req.db, label, req.auth.userId, req.body?.scopes, req.body?.ttlMinutes, req.tenant);',
      'const { before, after } = await apply(req.db, id, req.body || {}, req.tenant);',
      "editHandler('scopes_edited', (db, id, body, tenant) => apiKeys.setScopes(db, id, body.scopes, tenant),",
    ]);
    expect(callers(/\bgrantableOn\(/)).toEqual({
      'lib/apiKeys.js': ['if (list.includes(fanOut.FANOUT_SCOPE) && !fanOut.grantableOn(tokenTenant.ofHolder({ tenant }))) {'],
      'lib/tickFanOut.js': ['function grantableOn(tenant) {'],
    });
  });
});

describe('lib/hookCredentialHeaders.js', () => {
  test('no process-wide union: state is `unions`, by tenant id, and the loader reads the db it was handed', () => {
    const src = codeOf('lib/hookCredentialHeaders.js');
    expect(linesWhere('lib/hookCredentialHeaders.js', /^(const|let|var) unions?\b/)).toEqual(['const unions = new Map();']);
    expect(linesWhere('lib/hookCredentialHeaders.js', /\bunions\./)).toEqual([
      'let union = unions.get(t.id);',
      'if (!union) { union = { names: new Set(), at: 0, inflight: null }; unions.set(t.id, union); }',
      'function invalidateConfiguredHeaderNames() { for (const u of unions.values()) u.at = 0; }',
    ]);
    expect(linesWhere('lib/hookCredentialHeaders.js', /\.query\(/)).toEqual(['const [rows] = await db.query(UNION_SQL);']);
    expect(src).not.toMatch(/current\(|currentOrOnly|must\(|getDb\(/);
  });

  test('the receiver names its request\'s tenant; the service (run by the drain inside its tenant) hands only the db', () => {
    expect(callers(/configuredHeaderNames\(/)).toEqual({
      'lib/hookCredentialHeaders.js': ['async function configuredHeaderNames(db, tenant) {'],
      'routes/api.hooks.js': ['headers: stripSensitiveHeaders(req.headers, hook, await configuredHeaderNames(db, req.tenant)),'],
      'services/hookService.js': [
        'input = scrubInputHeaders(input, hook, await configuredHeaderNames(db));',
        'input = scrubInputHeaders(input, hook, await configuredHeaderNames(db));',
      ],
    });
  });
});

describe('lib/auth.jwtOrApiKey.js', () => {
  test('the refresh-on-miss throttle is a Map, read and written by the tenant\'s slot', () => {
    expect(linesWhere('lib/auth.jwtOrApiKey.js', /lastForcedRefreshAt/)).toEqual([
      'const lastForcedRefreshAt = new Map();',
      'if (apiKey.startsWith("yci_") && Date.now() - (lastForcedRefreshAt.get(refreshSlot) || 0) > FORCED_REFRESH_MIN_MS) {',
      'lastForcedRefreshAt.set(refreshSlot, Date.now());',
    ]);
    expect(linesWhere('lib/auth.jwtOrApiKey.js', /^let /)).toEqual([]);
  });
});

// ─── T4b, first cut: the write-path data caches and the configured provider ───
// Behaviour is tests/tenantCaches.data.test.js.
describe('T4b: the write-path data caches hold nothing outside a tenant\'s slot', () => {
  test('lib/internal_functions/db.js: the write-schema cache is read and written by `<tenant id>:<table>`; both callers resolve the tenant before the transaction', () => {
    const f = 'lib/internal_functions/db.js';
    expect(linesWhere(f, /_schemaCache\b/)).toEqual([
      'let _schemaCache = new Map();',
      'if (_schemaCache.has(slot)) return _schemaCache.get(slot);',
      '_schemaCache.set(slot, entry);',
      'function resetWriteSchemaCache() { _schemaCache = new Map(); }',
    ]);
    expect(linesWhere(f, /\bconst slot = /)).toEqual(['const slot = `${forTenant.id}:${table}`;']);
    expect(linesWhere(f, /_getWritableSchema\(|_wdbTenant\(/)).toEqual([
      'function _wdbTenant(db, fnName, caller) {',
      'async function _getWritableSchema(conn, table, forTenant) {',
      "const forTenant = _wdbTenant(db, 'update_db', fns.update_db);",
      'const schema  = await _getWritableSchema(conn, table, forTenant);',
      "const forTenant = _wdbTenant(db, 'insert_db', fns.insert_db);",
      'const schema = await _getWritableSchema(conn, table, forTenant);',
    ]);
    const src = codeOf(f);
    for (const fn of ['update_db', 'insert_db']) {
      const body = src.slice(src.indexOf(`fns.${fn} = async (params, db) => {`));
      expect([fn, body.indexOf('_wdbTenant(') > -1 && body.indexOf('_wdbTenant(') < body.indexOf('await ')]).toEqual([fn, true]);
    }
  });

  test('services/fieldDefService.js: both maps are read and written by the tenant\'s slot, resolved before the query', () => {
    const f = 'services/fieldDefService.js';
    expect(linesWhere(f, /\b(_cache|_colCache)\.\w+\(/)).toEqual([
      '_cache.clear();',
      '_colCache.clear();',
      'const hit = _cache.get(slot);',
      'if (gen === _genOf(who)) _cache.set(slot, entry);',
      'const hit = _colCache.get(slot);',
      'if (gen === _genOf(who)) _colCache.set(slot, { at: Date.now(), set });',
    ]);
    expect(linesWhere(f, /\bconst (slot|who|healFor) = /)).toEqual([
      "const who = _who(db, 'defs');", 'const slot = `${who.id}:${entity}`;',
      "const who = _who(db, 'writableColumns');", 'const slot = `${who.id}:${entity}`;',
      "const healFor = _who(db, 'queryListWithCf');",
    ]);
    // the generation is the tenant's own; the list query's self-heal bumps its own tenant only
    expect(linesWhere(f, /\bbump\(/)).toEqual(['function bump(tenant) {', 'bump();', 'bump();', 'bump();', 'bump(healFor);']);
    expect(linesWhere(f, /_genOf\(|_genAll|_gens\b/)).toEqual([
      'let _genAll = 0;',
      'const _gens = new Map();',
      'const _genOf = (t) => `${_genAll}:${_gens.get(t.id) || 0}`;',
      '_genAll++;',
      '_gens.set(t.id, (_gens.get(t.id) || 0) + 1);',
      'const gen = _genOf(who);',
      'if (gen === _genOf(who)) _cache.set(slot, entry);',
      'const gen = _genOf(who);',
      'if (gen === _genOf(who)) _colCache.set(slot, { at: Date.now(), set });',
    ]);
    const src = codeOf(f);
    for (const head of ['async function _load(db, entity) {', 'async function writableColumns(db, entity) {', 'async function queryListWithCf(db, {']) {
      const body = src.slice(src.indexOf(head));
      expect([head, body.indexOf('_who(') > -1 && body.indexOf('_who(') < body.indexOf('await ')]).toEqual([head, true]);
    }
  });

  test('services/calendarTypeService.js: no registry or options variable at module scope — one state per tenant, and nothing re-reads it after an await', () => {
    const f = 'services/calendarTypeService.js';
    expect(linesWhere(f, /^let /)).toEqual([]);
    expect(linesWhere(f, /^(const|let|var) \w+\s*=\s*new (Map|Set|WeakMap)\(/)).toEqual([
      'const _states = new Map();',
      'const _warnedUnmapped = new Set();',
      'const _warnedCollisions = new Set();',
    ]);
    expect(linesWhere(f, /_states\./)).toEqual([
      'let st = _states.get(t.id);',
      'if (!st) { st = { cache: null, optCache: null, lastLoadWarnAt: 0 }; _states.set(t.id, st); }',
      '_states.clear();',
    ]);
    expect(linesWhere(f, /_stateFor\(/)).toEqual([
      'function _stateFor(db, what, tenant) {',
      "return (await _loadInto(_stateFor(db, 'loadRegistry'), db, opts)).map;",
      "return _loadInto(_stateFor(db, 'registry'), db, opts);",
      "const st = _stateFor(db, 'loadOptions');",
      "_stateFor(null, '_primeOptions', tenant).optCache = { at: Date.now(), primed: true, rows: (rows || []).map(_shapeOption) };",
      "const st = _stateFor(null, '_primeCache', tenant);",
    ]);
    // the loaders answer with the object they wrote or checked, never `st.cache` / `st.optCache` read back after the query
    const src = codeOf(f);
    const loadInto = src.slice(src.indexOf('async function _loadInto('), src.indexOf('async function _idx('));
    expect(loadInto.match(/return [^;]+;/g)).toEqual(['return st.cache;', 'return st.cache;', 'return cold;', 'return loaded;']);
    const loadOptions = src.slice(src.indexOf('async function loadOptions('), src.indexOf('function _primeOptions('));
    expect(loadOptions.match(/return [^;]+;/g)).toEqual(['return st.optCache.rows;', 'return st.optCache.rows;', 'return [];', 'return rows;']);
  });

  test('services/documentSourceService.js: the configured provider is a value per tenant id; no process-wide one is left', () => {
    const f = 'services/documentSourceService.js';
    expect(linesWhere(f, /^let /)).toEqual([]);
    expect(linesWhere(f, /_configuredBy\b/)).toEqual([
      'const _configuredBy = new Map();',
      'const _valueOf = (t) => _configuredBy.get(t.id) || CONFIGURED_DEFAULT;',
      '_configuredBy.set(t.id, next);',
    ]);
    expect(linesWhere(f, /\b_tenantOf\(/)).toEqual([
      "return _valueOf(_tenantOf(null, 'configured', { caller: configured }));",
      "const t = _tenantOf(null, '_setConfigured', { tenant });",
      "t = _tenantOf(db, 'refreshConfigured');",
    ]);
    expect(callers(/refreshConfigured\(/)).toEqual({
      'routes/api.appSettings.js': ["if (out.changed && key === 'storage_provider') await require('../services/documentSourceService').refreshConfigured(req.db);"],
      'services/documentSourceService.js': ['async function refreshConfigured(db) {'],
      // T8a: the first line is the same read for a tenant the registry adds after boot (its hook)
      'startup/init.js': ["require('../services/documentSourceService').refreshConfigured(getDb(x)), [t]);", "require('../services/documentSourceService').refreshConfigured(getDb(t)));"],
    });
  });
});

// ─── T4b, second cut ───
// Behaviour is tests/tenantCaches.data2.test.js; what cannot be driven from a
// test without a provider or an unexported function is pinned here on source.
describe('T4b: the remaining caches, slots and limiters', () => {
  test('every limiter built by makeLimiter is called with a client IP or through tenantKey — the exceptions are listed', () => {
    const bare = {};
    for (const f of SERVER_FILES) {
      const src = codeOf(f);
      const names = [...src.matchAll(/^(?:const|let) (\w+)\s*=\s*(?:require\([^)]*\)\.)?makeLimiter\(/gm)].map((m) => m[1]);
      for (const n of names) {
        const calls = linesWhere(f, new RegExp(`\\b${n}\\(`)).filter((l) => !/makeLimiter\(|_reset\w* = /.test(l));
        const loose = calls.filter((l) => !new RegExp(`\\b${n}\\((tenantKey\\(req, |getClientIp\\(req\\)\\)|ip\\))`).test(l));
        if (loose.length) bare[f] = (bare[f] || []).concat(loose);
      }
    }
    expect(bare).toEqual({
      // keyed by the request's tenant id directly ('staff:' + doorbellTenant.hostTenant(req).id)
      'routes/mailboxIngest.js': ["if (staff && staffRunLimited('staff:' + (mine ? mine.id : 'none'))) {"],
    });
  });

  test('the express-rate-limit sites key by tenant too: the three receivers, the document-request page\'s four, the short link\'s', () => {
    expect(callers(/keyGenerator:/)).toEqual({
      'routes/api.checklists.js': [
        'keyGenerator: (req) => tenantKey(req, getClientIp(req)),',
        'keyGenerator: (req) => tenantKey(req, getClientIp(req)),',
        'keyGenerator: (req) => tenantKey(req, getClientIp(req)),',
        'keyGenerator: (req) => tenantKey(req, getClientIp(req)),',
      ],
      'routes/api.redirects.js': ['keyGenerator: (req) => tenantKey(req, getClientIp(req)),'],
      'routes/api.emailIngest.js': ['keyGenerator:    (req) => tenantKey(req, getClientIp(req)),'],
      'routes/api.esign.js': ['keyGenerator: (req) => tenantKey(req, `esign:${getClientIp(req)}`),'],
      'routes/api.hooks.js': ['keyGenerator: (req) => tenantKey(req, `${req.params.slug}:${getClientIp(req)}`),'],
    });
  });

  test('services/availabilityService.js: the free/busy key leads with the tenant, asked before the first await', () => {
    const f = 'services/availabilityService.js';
    expect(linesWhere(f, /_freeBusyCache\b/)).toEqual([
      'const _freeBusyCache = new Map();',
      'const cached = _freeBusyCache.get(cacheKey);',
      '_freeBusyCache.set(cacheKey, { at: Date.now(), intervals });',
    ]);
    expect(linesWhere(f, /_freeBusyCacheKey\(|return `t\$\{tenantId\}/)).toEqual([
      'function _freeBusyCacheKey(tenantId, providerId, calendarIds, fromMs, toMs) {',
      'return `t${tenantId}|${providerId}|${cals}|${fromMs}|${toMs}`;',
      "const cacheKey = _freeBusyCacheKey(require('../lib/tenantDb').tenantFor(db, 'availability.fetchGcalBusy').id, providerId, cals, from, to);",
    ]);
    const src = codeOf(f);
    const fn = src.slice(src.indexOf('async function fetchGcalBusy(db, {'));
    expect(fn.indexOf('tenantFor(')).toBeLessThan(fn.indexOf('await '));
  });

  test('the alert gates and flags: eventService, portalCardEngine, videoService read and write by the tenant\'s slot', () => {
    expect(linesWhere('services/eventService.js', /_lastGcalAlertAt\b/)).toEqual([
      'const _lastGcalAlertAt = new Map();',
      'if ((now - (_lastGcalAlertAt.get(slot) || 0)) < GCAL_ALERT_THROTTLE_MS) return;',
      '_lastGcalAlertAt.set(slot, now);',
    ]);
    expect(linesWhere('lib/portalCardEngine.js', /_alertedCardKeys\b/)).toEqual([
      'const _alertedCardKeys = new Set();',
      'if (_alertedCardKeys.has(slot)) return;',
      '_alertedCardKeys.add(slot);',
      'function _resetAlertGate() { _alertedCardKeys.clear(); }',
    ]);
    expect(linesWhere('services/videoService.js', /eventLookupFailing\b/)).toEqual([
      'const eventLookupFailing = new Set();',
      'eventLookupFailing.delete(tid);',
      "const severity = isTransient(err) && !eventLookupFailing.has(tid) ? 'warning' : 'error';",
      'eventLookupFailing.add(tid);',
    ]);
  });

  test('routes/admin.dbConsole.js and routes/admin.apiTester.js: one schema promise per tenant', () => {
    for (const f of ['routes/admin.dbConsole.js', 'routes/admin.apiTester.js']) {
      const lines = linesWhere(f, /schemaReady\b/);
      expect([f, lines.filter((l) => !/schemaReady\.(has|get|set|delete)\(tid/.test(l))]).toEqual([f, ['const schemaReady = new Map();']]);
      expect([f, lines.some((l) => /schemaReady\.set\(tid, ready\)/.test(l)), lines.some((l) => /schemaReady\.delete\(tid\)/.test(l))]).toEqual([f, true, true]);
    }
  });

  test('services/brandService.js and services/hostRouteService.js: key / state by tenant, nothing else changed in shape', () => {
    expect(linesWhere('services/brandService.js', /\bcache\.\w+\(|^let (cache|generation)\b/)).toEqual([
      'let cache = new Map();',
      'let generation = 0;',
      'const hit = cache.get(slot);',
      'if (gen === generation) cache.set(slot, { row, at: now });',
    ]);
    const f = 'services/hostRouteService.js';
    expect(linesWhere(f, /^(const|let|var) (cache|refreshAfter|loading|states|generation|noTenantLogged)\b/)).toEqual([
      'const states = new Map();',
      'let generation = 0;',
      'const noTenantLogged = new Set();',
    ]);
    const src = codeOf(f);
    const lookup = src.slice(src.indexOf('async function lookup(db, host, path) {'), src.indexOf('function canonicalPath('));
    expect(lookup.indexOf('tenantFor(')).toBeLessThan(lookup.indexOf('await '));
    expect(lookup.match(/return [^;]+;/g)).toEqual(['return null;', 'return null;', 'return st.cache.get(keyOf(host, path)) || null;']);
  });

  test('lib/firmConfig.js: the env fallback sits behind "the implicit tenant only"', () => {
    const src = codeOf('lib/firmConfig.js');
    const fn = src.slice(src.indexOf('function valueFor(t, key) {'), src.indexOf('function cfg(key) {'));
    expect(fn.indexOf('if (t !== tenant.implicit()) return null;')).toBeGreaterThan(-1);
    expect(fn.indexOf('if (t !== tenant.implicit()) return null;')).toBeLessThan(fn.indexOf('process.env['));
    expect(linesWhere('lib/firmConfig.js', /process\.env\[/)).toHaveLength(2);
  });
});
