// tests/aiUserB2.routes.test.js
//
// AI user B2 — code filed by a connection that acts as an AI user opens for
// the superuser who approved that connection and the people that superuser
// named (ref/MCP_OAUTH_DESIGN.md §14.12): the REAL routes/api.codeBox.js
// behind the real staff gate, over the real services/mcpSnippets.js,
// services/mcpOauthTokens.js (approverOf, actorProblem, grantIsLive) and
// lib/snippetReview.js, on a stub pool that answers the statements they send
// (an unscripted one throws). The model call is the one thing replaced:
// services/aiService.converse is a jest.fn.
//   - GET: the exact answer for the approver and for a person the approver
//     named — never mine, the two names, may_discard for the approver alone;
//   - everyone else: the one 404 / the sealed refusal, the bytes a stranger
//     gets for a person's snippet;
//   - the run: the caller's own row, naming the AI user and the approver; the
//     alerts for a flagged run and a hash mismatch say who pressed Run;
//   - Casey's read: claimed, stored and counted under the AI user's id;
//   - discard: the approver's; a named person's request changes nothing;
//   - the grant's state decides runnable through the gate's own test;
//   - a person's OWN read, run, review and discard send the statements they
//     always sent: the grant is read whole only once the caller is known not
//     to be the row's own user; no statement on these routes names
//     approved_by; an id is a number before it is bound.
// The SQL itself (who is active staff, the grant read whole on an engine, the
// lists that do not count) is tests/aiUserB2.mysql.test.js — this stub only
// models it. Hosts are example.test; every name is made up.
// Only `//` comments in this file.
'use strict';

process.env.JWT_SECRET = 'ai-user-b2-routes-test-made-up';   // secret-scan: allow — a made-up test value
process.env.JWT_VERSION = '1';

jest.mock('../services/aiService', () => ({ ...jest.requireActual('../services/aiService'), converse: jest.fn() }));

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const jwt = require('jsonwebtoken');

const ai = require('../services/aiService');
const alerting = require('../lib/alerting');
const router = require('../routes/api.codeBox');
const S = require('../services/mcpSnippets');
const { RUN_LIFETIME_MIN } = require('../lib/codeRunGate');

const sha = (s) => crypto.createHash('sha256').update(Buffer.from(s, 'utf8')).digest('hex');
const CODE = 'const c = await apiSend("/api/cases/5");\r\nreturn c.status;  ';
const NOT_FOUND = { status: 404, body: { status: 'error', message: 'Snippet not found' } };
const SEALED_REFUSED = { status: 403, body: { status: 'error', message: 'Sealed runs are not open to your account.' } };
const NOT_LIVE = { status: 409, body: { status: 'error', code: 'snippet_not_runnable', message: 'The AI connection that filed this snippet is no longer active. It can no longer be run.' } };
const T0 = Date.parse('2026-12-29T12:00:00Z');
const REVIEW = (over = {}) => ({ verdict: 'ok', summary: 'Reads case 5 and returns its status.', calls: [{ method: 'GET', path: '/api/cases/5', what: 'reads the case' }], concerns: [], ...over });
const stored = (verdict) => ({ review_status: verdict, review_json: JSON.stringify(REVIEW({ verdict, concerns: verdict === 'ok' ? [] : ['c'] })), review_model: 'm',
  review_started_at: new Date(T0 - 5000), reviewed_at: new Date(T0 - 1000) });
const answer = (obj) => ({ ok: true, content: [{ type: 'text', text: JSON.stringify(obj) }], stop_reason: 'end_turn', cost_cents: 1, callId: 3 });

// 6 approved the AI user's connection (grant 21) and is a superuser; 6 named 7. 8 is a superuser nobody named.
// 9 is plain staff with a list of their own (10). 20 is the AI user: snippet 5 is its, on grant 21. Snippet 6 is 6's own, on grant 22.
const ROOT = 6; const NAMED = 7; const OTHER_SU = 8; const PLAIN = 9; const WRONG_LIST = 10; const BOT = 20;
const USERS = () => ({
  [ROOT]: { user_auth: 'authorized', roles: 'staff,su', user_type: 1, user_name: 'Rae Root' },
  [NAMED]: { user_auth: 'authorized', roles: 'staff', user_type: 1, user_name: 'Nat Named' },
  [OTHER_SU]: { user_auth: 'authorized', roles: 'su', user_type: 1, user_name: 'Sam Super' },
  [PLAIN]: { user_auth: 'authorized', roles: 'staff', user_type: 1, user_name: 'Pat Plain' },
  [WRONG_LIST]: { user_auth: 'authorized', roles: 'staff', user_type: 1, user_name: 'Wes Wrong' },
  [BOT]: { user_auth: 'authorized', roles: 'staff', user_type: 2, user_name: 'Intake Bot' },
});
const READ = 'SELECT id, user_id, grant_id, client_name, title, purpose, code, code_sha256, OCTET_LENGTH(code) AS bytes, replaces_id, created_at, withdrawn_at FROM mcp_snippets WHERE id = ?';
const OWNER_OF = 'SELECT g.*, u.user_auth, u.user_type FROM users u LEFT JOIN mcp_grants g ON g.id = ? AND g.user_id = u.user WHERE u.user = ? LIMIT 1';
const NAMED_SQL = "SELECT 1 AS named FROM mcp_snippet_openers o JOIN users u ON u.user = o.opener_user_id JOIN users ow ON ow.user = o.owner_user_id WHERE o.owner_user_id = ? AND o.opener_user_id = ? AND u.user_auth LIKE 'authorized%' AND (u.user_type NOT IN (0, 2)) AND (ow.user_type NOT IN (0, 2)) LIMIT 1";
const GRANT_OF = /^SELECT g\.id, g\.user_id, g\.revoked_at, g\.jwt_version, u\.user_auth, EXISTS \(.*\) AS has_key FROM mcp_grants g LEFT JOIN users u ON u\.user = g\.user_id WHERE g\.id = \? LIMIT 1$/;
const CLAIM_SQL = "UPDATE mcp_snippets SET review_status = 'pending', review_started_at = UTC_TIMESTAMP() WHERE id = ? AND user_id = ? AND (review_status IS NULL "
  + "OR (review_status = 'failed' AND (review_started_at IS NULL OR review_started_at <= UTC_TIMESTAMP() - INTERVAL 900 SECOND)) "
  + "OR (review_status = 'pending' AND (review_started_at IS NULL OR review_started_at < UTC_TIMESTAMP() - INTERVAL 120 SECOND)))";
