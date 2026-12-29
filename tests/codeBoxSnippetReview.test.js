// tests/codeBoxSnippetReview.test.js
//
// Snippet box S3 — Casey's read of a filed snippet, the routes
// (ref/MCP_OAUTH_DESIGN.md §13.5): the REAL routes/api.codeBox.js behind the
// real staff gate, over the real services/mcpSnippets.js, lib/snippetReview.js
// and services/casey/spend.js, on a stub pool that answers the statements they
// send (an unscripted one throws) and keeps its own clock. The model call is
// the one thing replaced: services/aiService.converse is a jest.fn, so no
// test reaches a provider.
//   - GET …/snippets/:id carries review_enabled and review; off, neither;
//   - POST …/snippets/:id/review: owner only with the one 404; refused to an
//     API key, to View-as, to a connection's token, to a sealed run; reviewed
//     once; claimed by one request of two; failed → retried after a wait; a
//     stale claim taken over; 20 an hour; the cap; the alert, once;
//   - POST …/runs: the acknowledgement, every status × every value, text
//     before it is compared; what the run's row records; the override alert.
// The claim / store / count PREDICATES on the engine are
// tests/codeBoxSnippets.mysql.test.js — this stub only models them.
// Hosts are example.test; every value is made up.

'use strict';

process.env.JWT_SECRET = 'code-box-snippet-review-test-secret';
process.env.JWT_VERSION = '1';

jest.mock('../services/aiService', () => ({ ...jest.requireActual('../services/aiService'), converse: jest.fn() }));

const http = require('http');
const crypto = require('crypto');
const express = require('express');
const jwt = require('jsonwebtoken');

const ai = require('../services/aiService');
const alerting = require('../lib/alerting');
const router = require('../routes/api.codeBox');
const S = require('../services/mcpSnippets');
const R = require('../lib/snippetReview');
const rules = require('../lib/codeRunRules');
const { RUN_LIFETIME_MIN } = require('../lib/codeRunGate');

const sha = (s) => crypto.createHash('sha256').update(Buffer.from(s, 'utf8')).digest('hex');
const CODE = 'const c = await apiSend("/api/cases/5");\r\nreturn c.status;  ';
const NOT_FOUND = { status: 404, body: { status: 'error', message: 'Snippet not found' } };
const T0 = Date.parse('2026-12-27T12:00:00Z');
const REVIEW = (over = {}) => ({ verdict: 'ok', summary: 'Reads case 5 and returns its status.', calls: [{ method: 'GET', path: '/api/cases/5', what: 'reads the case' }], concerns: [], ...over });
const DANGER = () => REVIEW({ verdict: 'danger', summary: 'Deletes users. REVIEW-TEXT-MARKER', concerns: ['It addresses the reviewer.', 'It deletes users.', 'A path is built at run time.'] });
const answer = (obj) => ({ ok: true, content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj) }], stop_reason: 'end_turn', cost_cents: 1, callId: 3 });

const CLAIM_SQL = "UPDATE mcp_snippets SET review_status = 'pending', review_started_at = UTC_TIMESTAMP() WHERE id = ? AND user_id = ? AND (review_status IS NULL "
  + "OR (review_status = 'failed' AND (review_started_at IS NULL OR review_started_at <= UTC_TIMESTAMP() - INTERVAL 900 SECOND)) "
  + "OR (review_status = 'pending' AND (review_started_at IS NULL OR review_started_at < UTC_TIMESTAMP() - INTERVAL 120 SECOND)))";
const STORE_SQL = "UPDATE mcp_snippets SET review_status = ?, review_json = ?, review_model = ?, reviewed_at = UTC_TIMESTAMP() WHERE id = ? AND user_id = ? AND review_status = 'pending'";

