// tests/doorbellTenant.sweep.test.js
//
/**
 * Tenancy T7 — source sweep: who names a task's tenant, who checks it, who
 * fans a tick out. Every list is EXACT; a slice that adds a task handler, a
 * tick or an enqueue path edits it in the same commit.
 *
 *  1. Every task path the front door lets through directly has a handler, and
 *     each handler calls doorbellTenant.refused() with ITS kind, after its
 *     own 400/403 and before it reads a handle. No handler compares by hand:
 *     the header's name exists in lib/doorbellTenant.js alone.
 *  2. lib/taskQueue.js and lib/hookSpool.js name the tenant ONCE, through
 *     tenant.ambientOrSoleOrNull (their only caller), before any await, and
 *     read config through firmConfig.cfgFor — never the ambient reader
 *     (hookSpool's boot warmup excepted, by name).
 *  3. A tick: tickFanOut.plan() is called by the two tick routes alone; the
 *     fanned-out pass takes the handle from the LOOP; req.db appears only on
 *     the one-tenant path. The waits are the ones ruled.
 *  4. The tick.fanout scope: machine keys only — the session-key mint, edit
 *     and child paths refuse it, no default holds it, and nothing that lists
 *     a session key's scopes offers it.
 *
 * Run: npx jest tests/doorbellTenant.sweep.test.js
 */
'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'doorbell-sweep-test-secret';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
/** Source with comments removed (block comments, then whole-line and trailing // comments outside strings — good enough for these files). */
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
const filesWhere = (re) => SERVER_FILES.filter((f) => re.test(codeOf(f)));
const linesWhere = (rel, re) => codeOf(rel).split('\n').filter((l) => re.test(l)).map((l) => l.trim());

test('the sweep reads real files, and its comment stripper keeps code', () => {
  expect(SERVER_FILES.length).toBeGreaterThan(300);
  expect(codeOf('lib/doorbellTenant.js')).toContain("const HEADER = 'x-yc-task-tenant';");
  expect(codeOf('lib/doorbellTenant.js')).not.toContain('Whose doorbell is it');
});

