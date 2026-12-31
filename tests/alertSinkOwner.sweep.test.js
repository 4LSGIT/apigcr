// tests/alertSinkOwner.sweep.test.js
//
// Tenancy R2a — the operator's alert sink has ONE owner, and no code asks the
// environment-wired tenant in its place.
//
// lib/platformDb.js sinkOwner() says whose database the sink is. With env
// ALERT_SINK unset its answer is lib/tenant.js implicit(), so `t ===
// tenant.implicit()` at a site that means "the sink's owner" would be right
// there and wrong once the switch is set (R2c), with nothing to show it. This
// sweep is what shows it. Over
// every .js under lib/ routes/ services/ startup/ and server.js:
//
//   1. EVERY place that names the wired tenant — implicit(), isImplicit( /
//      _isImplicit(, IMPLICIT_ID — is on the list below with its reason:
//        WIRED     what the environment decides and the sink does not: the
//                  database login and env settings, the env zone, the schema
//                  reference, legacy tokens and tasks, the firm's literals,
//                  the registry's own rules about the wired row
//        SINK-DEF  the ONE line that answers for the sink: sinkOwner()'s body
//        R3        operator notices (who the operator is, for a notice:
//                  lib/operatorNotice.js noticeOwner() — its own switch,
//                  env OPERATOR_NOTICES, and its own fallback)
//        R4        the tick and its scheduler (who may fan out, whose pass
//                  is the answer's top level)
//        R5        the front door (which tenant a host name enters)
//      (R3 – R5: ref/plans.md, "Platform tenant: the duties".)
//      A file that can reach the sink (its code names lib/alerting or
//      lib/platformDb) is listed LINE BY LINE. A file that cannot is listed
//      whole, with one reason; the day it can, this test moves it.
//      A new site, a changed line and an entry that matches nothing all fail.
//   2. Who asks the owner (sinkOwner / isSinkOwner), who asks for the sink's
//      handle (platformDb() / owns), and who asks for the wired tenant's pool
//      by name (wiredDb / ownsWired): exact lines. No handle is kept — each
//      platformDb() is an argument, or a local of the function that raises.
//   3. The drift watch reads its `reference` for the schema and nothing else.
//   4. None of those names is reached under another name: no aliased
//      destructuring, no bracket access, and the function taken without a
//      call only as the three listed seam defaults.
//
//   5. Who names the PLATFORM tenant (platform() / isPlatform() — R2c):
//      exact lines. The sink's owner is decided from it on one line, in
//      sinkOwner()'s helper, where the fallback is decided too; the other
//      two are the operator's console (R1). And env ALERT_SINK is read in
//      lib/platformDb.js alone. R3: platformNow() names it on a second line
//      there, for the operator's notices — the same test, no switch, nothing
//      noted — and env OPERATOR_NOTICES is read in lib/operatorNotice.js alone.
//
// Comment lines and trailing `//` comments are left out, line by line (no
// block-comment regex — CLAUDE.md, the comment trap). What the sites DO under
// another owner: tests/alertSinkOwner.seam.test.js, .alerting.test.js.
// Mutation-checked by jest exit code (R2a report).
//
// Run: npx jest tests/alertSinkOwner.sweep.test.js
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DIRS = ['lib', 'routes', 'services', 'startup'];

function walk(dir, out = []) {
  for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) walk(rel, out);
    else if (e.name.endsWith('.js')) out.push(rel);
  }
  return out;
}
const FILES = [...DIRS.flatMap((d) => walk(d)), 'server.js'].sort();