const COUNT_APPROVER = 'SELECT COUNT(*) AS n FROM mcp_snippets s JOIN mcp_grants g ON g.id = s.grant_id AND g.user_id = s.user_id WHERE g.approved_by = ? AND s.review_started_at > UTC_TIMESTAMP() - INTERVAL 1 HOUR';
const STORE_SQL = "UPDATE mcp_snippets SET review_status = ?, review_json = ?, review_model = ?, reviewed_at = UTC_TIMESTAMP() WHERE id = ? AND user_id = ? AND review_status = 'pending'";

function makeDb({ users = USERS(), openers = [[ROOT, NAMED], [PLAIN, WRONG_LIST], [BOT, WRONG_LIST]], review = '0', over = {}, grantOver = {}, corrupt = false, moreRows = [], moreGrants = {}, dropGrants = [] } = {}) {
  const base = { review_status: null, review_json: null, review_model: null, review_started_at: null, reviewed_at: null };
  const rows = [
    { id: 5, user_id: BOT, grant_id: 21, client_name: 'Example AI', title: 'Close the Smith file', purpose: 'p', code: CODE, code_sha256: sha(CODE), replaces_id: null, created_at: new Date('2026-12-28T15:04:05Z'), withdrawn_at: null, ...base, ...over },
    { id: 6, user_id: ROOT, grant_id: 22, client_name: 'Example AI', title: 'Mine', purpose: 'p', code: 'return 9;', code_sha256: sha('return 9;'), replaces_id: null, created_at: new Date('2026-12-28T16:00:00Z'), withdrawn_at: null, ...base, ...stored('ok') },
    ...moreRows.map((r) => ({ client_name: 'Example AI', title: 'More', purpose: 'p', code: CODE, code_sha256: sha(CODE), replaces_id: null, created_at: new Date('2026-12-28T17:00:00Z'), withdrawn_at: null, ...base, ...r })),
  ];
  // mcp_grants rows as the table holds them (read whole by openOwnerOf), with has_key for grantOf
  const grants = {
    21: { id: 21, user_id: BOT, mcp_client_id: 3, host: 'app.example.test', revoked_at: null, jwt_version: 1, approved_by: ROOT, has_key: 1, ...grantOver },
    22: { id: 22, user_id: ROOT, mcp_client_id: 3, host: 'app.example.test', revoked_at: null, jwt_version: 1, approved_by: null, has_key: 1 },
  };
  for (const [id, g] of Object.entries(moreGrants)) grants[id] = { id: Number(id), mcp_client_id: 3, host: 'app.example.test', revoked_at: null, jwt_version: 1, approved_by: null, has_key: 1, ...g };
  for (const id of dropGrants) delete grants[id];
  const db = { rows, grants, users, openers, audits: [], seen: [], claims: [], now: T0, settings: { mcp_snippets_enabled: '1', casey_snippet_review: review } };
  const active = (id) => !!users[id] && String(users[id].user_auth).startsWith('authorized') && ![0, 2].includes(users[id].user_type);
  const person = (id) => !!users[id] && ![0, 2].includes(users[id].user_type);   // the list owner's own row: (ow.user_type NOT IN (0, 2))
  const shown = (r) => ({ id: r.id, user_id: r.user_id, grant_id: r.grant_id, client_name: r.client_name, title: r.title, purpose: r.purpose, code: r.code,
    code_sha256: corrupt ? sha('other') : r.code_sha256, bytes: Buffer.byteLength(r.code, 'utf8'), replaces_id: r.replaces_id, created_at: r.created_at, withdrawn_at: r.withdrawn_at });
  const mine = (p) => rows.find((x) => x.id === p[0] && x.user_id === p[1]);
  const numbers = (params) => { for (const p of params) if (typeof p !== 'number') throw new Error('a non-number reached an id comparison: ' + JSON.stringify(params)); };
  db.query = async (sql, params = []) => {
    const s = String(sql).replace(/\s+/g, ' ').trim();
    if (/INSERT INTO jwt_api_audit_log/.test(s)) return [{ affectedRows: 1 }];
    db.seen.push(s);
    if (s === 'SELECT `value` FROM app_settings WHERE `key` = ? LIMIT 1') {
      if (!(params[0] in db.settings)) throw new Error('unexpected setting ' + params[0]);
      const v = db.settings[params[0]];
      return [v === null ? [] : [{ value: v }]];
    }
    if (s === 'SELECT `key`, `value` FROM app_settings WHERE `key` IN (?)') return [[]];
    if (/^SELECT COALESCE\(SUM\(cost_cents\), 0\) AS c FROM ai_calls /.test(s)) return [[{ c: 0 }]];
    // isSuperuser (with LIMIT 1) and actorProblem's read of the approver (without): the row with its kind
    if (s === 'SELECT user_auth, roles, user_type FROM users WHERE user = ? LIMIT 1' || s === 'SELECT user_auth, roles, user_type FROM users WHERE user = ?') {
      numbers(params);
      const u = users[params[0]];
      return [u ? [{ user_auth: u.user_auth, roles: u.roles, user_type: u.user_type }] : []];
    }
    if (s === 'SELECT user_name FROM users WHERE user = ? LIMIT 1') { numbers(params); const u = users[params[0]]; return [u ? [{ user_name: u.user_name }] : []]; }
    if (s === READ + ' AND user_id = ? LIMIT 1') { numbers(params); const r = mine(params); return [r ? [shown(r)] : []]; }
    if (s === READ + ' LIMIT 1') { numbers(params); const r = rows.find((x) => x.id === params[0]); return [r ? [shown(r)] : []]; }
    if (s === OWNER_OF) {
      numbers(params);
      // FROM users, LEFT JOIN the grant: no users row → no row; no grant of that user's → the grant's columns NULL
      const u = users[params[1]];
      if (!u) return [[]];
      const g = grants[params[0]];
      if (!g || g.user_id !== params[1]) return [[{ id: null, user_id: null, approved_by: null, user_auth: u.user_auth, user_type: u.user_type }]];
      const { has_key: _k, ...row } = g;
      return [[{ ...row, user_auth: u.user_auth, user_type: u.user_type }]];
    }
    if (s === NAMED_SQL) { numbers(params); return [db.openers.some((o) => o[0] === params[0] && o[1] === params[1]) && active(params[1]) && person(params[0]) ? [{ named: 1 }] : []]; }
    if (GRANT_OF.test(s)) {
      const g = grants[params[0]];
      const u = g && users[g.user_id];
      return [g ? [{ id: g.id, user_id: g.user_id, revoked_at: g.revoked_at, jwt_version: g.jwt_version, user_auth: u ? u.user_auth : null, has_key: g.has_key }] : []];
    }
    if (s === 'SELECT id, replaces_id FROM mcp_snippets WHERE user_id = ?') return [rows.filter((x) => x.user_id === params[0]).map((x) => ({ id: x.id, replaces_id: x.replaces_id }))];
    if (s === 'SELECT MAX(id) AS id FROM mcp_snippets WHERE replaces_id = ? AND user_id = ? AND withdrawn_at IS NULL') return [[{ id: null }]];
    if (s === 'SELECT review_status, review_json, review_model, review_started_at, reviewed_at FROM mcp_snippets WHERE id = ? AND user_id = ? LIMIT 1') {
      numbers(params);
      const r = mine(params);
      return [r ? [{ review_status: r.review_status, review_json: r.review_json, review_model: r.review_model, review_started_at: r.review_started_at, reviewed_at: r.reviewed_at }] : []];
    }
    if (s === 'SELECT COUNT(*) AS n FROM mcp_snippets WHERE user_id = ? AND review_started_at > UTC_TIMESTAMP() - INTERVAL 1 HOUR') {
      db.claims.push(['count', params[0]]);
      return [[{ n: rows.filter((x) => x.user_id === params[0] && x.review_started_at && x.review_started_at.getTime() > db.now - 3600000).length }]];
    }
    if (s === COUNT_APPROVER) {
      numbers(params);
      db.claims.push(['count-approver', params[0]]);
      return [[{ n: rows.filter((x) => grants[x.grant_id] && grants[x.grant_id].user_id === x.user_id && grants[x.grant_id].approved_by === params[0]
        && x.review_started_at && x.review_started_at.getTime() > db.now - 3600000).length }]];
    }
    if (s === CLAIM_SQL) {
      db.claims.push(['claim', ...params]);
      const r = mine(params);
      const can = !!r && r.review_status == null;
      if (can) { r.review_status = 'pending'; r.review_started_at = new Date(db.now); }
      return [{ affectedRows: can ? 1 : 0 }];
    }
    if (s === STORE_SQL) {
      db.claims.push(['store', params[3], params[4]]);
      const r = rows.find((x) => x.id === params[3] && x.user_id === params[4] && x.review_status === 'pending');
      if (r) { r.review_status = params[0]; r.review_json = params[1]; r.review_model = params[2]; r.reviewed_at = new Date(db.now); }
      return [{ affectedRows: r ? 1 : 0 }];
    }
    if (s === 'UPDATE mcp_snippets SET withdrawn_at = UTC_TIMESTAMP() WHERE id = ? AND user_id = ? AND withdrawn_at IS NULL') {
      numbers(params);
      const r = rows.find((x) => x.id === params[0] && x.user_id === params[1] && x.withdrawn_at == null);
      if (r) r.withdrawn_at = new Date(db.now);
      return [{ affectedRows: r ? 1 : 0 }];
    }
    if (s === 'SELECT id, withdrawn_at FROM mcp_snippets WHERE id = ? AND user_id = ? LIMIT 1') { numbers(params); const r = mine(params); return [r ? [{ id: r.id, withdrawn_at: r.withdrawn_at }] : []]; }
    if (/INSERT INTO admin_audit_log/.test(s)) {
      const [tool, user_id, username, route, method, status, , , , , details] = params;
      db.audits.push({ tool, user_id, username, route, method, status, details: JSON.parse(details) });
      return [{ insertId: 40 + db.audits.length }];
    }
    throw new Error('unscripted query: ' + s);
  };
  return db;
}