// ── 1. handlers ─────────────────────────────────────────────────────────────
describe('task handlers', () => {
  const HANDLERS = [
    { file: 'routes/process_jobs.js', route: 'router.post("/process-job/:id"', kind: 'job', before: 'runJobPass(req.db, { jobId: id })', after: 'invalid job id' },
    { file: 'routes/process_jobs.js', route: 'router.post("/process-domain-event/:id"', kind: 'domain_event', before: 'domainEventDrain.drainOne(req.db, id)', after: 'invalid domain event id' },
    { file: 'routes/process_jobs.js', route: 'router.post("/process-hook-execution/:id"', kind: 'hook_execution', before: 'hookDrain.drainOne(req.db, id)', after: 'invalid hook execution id' },
    { file: 'routes/internal/hookReplay.js', route: 'router.post(hookSpool.REPLAY_PATH', kind: 'hook_spool', before: 'const db = req.db;', after: 'internal key required' },
  ];

  test('refused() is called by exactly these four handlers, each with its own kind', () => {
    const calls = {};
    for (const f of filesWhere(/doorbellTenant\.refused\(/)) calls[f] = linesWhere(f, /doorbellTenant\.refused\(/);
    expect(calls).toEqual({
      'routes/internal/hookReplay.js': ["if (doorbellTenant.refused(req, res, 'hook_spool')) return;"],
      'routes/process_jobs.js': [
        "if (doorbellTenant.refused(req, res, 'job')) return;",
        "if (doorbellTenant.refused(req, res, 'domain_event')) return;",
        "if (doorbellTenant.refused(req, res, 'hook_execution')) return;",
      ],
    });
    expect(Object.keys(require('../lib/doorbellTenant').KINDS)).toEqual(HANDLERS.map((h) => h.kind));
  });

  test.each(HANDLERS)('$kind: the check sits inside its handler, after the handler\'s own refusal and before the handle is read', ({ file, route, kind, before, after }) => {
    const src = codeOf(file);
    const start = src.indexOf(route);
    expect(start).toBeGreaterThan(-1);
    const next = src.indexOf('\nrouter.', start + 1);
    const body = src.slice(start, next === -1 ? undefined : next);
    const at = body.indexOf(`doorbellTenant.refused(req, res, '${kind}')`);
    expect(at).toBeGreaterThan(-1);
    expect(body.indexOf(after)).toBeGreaterThan(-1);
    expect(body.indexOf(after)).toBeLessThan(at);
    expect(body.indexOf(before)).toBeGreaterThan(at);
    expect(body.slice(0, at)).not.toMatch(/req\.db/);
  });

  test('every task path the front door lets through directly is one of the four — plus the two ticks', () => {
    const { DIRECT_PATHS } = require('../lib/frontDoor');
    expect(DIRECT_PATHS.map(String)).toEqual([
      '/^\\/process-jobs$/', '/^\\/mailbox-ingest$/',
      '/^\\/process-job\\/\\d{1,20}$/', '/^\\/process-domain-event\\/\\d{1,20}$/', '/^\\/process-hook-execution\\/\\d{1,20}$/',
      '/^\\/internal\\/hook-replay$/',
    ]);
  });

  test('nobody compares by hand: the header\'s name, and a read of it, exist in lib/doorbellTenant.js alone', () => {
    expect(filesWhere(/x-yc-task-tenant/)).toEqual(['lib/doorbellTenant.js']);
    expect(filesWhere(/doorbellTenant\.HEADER|\{\s*HEADER\s*\}\s*=\s*require\(['"][^'"]*doorbellTenant/)).toEqual([]);
    expect(filesWhere(/doorbellTenant\.judge\(/)).toEqual([]);
    expect(linesWhere('lib/doorbellTenant.js', /req\.headers/)).toEqual(['const raw = req.headers ? req.headers[HEADER] : undefined;']);
  });

  test('hostTenant() asks lib/tokenTenant.js — no jest guard of its own, and no req.tenant read here', () => {
    const src = codeOf('lib/doorbellTenant.js');
    expect(src).not.toMatch(/UNDER_JEST|JEST_WORKER_ID|NODE_ENV|\.tenant\b/);
    expect(linesWhere('lib/doorbellTenant.js', /tokenTenant/)).toEqual([
      "const tokenTenant = require('./tokenTenant');",
      'return tokenTenant.ofHolder(req);',
    ]);
    // T4: two more callers of the silent resolver, neither judging a token — whose api_keys table
    // (lib/apiKeys.js, a tenant ARGUMENT) and whose throttle bucket (lib/rateLimiter.js tenantKey)
    const askers = {};
    for (const f of filesWhere(/\.ofHolder\(/)) askers[f] = linesWhere(f, /\.ofHolder\(/);
    expect(askers).toEqual({
      'lib/apiKeys.js': [
        'const t = tokenTenant.ofHolder({ tenant });',
        'if (list.includes(fanOut.FANOUT_SCOPE) && !fanOut.grantableOn(tokenTenant.ofHolder({ tenant }))) {',
      ],
      'lib/doorbellTenant.js': ['return tokenTenant.ofHolder(req);'],
      'lib/rateLimiter.js': ["const t = require('./tokenTenant').ofHolder(req);"],
    });
    expect(filesWhere(/hostTenant\(/)).toEqual(['lib/doorbellTenant.js', 'lib/tickFanOut.js', 'routes/mailboxIngest.js']);
  });
});

// ── 2. the enqueue side ─────────────────────────────────────────────────────
describe('who names a task\'s tenant', () => {
  test('tenant.ambientOrSoleOrNull has two callers: lib/taskQueue.js and lib/hookSpool.js, one line each', () => {
    const calls = {};
    for (const f of filesWhere(/ambientOrSoleOrNull/)) calls[f] = linesWhere(f, /ambientOrSoleOrNull/);
    expect(calls).toEqual({
      'lib/hookSpool.js': ["const t = require('./tenant').ambientOrSoleOrNull('hookSpool:put');"],
      'lib/taskQueue.js': ["const t = require('./tenant').ambientOrSoleOrNull('taskQueue:' + kind);"],
      'lib/tenant.js': [
        'function ambientOrSoleOrNull(hint) {',
        'try { noteNoAmbient(hint, ambientOrSoleOrNull); } catch (_) {  }',   // the tally is told which entry it came through
        'const api = { isTenant, implicit, platform, all, active, byId, record, claimRegistry, ownerOfHost, soleOrNull, run, current, must, currentOrOnly, ambientOrSoleOrNull, countNoAmbient, noAmbientSites, probeNoAmbient };',
      ],
    });
  });

  test('lib/taskQueue.js: one enqueue body; the tenant is read before any await; config by NAME only; no other ambient read', () => {
    const src = codeOf('lib/taskQueue.js');
    expect(src.match(/createTask\(/g)).toHaveLength(1);
    const body = src.slice(src.indexOf('async function _enqueue('), src.indexOf('async function warmup('));
    expect(body.indexOf('ambientOrSoleOrNull(')).toBeGreaterThan(-1);
    expect(body.indexOf('ambientOrSoleOrNull(')).toBeLessThan(body.indexOf('await '));
    expect(body).toContain('const conf = resolveConfig(t);');
    expect(body).toContain('doorbellTenant.taskName(kind, t, tail)');
    expect(body).toContain("headers: { 'x-api-key': conf.apiKey, ...doorbellTenant.headersFor(t) },");
    expect(src).not.toMatch(/\bcfg\(|cfgList\(|cfgJson\(|platformCfg\(/);
    expect(src).not.toMatch(/\.(current|must|currentOrOnly)\(/);
    expect(src.match(/cfgFor\(t, '/g)).toHaveLength(3);
    // the three doorbells hand _enqueue a kind and a tail — none builds a name itself
    expect(src).not.toMatch(/taskName:/);
    expect(src.match(/kind:\s+'(job|domain_event|hook_execution)'/g)).toHaveLength(3);
    // warmup reads env alone
    const warm = src.slice(src.indexOf('async function warmup('));
    expect(warm).not.toMatch(/cfgFor|resolveConfig|ambientOrSoleOrNull/);
  });

  test('lib/hookSpool.js: put() names the tenant before any await and reads that tenant\'s config; only warmup() uses the ambient reader', () => {
    const src = codeOf('lib/hookSpool.js');
    const put = src.slice(src.indexOf('async function put('), src.indexOf('async function warmup('));
    expect(put.indexOf('ambientOrSoleOrNull(')).toBeLessThan(put.indexOf('await '));
    expect(put).toContain('const conf = resolveConfig(t);');
    expect(put).toContain("doorbellTenant.taskName('hook_spool', t, spoolId)");
    expect(put).toContain('...doorbellTenant.headersFor(t) }');
    const warm = src.slice(src.indexOf('async function warmup('), src.indexOf('function _test('));
    expect(warm).toContain('const conf = resolveConfig();');
    expect(src.match(/resolveConfig\(/g)).toHaveLength(3);          // the definition, put(t), warmup()
  });

  test('firmConfig.cfgFor is called by the two task modules and the front door alone — each names its tenant first', () => {
    // storage-seam D5c: services/gcsDocumentProvider.js reads NO setting — its bucket is the registry's (tenantDb.docBucketFor)
    // lib/frontDoor.js kindOfHostFor(t, host): the app_url of the tenant its caller named, to tell that tenant's app host
    expect(filesWhere(/cfgFor\(/)).toEqual(['lib/firmConfig.js', 'lib/frontDoor.js', 'lib/hookSpool.js', 'lib/taskQueue.js']);
    expect(codeOf('lib/frontDoor.js').match(/cfgFor\(t, 'app_url'\)/g)).toHaveLength(1);
    expect(codeOf('services/gcsDocumentProvider.js')).not.toMatch(/firmConfig|cfgFor/);
  });

  test('task names are built in lib/doorbellTenant.js alone: no other file spells a d-/de-/he-/hs- task id', () => {
    expect(filesWhere(/doorbellTenant\.taskName\(/)).toEqual(['lib/hookSpool.js', 'lib/taskQueue.js']);
    expect(filesWhere(/[`'"](d|de|he|hs)-\$\{/)).toEqual([]);
  });
});

// ── 3. ticks ────────────────────────────────────────────────────────────────
describe('who fans a tick out', () => {
  test('tickFanOut.plan / runAll are called by the two tick routes alone', () => {
    expect(filesWhere(/tickFanOut\.(plan|runAll)\(/)).toEqual(['routes/mailboxIngest.js', 'routes/process_jobs.js']);
    expect(linesWhere('routes/process_jobs.js', /tickFanOut\.(plan|runAll)\(/)).toEqual([
      "const fanOut = tickFanOut.plan(req, 'process-jobs');",
      "outcomes = await tickFanOut.runAll('process-jobs', fanOut, (t, db) => runJobPass(db), tenantWaitMs(fanOut.length));",
    ]);
    expect(linesWhere('routes/mailboxIngest.js', /tickFanOut\.(plan|runAll)\(/)).toEqual([
      "const fanOut = staff ? null : tickFanOut.plan(req, 'mailbox-ingest');",
      "outcomes = await tickFanOut.runAll('mailbox-ingest', fanOut, (t, db) => runIngest(db, { budgetMs: shares.get(t) }), waitFor);",
    ]);
  });

  test('the request\'s handle is used on the one-tenant path only: every req.db in the two tick routes, line by line', () => {
    expect(linesWhere('routes/process_jobs.js', /req\.db/)).toEqual([
      'const out = await runJobPass(req.db);',
      'const out = await runJobPass(req.db, { jobId: id });',
      'const out = await domainEventDrain.drainOne(req.db, id);',
      'const out = await hookDrain.drainOne(req.db, id);',
    ]);
    expect(linesWhere('routes/mailboxIngest.js', /req\.db/)).toEqual([
      'const out = await runIngest(req.db);',
      'if (staff && !(await isSuperuser(req.db, req.auth.userId))) {',
    ]);
    // and the fanned-out branch returns before the one-tenant code
    for (const [file, own] of [['routes/process_jobs.js', 'await runJobPass(req.db);'], ['routes/mailboxIngest.js', 'await runIngest(req.db);']]) {
      const src = codeOf(file);
      const branch = src.slice(src.indexOf('if (fanOut) {'), src.indexOf(own));
      expect(branch).toMatch(/return res\.json\(\{ \.\.\.top, tenants: tickFanOut\.summary\(/);
      expect(branch).not.toMatch(/req\.db/);
    }
  });

  test('lib/tickFanOut.js: the pass runs inside tenant.run on the loop\'s handle; one platform-sink alert site per kind', () => {
    const src = codeOf('lib/tickFanOut.js');
    expect(src).toContain('const work = tenants.run(t, async () => pass(t, getDb(t)));');
    expect(src).toContain("{ getDb = require('./tenantDb').getDb } = {}");
    expect(src.match(/platformDb\(\)/g)).toHaveLength(2);
    expect(src.match(/kind: 'tick_(no_fanout|tenant_failed)'/g)).toEqual(["kind: 'tick_no_fanout'", "kind: 'tick_tenant_failed'"]);
    expect(src).toContain('group_key: `tick_no_fanout:${tick}`');
    expect(src).toContain('group_key: `tick_tenant_failed:${tick}:${t.id}`');
    expect(src).toContain('if (all.length === 1) return null;');
    expect(src.indexOf('if (all.length === 1) return null;')).toBeLessThan(src.indexOf('hostTenant(req) !== tenants.implicit()) return null;'));
    expect(src).toContain('if (timer) clearTimeout(timer);');
  });

  test('the waits are the ruled ones: /process-jobs min(240 s, (900 − 60) s / N); /mailbox-ingest max(20 s, what is LEFT of the run budget / the tenants left) + 30 s, asked at each turn', () => {
    const pj = codeOf('routes/process_jobs.js');
    expect(pj).toContain('const TICK_DEADLINE_MS = 900_000;');
    expect(pj).toContain('const TICK_MARGIN_MS = 60_000;');
    expect(pj).toContain('const TICK_TENANT_MAX_MS = 240_000;');
    expect(pj).toContain('return Math.min(TICK_TENANT_MAX_MS, Math.floor((TICK_DEADLINE_MS - TICK_MARGIN_MS) / count));');
    const mi = codeOf('routes/mailboxIngest.js');
    expect(mi).not.toMatch(/100_000|100000/);                                     // the base is the run's own budget, env included
    expect(mi).toContain("const { runIngest, resolveBudgetMs } = require('../services/mailbox/mailboxIngestService');");
    expect(mi).toContain('const FANOUT_BUDGET_MIN_MS = 20_000;');
    expect(mi).toContain('const FANOUT_GRACE_MS = 30_000;');
    // H1: the share rolls forward (tests/mailboxIngest.fanOutBudget.test.js runs it on a fake clock)
    expect(mi).toContain('return Math.max(FANOUT_BUDGET_MIN_MS, Math.floor(remainingMs / Math.max(1, tenantsLeft)));');
    expect(mi).toContain('const totalMs = resolveBudgetMs();');
    expect(mi).toContain('const share = tenantBudgetMs(totalMs - (Date.now() - startedAt), list.length - index);');
    expect(mi).toContain('return share + FANOUT_GRACE_MS;');
    // the doorbell window the docs quote
    expect(require('../lib/taskQueue').ACCEL_WINDOW_MS).toBe(90000);
  });

  test('the staff throttle is one bucket per tenant', () => {
    expect(linesWhere('routes/mailboxIngest.js', /staffRunLimited\(/)).toEqual(["if (staff && staffRunLimited('staff:' + (mine ? mine.id : 'none'))) {"]);
  });
});

// ── 4. the scope ────────────────────────────────────────────────────────────
describe('tick.fanout is a machine-key scope', () => {
  const keys = require('../routes/api.readonlyKeys');
  const { sessionScopes, childScopesWithin, Refusal } = keys._rules;
  const caps = require('../lib/capabilities');
  const refusal = (fn) => { try { fn(); } catch (e) { return e; } return null; };

  test('the session-key mint and edit validator refuses it, alone or among good scopes', () => {
    for (const list of [['tick.fanout'], ['sql.ro', 'tick.fanout'], ['sql.ro', 'scratch', 'alert', 'tick.fanout']]) {
      const e = refusal(() => sessionScopes(list));
      expect(e).toBeInstanceOf(Refusal);
      expect(e.status).toBe(400);
      expect(e.body.error).toMatch(/machine-key scope\(s\) on a session key: tick\.fanout/);
    }
    expect(sessionScopes(['sql.ro', 'scratch'])).toEqual(['sql.ro', 'scratch']);
  });

  test('both session-key writers go through that validator; the child path is held to CHILD_SCOPES', () => {
    const src = codeOf('routes/api.readonlyKeys.js');
    expect(linesWhere('routes/api.readonlyKeys.js', /sessionScopes\(/)).toEqual([
      'function sessionScopes(list) {',
      'scopes = scopesIn === undefined ? [...DEFAULT_SCOPES] : sessionScopes(scopesIn);',
      'const scopes = sessionScopes(scopesIn);',
    ]);
    expect(src).toContain('const delegable = CHILD_SCOPES.filter(s => keyAllows(req.auth, s));');
    expect(src).toContain('childScopesWithin(scopes, delegable);');
    expect(refusal(() => childScopesWithin(['sql.ro', 'tick.fanout'], caps.CHILD_SCOPES))).toBeInstanceOf(Refusal);
    expect(caps.CHILD_SCOPES).not.toContain('tick.fanout');
    expect(src).not.toMatch(/DEFAULT_SCOPES[^\n]*tick\.fanout/);
    expect(linesWhere('routes/api.readonlyKeys.js', /const DEFAULT_SCOPES/).join(' ')).not.toContain('tick');
  });

  test('nothing that lists a session key\'s scopes offers it: whoami and the mint vocabulary enumerate KEY_SCOPES', () => {
    expect(linesWhere('routes/api.readonly.js', /Object\.keys\(KEY_SCOPES\)/)).toEqual(['scopes: Object.keys(KEY_SCOPES).filter((s) => keyAllows(req.auth, s)),']);
    expect(linesWhere('routes/api.readonlyKeys.js', /scope_vocabulary/)).toEqual([
      'scope_vocabulary: Object.entries(KEY_SCOPES).map(([name, v]) => ({ name, desc: v.desc, ...(v.explicit ? { explicit: true } : {}) })),',
    ]);
    expect(SERVER_FILES.filter((f) => /MACHINE_KEY_SCOPES/.test(read(f)))).toEqual(['lib/capabilities.js', 'lib/tickFanOut.js', 'routes/admin.apiKeys.js', 'routes/api.readonlyKeys.js']);   // tickFanOut names it in a comment only; admin.apiKeys keeps a machine scope through a scope save
    // raw source here: lib/capabilities.js has '/api/temp/clio/*' in a string, which a comment stripper eats from
    expect(SERVER_FILES.filter((f) => /['"`]tick\.fanout['"`]/.test(read(f)))).toEqual(['lib/capabilities.js', 'lib/tickFanOut.js']);
  });

  test('a machine key may be given it — and only by a superuser route', () => {
    const { machineKeyScopes } = require('../lib/apiKeys');
    expect(machineKeyScopes(['route:/mailbox-ingest', 'tick.fanout'])).toEqual(['route:/mailbox-ingest', 'tick.fanout']);
    const admin = codeOf('routes/admin.apiKeys.js');
    const routes = admin.match(/router\.(get|post|patch|delete)\([^\n]*/g);
    expect(routes.length).toBeGreaterThan(5);
    for (const r of routes) expect(r).toContain('...superuserOnlyFor(TOOL)');
  });
});