// The code of a source, line by line: comment lines and trailing `//` comments blanked.
function codeLines(src) {
  return src.split('\n').map((line) => {
    const t = line.trim();
    if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) return '';
    return line.replace(/\s\/\/\s.*$/, '');
  });
}
const codeOf = (rel) => codeLines(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const hits = (lines, re) => lines.filter((l) => re.test(l)).map((l) => l.trim());
function where(re) {
  const out = {};
  for (const rel of FILES) {
    const h = hits(codeOf(rel), re);
    if (h.length) out[rel] = h;
  }
  return out;
}

const WIRED_NAME = /\bimplicit\(\)|\b_?isImplicit\(|\bIMPLICIT_ID\b/;
const REACHES_SINK = /\balerting\b|\bplatformDb\b/;
const CLASSES = ['WIRED', 'SINK-DEF', 'R3', 'R4', 'R5'];

// Files whose code can reach the sink: [the exact code line (trimmed), its class, why].
const BY_LINE = {
  'lib/alerting.js': [
    ["const _isImplicit = (owner) => owner === require('./tenant').implicit();", 'WIRED', 'the helper itself: used below for the env zone and the schema reference only'],
    ['if (_isImplicit(owner)) return null;', 'WIRED', '_zoneFault: the wired tenant\'s zone has an env fallback and is never unknown'],
    ['const others = tenants.active().filter((t) => t !== tenants.implicit());', 'WIRED', 'the drift watch compares every other tenant with the wired schema'],
    ['const reference = _isImplicit(owner) ? sink : tenantDb.getDb(tenants.implicit());', 'WIRED', 'the drift watch\'s reference handle is the wired tenant\'s, whoever owns the sink'],
    ['else if (!dryRun && _isImplicit(owner)) await _watchSink(db, out);', 'WIRED', 'R2c: the sink watchdog rides the WIRED tenant\'s sweep, the one store that is there when the platform tenant\'s is not'],
  ],
  'lib/doorbellTenant.js': [
    ['return here === tenants.implicit()', 'WIRED', 'a task with no tenant header is a legacy task, honoured on the wired tenant\'s host alone'],
  ],
  'lib/frontDoor.js': [
    ["return publicHosts().forTenant(require('./tenant').implicit());", 'R5', 'the host list the gate judges by is the wired tenant\'s own'],
    ['if (t === reg.implicit()) return kindOfHost(host);', 'R5', 'the kind of a host among the wired tenant\'s'],
    ['const one = registry().implicit().id;', 'WIRED', 'the overlap alert NAMES the incumbent of a host name: the wired tenant, whose own list wins'],
    ["return { kind: 'implicit', tenant: reg.implicit() };", 'R5', 'a host the registry does not name enters the wired tenant'],
    ["if (first.kind === 'implicit' || (first.kind === 'tenant' && first.tenant === registry().implicit())) return enter(first.tenant);", 'R5', 'the wired tenant needs no settings wait at the entry'],
    ["if (verdict.kind === 'implicit' || t === registry().implicit()) return enter(t);", 'R5', 'the same, after the wait'],
  ],
  'lib/operatorNotice.js': [
    ['return (wanted && platformIfReady()) || { who: tenant.implicit(), db: wired, fellBack: wanted };', 'R3', 'operatorNow(), behind noticeOwner(): the wired tenant unless env OPERATOR_NOTICES says the platform tenant and it can be had (fellBack: it was wanted and could not be had)'],
  ],
  'lib/platformDb.js': [
    ['return (wantsPlatform() && platformIfThere()) || tenant.implicit();', 'SINK-DEF', 'sinkOwner(): the one answer — the wired tenant unless the switch says the platform tenant and it can be written to'],
    ['return tenantDb.getDb(tenant.implicit());', 'WIRED', 'wiredDb(): the wired tenant\'s pool by name, for the callers that are not the sink'],
    ['return tenantDb.tenantOf(handle) === tenant.implicit();', 'WIRED', 'ownsWired(): the health probe\'s "is this the default database"'],
  ],
  'lib/roGrants.js': [
    ["return tenantIdOf(pool) === require('./tenant').implicit().id;", 'WIRED', 'whose read-only credential is the environment\'s'],
  ],
  'lib/tenantDb.js': [
    ["if (tenant !== tenants.implicit()) return tenantPool(tenant, 'getDb');", 'WIRED', 'the wired tenant\'s pool is the environment\'s login'],
    ["if (tenant !== tenants.implicit()) return tenantPool(tenant, 'getRoDb');", 'WIRED', 'the same, read-only'],
    ["if (tenant !== tenants.implicit()) return tenantPool(tenant, 'getReportDb');", 'WIRED', 'the same, report'],
  ],
  'lib/tenantRegistry.js': [
    ['const implicitId = tenant.implicit().id;', 'WIRED', 'the wired tenant has no credential rows: its login is the environment\'s'],
    ['console.warn(`[tenantRegistry] the registry has no tenants.doc_bucket column — no tenant but ${tenant.implicit().id} has a document bucket until scripts/ycMasterDocBucket.js has run`);', 'WIRED', 'the wired tenant\'s bucket is env DOC_BUCKET'],
    ['message: `code doc_bucket_column_absent; every tenant but ${tenant.implicit().id} is read without a document bucket until the column is added: node scripts/ycMasterDocBucket.js --apply`,', 'WIRED', 'the same, in the alert\'s text'],
    ['message: `rule ${rule}; tenant ${id} has no document bucket until ${id === tenant.implicit().id ? "the service\'s DOC_BUCKET is corrected" : \'its registry row is corrected\'} — the tenant itself is untouched`,', 'WIRED', 'where the wired tenant\'s bucket name is corrected: the environment'],
    ["console.warn(`[tenantRegistry] the registry has no tenants.${STORAGE_COLUMNS.join(' / ')} columns — no tenant but ${tenant.implicit().id} has an uploads or comms-archive bucket until scripts/ycMasterStorageBuckets.js has run`);", 'WIRED', 'the wired tenant\'s buckets are env names'],
    ['message: `code storage_bucket_columns_absent; every tenant but ${tenant.implicit().id} is read without an uploads bucket and without a comms-archive bucket until the columns are added: node scripts/ycMasterStorageBuckets.js --apply`,', 'WIRED', 'the same, in the alert\'s text'],
    ['message: `rule ${f.rule}; tenant ${f.id} has no ${f.column} until ${f.id === tenant.implicit().id ? "the service\'s environment is corrected" : \'its registry row is corrected\'} — the tenant itself is untouched`,', 'WIRED', 'where the wired tenant\'s bucket name is corrected: the environment'],
    ['if (t === tenant.implicit() || hooked.has(t.id)) continue;', 'WIRED', 'the wired tenant is there at boot: it is never "added"'],
  ],
  'lib/tickFanOut.js': [
    ['return tenant === tenants.implicit();', 'R4', 'whose machine keys may be given the fan-out scope'],
    ['if (hostTenant(req) !== tenants.implicit()) return false;', 'R4', 'the fan-out is called on the wired tenant\'s host'],
    ['if (hostTenant(req) !== tenants.implicit()) return null;', 'R4', 'the same, in plan()'],
    ['if (t === tenants.implicit()) return run;', 'WIRED', 'the wired tenant\'s pass needs no settings wait'],
    ['return outcomes.find((o) => o.of === tenants.implicit()) || null;', 'R4', 'whose outcome is the answer\'s top level'],
  ],
  'startup/init.js': [
    ['const out = tenant.run(t, waits && t !== tenant.implicit() ? () => settingsThen(t, step, getDb) : () => step(t));', 'WIRED', 'the wired tenant\'s boot steps do not wait for its settings'],
  ],
};

// Files whose code cannot reach the sink (it names neither lib/alerting nor lib/platformDb): [class, why].
const WHOLE = {
  'lib/complianceFooter.js': ['WIRED', 'the firm\'s own literal footer, through lib/tenantDefaults'],
  'lib/firmConfig.js': ['WIRED', 'env fallbacks, the wired tenant\'s log lines and its never-abandoned reads; platformCfg is the wired tenant\'s rows'],
  'lib/publicHosts.js': ['WIRED', 'the default tenant of its test seam'],
  'lib/tenant.js': ['WIRED', 'the registry itself: the rules about the wired row and its id'],
  'lib/tenantDefaults.js': ['WIRED', 'the firm\'s literals belong to the wired tenant alone'],
  'lib/tokenTenant.js': ['WIRED', 'legacy tokens with no tenant claim are the wired tenant\'s'],
  'routes/admin.apiKeys.js': ['WIRED', 'env INTERNAL_API_KEY is the wired tenant\'s'],
  'routes/admin.platform.js': ['WIRED', 'the schema reference\'s id, for the Tenants page'],
  'services/platform/migrateTenants.js': ['WIRED', 'the canary order starts with the wired tenant'],
  'services/platform/provisionTenant.js': ['WIRED', 'provisioning never creates or changes the wired row, and says so by its id'],
  'services/platform/schemaDrift.js': ['WIRED', 'the reference\'s name in the drift texts'],
  'services/platform/tenantOverview.js': ['WIRED', 'which row is the schema reference'],
};

describe('who names the environment-wired tenant, and why', () => {
  const found = where(WIRED_NAME);
  const reaches = (rel) => REACHES_SINK.test(codeOf(rel).join('\n'));

  test('the walk covers the tree, and the comment filter keeps code', () => {
    expect(FILES.length).toBeGreaterThan(300);
    for (const must of ['lib/platformDb.js', 'lib/alerting.js', 'lib/tickFanOut.js', 'lib/guestCode.js', 'startup/init.js', 'server.js', 'services/platform/schemaDriftWatch.js', 'lib/internal_functions/index.js']) expect(FILES).toContain(must);
    expect(codeLines('const a = t === tenant.implicit(); // the firm\n// if (t === tenant.implicit())\n * implicit()\n  x();')).toEqual(['const a = t === tenant.implicit();', '', '', '  x();']);
  });

  test('every file that names it is on one of the two lists, and no file is on both', () => {
    expect(Object.keys(found).sort()).toEqual([...Object.keys(BY_LINE), ...Object.keys(WHOLE)].sort());
    expect(Object.keys(BY_LINE).filter((rel) => rel in WHOLE)).toEqual([]);
  });

  test('a file that can reach the sink is listed line by line — exactly these lines, in order', () => {
    const byLine = Object.fromEntries(Object.entries(found).filter(([rel]) => reaches(rel)));
    expect(byLine).toEqual(Object.fromEntries(Object.entries(BY_LINE).map(([rel, list]) => [rel, list.map(([line]) => line)])));
  });

  test('a file listed whole cannot reach the sink', () => {
    expect(Object.keys(WHOLE).filter(reaches)).toEqual([]);
  });

  test('every entry has a class and a reason; the sink is answered for on ONE line, in lib/platformDb.js sinkOwner()', () => {
    const all = [...Object.entries(BY_LINE).flatMap(([rel, list]) => list.map(([line, cls, why]) => [rel, line, cls, why])), ...Object.entries(WHOLE).map(([rel, [cls, why]]) => [rel, null, cls, why])];
    for (const [rel, line, cls, why] of all) expect([rel, line, CLASSES.includes(cls), typeof why === 'string' && why.length > 15]).toEqual([rel, line, true, true]);
    expect(all.filter(([, , cls]) => cls === 'SINK-DEF').map(([rel, line]) => [rel, line])).toEqual([['lib/platformDb.js', 'return (wantsPlatform() && platformIfThere()) || tenant.implicit();']]);
    expect(Object.values(WHOLE).map(([cls]) => cls).filter((cls) => cls !== 'WIRED')).toEqual([]);
    const src = fs.readFileSync(path.join(ROOT, 'lib/platformDb.js'), 'utf8');
    expect(src).toContain('function sinkOwner() {\n  if (ownerForTest !== null) return ownerForTest();\n  return (wantsPlatform() && platformIfThere()) || tenant.implicit();\n}');
  });

  // R2c: the other tenant the sink can be. platform() is asked on ONE line for the sink, inside the function that also
  // decides the fallback, so no site can take the platform tenant for the sink's owner without that decision.
  test('who names the PLATFORM tenant: the sink\'s owner on one line, the notices\' on one, the operator\'s console on two', () => {
    expect(where(/\bplatform\(\)|\bisPlatform\(/)).toEqual({
      // platformIfThere(): sinkOwner()'s helper — and R3, platformNow(): the same test for lib/operatorNotice.js
      'lib/platformDb.js': ['const p = tenant.platform();', 'const p = tenant.platform();'],
      'lib/tenant.js': ['function platform() {', 'function isPlatform(t) {', 'const p = platform();'],
      'routes/admin.platform.js': ['if (tenant.isPlatform(req.tenant)) return next();'],   // R1: the Tenants console
      'routes/api.firmData.js': ['platform: tenant.isPlatform(req.tenant)'],                // R1: the shell's `platform` fact
    });
    const src = fs.readFileSync(path.join(ROOT, 'lib/platformDb.js'), 'utf8');
    const fn = src.slice(src.indexOf('function platformIfThere() {'), src.indexOf('function sinkOwner() {'));
    expect(fn).toContain('    const p = tenant.platform();\n    const why = whyNot(p);\n    noteFallback(why);\n    return why === null ? p : null;');
    // R3: platformNow() makes the sink's own test (whyNot) and decides nothing else — no switch, no fallback noted
    const now = src.slice(src.indexOf('function platformNow() {'), src.indexOf('function sinkOwner() {'));
    expect(now).toContain("    const p = tenant.platform();\n    const why = whyNot(p);\n    if (why === null) return { who: p, db: tenantDb.getDb(p), why: null };\n    return { who: null, db: null, why };");
    expect(now).not.toMatch(/wantsPlatform|noteFallback|process\.env|choosing/);
    expect(where(/\bplatformNow\(/)).toEqual({
      'lib/operatorNotice.js': ["got = require('./platformDb').platformNow();"],
      'lib/platformDb.js': ['function platformNow() {'],
    });
    // the switch is read in one place, per call
    expect(where(/ALERT_SINK|SINK_ENV\b/)).toEqual({ 'lib/platformDb.js': expect.any(Array) });
    expect(hits(codeOf('lib/platformDb.js'), /process\.env/)).toEqual(['const raw = process.env[SINK_ENV];', "if (process.env.JEST_WORKER_ID === undefined) throw new Error('platformDb._test is a test seam');"]);
  });

  test('the finder sees what it is for, and leaves the neighbours alone', () => {
    const hit = (line) => hits(codeLines(line), WIRED_NAME).length > 0;
    for (const bad of [
      'if (t === tenant.implicit()) alert(platform, full);', "if (owner === require('./tenant').implicit()) go();", 'if (_isImplicit(owner)) await watch(db);',
      'if (isImplicit(t)) return full;', 'if (t.id === rules.IMPLICIT_ID) return;', 'const one = registry().implicit().id;', 'x(tenants.implicit());',
    ]) expect([bad, hit(bad)]).toEqual([bad, true]);
    for (const fine of [
      '// if (t === tenant.implicit()) return;', ' * the implicit() tenant', 'go(); // tenant.implicit() once', 'if (platform.isSinkOwner(t)) go();', "return { kind: 'implicit' };",
      'const implicitId = 3;', 'if (first.kind === \'implicit\') enter();', 'sinkOwner();',
    ]) expect([fine, hit(fine)]).toEqual([fine, false]);
  });
});

describe('who asks about the sink', () => {
  test('the owner is asked by these lines alone (sinkOwner / isSinkOwner)', () => {
    expect(where(/\b_?(?:sinkOwner|isSinkOwner)\(/)).toEqual({
      'lib/alerting.js': [
        "const _isSinkOwner = (owner) => require('./platformDb').isSinkOwner(owner);",
        // (c) the platform's last-resort slot
        'try { await alertLastResort.fire(owner && !_isSinkOwner(owner) ? { reason, tenantId: owner.id } : { reason }); }',
        // (c) the drift watch rides the owner's sweep
        'if (!dryRun && _isSinkOwner(owner)) await _watchSchemaDrift(db, owner, out);',
      ],
      'lib/platformDb.js': [
        'function sinkOwner() {',
        'function isSinkOwner(t) {',
        'return t === sinkOwner();',
        'return tenantDb.getDb(sinkOwner());',                    // (a) platformDb()
        'return tenantDb.tenantOf(handle) === sinkOwner();',      // (a) owns()
        'if (isSinkOwner(t)) return { full: true, tenantId: t.id };',   // (b) about()
      ],
      // (b) a failed pass of the owner's own: one row with the text
      'lib/tickFanOut.js': ['if (sink.isSinkOwner(t)) {'],
      // (b) a failed boot step of the owner's own: the text
      'startup/init.js': ["if (!require('../lib/platformDb').isSinkOwner(t)) return otherTenantStepFailed(label, t, err, platformDb);"],
    });
  });

  test('the sink\'s handle is asked for at the moment of raising, by these lines alone — never kept', () => {
    const calls = where(/\bplatformDb\(\)|\bowns\(/);
    expect(calls).toEqual({
      'lib/alerting.js': [
        "await alert(require('./platformDb').platformDb(), {",
        // R2c, the sink watchdog on the wired tenant's sweep: is the sink this sweep's own after all; else its heartbeat is read
        'if (platform.owns(db)) return;',
        'const fault = await _sinkBeatFault(platform.platformDb(), now);',
      ],
      'lib/doorbellTenant.js': ["require('./alerting').alert(require('./platformDb').platformDb(), {"],
      'lib/errorMiddleware.js': ["alert(seams.platformDb(), verdict === 'final' ? suppressed : full);"],
      'lib/frontDoor.js': ["require('./alerting').alert(require('./platformDb').platformDb(), {"],
      // given the handle at boot, it keeps the resolver, not the handle
      'lib/guestCode.js': ['alertSink = platform.owns(db) ? () => platform.platformDb() : () => db;'],
      // R3: the alert that the notices fell back to the wired tenant goes through the sink, like every alert of the operator's
      'lib/operatorNotice.js': ['const told = alert(platform.platformDb(), {'],
      'lib/platformDb.js': ['function platformDb() {', 'function owns(handle) {'],
      'lib/roGrants.js': ["require('./alerting').alert(require('./platformDb').platformDb(), {"],
      'lib/tenantDb.js': ["require('./alerting').alert(require('./platformDb').platformDb(), { source: 'app', ...o });"],
      'lib/tenantRegistry.js': ["require('./alerting').alert(require('./platformDb').platformDb(), { source: 'app', ...o });"],
      'lib/tickFanOut.js': [
        "require('./alerting').alert(require('./platformDb').platformDb(), {",
        'const platform = sink.platformDb();',                    // a local of raiseTenantFailed, used before it returns
      ],
      'server.js': ['alert(platformDb(), who.full ? {', 'alert(platformDb(), who.full ? {'],
      'startup/init.js': [
        "require('../lib/alerting').alert(platformDb(), {",
        "require('../lib/alerting').alert(platformDb(), {",
        // handed to lib/guestCode.js, which asks owns() at once and keeps the resolver (the line above)
        "require('../lib/guestCode').setAlertDb(platformDb());",
      ],
    });
    // the one assignment of the handle is the local in lib/tickFanOut.js; none at module scope anywhere
    const kept = Object.entries(calls).flatMap(([rel, list]) => list.filter((l) => /=\s*[\w.]*platformDb\(\)/.test(l)).map((l) => [rel, l]));
    expect(kept).toEqual([['lib/tickFanOut.js', 'const platform = sink.platformDb();']]);
    const fanOut = fs.readFileSync(path.join(ROOT, 'lib/tickFanOut.js'), 'utf8');
    const fn = fanOut.slice(fanOut.indexOf('function raiseTenantFailed('), fanOut.indexOf('const TIMED_OUT'));
    expect(fn).toContain('    const platform = sink.platformDb();');
  });

  test('the wired tenant\'s pool by name (wiredDb / ownsWired): the four callers that are not the sink, and the sink\'s own fallback alert', () => {
    const notice = fs.readFileSync(path.join(ROOT, 'lib/operatorNotice.js'), 'utf8');
    expect(where(/\b(?:wiredDb|ownsWired)\(/)).toEqual({
      'lib/appBuild.js': ['const db = testDb || require("./platformDb").wiredDb();'],
      'lib/healthProbe.js': ["return require('./platformDb').wiredDb();", "return require('./platformDb').ownsWired(db) !== true;"],
      // R3: the handle of the wired tenant AS the notices' operator — operatorNow()'s default, called inside the operator's context
      'lib/operatorNotice.js': ["const wired = () => require('./platformDb').wiredDb();"],
      // R2c: the alert that the sink fell back is written on the wired tenant's store, by name — it must not follow the sink
      'lib/platformDb.js': ['const told = alert(wiredDb(), {', 'function wiredDb() {', 'function ownsWired(handle) {'],
      'server.js': ['wiredDb();'],
    });
    // none of the four asks for the sink's handle — lib/operatorNotice.js for ONE thing since R3, the alert about its own fallback
    for (const rel of ['lib/appBuild.js', 'lib/healthProbe.js']) expect([rel, hits(codeOf(rel), /\bplatformDb\(\)|\bowns\(/)]).toEqual([rel, []]);
    expect(hits(codeOf('lib/operatorNotice.js'), /\bplatformDb\(\)|\bowns\(/)).toEqual(['const told = alert(platform.platformDb(), {']);
    const tell = notice.slice(notice.indexOf('function tellFallback('), notice.indexOf('function noteFallback('));
    expect(tell).toContain("kind: 'operator_notice_fallback'");
    // the message does not say "nothing is lost" of what the fallback REFUSES (tenancy E1, platformOnly)
    expect(tell).toContain('A firm\'s alert TEXT is NOT sent meanwhile, in either of its two ways: an alert report sent from a firm\'s System Alerts (Send to operator) is refused during the fallback, nothing recorded, and can be sent again after; and the automatic alert report of a firm that switched it on (alert_auto_send_to_operator) is refused too — its alerts stay unsent and are sent by a later sweep once the platform tenant is back, while they are less than 24 hours old.');
    expect(tell).not.toContain('Nothing is lost.');
    expect(tell).toContain('const told = alert(platform.platformDb(), {');
    // a notice is never sent through the sink's handle: fn gets the operator's own, one of two
    expect(notice).toContain('  return tenant.run(operator, () => fn(operatorDb(), origin));');
    expect(notice).toContain('  const wanted = wantsPlatform();\n');
    expect(notice).toContain('  return (wanted && platformIfReady()) || { who: tenant.implicit(), db: wired, fellBack: wanted };');
    expect(notice).toContain('  return why === null ? { who: got.who, db: () => got.db } : null;');
  });
});

// What the patterns above cannot see: a name reached under ANOTHER name. `const { implicit: wired } = require('./tenant')`
// followed by `wired()` names the wired tenant with no `implicit()` in the file; so does `tenant['implicit']()`; and a
// function taken without being called (`const sink = platformDb`) is called later under whatever name it was given.
describe('no name of the wired tenant or of the sink is reached under another name', () => {
  const NAMES = 'implicit|isImplicit|_isImplicit|IMPLICIT_ID|platformDb|sinkOwner|isSinkOwner|_isSinkOwner|wiredDb|ownsWired|owns';
  const ALIASED = new RegExp(`\\b(?:const|let|var)\\s*\\{[^}=]*\\b(?:${NAMES})\\s*:`);
  const BRACKET = new RegExp(`\\[\\s*['"\`](?:${NAMES})['"\`]\\s*\\]`);
  // a member read that is not a call: `.platformDb` with no `(` after it. NOT `.implicit`: other objects have a plain
  // field of that name (lib/firmTime.js state.implicit, a Casey card's), so `tenant.implicit` taken without a call is
  // not seen by this sweep.
  const TAKEN = /\.(?:platformDb|sinkOwner|isSinkOwner|wiredDb|ownsWired)\b(?!\s*\()(?=\s*[;,)}]|\s*$)/;

  test('no destructuring gives one of the names another name, and none is reached through brackets', () => {
    expect(where(ALIASED)).toEqual({});
    expect(where(BRACKET)).toEqual({});
  });

  test('the function is taken without being called in three places: a default for a seam, each called at once when it raises', () => {
    expect(where(TAKEN)).toEqual({
      'lib/errorMiddleware.js': ["function makeErrorMiddleware({ platformDb = require('./platformDb').platformDb, getDb, query } = {}) {"],
      'lib/responseObserver.js': ["module.exports = function makeResponseObserver({ platformDb = require('./platformDb').platformDb, getDb, query } = {}) {"],
      'startup/init.js': ["platformDb = require('../lib/platformDb').platformDb,"],
    });
  });

  test('the finders see what they are for, and leave the neighbours alone', () => {
    const hit = (re, line) => hits(codeLines(line), re).length > 0;
    for (const bad of [
      "const { implicit: wired } = require('./tenant');", "const { run, isImplicit: mine } = require('./tenant');", "let { platformDb: sink } = require('./platformDb');",
      "const { wiredDb : db } = require('./platformDb');", "var { IMPLICIT_ID: ONE } = rules;",
    ]) expect([bad, hit(ALIASED, bad)]).toEqual([bad, true]);
    for (const fine of [
      "const { implicit } = require('./tenant');", 'return { value, implicit: who === tenant.implicit(), tenantId: who.id };', 'outcomePrev = { status: c.status, implicit: false };',
      'function raise(t, full, coded, { platformDb: sink = platformDb } = {}) {', 'const x = { a: 1 }; const y = { implicit: 2 };',
    ]) expect([fine, hit(ALIASED, fine)]).toEqual([fine, false]);
    for (const bad of ["tenant['implicit']()", 'require("./platformDb")["platformDb"]()', 'sink[`isSinkOwner`](t)', "t[ 'wiredDb' ]"]) expect([bad, hit(BRACKET, bad)]).toEqual([bad, true]);
    for (const fine of ["kinds['implicit-ish']", 'row[implicit]', "return { kind: 'implicit' };"]) expect([fine, hit(BRACKET, fine)]).toEqual([fine, false]);
    for (const bad of ["const sink = require('./platformDb').platformDb;", 'const o = { ask: platform.isSinkOwner };', 'const w = platform.wiredDb']) expect([bad, hit(TAKEN, bad)]).toEqual([bad, true]);
    for (const fine of ['alert(sink.platformDb(), o);', 'if (!state.implicit) {', 'const implicit = !!(prev && prev.implicit);', "require('./platformDb').platformDb(), {", 'if (st.implicit && x) go();']) expect([fine, hit(TAKEN, fine)]).toEqual([fine, false]);
  });
});

// R3: the operator of a NOTICE has one owner too, behind a switch of its own.
describe('who the operator is, for a notice', () => {
  test('one function decides (operatorNow, behind noticeOwner), and asOperator asks it once per notice', () => {
    expect(where(/\b(?:noticeOwner|operatorNow|platformIfReady)\(/)).toEqual({
      'lib/operatorNotice.js': [
        'function platformIfReady() {',
        'function operatorNow() {',
        'return (wanted && platformIfReady()) || { who: tenant.implicit(), db: wired, fellBack: wanted };',
        'function noticeOwner() {',
        'return operatorNow().who;',
        'const { who: operator, db: operatorDb, fellBack } = operatorNow();',
      ],
    });
    const src = fs.readFileSync(path.join(ROOT, 'lib/operatorNotice.js'), 'utf8');
    const fn = src.slice(src.indexOf('function asOperator('), src.indexOf('/** `mail` with the origin'));
    // the operator's own notice where the caller stands; anyone else's inside the operator's context, on the operator's handle
    // (tenancy E1) between the two: a notice that asked for `platformOnly` is refused while the wired tenant answers as
    // the FALLBACK — before the operator's-own return, so the wired firm is refused too, and before any budget is spent
    expect(fn).toContain("  const t = tenant.currentOrOnly('operatorNotice', asOperator);\n  const { who: operator, db: operatorDb, fellBack } = operatorNow();\n  if (o && o.platformOnly === true && fellBack === true) {\n");
    expect(fn).toContain("    err.code = 'OPERATOR_NOTICE_NO_PLATFORM';\n    throw err;\n  }\n  if (t === operator) return fn(db, null);\n  const kind = ");
    expect(fn).not.toMatch(/implicit\(|platform\(|wiredDb|process\.env/);
  });

  test('env OPERATOR_NOTICES is read in lib/operatorNotice.js alone, per call, and is not the sink\'s switch', () => {
    expect(where(/OPERATOR_NOTICES|NOTICES_ENV\b/)).toEqual({ 'lib/operatorNotice.js': expect.any(Array) });
    expect(hits(codeOf('lib/operatorNotice.js'), /process\.env/)).toEqual(['const raw = process.env[NOTICES_ENV];']);
    expect(hits(codeOf('lib/operatorNotice.js'), /^const NOTICES_(?:ENV|PLATFORM)\b/)).toEqual(["const NOTICES_ENV = 'OPERATOR_NOTICES';", "const NOTICES_PLATFORM = 'platform';"]);
    expect(hits(codeOf('lib/operatorNotice.js'), /ALERT_SINK|sinkOwner|isSinkOwner/)).toEqual([]);
  });

  test('who sends a notice as the operator, exactly — and the two that carry a firm\'s own alert text ask for platformOnly, each as its own kind', () => {
    expect(Object.keys(where(/\basOperator\(/)).filter((rel) => rel !== 'lib/operatorNotice.js')).toEqual(
      ['lib/alerting.js', 'routes/admin.systemAlerts.js', 'routes/api.alertIt.js', 'routes/api.featureRequests.js', 'routes/api.issueReports.js', 'services/itAlert.js']);
    expect(where(/platformOnly: true/)).toEqual({
      'lib/alerting.js': ["}, { kind: 'alert_auto', platformOnly: true });"],                  // tenancy E2: the sweep's automatic alert report
      'routes/admin.systemAlerts.js': ['}, { kind: "alert_report", platformOnly: true });'],   // tenancy E1: one alert, sent by a superuser
    });
    // lib/alerting.js reaches the sink for its own duties, so it is not in the list below; its one notice is this one
    expect(hits(codeOf('lib/alerting.js'), /\basOperator\(/)).toEqual(['const sentMail = await asOperator(db, async (opDb, origin) => {']);
    expect(hits(codeOf('lib/alerting.js'), /noticeOwner|OPERATOR_NOTICES/)).toEqual([]);
  });

  test('the callers hand the decision over: none of them names a tenant or the switch', () => {
    for (const rel of ['routes/api.alertIt.js', 'routes/api.issueReports.js', 'routes/api.featureRequests.js', 'services/itAlert.js', 'routes/admin.systemAlerts.js']) {
      expect([rel, hits(codeOf(rel), /\basOperator\(/).length]).toEqual([rel, 1]);
      expect([rel, hits(codeOf(rel), /\bimplicit\(\)|\bplatform\(\)|\bisPlatform\(|noticeOwner|OPERATOR_NOTICES|wiredDb|platformDb/)]).toEqual([rel, []]);
    }
  });
});

describe('the schema drift watch keeps its two handles apart', () => {
  const code = codeOf('services/platform/schemaDriftWatch.js');

  test('`reference` is named three times: taken, checked, read for its schema', () => {
    // the variable itself: not out.reference (the result's code), not a quoted word, not a key
    expect(hits(code, /(?<![.'\w$])reference(?![\w$':])/)).toEqual([
      "const { reference, sink: db } = handles && typeof handles === 'object' ? handles : {};",
      "if (!isHandle(reference) || !isHandle(db)) throw Object.assign(new Error('schemaDriftWatch.run takes { reference, sink }'), { code: 'DRIFT_WATCH_HANDLES' });",
      'try { ref = await drift.read(reference); } catch (e) { out.reference = codeOf(e); }',
    ]);
  });

  test('a schema is read from the reference and from a compared tenant\'s own handle, never from the sink', () => {
    expect(hits(code, /drift\.read\(/)).toEqual([
      'try { ref = await drift.read(reference); } catch (e) { out.reference = codeOf(e); }',
      'const got = await drift.read(poolFor(t));',
    ]);
  });

  test('lib/alerting.js hands it both by name, and decides the reference by the WIRED tenant', () => {
    const al = codeOf('lib/alerting.js');
    expect(hits(al, /schemaDriftWatch'\)\.run\(/)).toEqual(["const r = await require('../services/platform/schemaDriftWatch').run({ reference, sink }, {"]);
    expect(hits(al, /\bconst reference\b/)).toEqual(['const reference = _isImplicit(owner) ? sink : tenantDb.getDb(tenants.implicit());']);
  });
});