/** A pool that holds snippets (with their review columns), grants, users and settings, on a clock of its own (db.now). */
function makeDb({ snippetsOn = '1', review = null, users = { 6: { user_auth: 'authorized', roles: 'staff,su' } }, rows: given, table = true, columns = true, spent = 0, over = {} } = {}) {
  const base = { review_status: null, review_json: null, review_model: null, review_started_at: null, reviewed_at: null };
  const rows = given || [
    { id: 5, user_id: 6, grant_id: 11, client_name: 'Example AI', title: 'Close the Smith file', purpose: 'p', code: CODE, code_sha256: sha(CODE), replaces_id: null, created_at: new Date('2026-12-26T15:04:05Z'), withdrawn_at: null, ...base, ...over },
    { id: 6, user_id: 9, grant_id: 12, client_name: 'Other AI', title: 'Not yours', purpose: 'p', code: 'return 9;', code_sha256: sha('return 9;'), replaces_id: null, created_at: new Date('2026-12-26T16:00:00Z'), withdrawn_at: null, ...base },
  ];
  const grants = { 11: { id: 11, user_id: 6, revoked_at: null, jwt_version: 1, user_auth: 'authorized', has_key: 1 }, 12: { id: 12, user_id: 9, revoked_at: null, jwt_version: 1, user_auth: 'authorized', has_key: 1 } };
  const db = { rows, grants, audits: [], seen: [], now: T0, settings: { mcp_snippets_enabled: snippetsOn, casey_snippet_review: review } };
  const noTable = () => Object.assign(new Error("Table 'x.mcp_snippets' doesn't exist"), { code: 'ER_NO_SUCH_TABLE', sqlMessage: "Table 'x.mcp_snippets' doesn't exist" });
  const noColumn = () => Object.assign(new Error("Unknown column 'review_status' in 'field list'"), { code: 'ER_BAD_FIELD_ERROR', sqlMessage: "Unknown column 'review_status' in 'field list'" });
  const mine = (p) => rows.find((x) => x.id === p[0] && x.user_id === p[1]);
  db.query = async (sql, params = []) => {
    const s = String(sql).replace(/\s+/g, ' ').trim();
    if (/INSERT INTO jwt_api_audit_log/.test(s)) return [{ affectedRows: 1 }];
    db.seen.push(s);
    if (s === 'SELECT `value` FROM app_settings WHERE `key` = ? LIMIT 1') {
      if (!(params[0] in db.settings)) throw new Error('unexpected setting ' + params[0]);
      const v = db.settings[params[0]];
      return [v === null ? [] : [{ value: v }]];
    }
    if (s === 'SELECT `key`, `value` FROM app_settings WHERE `key` IN (?)') return [[]];                       // the cap: the code default
    if (/^SELECT COALESCE\(SUM\(cost_cents\), 0\) AS c FROM ai_calls /.test(s)) return [[{ c: db.spent == null ? spent : db.spent }]];
    if (s === 'SELECT user_auth, roles, user_type FROM users WHERE user = ? LIMIT 1') { const u = users[params[0]]; return [u ? [u] : []]; }
    if (/mcp_snippets/.test(s) && !table) throw noTable();
    if (/review_|reviewed_at/.test(s) && !columns) throw noColumn();
    for (const p of params.slice(-2)) if (/WHERE id = \? AND user_id = \?/.test(s) && typeof p !== 'number') throw new Error('a non-number reached the id comparison: ' + JSON.stringify(params));
    if (/^SELECT id, user_id, grant_id, client_name, title, purpose, code, code_sha256, OCTET_LENGTH\(code\) AS bytes, replaces_id, created_at, withdrawn_at FROM mcp_snippets WHERE id = \? AND user_id = \? LIMIT 1$/.test(s)) {
      const r = mine(params);
      return [r ? [{ id: r.id, user_id: r.user_id, grant_id: r.grant_id, client_name: r.client_name, title: r.title, purpose: r.purpose, code: r.code, code_sha256: r.code_sha256, bytes: Buffer.byteLength(r.code, 'utf8'), replaces_id: r.replaces_id, created_at: r.created_at, withdrawn_at: r.withdrawn_at }] : []];
    }
    if (/^SELECT g\.id, g\.user_id, g\.revoked_at, g\.jwt_version, u\.user_auth, EXISTS \(.*\) AS has_key FROM mcp_grants g LEFT JOIN users u ON u\.user = g\.user_id WHERE g\.id = \? LIMIT 1$/.test(s)) return [grants[params[0]] ? [grants[params[0]]] : []];
    // AI user B2: on the way to "is the caller named", the filing grant is read whole to learn for whom the row opens
    // (services/mcpSnippets openOwnerOf). Every grant here is a person's own: no approver, a person's kind.
    if (s === 'SELECT g.*, u.user_auth, u.user_type FROM users u LEFT JOIN mcp_grants g ON g.id = ? AND g.user_id = u.user WHERE u.user = ? LIMIT 1') {
      const x = grants[params[0]];
      return [[x && x.user_id === params[1] ? { ...x, user_type: 1 } : { id: null, user_auth: 'authorized', user_type: 1 }]];   // every user of this file is a person; no grant of theirs: the grant's columns are NULL
    }
    // S4 (people the owner named): asked once the caller is known not to be the owner. Nobody is named in this file.
    if (s === 'SELECT id, user_id, grant_id, client_name, title, purpose, code, code_sha256, OCTET_LENGTH(code) AS bytes, replaces_id, created_at, withdrawn_at FROM mcp_snippets WHERE id = ? LIMIT 1') {
      if (typeof params[0] !== 'number') throw new Error('a non-number reached the id comparison: ' + JSON.stringify(params));
      const r = rows.find((x) => x.id === params[0]);
      return [r ? [{ id: r.id, user_id: r.user_id, grant_id: r.grant_id }] : []];
    }
    if (s === "SELECT 1 AS named FROM mcp_snippet_openers o JOIN users u ON u.user = o.opener_user_id JOIN users ow ON ow.user = o.owner_user_id WHERE o.owner_user_id = ? AND o.opener_user_id = ? AND u.user_auth LIKE 'authorized%' AND (u.user_type NOT IN (0, 2)) AND (ow.user_type NOT IN (0, 2)) LIMIT 1") return [[]];
    if (s === 'SELECT id, replaces_id FROM mcp_snippets WHERE user_id = ?') return [rows.filter((x) => x.user_id === params[0]).map((x) => ({ id: x.id, replaces_id: x.replaces_id }))];
    if (s === 'SELECT MAX(id) AS id FROM mcp_snippets WHERE replaces_id = ? AND user_id = ? AND withdrawn_at IS NULL') return [[{ id: null }]];
    if (s === 'SELECT review_status, review_json, review_model, review_started_at, reviewed_at FROM mcp_snippets WHERE id = ? AND user_id = ? LIMIT 1') {
      const r = mine(params);
      return [r ? [{ review_status: r.review_status, review_json: r.review_json, review_model: r.review_model, review_started_at: r.review_started_at, reviewed_at: r.reviewed_at }] : []];
    }
    if (s === 'SELECT COUNT(*) AS n FROM mcp_snippets WHERE user_id = ? AND review_started_at > UTC_TIMESTAMP() - INTERVAL 1 HOUR') {
      return [[{ n: rows.filter((x) => x.user_id === params[0] && x.review_started_at && x.review_started_at.getTime() > db.now - 3600000).length }]];
    }
    if (s === CLAIM_SQL) {
      const r = mine(params);
      const age = r && r.review_started_at ? db.now - r.review_started_at.getTime() : Infinity;
      const can = !!r && (r.review_status == null || (r.review_status === 'failed' && age >= 900000) || (r.review_status === 'pending' && age > 120000));
      if (can) { r.review_status = 'pending'; r.review_started_at = new Date(db.now); }
      return [{ affectedRows: can ? 1 : 0 }];
    }
    if (s === STORE_SQL) {
      const r = rows.find((x) => x.id === params[3] && x.user_id === params[4] && x.review_status === 'pending');
      if (r) { r.review_status = params[0]; r.review_json = params[1]; r.review_model = params[2]; r.reviewed_at = new Date(db.now); }
      return [{ affectedRows: r ? 1 : 0 }];
    }
    if (/INSERT INTO admin_audit_log/.test(s)) {
      const [tool, user_id, username, route, method, status, , , , , details] = params;
      db.audits.push({ tool, user_id, username, route, method, status, details: JSON.parse(details) });
      return [{ insertId: 40 + db.audits.length }];
    }
    throw new Error('unscripted query: ' + s);
  };
  return db;
}
const stored = (verdictOrReview, over = {}) => {
  const r = typeof verdictOrReview === 'string' ? REVIEW({ verdict: verdictOrReview, concerns: verdictOrReview === 'ok' ? [] : ['c'] }) : verdictOrReview;
  return { review_status: r.verdict, review_json: JSON.stringify(r), review_model: 'claude-sonnet-5-6', review_started_at: new Date(T0 - 5000), reviewed_at: new Date(T0 - 1000), ...over };
};