const as = (sub, extra = {}) => jwt.sign({ sub, username: 'user' + sub, user_type: 1, user_auth: 'authorized', roles: ['staff'], aud: 'staff', ver: 1, ...extra }, process.env.JWT_SECRET, { expiresIn: '1h' });
async function call(db, method, url, body, tok) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.db = db; next(); });
  app.use(router);
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  try {
    const payload = body === undefined ? null : JSON.stringify(body);
    return await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: server.address().port, method, path: url,
        headers: { ...(payload === null ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }), Authorization: 'Bearer ' + tok } }, (res) => {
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
const get = (db, id, who) => call(db, 'GET', '/api/code-box/snippets/' + id, undefined, as(who));
const ask = (db, id, who) => call(db, 'POST', '/api/code-box/snippets/' + id + '/review', {}, as(who));
const withdraw = (db, id, who) => call(db, 'POST', '/api/code-box/snippets/' + id + '/withdraw', {}, as(who));
const run = (db, body, who) => call(db, 'POST', '/api/code-box/runs', body, as(who));
const sealed = (over = {}) => ({ snippet_id: 5, mode: 'sealed', ...over });
const settle = () => new Promise((r) => setTimeout(r, 20));   // a fire-and-forget alert has been handed over

let errSpy; let alertSpy;
beforeEach(() => {
  ai.converse.mockReset();
  errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  alertSpy = jest.spyOn(alerting, 'alert').mockResolvedValue(undefined);
});
afterEach(() => { errSpy.mockRestore(); alertSpy.mockRestore(); });

const KEYS = ['bytes', 'client_name', 'code', 'created_at', 'id', 'may_run', 'mine', 'newer_id', 'owner_name', 'purpose', 'reason', 'runnable', 'sha256', 'title', 'version', 'withdrawn'];

describe('GET /api/code-box/snippets/:id — code an AI user\'s connection filed', () => {
  test('the approver: never mine, the AI user and the approver by name, approved_by_you, may_discard — and nothing else added', async () => {
    const db = makeDb();
    const r = await get(db, 5, ROOT);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ status: 'success', snippet: {
      id: 5, title: 'Close the Smith file', purpose: 'p', client_name: 'Example AI', created_at: '2026-12-28T15:04:05.000Z', version: 1, bytes: Buffer.byteLength(CODE, 'utf8'), sha256: sha(CODE), code: CODE,
      runnable: true, reason: null, withdrawn: false, newer_id: null, mine: false, owner_name: 'Rae Root', may_run: true,
      ai: { user_name: 'Intake Bot', approver_name: 'Rae Root', approved_by_you: true }, may_discard: true,
    } });
    expect(Object.keys(r.body.snippet).sort()).toEqual([...KEYS, 'ai', 'may_discard'].sort());
  });

  test('a person the approver named: the same snippet, approved_by_you false, no may_discard', async () => {
    const db = makeDb();
    const [a, n] = [await get(db, 5, ROOT), await get(db, 5, NAMED)];
    const { may_discard: _d, ...rest } = a.body.snippet;
    expect(n.body.snippet).toEqual({ ...rest, ai: { user_name: 'Intake Bot', approver_name: 'Rae Root', approved_by_you: false } });
    expect(Object.keys(n.body.snippet).sort()).toEqual([...KEYS, 'ai'].sort());
    // the names are read by id, each with the statement that already read an owner's name; whose list is asked: the approver's
    expect(db.seen.filter((s) => s === NAMED_SQL)).toHaveLength(1);
    const asked = []; const q = db.query;
    db.query = async (sql, params) => { if (String(sql).replace(/\s+/g, ' ').trim() === NAMED_SQL) asked.push(params); return q(sql, params); };
    await get(db, 5, NAMED);
    expect(asked).toEqual([[ROOT, NAMED]]);
  });

  test('nobody else: a superuser who is not named, a person on a list held under the AI user\'s id, a person on another person\'s list — the one 404, as for a person\'s snippet', async () => {
    for (const who of [OTHER_SU, WRONG_LIST, PLAIN]) {
      const db = makeDb();
      expect([who, await get(db, 5, who)]).toEqual([who, NOT_FOUND]);
      expect(await get(db, 5, who)).toEqual(await get(db, 6, who));       // a person's snippet they were not named for: the same bytes
      expect(await ask(db, 5, who)).toEqual(NOT_FOUND);
      expect(await withdraw(db, 5, who)).toEqual(NOT_FOUND);
      const refused = who === OTHER_SU ? NOT_FOUND : SEALED_REFUSED;
      expect([who, await run(db, sealed(), who)]).toEqual([who, refused]);
      expect(await run(db, sealed({ snippet_id: 6 }), who)).toEqual(refused);
      expect(await run(db, sealed({ snippet_id: 999 }), who)).toEqual(refused);
      expect([db.audits, db.rows[0].withdrawn_at, db.claims]).toEqual([[], null, []]);
    }
    // whose list is asked for the AI user's snippet: the approver's, never the AI user's
    const db = makeDb();
    const asked = []; const q = db.query;
    db.query = async (sql, params) => { if (String(sql).replace(/\s+/g, ' ').trim() === NAMED_SQL) asked.push(params.slice()); return q(sql, params); };
    await get(db, 5, WRONG_LIST);
    expect(asked).toEqual([[ROOT, WRONG_LIST]]);
  });

  test('an AI user\'s grant that names no approver opens for nobody, and no list is asked', async () => {
    const db = makeDb({ grantOver: { approved_by: null } });
    for (const who of [ROOT, NAMED, OTHER_SU, WRONG_LIST]) expect([who, await get(db, 5, who)]).toEqual([who, NOT_FOUND]);
    expect(db.seen.includes(NAMED_SQL)).toBe(false);
  });

  test('runnable is the gate\'s own test of the pair too: the approver no longer a superuser, or disabled → read-only, with the connection\'s sentence', async () => {
    for (const change of [{ roles: 'staff' }, { user_auth: 'disabled' }]) {
      const users = USERS(); Object.assign(users[ROOT], change);
      const db = makeDb({ users });
      const n = await get(db, 5, NAMED);
      expect([n.status, n.body.snippet.runnable, n.body.snippet.may_run, n.body.snippet.reason, n.body.snippet.code]).toEqual([200, false, false, NOT_LIVE.body.message, CODE]);
      expect(await run(db, sealed(), NAMED)).toEqual(SEALED_REFUSED);
      expect(db.audits).toEqual([]);
    }
    // the approver, demoted, still reads it and may discard it; a run is the sealed refusal a non-superuser owner gets
    const users = USERS(); users[ROOT].roles = 'staff';
    const db = makeDb({ users });
    const a = await get(db, 5, ROOT);
    expect([a.body.snippet.runnable, a.body.snippet.may_run, a.body.snippet.may_discard]).toEqual([false, false, true]);
    expect(await run(db, sealed(), ROOT)).toEqual(SEALED_REFUSED);
    // the AI user disabled, the grant ended, no key left, signed out everywhere: the connection is not live
    for (const [what, opts] of [['ai off', { users: (() => { const u = USERS(); u[BOT].user_auth = 'disabled'; return u; })() }], ['ended', { grantOver: { revoked_at: new Date(T0) } }],
      ['no key', { grantOver: { has_key: 0 } }], ['signed out', { grantOver: { jwt_version: 0 } }]]) {
      const d = makeDb(opts);
      for (const who of [ROOT, NAMED]) {
        const g = await get(d, 5, who);
        expect([what, who, g.body.snippet.runnable, g.body.snippet.may_run]).toEqual([what, who, false, false]);
        expect([what, who, await run(d, sealed(), who)]).toEqual([what, who, NOT_LIVE]);
      }
      expect(d.audits).toEqual([]);
    }
  });
});

