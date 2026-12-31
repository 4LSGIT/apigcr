// tests/dbLock.sweep.test.js
//
/**
 * Tenancy T5 — every MySQL named lock in lib/ routes/ services/ startup/ (and
 * server.js) is named per database. A source sweep over CODE (comments
 * stripped). Every list is EXACT: a slice that adds a lock site edits the list
 * in the same commit, deliberately.
 *
 * 1. GET_LOCK( / RELEASE_LOCK( / IS_USED_LOCK( / IS_FREE_LOCK( /
 *    RELEASE_ALL_LOCKS( appear in code only in lib/dbLock.js and in the two
 *    functions that take an SQL lock expression and interpolate it:
 *    services/commsArchiveCommon.js acquireLock (`${lockExpr}`, 2) and
 *    services/mailbox/mailboxIngestService.js acquireLock (`${LOCK_EXPR}`, 3).
 *    Those two predate the helper and already suffix with DATABASE(); they stay.
 * 2. Every call of those two acquireLock functions hands them a module's
 *    LOCK_EXPR or commsArchiveAdmin's lane lock, and every such expression
 *    names DATABASE(). The three that did not hash a long name
 *    (mailbox_ingest, sms_consent_sync, phone_outbound_sync) are lib/dbLock's
 *    literalExpr now.
 * 3. Who requires lib/dbLock — exact — and that the BARE name is gone
 *    (Tenancy T5b): no file in those trees names the rollout option or its
 *    constant, comments included, and lib/dbLock.js itself sends a lock
 *    function over NAME_SQL only.
 *
 *   npx jest tests/dbLock.sweep.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const dbLock = require('../lib/dbLock');

const ROOT = path.join(__dirname, '..');
const DIRS = ['lib', 'routes', 'services', 'startup'];

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name.endsWith('.js')) out.push(p);
  }
  return out;
}
const FILES = [...DIRS.flatMap((d) => walk(path.join(ROOT, d))), path.join(ROOT, 'server.js')]
  .map((p) => path.relative(ROOT, p).split(path.sep).join('/'))
  .sort();

/**
 * Blank out comments (keeping offsets and newlines), leaving strings,
 * template literals and regex literals in place.
 */