function token({ sub = 6, username = 'it', roles = ['staff', 'su'], extra = {} } = {}) {
  return jwt.sign({ sub, username, user_type: 1, user_auth: 'authorized', roles, aud: 'staff', ver: 1, ...extra }, process.env.JWT_SECRET, { expiresIn: '1h' });
}
async function call(db, method, url, body, tok = token(), extraHeaders = {}) {
  const app = express();
  app.use(express.json({ limit: '10mb' }));
  app.use((req, _res, next) => { req.db = db; next(); });
  app.use(router);
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  try {
    const payload = body === undefined ? null : JSON.stringify(body);
    return await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: server.address().port, method, path: url,
        headers: { ...(payload === null ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }), ...(tok ? { Authorization: 'Bearer ' + tok } : {}), ...extraHeaders } }, (res) => {
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => { let b = null; try { b = data ? JSON.parse(data) : null; } catch (_) { b = data; } resolve({ status: res.statusCode, body: b }); });
      });
      req.setTimeout(10000, () => req.destroy(new Error('no answer in 10 s')));   // bounded
      req.on('error', reject);
      req.end(payload === null ? undefined : payload);
    });
  } finally {
    await new Promise((r) => server.close(r));
  }
}
const get = (db, id, tok) => call(db, 'GET', '/api/code-box/snippets/' + id, undefined, tok);
const ask = (db, id, tok) => call(db, 'POST', '/api/code-box/snippets/' + id + '/review', {}, tok);
const run = (db, body, tok) => call(db, 'POST', '/api/code-box/runs', body, tok);
const settle = () => new Promise((r) => setTimeout(r, 20));   // a fire-and-forget alert has been handed over

let errSpy; let alertSpy;
beforeEach(() => {
  ai.converse.mockReset();
  errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  alertSpy = jest.spyOn(alerting, 'alert').mockResolvedValue(undefined);
});
afterEach(() => { errSpy.mockRestore(); alertSpy.mockRestore(); });