describe('POST /api/code-box/runs { snippet_id } — the caller\'s own run of an AI user\'s snippet', () => {
  test('the approver and a named person: accepted, the row is the CALLER\'S and names the AI user and the approver; the answer is the sealed run\'s', async () => {
    for (const who of [ROOT, NAMED]) {
      const db = makeDb();
      const r = await run(db, sealed(), who);
      expect(r).toEqual({ status: 200, body: { status: 'success', run_id: 41, mode: 'sealed', lifetime_s: RUN_LIFETIME_MIN * 60, snippet_id: 5, sha256: sha(CODE), code: CODE } });
      expect(db.audits).toEqual([{ tool: 'code_box', user_id: who, username: 'user' + who, route: '/api/code-box/runs', method: 'POST', status: 'run',
        details: { code: CODE, mode: 'sealed', snippet_id: 5, snippet_sha256: sha(CODE), snippet_owner_user_id: BOT, snippet_approver_user_id: ROOT } }]);
    }
    // a person's own, and a named person's run of a person's snippet: the rows they always were
    const db = makeDb();
    await run(db, sealed({ snippet_id: 6 }), ROOT);
    await run(db, sealed({ snippet_id: 6 }), NAMED);
    expect(db.audits.map((a) => [a.user_id, a.details])).toEqual([
      [ROOT, { code: 'return 9;', mode: 'sealed', snippet_id: 6, snippet_sha256: sha('return 9;') }],
      [NAMED, { code: 'return 9;', mode: 'sealed', snippet_id: 6, snippet_sha256: sha('return 9;'), snippet_owner_user_id: ROOT }],
    ]);
  });

  test('a named person needs the APPROVER to be a superuser, not themselves; the approver needs to be one', async () => {
    const users = USERS(); users[NAMED].roles = 'staff,su'; users[ROOT].roles = 'staff';
    const db = makeDb({ users });
    expect(await run(db, sealed(), NAMED)).toEqual(SEALED_REFUSED);      // a superuser, named by someone who is not one
    expect(await run(db, sealed(), ROOT)).toEqual(SEALED_REFUSED);
    expect(db.audits).toEqual([]);
  });

  test('an id is a number or it is no id: text and a list never reach a statement', async () => {
    const db = makeDb();
    for (const bad of ['5', [5], { id: 5 }, 5.5, null, true]) expect([JSON.stringify(bad), await run(db, sealed({ snippet_id: bad }), ROOT)]).toEqual([JSON.stringify(bad), NOT_FOUND]);
    expect(db.seen.some((s) => /mcp_snippets|mcp_grants/.test(s))).toBe(false);
    for (const bad of ['5x', '0', '-5', '05', '5.0', '5e0']) expect([bad, await get(db, bad, ROOT)]).toEqual([bad, NOT_FOUND]);
    expect(db.seen.some((s) => /mcp_snippets|mcp_grants/.test(s))).toBe(false);
  });

  test('Casey\'s read asks of both what it asks of an owner; a flagged run tells IT who ticked — the approver, or a person the approver named — and names the AI user', async () => {
    for (const [who, words] of [[ROOT, 'User 6, who approved the AI user\'s connection that filed it,'], [NAMED, 'User 7, a person named by the approver of the AI user\'s connection that filed it,']]) {
      const db = makeDb({ review: null, over: stored('danger') });
      alertSpy.mockClear();
      expect((await run(db, sealed(), who)).body).toMatchObject({ code: 'snippet_review_ack_required', review_ack: 'danger' });
      expect(db.audits).toEqual([]);
      const r = await run(db, sealed({ review_ack: 'danger' }), who);
      await settle();
      expect(r.status).toBe(200);
      expect(db.audits[0].details).toMatchObject({ review_status: 'danger', review_ack: 'danger', snippet_owner_user_id: BOT, snippet_approver_user_id: ROOT });
      expect(alertSpy.mock.calls.map((c) => [c[1].kind, c[1].message])).toEqual([['snippet_danger_run',
        `Snippet 5 (owner user ${BOT}, AI connection 21): Casey's read of its code was "danger". ${words} ticked the box that says they read the code themselves and pressed Run — a deliberate override by a person, not a fault. Run 41 in admin_audit_log (tool code_box) holds the code that ran.`]]);
      expect(JSON.stringify(alertSpy.mock.calls[0][1])).not.toMatch(/Smith|apiSend|Rae Root|Nat Named|Intake Bot/);
    }
    // a person's own flagged run: the alert's words are what they were
    const db = makeDb({ review: null });
    db.rows[1].review_status = 'danger'; db.rows[1].review_json = stored('danger').review_json;
    alertSpy.mockClear();
    await run(db, sealed({ snippet_id: 6, review_ack: 'danger' }), ROOT);
    await run(db, sealed({ snippet_id: 6, review_ack: 'danger' }), NAMED);
    await settle();
    expect(alertSpy.mock.calls.map((c) => c[1].message.replace(/^.*"danger"\. /, '').replace(/ ticked the box.*$/, ''))).toEqual(['Its owner', 'User 7, a person its owner named,']);
  });

  test('a row that no longer matches its hash: nothing runs, and IT is told who pressed Run', async () => {
    for (const [who, words] of [[ROOT, 'User 6, who approved the AI user\'s connection that filed it,'], [NAMED, 'User 7, a person named by the approver of the AI user\'s connection that filed it,']]) {
      const db = makeDb({ corrupt: true });
      alertSpy.mockClear();
      expect(await run(db, sealed(), who)).toEqual({ status: 500, body: { status: 'error', message: 'The snippet could not be verified' } });
      await settle();
      expect(db.audits).toEqual([]);
      expect(alertSpy.mock.calls.map((c) => [c[1].kind, c[1].message])).toEqual([['snippet_hash_mismatch',
        `Snippet 5 (owner user ${BOT}, AI connection 21): the code in mcp_snippets does not match its stored SHA-256. ${words} pressed Run and the run was refused; nothing ran. The code of a row never changes after it is filed, so find out what wrote to it.`]]);
    }
  });
});