function stripComments(src) {
  const out = src.split('');
  const n = src.length;
  let i = 0;
  const tmplDepth = [];   // brace depth at each open template's ${
  let braces = 0;
  const blank = (a, b) => { for (let k = a; k < b; k++) if (out[k] !== '\n') out[k] = ' '; };
  const prevSignificant = (k) => { while (k >= 0 && /\s/.test(src[k])) k--; return k; };
  const readString = (q) => {
    i++;
    while (i < n && src[i] !== q) { if (src[i] === '\\') i++; i++; }
    i++;
  };
  const readTemplate = () => {          // from just after a ` or a closing } of ${…}
    while (i < n) {
      if (src[i] === '\\') { i += 2; continue; }
      if (src[i] === '`') { i++; return; }
      if (src[i] === '$' && src[i + 1] === '{') { i += 2; tmplDepth.push(braces); braces++; return; }
      i++;
    }
  };
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (c === '/' && d === '/') { const e = src.indexOf('\n', i); const end = e < 0 ? n : e; blank(i, end); i = end; continue; }
    if (c === '/' && d === '*') { const e = src.indexOf('*/', i + 2); const end = e < 0 ? n : e + 2; blank(i, end); i = end; continue; }
    if (c === '"' || c === "'") { readString(c); continue; }
    if (c === '`') { i++; readTemplate(); continue; }
    if (c === '{') { braces++; i++; continue; }
    if (c === '}') {
      braces--;
      i++;
      if (tmplDepth.length && tmplDepth[tmplDepth.length - 1] === braces) { tmplDepth.pop(); readTemplate(); }
      continue;
    }
    if (c === '/') {
      const p = prevSignificant(i - 1);
      const word = src.slice(Math.max(0, p - 9), p + 1);
      if (p < 0 || /[(,=:[!&|?{};+\-*%<>~^]/.test(src[p]) || /\b(return|typeof|case|in|of|delete|void|throw|new)$/.test(word)) {
        i++;
        let inClass = false;
        while (i < n && src[i] !== '\n') {
          if (src[i] === '\\') { i += 2; continue; }
          if (src[i] === '[') inClass = true;
          else if (src[i] === ']') inClass = false;
          else if (src[i] === '/' && !inClass) { i++; break; }
          i++;
        }
        continue;
      }
    }
    i++;
  }
  return out.join('');
}

const CODE = Object.fromEntries(FILES.map((f) => [f, stripComments(fs.readFileSync(path.join(ROOT, f), 'utf8'))]));
const LOCK_FN = /\b(GET_LOCK|RELEASE_LOCK|IS_USED_LOCK|IS_FREE_LOCK|RELEASE_ALL_LOCKS)\s*\(/gi;

describe('the comment stripper', () => {
  test('blanks comments, keeps strings, templates and regex literals', () => {
    const src = [
      "// GET_LOCK('a', 0)",
      "/* RELEASE_LOCK('a') */ const a = 'GET_LOCK(x)';",
      'const t = `x ${y ? "}" : `GET_LOCK(${z})`} w`; // GET_LOCK(c)',
      "const r = /get_lock\\s*\\(/i; const u = 'http://a/b'; // IS_USED_LOCK(d)",
    ].join('\n');
    const out = stripComments(src);
    expect(out).toHaveLength(src.length);
    expect(out.match(LOCK_FN)).toEqual(['GET_LOCK(', 'GET_LOCK(']);
    expect(out).toContain("'http://a/b'");
  });

  test('on the real tree it still sees the known code sites and drops a known comment one', () => {
    const raw = fs.readFileSync(path.join(ROOT, 'lib/internal_functions/consent.js'), 'utf8');
    expect(raw).toMatch(/GET_LOCK\('sms_consent_sync:<db>'\)/);            // in a comment
    expect(CODE['lib/internal_functions/consent.js'].match(LOCK_FN)).toBeNull();
    expect(CODE['lib/dbLock.js'].match(LOCK_FN).length).toBeGreaterThanOrEqual(2);
  });
});

describe('1. no lock function outside lib/dbLock and the two expression takers', () => {
  const ALLOWED = {
    'services/commsArchiveCommon.js': { after: '${lockExpr}', count: 2 },
    'services/mailbox/mailboxIngestService.js': { after: '${LOCK_EXPR}', count: 3 },
  };

  // Mentions that are not SQL: a log line or a refusal message, each exact.
  const NOT_SQL = [
    ['lib/reportSchema/validator.js', '"GET_LOCK() is not allowed"'],
    ['lib/sequenceEngine.js', '`[sequence] RELEASE_LOCK(${lockName}) failed'],
    ['services/oauthService.js', '`[oauth] RELEASE_LOCK(${lockKey}) failed'],
  ];
  const lineAt = (code, idx) => code.slice(code.lastIndexOf('\n', idx) + 1, (code.indexOf('\n', idx) + 1 || code.length + 1) - 1);

  test('the exact set of files with a lock function in code', () => {
    const found = [];
    const exempt = [];
    for (const f of FILES) {
      if (f === 'lib/dbLock.js') continue;
      for (const m of CODE[f].matchAll(LOCK_FN)) {
        const hit = NOT_SQL.find(([nf, text]) => nf === f && lineAt(CODE[f], m.index).includes(text));
        if (hit) exempt.push(hit); else found.push(f);
      }
    }
    expect([...new Set(found)].sort()).toEqual(Object.keys(ALLOWED).sort());
    expect(exempt).toEqual(NOT_SQL);                        // each exemption is used, once
  });

  test.each(Object.entries(ALLOWED))('%s: every lock function takes the expression it is handed', (f, { after, count }) => {
    const sites = [...CODE[f].matchAll(LOCK_FN)];
    expect(sites).toHaveLength(count);
    for (const m of sites) expect(CODE[f].slice(m.index + m[0].length).startsWith(after)).toBe(true);
  });
});

describe('2. every expression handed to the two acquireLock functions names DATABASE()', () => {
  const CALLS = [
    ['lib/alerting.js', 'common.acquireLock(db, AUTO_SEND_LOCK, 0)'],
    ['routes/admin.systemAlerts.js', 'common.acquireLock(req.db, SEND_LOCK, 0)'],
    ['services/commsArchiveAdmin.js', 'common.acquireLock(db, _laneLock(row), limits.lockWaitS)'],
    ['services/commsArchiveMediaSweep.js', 'common.acquireLock(db, LOCK_EXPR)'],
    ['services/commsArchiveSweep.js', 'common.acquireLock(db, LOCK_EXPR)'],
    ['services/commsSummarizeSweep.js', 'common.acquireLock(db, LOCK_EXPR, 0)'],
    ['services/commsTranscribeSweep.js', 'common.acquireLock(db, LOCK_EXPR, 0)'],
    ['services/followupSweepService.js', 'common.acquireLock(db, LOCK_EXPR, 0)'],
    ['services/mailbox/mailboxIngestService.js', 'acquireLock(db)'],
    ['services/mailbox/mailboxIngestService.js', 'acquireLock(db)'],
    ['services/phoneConsentService.js', 'acquireLock(db, LOCK_EXPR)'],
    ['services/phoneDeliveryService.js', 'acquireLock(db, LOCK_EXPR)'],
  ];

  test('the exact call list (definitions excluded)', () => {
    const found = [];
    for (const f of FILES) {
      const code = CODE[f];
      for (const m of code.matchAll(/(?<![\w.])(?:common\.)?acquireLock\(/g)) {
        let depth = 0; let k = m.index + m[0].length - 1;
        do { if (code[k] === '(') depth++; else if (code[k] === ')') depth--; k++; } while (depth > 0 && k < code.length);
        const call = code.slice(m.index, k);
        if (/^\s*\{/.test(code.slice(k)) && /\bfunction\s+$/.test(code.slice(Math.max(0, m.index - 20), m.index))) continue;   // a definition
        found.push([f, call]);
      }
    }
    expect(found.sort()).toEqual([...CALLS].sort());
  });

  test.each([
    'commsArchiveMediaSweep', 'commsArchiveSweep', 'commsSummarizeSweep', 'commsTranscribeSweep',
    'followupSweepService', 'mailbox/mailboxIngestService', 'phoneConsentService', 'phoneDeliveryService',
  ])('services/%s: LOCK_EXPR names DATABASE()', (m) => {
    expect(require(`../services/${m}`).LOCK_EXPR).toContain('DATABASE()');
  });

  test("lib/alertReport.js SEND_LOCK is lib/dbLock's literalExpr(alert_auto_send), which names DATABASE(); the sweep's automatic alert report (lib/alerting.js) and a superuser's own send (routes/admin.systemAlerts.js) take that ONE lock", () => {
    const { SEND_LOCK } = require('../lib/alertReport');
    const { AUTO_SEND_LOCK } = require('../lib/alerting');
    expect(SEND_LOCK).toBe(dbLock.literalExpr('alert_auto_send'));
    expect(SEND_LOCK).toContain('DATABASE()');
    expect(AUTO_SEND_LOCK).toBe(SEND_LOCK);
    // each names it once, from the one module — neither writes a lock name of its own
    expect(CODE['lib/alerting.js']).toContain("const AUTO_SEND_LOCK = require('./alertReport').SEND_LOCK;");
    expect(CODE['routes/admin.systemAlerts.js']).toContain('const { operatorMail, SEND_LOCK } = require("../lib/alertReport");');
    for (const f of ['lib/alerting.js', 'routes/admin.systemAlerts.js']) expect([f, /alert_auto_send['"`]/.test(CODE[f])]).toEqual([f, false]);
  });

  test("commsArchiveAdmin's lane locks name DATABASE()", () => {
    const { SWEEP_LOCKS } = require('../services/commsArchiveAdmin');
    expect(Object.keys(SWEEP_LOCKS).sort()).toEqual(['cliff', 'media']);
    for (const e of Object.values(SWEEP_LOCKS)) expect(e).toContain('DATABASE()');
  });

  test.each([
    ['mailbox/mailboxIngestService', 'mailbox_ingest'],
    ['phoneConsentService', 'sms_consent_sync'],
    ['phoneDeliveryService', 'phone_outbound_sync'],
  ])('services/%s: LOCK_EXPR is lib/dbLock\'s literalExpr(%s)', (m, base) => {
    expect(require(`../services/${m}`).LOCK_EXPR).toBe(dbLock.literalExpr(base));
  });
});

describe('3. who uses lib/dbLock, and no bare name anywhere', () => {
  const REQ = /require\(\s*['"`]((?:\.\.?\/)+(?:lib\/)?dbLock)(?:\.js)?['"`]\s*\)/;
  test('the exact requirers', () => {
    expect(FILES.filter((f) => REQ.test(CODE[f]))).toEqual([
      'lib/alertReport.js',
      'lib/sequenceEngine.js',
      'routes/api.keyTasks.js',
      'routes/booking.js',
      'routes/manage.js',
      'services/billing/clioMirror.js',
      'services/commTagService.js',
      'services/courtDocFilingService.js',
      'services/fieldDefReconciler.js',
      'services/mailbox/mailboxIngestService.js',
      'services/mailboxLoginService.js',
      'services/mcp/actTools.js',
      'services/mcp/draftTools.js',
      'services/oauthService.js',
      'services/phoneConsentService.js',
      'services/phoneDeliveryService.js',
      'services/pipelineService.js',
    ]);
  });

  // The whole file, comments included: a comment that still describes the
  // double take is as wrong as code that takes it.
  test('no file names the rollout double take (alsoBare / ROLLOUT_ALSO_BARE)', () => {
    const RAW = Object.fromEntries(FILES.map((f) => [f, fs.readFileSync(path.join(ROOT, f), 'utf8')]));
    expect(FILES.filter((f) => /alsoBare|ROLLOUT_ALSO_BARE/i.test(RAW[f]))).toEqual([]);
  });

  test('lib/dbLock.js sends a lock function over NAME_SQL only: one GET_LOCK, one RELEASE_LOCK, no bare placeholder', () => {
    const code = CODE['lib/dbLock.js'];
    const sites = [...code.matchAll(LOCK_FN)].map((m) => [m[1], code.slice(m.index + m[0].length, m.index + m[0].length + 11)]);
    expect(sites).toEqual([['GET_LOCK', '${NAME_SQL}'], ['RELEASE_LOCK', '${NAME_SQL}']]);
    expect(dbLock.getLockSql('got')).toContain('DATABASE()');
    expect(dbLock.RELEASE_SQL).toContain('DATABASE()');
  });

  test('the sites that take a lock through acquire(), each once, with nothing but an alias', () => {
    const calls = FILES.flatMap((f) => [...CODE[f].matchAll(/dbLock\.acquire\(([\s\S]*?)\);/g)].map((m) => [f, m[1].replace(/\s+/g, ' ')]));
    expect(calls).toEqual([
      ['lib/sequenceEngine.js', "conn, lockName, ENROLL_LOCK_WAIT_SECONDS, { alias: 'got' }"],
      ['routes/booking.js', "conn, lockKey, LOCK_TIMEOUT_SECONDS, { alias: 'lockAcquired' }"],
      ['routes/manage.js', "conn, lockKey, LOCK_TIMEOUT_SECONDS, { alias: 'lockAcquired' }"],
      ['services/billing/clioMirror.js', 'guard, LOCK_BASE, 0'],
      ['services/commTagService.js', "conn, 'comm_tags_create', CREATE_WAIT_S"],
      ['services/courtDocFilingService.js', "conn, LOCK_BASE, 0, { alias: 'got' }"],
      ['services/mailboxLoginService.js', 'conn, name, 0'],   // locked(): its names are pinned below
      ['services/oauthService.js', "lockConn, lockKey, LOCK_TIMEOUT_SECONDS, { alias: 'lockAcquired' }"],
      ['services/pipelineService.js', "conn, lockKey, LOCK_TIMEOUT_SECONDS, { alias: 'lockAcquired' }"],
    ]);
    expect([...CODE['services/mailboxLoginService.js'].matchAll(/\blocked\(db, ([^,]+),/g)].map((m) => m[1]))
      .toEqual(['`mailbox-login:${id}`', 'name', '`mailbox-add:${address}`', '`mailbox-add:${address}`']);   // a row's lock, the function, an address's (adding and creating share it)
  });
});