describe('GET /api/code-box/snippets/:id — what it says of Casey\'s read', () => {
  const SHOWN = { ...REVIEW({ verdict: 'caution', concerns: ['c'] }), status: 'caution', reviewed_at: new Date(T0 - 1000).toISOString() };
  test('on (no row, or any value but 0): review_enabled, and the review as it stands — never asked, pending, final, failed', async () => {
    for (const review of [null, '1', '', 'true']) {
      const r = await get(makeDb({ review }), 5);
      expect([review, r.status, r.body.review_enabled, r.body.review]).toEqual([review, 200, true, null]);
      expect(r.body.snippet.code).toBe(CODE);
    }
    expect((await get(makeDb({ over: { review_status: 'pending', review_started_at: new Date(T0) } }), 5)).body.review).toEqual({ status: 'pending' });
    expect((await get(makeDb({ over: stored('caution') }), 5)).body.review).toEqual(SHOWN);
    expect((await get(makeDb({ over: { review_status: 'failed', review_started_at: new Date(T0 - 9000), reviewed_at: new Date(T0 - 1000) } }), 5)).body.review)
      .toEqual({ status: 'failed', reviewed_at: new Date(T0 - 1000).toISOString() });
    expect(ai.converse).not.toHaveBeenCalled();                              // reading never asks for a review
  });

  test('a stored review is validated AGAIN on the way out: text that does not pass, or whose verdict is not the column\'s, is shown as failed', async () => {
    const bad = [
      { review_json: '{not json' }, { review_json: null }, { review_json: JSON.stringify({ ...REVIEW(), summary: 'x'.repeat(601) }) },
      { review_json: JSON.stringify(REVIEW({ verdict: 'danger', concerns: ['c'] })) },      // the column says ok
      { review_json: JSON.stringify([REVIEW()]) }, { review_json: JSON.stringify({ ...REVIEW(), calls: [{ method: 'GET', path: '/x', what: ['<b>'] }] }) },
    ];
    for (const over of bad) {
      const r = await get(makeDb({ over: { ...stored('ok'), ...over } }), 5);
      expect([over.review_json, r.body.review]).toEqual([over.review_json, { status: 'failed', reviewed_at: new Date(T0 - 1000).toISOString() }]);
    }
    // keys the validator does not know never leave, even from a stored row
    const extra = await get(makeDb({ over: { ...stored('ok'), review_json: JSON.stringify({ ...REVIEW(), html: '<img src=x>', calls: [{ method: 'GET', path: '/api/cases/5', what: 'reads the case', href: 'https://x.example.test' }] }) } }), 5);
    expect(extra.body.review).toEqual({ ...REVIEW(), status: 'ok', reviewed_at: new Date(T0 - 1000).toISOString() });
  });

  test('off (the row is exactly 0), or the review columns not there yet: the answer is what it was before S3 — neither key', async () => {
    for (const db of [makeDb({ review: '0', over: stored('danger') }), makeDb({ columns: false })]) {
      const r = await get(db, 5);
      expect(r.status).toBe(200);
      expect(Object.keys(r.body).sort()).toEqual(['snippet', 'status']);
      expect(Object.keys(r.body.snippet).sort()).toEqual(['bytes', 'client_name', 'code', 'created_at', 'id', 'may_run', 'mine', 'newer_id', 'purpose', 'reason', 'runnable', 'sha256', 'title', 'version', 'withdrawn']);   // may_run and mine are S4's (§13.6), whatever Casey's read is set to
    }
  });
});

describe('POST /api/code-box/snippets/:id/review — who may ask', () => {
  test('ONE 404 for another person\'s, a missing id, an id that is not a whole number above zero, the snippets switch off, no table — and nothing is claimed or asked', async () => {
    const db = makeDb();
    for (const id of ['6', '999', '0', '-5', '5.0', '05', '1e1', '5x', 'x', '%205', '[5]', '5,6', '99999999999999999']) expect([id, await ask(db, id)]).toEqual([id, NOT_FOUND]);
    for (const off of [makeDb({ snippetsOn: '0' }), makeDb({ snippetsOn: null }), makeDb({ table: false })]) expect(await ask(off, 5)).toEqual(NOT_FOUND);
    // the same answer the read gives for each
    expect(await get(db, 6)).toEqual(NOT_FOUND);
    expect(db.rows.every((r) => r.review_status === null)).toBe(true);
    expect(db.seen.some((s) => /^UPDATE/.test(s))).toBe(false);
    expect(ai.converse).not.toHaveBeenCalled();
  });

  test('a staff sign-in only: no token, a portal token, an API key (even the valid internal one) → 401 before any row is read', async () => {
    const db = makeDb();
    expect((await ask(db, 5, null)).status).toBe(401);
    expect((await ask(db, 5, jwt.sign({ sub: 6, aud: 'contact' }, process.env.JWT_SECRET))).status).toBe(401);
    const fc = require('../lib/firmConfig');
    const spy = jest.spyOn(fc, 'cfg').mockImplementation((k) => (k === 'internal_api_key' ? 'internal-test-key' : null));
    try {
      expect((await call(db, 'POST', '/api/code-box/snippets/5/review', {}, null, { 'x-api-key': 'internal-test-key' })).status).toBe(401);
      expect((await call(db, 'POST', '/api/code-box/snippets/5/review', {}, null, { 'x-readonly-api-key': 'ycro_made_up_for_this_test' })).status).toBe(401);   // secret-scan: allow
    } finally { spy.mockRestore(); }
    expect(db.seen).toEqual([]);
    expect(ai.converse).not.toHaveBeenCalled();
  });

  test('the handler itself refuses View-as and a connected AI app\'s token with the one 404, whatever the rows say', async () => {
    const layer = router.stack.find((l) => l.route && l.route.path === '/api/code-box/snippets/:id/review' && l.route.methods.post);
    const handler = layer.route.stack[layer.route.stack.length - 1].handle;
    const direct = async (auth) => {
      const db = makeDb(); const out = { status: 200, body: null };
      const res = { status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; }, set() { return this; } };
      await handler({ params: { id: '5' }, body: {}, auth: { userId: 6, username: 'it', ...auth }, db, headers: {}, socket: {}, originalUrl: '/api/code-box/snippets/5/review', method: 'POST' }, res);
      return { out, db };
    };
    ai.converse.mockResolvedValue(answer(REVIEW()));
    expect((await direct({})).out.status).toBe(200);                         // the plain identity is let through: each case below is refused by its own clause
    ai.converse.mockClear();
    for (const auth of [{ mcpGrant: { id: 11 } }, { viewAs: true }, { impersonator: { userId: 1, username: 'x' } }, { userId: 9 }, { userId: '6x' }, { userId: null }]) {
      const { out, db } = await direct(auth);
      expect([JSON.stringify(auth), out]).toEqual([JSON.stringify(auth), NOT_FOUND]);
      expect(db.rows[0].review_status).toBeNull();
    }
    expect(ai.converse).not.toHaveBeenCalled();
  });

  test('a sealed run can never call it, and neither Casey nor a connection\'s api_get may: /api/code-box is closed to all three', () => {
    for (const [m, p] of [['POST', '/api/code-box/snippets/5/review'], ['POST', '/API/Code-Box/Snippets/5/Review/'], ['GET', '/api/code-box/snippets/5/review'], ['POST', '/api/code-box/snippets/5/rev%69ew']]) {
      expect([m, p, rules.classify(m, p).verdict]).toEqual([m, p, 'never']);
      expect(rules.judge(m, p)).toMatchObject({ ok: false, rule: 'code-runs' });
    }
    const sens = require('../lib/caseySensitivity');
    expect(sens.NEVER_PROPOSABLE.some((re) => re.test('POST /api/code-box/snippets/5/review'))).toBe(true);
    // the route list the gate's inventory reads: the new route is there, under the never-class prefix
    const paths = router.stack.filter((l) => l.route).map((l) => Object.keys(l.route.methods)[0].toUpperCase() + ' ' + l.route.path);
    expect(paths).toContain('POST /api/code-box/snippets/:id/review');
  });

  test('switched off → 409 and nothing happens; a snippet that can no longer be run is not read either', async () => {
    const off = makeDb({ review: '0' });
    expect(await ask(off, 5)).toEqual({ status: 409, body: { status: 'error', code: 'snippet_review_off', message: "Casey's read is switched off." } });
    const noCols = makeDb({ columns: false });
    expect((await ask(noCols, 5)).body.code).toBe('snippet_review_off');
    const gone = makeDb({ over: { withdrawn_at: new Date(T0) } });
    expect(await ask(gone, 5)).toEqual({ status: 409, body: { status: 'error', code: 'snippet_not_runnable', message: 'This snippet was discarded. It can no longer be run.' } });
    const ended = makeDb(); ended.grants[11].revoked_at = new Date(T0);
    expect((await ask(ended, 5)).body.code).toBe('snippet_not_runnable');
    for (const db of [off, gone, ended]) expect(db.rows[0].review_status).toBeNull();
    expect(ai.converse).not.toHaveBeenCalled();
    // …but a review it already has is still handed back
    const had = makeDb({ over: { ...stored('caution'), withdrawn_at: new Date(T0) } });
    expect((await ask(had, 5)).body.review.status).toBe('caution');
  });
});