describe('Casey\'s read and Discard', () => {
  test('either reader may start Casey\'s read: the claim and the store name the AI user; the hourly count is the APPROVER\'s, and a person\'s own snippet is counted as it always was', async () => {
    for (const who of [ROOT, NAMED]) {
      const db = makeDb({ review: null });
      ai.converse.mockResolvedValue(answer(REVIEW()));
      const r = await ask(db, 5, who);
      expect([r.status, r.body.review.status]).toEqual([200, 'ok']);
      expect(db.claims).toEqual([['count-approver', ROOT], ['claim', 5, BOT], ['store', 5, BOT]]);
      expect(ai.converse.mock.calls[0][1].consumerRef).toMatch(new RegExp(`u${BOT}:.*:snippet:5$`));
      ai.converse.mockReset();
    }
    // not live: no new review is asked, as for a person's snippet whose connection ended
    const db = makeDb({ review: null, grantOver: { revoked_at: new Date(T0) } });
    expect(await ask(db, 5, ROOT)).toEqual(NOT_LIVE);
    const users = USERS(); users[ROOT].roles = 'staff';
    const demoted = makeDb({ review: null, users });
    expect(await ask(demoted, 5, NAMED)).toEqual(NOT_LIVE);
    expect([db.claims, demoted.claims, ai.converse.mock.calls.length]).toEqual([[], [], 0]);
  });

  test('Discard is the approver\'s: it withdraws the AI user\'s row; a named person gets the one 404 and no UPDATE is sent', async () => {
    const db = makeDb();
    expect(await withdraw(db, 5, NAMED)).toEqual(NOT_FOUND);
    expect([db.rows[0].withdrawn_at, db.seen.some((s) => /^UPDATE mcp_snippets SET withdrawn_at/.test(s)), db.seen.includes(NAMED_SQL)]).toEqual([null, false, false]);
    const r = await withdraw(db, 5, ROOT);
    expect(r).toEqual({ status: 200, body: { status: 'success', id: 5, withdrawn_at: new Date(T0).toISOString() } });
    expect(db.rows[0].withdrawn_at).toEqual(new Date(T0));
    const g = await get(db, 5, ROOT);
    expect([g.body.snippet.withdrawn, g.body.snippet.runnable, g.body.snippet.may_run]).toEqual([true, false, false]);
    expect((await run(db, sealed(), ROOT)).body).toMatchObject({ code: 'snippet_not_runnable', message: 'This snippet was discarded. It can no longer be run.' });
    // the approver still discards after a demotion
    const users = USERS(); users[ROOT].roles = 'staff';
    expect((await withdraw(makeDb({ users }), 5, ROOT)).status).toBe(200);
  });
});