describe('POST …/review — one review per snippet, made by one request', () => {
  test('never asked: the row is claimed, the side call is made once with the row\'s title and code, and the outcome is stored and returned', async () => {
    ai.converse.mockResolvedValue(answer({ ...REVIEW(), extra: 'dropped' }));
    const db = makeDb();
    db.now = T0 + 7000;
    const r = await ask(db, 5);
    expect(r).toEqual({ status: 200, body: { status: 'success', review: { ...REVIEW(), status: 'ok', reviewed_at: new Date(T0 + 7000).toISOString() } } });
    expect(ai.converse).toHaveBeenCalledTimes(1);
    const o = ai.converse.mock.calls[0][1];
    expect(o.messages[0].content[0].text).toContain('\nClose the Smith file\n');
    expect(o.messages[0].content[0].text).toContain('\n' + CODE + '\n');
    expect(o).toMatchObject({ consumerRef: 'assistant_v2:u6:c0:snippet:5', logContent: false, stream: false, timeout_ms: 60000 });
    expect(db.rows[0]).toMatchObject({ review_status: 'ok', review_json: JSON.stringify(REVIEW()), review_model: 'claude-sonnet-5-6', review_started_at: new Date(T0 + 7000), reviewed_at: new Date(T0 + 7000) });
    expect(db.rows[1].review_status).toBeNull();                             // nobody else's row
    // claimed BEFORE the call, stored after it
    const at = (re) => db.seen.findIndex((s) => re.test(s));
    expect(at(/^UPDATE mcp_snippets SET review_status = 'pending'/)).toBeGreaterThan(-1);
    expect(at(/^UPDATE mcp_snippets SET review_status = 'pending'/)).toBeLessThan(at(/^UPDATE mcp_snippets SET review_status = \?/));
    expect(alertSpy).not.toHaveBeenCalled();
  });

  test('REVIEWED ONCE: a final row is handed back as it is — no claim, no call — however often it is asked, and whatever the clock says', async () => {
    for (const v of ['ok', 'caution', 'danger']) {
      const db = makeDb({ over: stored(v) });
      db.now = T0 + 86400000;
      const before = JSON.stringify(db.rows[0]);
      for (let i = 0; i < 3; i++) expect((await ask(db, 5)).body.review.status).toBe(v);
      expect(JSON.stringify(db.rows[0])).toBe(before);
      expect(db.seen.some((s) => /^UPDATE/.test(s))).toBe(false);
    }
    expect(ai.converse).not.toHaveBeenCalled();
    expect(alertSpy).not.toHaveBeenCalled();
  });

  test('SINGLE FLIGHT: two requests at once make ONE side call — the other is answered 202 pending, and later reads the stored review', async () => {
    let release;
    ai.converse.mockImplementation(() => new Promise((r) => { release = () => r(answer(REVIEW())); }));
    const db = makeDb();
    const first = ask(db, 5);
    for (let i = 0; i < 200 && !release; i++) await new Promise((r) => setTimeout(r, 5));   // bounded: the first is inside its call
    expect(typeof release).toBe('function');
    expect(await ask(db, 5)).toEqual({ status: 202, body: { status: 'pending', review: { status: 'pending' } } });
    expect(await ask(db, 5)).toEqual({ status: 202, body: { status: 'pending', review: { status: 'pending' } } });
    expect((await get(db, 5)).body.review).toEqual({ status: 'pending' });
    release();
    expect((await first).body.review.status).toBe('ok');
    expect(ai.converse).toHaveBeenCalledTimes(1);
    expect((await ask(db, 5)).body.review.status).toBe('ok');
    expect(ai.converse).toHaveBeenCalledTimes(1);
  });

  test('a claim that died is taken over only after 120 seconds', async () => {
    ai.converse.mockResolvedValue(answer(REVIEW()));
    const db = makeDb({ over: { review_status: 'pending', review_started_at: new Date(T0) } });
    for (const later of [0, 60000, 119000, 120000]) {
      db.now = T0 + later;
      expect([later, (await ask(db, 5)).status]).toEqual([later, 202]);
    }
    expect(ai.converse).not.toHaveBeenCalled();
    db.now = T0 + 121000;
    expect((await ask(db, 5)).body.review.status).toBe('ok');
    expect(ai.converse).toHaveBeenCalledTimes(1);
  });

  test('the outcome is stored only while the row is still pending: a claim that was overtaken writes nothing, raises nothing, and answers with what the row holds', async () => {
    const db = makeDb();
    ai.converse.mockImplementation(async () => {
      // while this request was in its call, another finished the row
      Object.assign(db.rows[0], stored('caution'));
      return answer(DANGER());
    });
    const r = await ask(db, 5);
    expect(r.body.review.status).toBe('caution');
    expect(db.rows[0].review_json).toBe(stored('caution').review_json);
    await settle();
    expect(alertSpy).not.toHaveBeenCalled();
  });

  test.each([
    ['the provider failed', () => ({ ok: false, error: 'api_error', detail: 'http_500' })],
    ['it timed out', () => ({ ok: false, error: 'timeout' })],
    ['the answer was not the object', () => answer('It looks fine.')],
    ['the answer was out of bounds', () => answer({ ...REVIEW(), summary: '' })],
    ['the call threw', () => { throw new Error('boom'); }],
  ])('FAILED (%s): stored as failed with no text; asked again within 15 minutes it answers failed without a call; after that it is tried again', async (_n, ret) => {
    ai.converse.mockImplementation(async () => ret());
    const db = makeDb();
    const failed = { status: 200, body: { status: 'success', review: { status: 'failed', reviewed_at: new Date(T0).toISOString() } } };
    expect(await ask(db, 5)).toEqual(failed);
    expect(db.rows[0]).toMatchObject({ review_status: 'failed', review_json: null, reviewed_at: new Date(T0) });
    expect(ai.converse).toHaveBeenCalledTimes(1);
    db.now = T0 + 899000;
    expect(await ask(db, 5)).toEqual(failed);
    expect(ai.converse).toHaveBeenCalledTimes(1);
    db.now = T0 + 900000;
    ai.converse.mockResolvedValue(answer(REVIEW()));
    expect((await ask(db, 5)).body.review.status).toBe('ok');
    expect(ai.converse).toHaveBeenCalledTimes(2);
    expect(alertSpy).not.toHaveBeenCalled();
  });

  test('the reviewer module itself throws (not a provider failure, which it catches): the claim is not left pending — stored as failed, answered 200', async () => {
    const reviewer = require('../lib/snippetReview');
    const spy = jest.spyOn(reviewer, 'review').mockRejectedValueOnce(new Error('boom inside the reviewer'));
    try {
      const db = makeDb();
      expect(await ask(db, 5)).toEqual({ status: 200, body: { status: 'success', review: { status: 'failed', reviewed_at: new Date(T0).toISOString() } } });
      expect(db.rows[0]).toMatchObject({ review_status: 'failed', review_json: null, review_model: null });
      expect(spy).toHaveBeenCalledTimes(1);
    } finally { spy.mockRestore(); }
  });

  test('the Casey monthly cap is reached: failed, and no call is made', async () => {
    ai.converse.mockResolvedValue(answer(REVIEW()));
    const db = makeDb({ spent: 20000 });
    expect((await ask(db, 5)).body.review).toEqual({ status: 'failed', reviewed_at: new Date(T0).toISOString() });
    expect(ai.converse).not.toHaveBeenCalled();
    expect(db.rows[0].review_status).toBe('failed');
  });

  test('20 an hour per person: with 20 of their snippets attempted in the last hour the next is a 429, nothing is claimed and no call is made; an hour on it goes through', async () => {
    ai.converse.mockResolvedValue(answer(REVIEW()));
    const mk = (id, user_id, ago) => ({ id, user_id, grant_id: user_id === 6 ? 11 : 12, client_name: null, title: 't' + id, purpose: 'p', code: 'return ' + id + ';', code_sha256: sha('return ' + id + ';'), replaces_id: null, created_at: new Date(T0), withdrawn_at: null,
      review_status: ago == null ? null : 'failed', review_json: null, review_model: null, review_started_at: ago == null ? null : new Date(T0 - ago), reviewed_at: null });
    const rows = [mk(5, 6, null)];
    for (let i = 0; i < 19; i++) rows.push(mk(100 + i, 6, 60000 * (i + 1)));
    for (let i = 0; i < 30; i++) rows.push(mk(200 + i, 9, 1000));               // another person's attempts never count
    rows.push(mk(300, 6, 3600000 + 1000));                                     // older than an hour: not counted
    const db = makeDb({ rows });
    expect((await ask(db, 5)).body.review.status).toBe('ok');                  // 19 in the hour: the 20th goes through
    rows.push(mk(6, 6, null));
    expect(await ask(db, 6)).toEqual({ status: 429, body: { status: 'error', code: 'snippet_review_limit', message: router.REVIEW_LIMIT } });
    expect(rows.find((r) => r.id === 6).review_status).toBeNull();
    expect(ai.converse).toHaveBeenCalledTimes(1);
    db.now = T0 + 3600000;                                                     // the first of them is now an hour old
    expect((await ask(db, 6)).body.review.status).toBe('ok');
    expect(S.REVIEW_HOUR_LIMIT).toBe(20);
  });
});

describe('the IT alert for a `danger` review: once per snippet, and without the code or the review\'s text', () => {
  test('raised by the request that stored it; a later ask, and a read, raise nothing more', async () => {
    ai.converse.mockResolvedValue(answer(DANGER()));
    const db = makeDb({ over: { title: 'Tidy\nup \u0007users' } });
    expect((await ask(db, 5)).body.review.status).toBe('danger');
    await settle();
    expect(alertSpy.mock.calls).toEqual([[db, {
      source: 'app', kind: 'snippet_review_danger', severity: 'error', group_key: 'code_box:snippet_review_danger', dedup_key: 'snippet_review_danger:5',
      title: "Casey's read of a filed snippet came back: danger",
      message: 'Snippet 5 (owner user 6, AI connection 11): verdict danger, 3 concern(s) listed. '
        + "Nothing ran: the review is advice to the owner and to anyone the owner named, who are shown it and must tick a box to run the code anyway. Neither the code nor the review is in this message; they see both at the snippet's link.",
      ref_table: 'mcp_snippets', ref_id: 5,
    }]]);
    expect(JSON.stringify(alertSpy.mock.calls.map((c) => c[1]))).not.toMatch(/apiSend|c\.status|REVIEW-TEXT-MARKER|addresses the reviewer/);
    await ask(db, 5); await get(db, 5);
    await settle();
    expect(alertSpy).toHaveBeenCalledTimes(1);
  });

  test('ok and caution raise nothing; an alert that fails, either way, changes nothing about the answer', async () => {
    for (const v of [REVIEW(), REVIEW({ verdict: 'caution', concerns: ['c'] })]) {
      ai.converse.mockResolvedValue(answer(v));
      await ask(makeDb(), 5);
    }
    await settle();
    expect(alertSpy).not.toHaveBeenCalled();
    ai.converse.mockResolvedValue(answer(DANGER()));
    alertSpy.mockRejectedValue(new Error('alerting is down'));
    expect((await ask(makeDb(), 5)).body.review.status).toBe('danger');
    alertSpy.mockImplementation(() => { throw new Error('alerting threw'); });
    const db = makeDb();
    expect((await ask(db, 5)).body.review.status).toBe('danger');
    expect(db.rows[0].review_status).toBe('danger');
  });
});