describe('a person\'s own snippet sends the statements it always sent', () => {
  test('the owner\'s read, run, review and discard never read the grant whole, and ask no list', async () => {
    const db = makeDb({ review: null });
    await get(db, 6, ROOT); await run(db, sealed({ snippet_id: 6 }), ROOT); await ask(db, 6, ROOT); await withdraw(db, 6, ROOT);
    expect(db.seen.filter((s) => s === OWNER_OF || s === NAMED_SQL || s === READ + ' LIMIT 1' || s === 'SELECT user_auth, roles, user_type FROM users WHERE user = ?')).toEqual([]);
    expect(db.audits).toHaveLength(1);
  });

  test('a named person\'s read of a person\'s snippet reads the grant whole once, before the list; no statement of these routes names approved_by', async () => {
    const db = makeDb();
    await get(db, 6, NAMED);
    const at = (x) => db.seen.indexOf(x);
    expect([db.seen.filter((s) => s === OWNER_OF).length, at(READ + ' LIMIT 1') < at(OWNER_OF), at(OWNER_OF) < at(NAMED_SQL)]).toEqual([1, true, true]);
    expect(db.seen.includes('SELECT user_auth, roles, user_type FROM users WHERE user = ?')).toBe(false);   // actorProblem reads no approver for a person's grant
    await get(db, 5, ROOT); await get(db, 5, NAMED); await run(db, sealed(), NAMED); await withdraw(db, 5, ROOT);
    expect(db.seen.filter((s) => /approved_by/.test(s))).toEqual([]);
  });

  test('on source: the routes name approved_by in no statement; services/mcpSnippets.js names it in TWO, both reached only for an AI user\'s connection', () => {
    const strip = (src) => src.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
    const route = strip(fs.readFileSync(path.join(__dirname, '..', 'routes', 'api.codeBox.js'), 'utf8'));
    const svc = strip(fs.readFileSync(path.join(__dirname, '..', 'services', 'mcpSnippets.js'), 'utf8'));
    expect(route.replace(/approved_by_you/g, '')).not.toMatch(/approved_by/);   // the answer's own key is the one place the word stands
    expect(svc.match(/approved_by/g)).toHaveLength(3);                    // ownedByForAi's one statement (twice) and reviewsLastHourForApprover's
    const cut = (from, to) => svc.slice(svc.indexOf(from), svc.indexOf(to, svc.indexOf(from)));
    expect(cut('async function ownedByForAi', 'async function replaceable').match(/approved_by/g)).toHaveLength(2);
    expect(cut('async function reviewsLastHourForApprover', 'async function newerOf').match(/approved_by/g)).toHaveLength(1);
    // the route asks the approver's count only for an AI user's snippet, and a person's count otherwise
    expect(route).toContain('const asked = o.ai ? await snippets.reviewsLastHourForApprover(req.db, o.ai.approverId) : await snippets.reviewsLastHour(req.db, row.user_id);');
    expect([typeof S.openFor, typeof S.openOwnerOf, typeof S.ownedByForAi]).toEqual(['function', 'function', 'function']);
  });
});