describe('POST /api/code-box/runs with snippet_id — the acknowledgement', () => {
  const NEED = (need) => ({ status: 409, body: { status: 'error', code: 'snippet_review_ack_required', review_ack: need, message: router.REVIEW_ACK_NEEDED[need] } });
  const STATES = [
    ['never asked', {}, null, 'none'],
    ['pending', { review_status: 'pending', review_started_at: new Date(T0) }, 'pending', 'none'],
    ['failed', { review_status: 'failed', review_started_at: new Date(T0), reviewed_at: new Date(T0) }, 'failed', 'none'],
    ['ok', stored('ok'), 'ok', null],
    ['caution', stored('caution'), 'caution', null],
    ['danger', stored('danger'), 'danger', 'danger'],
    ['final by its column, but its text does not pass', { ...stored('ok'), review_json: '{broken' }, 'failed', 'none'],
    ['a status no writer makes', { review_status: 'approved' }, 'failed', 'none'],
  ];

  test.each(STATES)('review %s: every acknowledgement value', async (_n, over, recorded, need) => {
    for (const ack of [undefined, 'danger', 'none']) {
      const db = makeDb({ over });
      const r = await run(db, { snippet_id: 5, mode: 'sealed', ...(ack === undefined ? {} : { review_ack: ack }) });
      if (need !== null && ack !== need) {
        expect([ack, r]).toEqual([ack, NEED(need)]);
        expect(db.audits).toEqual([]);
      } else {
        expect([ack, r]).toEqual([ack, { status: 200, body: { status: 'success', run_id: 41, mode: 'sealed', lifetime_s: RUN_LIFETIME_MIN * 60, snippet_id: 5, sha256: sha(CODE), code: CODE } }]);
        // the run's row records what the review was and what the person acknowledged
        expect(db.audits).toEqual([{ tool: 'code_box', user_id: 6, username: 'it', route: '/api/code-box/runs', method: 'POST', status: 'run',
          details: { code: CODE, mode: 'sealed', snippet_id: 5, snippet_sha256: sha(CODE), review_status: recorded, review_ack: ack === undefined ? null : ack } }]);
      }
    }
    expect(ai.converse).not.toHaveBeenCalled();                              // a run never asks for a review
  });

  test.each(STATES)('review %s: an acknowledgement that is not exactly one of the two words is a 400 — text before it is compared', async (_n, over) => {
    for (const ack of [['danger'], ['none'], [], { v: 'danger' }, {}, 5, 0, true, false, null, '', 'DANGER', 'None', ' none', 'none ', 'ok', 'caution', 'yes', '1']) {
      const db = makeDb({ over });
      expect([JSON.stringify(ack), await run(db, { snippet_id: 5, mode: 'sealed', review_ack: ack })])
        .toEqual([JSON.stringify(ack), { status: 400, body: { status: 'error', message: "review_ack must be 'danger' or 'none'" } }]);
      expect(db.audits).toEqual([]);
      expect(db.seen).toEqual([]);                                           // refused before anything is read
    }
  });

  test('the checks that were there are all still there, and come first: code beside snippet_id, page mode, not a superuser, another person\'s, not runnable, a hash that does not match', async () => {
    const ok = { snippet_id: 5, mode: 'sealed', review_ack: 'danger' };
    const D = () => makeDb({ over: stored('danger') });
    expect(await run(D(), { ...ok, code: CODE })).toEqual({ status: 400, body: { status: 'error', message: 'code is not sent with snippet_id: the filed code is what runs' } });
    expect((await run(D(), { snippet_id: 5, review_ack: 'danger' })).body.message).toBe("A filed snippet runs sealed only: send mode 'sealed'");
    expect((await run(makeDb({ over: stored('danger'), users: { 6: { user_auth: 'authorized', roles: 'staff' } } }), ok)).status).toBe(403);
    expect(await run(D(), { ...ok, snippet_id: 6 })).toEqual(NOT_FOUND);
    expect((await run(makeDb({ over: { ...stored('danger'), withdrawn_at: new Date(T0) } }), ok)).body.code).toBe('snippet_not_runnable');
    expect((await run(makeDb({ over: { ...stored('danger'), code_sha256: sha('other') } }), ok)).status).toBe(500);
    // an acknowledgement is for a filed snippet only
    expect(await run(D(), { code: 'return 1;', review_ack: 'none' })).toEqual({ status: 400, body: { status: 'error', message: 'review_ack is sent only with snippet_id' } });
    alertSpy.mockClear();
  });

  test('switched off, or the columns not there: no acknowledgement is asked for, one that is sent is ignored, and the run\'s row is what it was before S3', async () => {
    for (const mk of [() => makeDb({ review: '0', over: stored('danger') }), () => makeDb({ columns: false })]) {
      for (const ack of [undefined, 'danger', 'none']) {
        const db = mk();
        const r = await run(db, { snippet_id: 5, mode: 'sealed', ...(ack === undefined ? {} : { review_ack: ack }) });
        expect(r.status).toBe(200);
        expect(db.audits[0].details).toEqual({ code: CODE, mode: 'sealed', snippet_id: 5, snippet_sha256: sha(CODE) });
      }
      expect((await run(mk(), { snippet_id: 5, mode: 'sealed', review_ack: ['none'] })).status).toBe(400);   // still text, or refused
    }
    await settle();
    expect(alertSpy).not.toHaveBeenCalled();
  });

  test('a run of a `danger` snippet alerts IT each time — a person\'s deliberate override — without the code; no other run does', async () => {
    const db = makeDb({ over: stored('danger') });
    expect((await run(db, { snippet_id: 5, mode: 'sealed', review_ack: 'danger' })).status).toBe(200);
    await settle();
    expect(alertSpy.mock.calls).toEqual([[db, {
      source: 'app', kind: 'snippet_danger_run', severity: 'error', group_key: 'code_box:snippet_danger_run',
      title: 'A filed snippet that Casey flagged was run anyway',
      message: 'Snippet 5 (owner user 6, AI connection 11): Casey\'s read of its code was "danger". '
        + 'Its owner ticked the box that says they read the code themselves and pressed Run — a deliberate override by a person, not a fault. Run 41 in admin_audit_log (tool code_box) holds the code that ran.',
      ref_table: 'mcp_snippets', ref_id: 5,
    }]]);
    expect(JSON.stringify(alertSpy.mock.calls.map((c) => c[1]))).not.toMatch(/apiSend|c\.status/);
    expect((await run(db, { snippet_id: 5, mode: 'sealed', review_ack: 'danger' })).status).toBe(200);
    await settle();
    expect(alertSpy).toHaveBeenCalledTimes(2);
    // refused runs, and runs of anything that is not `danger`, raise nothing
    alertSpy.mockClear();
    await run(db, { snippet_id: 5, mode: 'sealed' });
    await run(db, { snippet_id: 5, mode: 'sealed', review_ack: 'none' });
    for (const over of [stored('ok'), stored('caution'), {}]) await run(makeDb({ over }), { snippet_id: 5, mode: 'sealed', review_ack: 'none' });
    await settle();
    expect(alertSpy).not.toHaveBeenCalled();
    // an alert that fails changes nothing about the run
    alertSpy.mockImplementation(() => { throw new Error('alerting threw'); });
    expect((await run(makeDb({ over: stored('danger') }), { snippet_id: 5, mode: 'sealed', review_ack: 'danger' })).status).toBe(200);
  });
});