// ── the review fixes: pinned here on a scripted database, since CI skips the twin ──────────────────────────────
describe('fail closed where the rows are not what this code writes (scripted; the engine is tests/aiUserB2.mysql.test.js)', () => {
  const BOT2 = 21;
  const withBot2 = () => { const u = USERS(); u[BOT2] = { user_auth: 'authorized', roles: 'staff', user_type: 2, user_name: 'Second Bot' }; return u; };

  test('an AI user\'s row whose grant is missing, or is another user\'s: it opens for NOBODY — not the approver, not a person listed under the AI user\'s id', async () => {
    for (const [what, opts] of [['missing', { dropGrants: [21] }], ['another user\'s', { over: { grant_id: 22 } }]]) {
      const db = makeDb(opts);
      expect([what, await S.openOwnerOf(db, db.rows[0])]).toEqual([what, { ownerId: null, ai: null, problem: null }]);   // decided before any approver is read
      expect(db.seen.includes('SELECT user_auth, roles, user_type FROM users WHERE user = ?')).toBe(false);
      for (const who of [ROOT, NAMED, WRONG_LIST, OTHER_SU]) {
        expect([what, who, await get(db, 5, who)]).toEqual([what, who, NOT_FOUND]);
        expect([what, who, await ask(db, 5, who)]).toEqual([what, who, NOT_FOUND]);
        expect([what, who, await withdraw(db, 5, who)]).toEqual([what, who, NOT_FOUND]);
      }
      expect([what, await run(db, sealed(), ROOT)]).toEqual([what, NOT_FOUND]);
      expect([what, await run(db, sealed(), WRONG_LIST)]).toEqual([what, SEALED_REFUSED]);
      expect(db.seen.includes(NAMED_SQL)).toBe(false);     // nobody's list is asked: there is no person to ask under
      expect(db.audits).toEqual([]);
    }
  });

  test('a row whose user has no users row opens for nobody', async () => {
    const users = USERS(); delete users[BOT];
    const db = makeDb({ users });
    expect(await S.openOwnerOf(db, db.rows[0])).toEqual({ ownerId: null, ai: null, problem: null });
    for (const who of [ROOT, NAMED, WRONG_LIST]) expect([who, await get(db, 5, who)]).toEqual([who, NOT_FOUND]);
    expect(db.seen.includes(NAMED_SQL)).toBe(false);
  });

  test('the list is a PERSON\'s in the statement itself: an approver that is an AI user names nobody, and isOpener says no under an AI user\'s id', async () => {
    // hand-written: the grant names another AI user as its approver, and that AI user "has a list"
    const db = makeDb({ users: withBot2(), grantOver: { approved_by: BOT2 }, openers: [[BOT2, WRONG_LIST], [BOT, WRONG_LIST], [ROOT, NAMED]] });
    for (const who of [WRONG_LIST, NAMED, ROOT]) expect([who, await get(db, 5, who)]).toEqual([who, NOT_FOUND]);
    expect(db.seen.filter((x) => x === NAMED_SQL).length).toBeGreaterThan(0);   // asked, under the AI id, and answered no
    expect(await run(db, sealed(), WRONG_LIST)).toEqual(SEALED_REFUSED);
    expect([await S.isOpener(db, BOT, WRONG_LIST), await S.isOpener(db, BOT2, WRONG_LIST), await S.isOpener(db, ROOT, NAMED)]).toEqual([false, false, true]);
    expect(NAMED_SQL).toContain('JOIN users ow ON ow.user = o.owner_user_id');
    expect(NAMED_SQL).toContain('AND (ow.user_type NOT IN (0, 2)) LIMIT 1');
  });

  test('a PERSON\'s snippet whose grant is missing keeps what it always did: its owner and the people the owner named read it, nobody runs it, no review is asked', async () => {
    const db = makeDb({ review: null, dropGrants: [22], over: {} });
    db.rows[1].review_status = null; db.rows[1].review_json = null;
    const mine = await get(db, 6, ROOT);
    const named = await get(db, 6, NAMED);
    expect([mine.status, mine.body.snippet.mine, mine.body.snippet.runnable, mine.body.snippet.reason]).toEqual([200, true, false, NOT_LIVE.body.message]);
    expect([named.status, named.body.snippet.mine, named.body.snippet.owner_name, named.body.snippet.runnable, named.body.snippet.code, 'ai' in named.body.snippet]).toEqual([200, false, 'Rae Root', false, 'return 9;', false]);
    expect(await get(db, 6, OTHER_SU)).toEqual(NOT_FOUND);
    for (const who of [ROOT, NAMED]) {
      expect([who, await run(db, sealed({ snippet_id: 6 }), who)]).toEqual([who, NOT_LIVE]);
      expect([who, await ask(db, 6, who)]).toEqual([who, NOT_LIVE]);
    }
    expect([db.audits, db.claims]).toEqual([[], []]);
  });

  test('a person\'s grant that names an approver keeps its problem: a named person reads it as the PERSON\'s (no `ai`), and neither the read nor the run route lets it run', async () => {
    const db = makeDb({ review: null, moreGrants: { 23: { user_id: PLAIN, approved_by: ROOT } }, moreRows: [{ id: 7, user_id: PLAIN, grant_id: 23 }] });
    expect(await S.openOwnerOf(db, db.rows[2])).toEqual({ ownerId: PLAIN, ai: null, problem: 'grant_actor_mismatch' });
    const g = await get(db, 7, WRONG_LIST);          // 10 is on 9's own list
    expect([g.status, g.body.snippet.mine, g.body.snippet.owner_name, 'ai' in g.body.snippet, 'may_discard' in g.body.snippet]).toEqual([200, false, 'Pat Plain', false, false]);
    expect([g.body.snippet.runnable, g.body.snippet.may_run, g.body.snippet.reason]).toEqual([false, false, NOT_LIVE.body.message]);
    // the approver it names is nothing to this row: not its owner, not on its list
    expect(await get(db, 7, ROOT)).toEqual(NOT_FOUND);
    expect(await withdraw(db, 7, ROOT)).toEqual(NOT_FOUND);
    // the run route honours the problem, with the owner a superuser so that nothing else refuses first
    const users = USERS(); users[PLAIN].roles = 'staff,su';
    const su = makeDb({ review: null, users, moreGrants: { 23: { user_id: PLAIN, approved_by: ROOT } }, moreRows: [{ id: 7, user_id: PLAIN, grant_id: 23 }] });
    expect(await run(su, sealed({ snippet_id: 7 }), WRONG_LIST)).toEqual(NOT_LIVE);
    expect(await ask(su, 7, WRONG_LIST)).toEqual(NOT_LIVE);
    expect([su.audits, su.claims]).toEqual([[], []]);
    // the same rows without the approver: it runs as far as the hash check and is recorded — the problem was the refusal
    const clean = makeDb({ users, moreGrants: { 23: { user_id: PLAIN } }, moreRows: [{ id: 7, user_id: PLAIN, grant_id: 23 }] });
    const ok = await run(clean, sealed({ snippet_id: 7 }), WRONG_LIST);
    expect([ok.status, clean.audits.length, clean.audits[0].details.snippet_owner_user_id, 'snippet_approver_user_id' in clean.audits[0].details]).toEqual([200, 1, PLAIN, false]);
  });

  test('an AI user\'s grant whose approver is not a superuser by the row: the problem is on the answer, a named person\'s run is the sealed refusal, and it runs once that approver is a superuser again', async () => {
    const users = USERS(); users[ROOT].roles = 'staff,su'; users[OTHER_SU].roles = 'staff';
    // approved by 8, who is not a superuser by the row; 8 named 7
    const db = makeDb({ users, grantOver: { approved_by: OTHER_SU }, openers: [[OTHER_SU, NAMED]] });
    expect((await S.openFor(db, 5, NAMED)).problem).toBe('approver_not_superuser');
    expect(await run(db, sealed(), NAMED)).toEqual(SEALED_REFUSED);     // the owner-for-opening is no superuser: the sealed refusal comes first
    users[OTHER_SU].roles = 'su';
    expect((await run(db, sealed(), NAMED)).status).toBe(200);          // a superuser again: it runs
    expect(db.audits).toHaveLength(1);
  });

  test('Casey\'s read is limited per APPROVER: 20 begun on one approver\'s AI snippets refuse that approver\'s next, and neither another approver\'s nor the approver\'s own', async () => {
    const users = USERS(); users[OTHER_SU].roles = 'su';
    const began = new Date(T0 - 60000);
    const moreRows = []; const moreGrants = { 30: { user_id: BOT, approved_by: OTHER_SU } };
    for (let i = 0; i < S.REVIEW_HOUR_LIMIT; i += 1) moreRows.push({ id: 100 + i, user_id: BOT, grant_id: 21, review_status: 'failed', review_started_at: began });
    moreRows.push({ id: 200, user_id: BOT, grant_id: 30 });           // the SAME AI user, a connection another superuser approved
    moreRows.push({ id: 201, user_id: ROOT, grant_id: 22 });          // the first approver's own snippet
    const db = makeDb({ review: null, users, moreRows, moreGrants });
    ai.converse.mockResolvedValue(answer(REVIEW()));
    const limited = await ask(db, 5, ROOT);
    expect([limited.status, limited.body.code]).toEqual([429, 'snippet_review_limit']);
    expect((await ask(db, 5, NAMED)).status).toBe(429);
    const other = await ask(db, 200, OTHER_SU);
    expect([other.status, other.body.review.status]).toEqual([200, 'ok']);
    const own = await ask(db, 201, ROOT);
    expect([own.status, own.body.review.status]).toEqual([200, 'ok']);
    expect(db.claims.filter((c) => c[0].startsWith('count'))).toEqual([['count-approver', ROOT], ['count-approver', ROOT], ['count-approver', OTHER_SU], ['count', ROOT]]);
  });
});
