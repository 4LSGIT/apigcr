// tests/codeRunConfirm.test.js
//
// Snippet box S2c — the confirmation of ONE call of a sealed run that reaches
// outside, on the REAL pieces: every routes/*.js mounted as server.js mounts
// them, the real lib/codeRunGate.js middleware in front, the real staff gates
// verifying real signed tokens, the real mint route (routes/api.codeBox.js)
// and the real lib/codeRunConfirm.js. Only the database is a stand-in: it
// answers the run-row lookup from a table the test fills and keeps the
// confirmation rows in memory, recognising the module's two statements by
// their exported text. What those statements do on a real engine — the
// predicates, the two-minute window by the database clock, one winner of two
// requests with one token, the cap under concurrent mints — is
// tests/codeRunConfirm.mysql.test.js. This file proves the WIRING and every
// refusal that needs no engine.
//
// THE TWO QUESTIONS (a token given back). A second, small app holds the real
// gate, the real staff gate, the real mint route and STAND-INS for routes
// that answer with the superuser step-up (401 `elevation_required`) and the
// closed-office question (409 `FIRM_CLOSED`). Their order and answer shapes
// are copied from routes/api.mail.js (POST /api/mail/send/schedule: step-up,
// then the closed-office question unless `X-Send-While-Closed: scheduled`,
// then the write) and services/sendGate.js confirmClosed. The stand-in reads
// "stepped up" from a test header, not from a real step-up token: which
// step-up the gate honours is step 8, tests/codeRunGate.test.js. The same app
// holds stand-ins for routes a run is NOT asked about (a CONFIRM rule in
// lib/codeRunRules.js asks only when it carries `ask: true`): one route of
// every kind, a route on no list and a saved definition among them.
//
// "The route was reached" is read from the staff gate's own audit row
// ('authorized' is written only when the gate lets the request on); a
// refusal here writes 'code_run_confirm'.

'use strict';

process.env.JWT_SECRET = 'code-run-confirm-test-secret';
process.env.JWT_VERSION = '1';
delete process.env.SU_STEPUP;

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const jwt = require('jsonwebtoken');

const ROOT = path.join(__dirname, '..');
const gate = require('../lib/codeRunGate');
const rules = require('../lib/codeRunRules');
const confirms = require('../lib/codeRunConfirm');

const RUN = 'X-YC-Code-Run';
const CONFIRM = 'X-YC-Code-Confirm';
const flat = (s) => String(s).replace(/\s+/g, ' ').trim();
const sha = (v) => crypto.createHash('sha256').update(v).digest('hex');

function makeDb() {
  const db = {
    audit: [],
    runs: new Map(),          // run id -> user id of a LIVE SEALED run
    rows: [],                 // code_run_confirms
    now: 1000000,             // the database clock, seconds
    noTable: false,
    failConfirm: false,
    failUnspend: false,
    holdUnspend: null,        // a promise the give-back waits for before it answers (a slow store)
    unspendAsked: 0,          // give-backs that have reached the store
    unspends: [],             // every give-back asked of the store: did it find its row
    writes: [],               // every other INSERT / UPDATE / DELETE a route made
    query: async (sql, params = []) => {
      const s = flat(sql);
      if (/^INSERT INTO jwt_api_audit_log/.test(s)) {
        const [route, method, headers, , , , , auth_type, username, auth_status] = params;
        db.audit.push({ route, method, headers: JSON.parse(headers), auth_type, username, auth_status });
        return [{ affectedRows: 1 }];
      }
      if (/^SELECT id, UNIX_TIMESTAMP\(created_at\) AS opened_at FROM admin_audit_log WHERE id = \?/.test(s)) {
        const [runId, tool, userId] = params;
        return [tool === 'code_box' && db.runs.get(runId) === userId ? [{ id: runId, opened_at: Math.floor(Date.now() / 1000) - 60 }] : []];
      }
      if (s === flat(confirms.MINT_SQL) || s === flat(confirms.CONSUME_SQL) || s === flat(confirms.UNSPEND_SQL)) {
        if (db.noTable) throw Object.assign(new Error("Table 'x.code_run_confirms' doesn't exist"), { code: 'ER_NO_SUCH_TABLE', errno: 1146 });
        if (db.failConfirm) throw new Error('db down');
        if (db.failUnspend && s === flat(confirms.UNSPEND_SQL)) throw new Error('db down');
      }
      if (s === flat(confirms.UNSPEND_SQL)) {
        const [token_sha256, run_id, user_id, method, path_sha256, body_sha256] = params;
        db.unspendAsked++;
        if (db.holdUnspend) await db.holdUnspend;
        const row = db.rows.find((r) => r.token_sha256 === token_sha256 && r.run_id === run_id && r.user_id === user_id && r.method === method
          && r.path_sha256 === path_sha256 && r.body_sha256 === body_sha256 && r.used_at !== null && r.created_at > db.now - confirms.TTL_S);
        db.unspends.push(!!row);
        if (!row) return [{ affectedRows: 0 }];
        row.used_at = null;
        return [{ affectedRows: 1 }];
      }
      if (s === flat(confirms.MINT_SQL)) {
        const [run_id, user_id, method, p, path_sha256, body_sha256, label, token_sha256, countRun, cap] = params;
        const n = db.rows.filter((r) => r.run_id === countRun).length;
        if (!(n < cap)) return [{ affectedRows: 0 }];
        db.rows.push({ run_id, seq: n + 1, user_id, method, path: p, path_sha256, body_sha256, label, token_sha256, created_at: db.now, used_at: null });
        return [{ affectedRows: 1 }];
      }
      if (s === flat(confirms.CONSUME_SQL)) {
        const [token_sha256, run_id, user_id, method, path_sha256, body_sha256] = params;
        const row = db.rows.find((r) => r.token_sha256 === token_sha256 && r.run_id === run_id && r.user_id === user_id && r.method === method
          && r.path_sha256 === path_sha256 && r.body_sha256 === body_sha256 && r.used_at === null && r.created_at > db.now - confirms.TTL_S);
        if (!row) return [{ affectedRows: 0 }];
        row.used_at = db.now;
        return [{ affectedRows: 1 }];
      }
      if (/^SELECT \* FROM users WHERE user = \?/.test(s)) return [[{ user: params[0], username: 'u' + params[0], user_fname: 'A', user_lname: 'B' }]];
      if (/^(INSERT|UPDATE|DELETE)/.test(s)) { db.writes.push(s.slice(0, 60)); return [{ insertId: 1, affectedRows: 1 }]; }
      return [[]];
    },
  };
  return db;
}

function token({ sub = 2, username = 'staff2', roles = ['staff'], extra = {} } = {}) {
  return jwt.sign({ sub, username, user_type: 1, user_auth: 'authorized', roles, aud: 'staff', ver: 1, ...extra },
    process.env.JWT_SECRET, { expiresIn: '1h' });
}
const bearer = (opts) => ({ Authorization: 'Bearer ' + token(opts) });
const tag = (id) => ({ [RUN]: String(id) });

let server, base, db, server2, base2;
// What each request still carried when it was answered — the request object a handler was (or would have been) given.
const leftOn = [];
const carried = (url) => leftOn.filter((x) => x.url === url).map((x) => x.confirm);
const settle = () => new Promise((r) => setTimeout(r, 25));   // the audit insert is fire-and-forget

/** One request. `body` undefined: none sent. `raw`: sent as these bytes with this content type. */
const call = (...a) => callAt(base, ...a);
function callAt(origin, method, url, headers = {}, body, raw) {
  const payload = raw ? raw.bytes : body === undefined ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(origin + url, {
      method,
      headers: { ...(payload !== null ? { 'Content-Type': raw ? raw.type : 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}), ...headers },
    }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        let parsed = null;
        try { parsed = data ? JSON.parse(data) : null; } catch (_) { parsed = data; }
        resolve({ status: res.statusCode, body: parsed, cache: res.headers['cache-control'] });
      });
    });
    req.setTimeout(10000, () => req.destroy(new Error('request timed out')));
    req.on('error', reject);
    req.end(payload === null ? undefined : payload);
  });
}

beforeAll(async () => {
  const app = express();
  app.use(express.json({ limit: '10mb' }));
  app.use(express.urlencoded({ extended: true }));
  app.use((req, _res, next) => { req.db = db; next(); });
  app.use((req, res, next) => { res.on('finish', () => leftOn.push({ url: req.originalUrl, status: res.statusCode, confirm: req.headers['x-yc-code-confirm'] })); next(); });
  app.use(gate.middleware());
  const dir = path.join(ROOT, 'routes');
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.js')).sort()) app.use(require(path.join(dir, f)));
  server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  base = 'http://127.0.0.1:' + server.address().port;

  // The second app: see THE TWO QUESTIONS in the header.
  const jwtOrApiKey = require('../lib/auth.jwtOrApiKey');
  const app2 = express();
  app2.use(express.json());
  app2.use((req, _res, next) => { req.db = db; next(); });
  app2.use(gate.middleware());
  app2.use(require('../routes/api.codeBox'));
  const steppedUp = (req) => req.get('X-Test-Stepped-Up') === '1';
  const STEP_UP = { error: 'Elevation required — confirm your password to schedule a send as a mailbox through superuser access.', code: 'elevation_required' };
  const CLOSED = (scheduled) => ({ status: 'error', code: 'FIRM_CLOSED', closed_name: 'A made-up day', until: '2031-01-06T14:00:00.000Z', ...(scheduled ? { scheduled: true } : {}), message: 'Made up.' });
  // routes/api.mail.js POST /api/mail/send/schedule: the step-up, the closed-office question, then the write
  app2.post('/api/mail/send/schedule', jwtOrApiKey, (req, res) => {
    if (!steppedUp(req)) return res.status(401).json(STEP_UP);
    if (String(req.get('X-Send-While-Closed') || '') !== 'scheduled') return res.status(409).json(CLOSED(true));
    acted.push(['schedule', req.body]);
    return res.json({ status: 'success', stand_in: true });
  });
  // services/sendGate.js confirmClosed: in the real route a middleware between the staff gate and the handler. Here
  // it is the handler's first line (the route catalog reads a chain's gates, and would not know a stand-in one).
  app2.post('/api/phone-lines/:id/sms', jwtOrApiKey, (req, res) => {
    if (String(req.get('X-Send-While-Closed') || '') !== '1') return res.status(409).json(CLOSED(false));
    acted.push(['sms', req.body]);
    return res.json({ status: 'success', stand_in: true });
  });
  // answers that are NOT one of the two questions: none gives a token back
  app2.post('/scheduled-jobs', jwtOrApiKey, (req, res) => {
    acted.push(['job', req.body]);
    const as = req.body && req.body.answer;
    if (as === 'opted_out') return res.status(409).json({ status: 'error', code: 'opted_out' });
    if (as === 'closed-200') return res.status(200).json({ code: 'FIRM_CLOSED' });
    if (as === 'closed-500') return res.status(500).json({ code: 'FIRM_CLOSED' });
    if (as === 'elevation-403') return res.status(403).json({ code: 'elevation_required' });
    if (as === 'plain-401') return res.status(401).json({ error: 'Session expired' });
    if (as === 'not-json') return res.status(409).send('FIRM_CLOSED');
    return res.json({ status: 'success', stand_in: true });
  });
  // the kinds a run is not asked about (a write route nobody has listed among them), and one on the ordinary list.
  // Each says what it was given: the body, and the confirmation header it still carried (none, ever).
  const quiet = (name) => (req, res) => { acted.push([name, req.body]); sawConfirm.push(req.headers['x-yc-code-confirm']); res.json({ status: 'success', stand_in: true }); };
  app2.post('/api/zz-nobody-listed-this/:id', jwtOrApiKey, quiet('unlisted'));
  app2.put('/workflows/:id', jwtOrApiKey, quiet('definition'));
  app2.patch('/api/contact-emails/:id', jwtOrApiKey, quiet('recipient'));
  app2.post('/api/appts/cancel', jwtOrApiKey, quiet('appointment'));
  app2.post('/api/court-review/approve', jwtOrApiKey, quiet('court'));
  app2.post('/api/esign/:id/remind', jwtOrApiKey, quiet('esign'));
  app2.post('/api/events', jwtOrApiKey, quiet('event'));
  app2.patch('/scheduled-jobs/:id/active', jwtOrApiKey, quiet('job'));
  app2.post('/api/documents/:id/share', jwtOrApiKey, quiet('link'));
  app2.post('/api/dropbox/delete', jwtOrApiKey, quiet('outside'));
  app2.put('/api/portal-access-admin/contacts/:id', jwtOrApiKey, quiet('portal'));
  app2.post('/api/pages', jwtOrApiKey, quiet('publish'));
  app2.post('/process-jobs', jwtOrApiKey, quiet('runner'));
  app2.post('/api/mail/attachments/notice', jwtOrApiKey, quiet('send'));
  app2.put('/api/app-settings/:key', jwtOrApiKey, quiet('settings'));
  app2.post('/workflows/:id/start', jwtOrApiKey, quiet('start'));
  app2.post('/api/followups/:id/task', jwtOrApiKey, quiet('task'));
  app2.post('/api/issue-reports', jwtOrApiKey, quiet('notify'));
  app2.post('/api/log', jwtOrApiKey, (req, res) => { acted.push(['log', req.body]); res.json({ status: 'success', stand_in: true }); });
  app2.post('/api/phone-lines/all/read', jwtOrApiKey, (req, res) => { acted.push(['read-all', req.body]); res.json({ status: 'success', stand_in: true }); });
  app2.post('/api/phone-lines/:id/read', jwtOrApiKey, (req, res) => { acted.push(['read-one', req.params.id]); res.json({ status: 'success', stand_in: true }); });
  server2 = await new Promise((r) => { const s = app2.listen(0, '127.0.0.1', () => r(s)); });
  base2 = 'http://127.0.0.1:' + server2.address().port;
}, 60000);
afterAll(async () => {
  if (server) await new Promise((r) => server.close(r));
  if (server2) await new Promise((r) => server2.close(r));
});
const acted = [];              // what the stand-in routes of the second app went on to do
const sawConfirm = [];         // the confirmation header each not-asked stand-in was handed
beforeEach(() => { db = makeDb(); db.runs.set(41, 2); leftOn.length = 0; acted.length = 0; sawConfirm.length = 0; });

// A confirm-class call of run 41 (user 2): an appointment cancelled, which can text or email the client. The real
// route answers this body with a 400 (it names no appointment): the tests read the gate, not the route's answer.
// (A follow-up task was the example until 2026-12-27; kind `task` is no longer asked about — the last block of this file.)
const TARGET = '/scheduled-jobs';
const BODY = { title: 'Call the client back', to: 3 };
const NEED = (label, code = 'code_run_confirm_required') => ({ status: 428, body: { error: rules.CONFIRM_NEEDED, code, label } });
const TARGET_LABEL = 'create or change a scheduled job, which can send to an address or number it names';
const mintBody = (over = {}) => ({ method: 'POST', path: TARGET, body_sha256: sha(JSON.stringify(BODY)), ...over });
const mint = (over, headers = bearer(), runId = 41) => call('POST', `/api/code-box/runs/${runId}/confirm`, headers, mintBody(over));
async function freshToken(over, headers, runId) {
  const r = await mint(over, headers, runId);
  expect(r.status).toBe(200);
  return r.body.token;
}
const reached = () => db.audit.filter((a) => a.auth_status === 'authorized' && a.route.split('?')[0] !== '/api/code-box/runs/41/confirm').length;
const NO_BODY = Symbol('no body');      // `body: undefined` would take the default
const send = (tok, { url = TARGET, method = 'POST', body = BODY, headers = {}, run = 41, who } = {}) =>
  call(method, url, { ...bearer(who), ...(run === null ? {} : tag(run)), ...(tok === undefined ? {} : { [CONFIRM]: tok }), ...headers }, body === NO_BODY ? undefined : body);

const JOB_LABEL = 'create or change a scheduled job, which can send to an address or number it names';
const CAMPAIGN_LABEL = 'start a bulk send, which can fetch an attachment from an address it names';
const BULK_LABEL = 'start or resume a bulk send';
const SQL_LABEL = 'run SQL in the database console';
const SENDER_LABEL = 'change where a stored login, mailbox or phone line points, which can send its password or its messages somewhere else';
const INVITE_LABEL = 'create or change a calendar event, which can invite the people it names';
describe('a tagged call to a route whose request names where it sends', () => {
  test('without a confirmation: 428 with the route\'s plain-words label; the route is not reached and nothing is written', async () => {
    const r = await send(undefined);
    await settle();
    expect(r).toEqual(NEED(TARGET_LABEL));
    expect(reached()).toBe(0);
    expect(db.writes).toEqual([]);
    expect(db.audit.map((a) => [a.auth_status, a.username, a.headers['x-yc-code-run']])).toEqual([['code_run_confirm', 'staff2', '41']]);
  });

  // One route of every group that is asked about: the request names where it sends (an address or a number in
  // its body, guests to invite, a job's own address or recipient).
  test.each([
    ['POST', '/api/mail/send', 'send an email'],
    ['POST', '/api/mail/send/schedule', 'send an email'],
    ['POST', '/api/phone-lines/3/sms', 'send a text message'],
    ['POST', '/internal/sms/send', 'send a text message'],
    ['POST', '/api/cta/9/send', 'send an action link by email or text'],
    ['POST', '/api/esign/send', 'send a document for signature, or message its signer'],
    ['POST', '/api/esign/send-from-template', 'send a document for signature, or message its signer'],
    ['POST', '/api/esign/9/resend', 'send a document for signature, or message its signer'],
    ['POST', '/api/gcal/events', INVITE_LABEL],
    ['PATCH', '/api/gcal/events/7', INVITE_LABEL],
    ['POST', '/scheduled-jobs', JOB_LABEL],
    ['PATCH', '/scheduled-jobs/7', JOB_LABEL],
    ['POST', '/api/campaigns', CAMPAIGN_LABEL],
    // asked by the owner's ruling, as stated exceptions: the request names no destination
    ['PATCH', '/api/campaigns/7', BULK_LABEL],
    ['POST', '/admin/db/query', SQL_LABEL],
    ['PUT', '/api/credentials/7', SENDER_LABEL],
    ['PATCH', '/api/mailboxes/7', SENDER_LABEL],
    ['PUT', '/api/phone-lines/admin/7', SENDER_LABEL],
  ])('%s %s asks for it, in these words: %s', async (m, url, label) => {
    expect(await call(m, url, { ...bearer(), ...tag(41) }, m === 'GET' ? undefined : {})).toEqual(NEED(label));
    expect(reached()).toBe(0);
  });

  test('untagged, the same request is not touched: no 428, and a confirmation header on it is not read', async () => {
    const tok = await freshToken();
    const r = await send(tok, { run: null });
    await settle();
    expect(r.status).not.toBe(428);
    expect(r.status).not.toBe(403);
    expect(reached()).toBe(1);
    expect(db.rows[0].used_at).toBeNull();          // the token was not spent by a request that named no run
    expect(carried(TARGET)).toEqual([tok]);         // and the request was not altered
  });

  test('a request refused before the run is judged (a bad sign-in) is logged without the confirmation it carried', async () => {
    const tok = await freshToken();
    const r = await call('POST', TARGET, { Authorization: 'Bearer not-a-session', ...tag(41), [CONFIRM]: tok }, BODY);
    await settle();
    expect(r.status).toBe(401);
    const row = db.audit.filter((a) => a.route === TARGET);
    expect(row).toHaveLength(1);
    expect(row[0].auth_status).not.toBe('authorized');
    expect(row[0].headers['x-yc-code-run']).toBe('41');             // the tag is kept, as for every call of a run
    expect('x-yc-code-confirm' in row[0].headers).toBe(false);
    expect(JSON.stringify(db.audit)).not.toContain(tok);
    expect(require('../lib/auth.jwtOrApiKey').CREDENTIAL_HEADER_RE.test(rules.CONFIRM_HEADER)).toBe(true);
    expect(rules.CONFIRM_HEADER).toBe(CONFIRM.toLowerCase());
  });

  test('an ordinary route of the run is not asked for one, and a confirmation header sent with it is taken off and spends nothing', async () => {
    const tok = await freshToken();
    const r = await call('GET', '/api/users/me', { ...bearer(), ...tag(41), [CONFIRM]: tok });
    await settle();
    expect(r.status).toBe(200);
    expect(db.rows[0].used_at).toBeNull();
    expect(carried('/api/users/me')).toEqual([undefined]);           // the handler was given a request without it
    expect(db.audit.filter((a) => a.route === '/api/users/me').map((a) => Object.keys(a.headers).includes('x-yc-code-confirm'))).toEqual([false]);
  });
});

describe('the token: minted for exactly one request, good once', () => {
  test('the right token lets that request on — once; the header never reaches the route or the log', async () => {
    const tok = await freshToken();
    expect(tok).toMatch(confirms.TOKEN_RE);
    expect(db.rows).toHaveLength(1);
    expect(db.rows[0]).toMatchObject({ run_id: 41, seq: 1, user_id: 2, method: 'POST', path: TARGET, label: TARGET_LABEL, used_at: null });
    expect(JSON.stringify(db.rows)).not.toContain(tok);              // a hash is kept, never the token
    expect(db.rows[0].token_sha256).toBe(sha(tok));

    const first = await send(tok);
    await settle();
    expect(first.status).not.toBe(428);
    expect(first.status).not.toBe(403);
    expect(reached()).toBe(1);
    expect(db.rows[0].used_at).toBe(db.now);
    expect(leftOn.filter((x) => x.url === TARGET).map((x) => [x.status === 428, x.confirm])).toEqual([[false, undefined]]);   // the handler was given a request without it
    expect(db.audit.some((a) => 'x-yc-code-confirm' in a.headers)).toBe(false);
    expect(JSON.stringify(db.audit)).not.toContain(tok);

    // REUSED
    expect(await send(tok)).toEqual(NEED(TARGET_LABEL, 'code_run_confirm_invalid'));
    await settle();
    expect(reached()).toBe(1);
    expect(carried(TARGET)).toEqual([undefined, undefined]);
  });

  const refused = async (tok, opts) => {
    const before = reached();
    expect(await send(tok, opts)).toEqual(NEED(expect.any(String), 'code_run_confirm_invalid'));
    await settle();
    expect(reached()).toBe(before);
    expect(db.rows.every((r) => r.used_at === null)).toBe(true);     // a refused use spends nothing
  };

  test('a body changed between the confirmation and the sending is refused (what was shown is what may be sent)', async () => {
    const tok = await freshToken();
    await refused(tok, { body: { ...BODY, to: 4 } });
    await refused(tok, { body: { ...BODY, extra: 1 } });
    await refused(tok, { body: { to: 3, title: 'Call the client back' } });   // the same keys in another order is another text
    await refused(tok, { body: NO_BODY });
    // and the confirmed text still goes
    expect((await send(tok)).status).not.toBe(428);
  });
  test('wrong method, wrong record', async () => {
    // No address has two asked-about methods today, so the method differs together with the address here; the
    // method's own binding is the statement's (the three statements, below, and the twin).
    const patch = await freshToken({ method: 'PATCH', path: '/api/gcal/events/7' });
    await refused(patch, { url: '/api/gcal/events', method: 'POST' });
    const tok = await freshToken({ method: 'PATCH', path: '/scheduled-jobs/8' });
    await refused(tok, { url: '/scheduled-jobs/9', method: 'PATCH' });
    const post = await freshToken({ method: 'POST', path: '/scheduled-jobs' });
    await refused(post, { url: '/scheduled-jobs/7', method: 'PATCH' });
  });
  test('wrong path, and a query string that differs', async () => {
    const tok = await freshToken();
    await refused(tok, { url: '/api/mail/send' });
    await refused(tok, { url: TARGET + '?x=1' });
    await refused(tok, { url: TARGET + '/' });                       // the same route in another spelling is another address
    const q = await freshToken({ path: TARGET + '?to=3' });
    await refused(q, { url: TARGET + '?to=4' });
    await refused(q, { url: TARGET });
    expect((await send(q, { url: TARGET + '?to=3' })).status).not.toBe(428);
  });
  test('wrong run: a token of the same user\'s other live run', async () => {
    db.runs.set(42, 2);
    const tok = await freshToken({}, bearer(), 42);
    await refused(tok, { run: 41 });
    expect((await send(tok, { run: 42 })).status).not.toBe(428);
  });
  test('another user\'s run: their token is no good to me, and mine is none to them', async () => {
    db.runs.set(50, 3);
    const theirs = await freshToken({}, bearer({ sub: 3, username: 'staff3' }), 50);
    await refused(theirs, { run: 41 });
    // user 2 naming user 3's run is not a live run of theirs at all
    expect((await send(theirs, { run: 50 })).body).toMatchObject({ code: 'code_run_refused', rule: 'run' });
    expect((await send(theirs, { run: 50, who: { sub: 3, username: 'staff3' } })).status).not.toBe(428);
  });
  test('expired: two minutes by the database clock', async () => {
    const tok = await freshToken();
    db.now += confirms.TTL_S;
    await refused(tok);
    db.now -= 1;
    expect((await send(tok)).status).not.toBe(428);
  });
  test.each([
    ['empty', ''], ['a word', 'yes'], ['too short', 'A'.repeat(42)], ['too long', 'A'.repeat(44)], ['another alphabet', '!'.repeat(43)],
    ['a list', ['a'.repeat(43), 'b'.repeat(43)]],
  ])('a header that is not a token (%s) is refused before the store is asked', async (_n, value) => {
    await freshToken();
    const before = db.rows.map((r) => r.used_at);
    expect(await send(value)).toEqual(NEED(TARGET_LABEL, 'code_run_confirm_invalid'));
    expect(db.rows.map((r) => r.used_at)).toEqual(before);
  });
  test('a body no parser read (not JSON) cannot be vouched for: refused, even with a token minted for the hash of nothing', async () => {
    const tok = await freshToken({ body_sha256: confirms.EMPTY_SHA });
    const r = await call('POST', TARGET, { ...bearer(), ...tag(41), [CONFIRM]: tok }, undefined, { type: 'text/plain', bytes: 'title=x' });
    expect(r).toEqual(NEED(TARGET_LABEL, 'code_run_confirm_invalid'));
    expect(db.rows[0].used_at).toBeNull();
    // with no body at all, the hash of nothing is the right one
    expect((await send(tok, { body: NO_BODY })).status).not.toBe(428);
  });
  test('a form body is bound as the server read it', async () => {
    const tok = await freshToken({ body_sha256: sha(JSON.stringify({ title: 'x' })) });
    const other = await call('POST', TARGET, { ...bearer(), ...tag(41), [CONFIRM]: tok }, undefined, { type: 'application/x-www-form-urlencoded', bytes: 'title=y' });
    expect(other.body.code).toBe('code_run_confirm_invalid');
    const same = await call('POST', TARGET, { ...bearer(), ...tag(41), [CONFIRM]: tok }, undefined, { type: 'application/x-www-form-urlencoded', bytes: 'title=x' });
    expect(same.status).not.toBe(428);
  });
  test('no table yet (the migration has not run): no confirmation is good, none can be minted, nothing passes', async () => {
    const tok = await freshToken();
    db.noTable = true;
    expect(await send(tok)).toEqual(NEED(TARGET_LABEL, 'code_run_confirm_invalid'));
    expect(await mint()).toEqual(expect.objectContaining({ status: 503, body: { status: 'error', code: 'code_run_confirm_not_set_up', message: 'Confirmations are not set up on this server' } }));
    expect(reached()).toBe(0);
  });
  test('a database fault while the token is checked is a 500: the call does not go on', async () => {
    const tok = await freshToken();
    db.failConfirm = true;
    const err = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await send(tok)).toEqual({ status: 500, body: { error: 'The code run could not be checked.' }, cache: undefined });
      expect((await mint()).status).toBe(500);
    } finally { err.mockRestore(); }
    expect(reached()).toBe(0);
  });
});

describe('POST /api/code-box/runs/:id/confirm — who may mint, and for what', () => {
  const NOT_FOUND = { status: 404, body: { status: 'error', message: 'Live sealed run not found' } };
  const strip = (r) => ({ status: r.status, body: r.body });

  test('the answer is never stored by a cache', async () => {
    expect((await mint()).cache).toBe('no-store');
  });
  test('a TAGGED request cannot reach it: the box cannot confirm its own call', async () => {
    const r = await mint({}, { ...bearer(), ...tag(41) });
    expect(strip(r)).toEqual({ status: 403, body: { error: rules.FIXED, code: 'code_run_refused', rule: 'code-runs' } });
    expect(db.rows).toEqual([]);
  });
  test('only the run\'s owner, and only while the run is live', async () => {
    expect(strip(await mint({}, bearer({ sub: 3, username: 'staff3' })))).toEqual(NOT_FOUND);
    expect(strip(await mint({}, bearer(), 99))).toEqual(NOT_FOUND);
    db.runs.delete(41);                                              // finished, or older than its lifetime
    expect(strip(await mint())).toEqual(NOT_FOUND);
    expect(db.rows).toEqual([]);
  });
  test('never under View-as, never for a connected AI app\'s token, never without a sign-in or with a key', async () => {
    const viewAs = bearer({ extra: { view_as: true, view_as_mode: 'full', act: { sub: '6', username: 'su6' } } });
    expect((await mint({}, viewAs)).status).toBeGreaterThanOrEqual(400);
    expect((await mint({}, {})).status).toBe(401);
    expect((await mint({}, { 'x-api-key': 'not-a-key' })).status).toBe(401);
    expect(db.rows).toEqual([]);
  });
  // The staff gate lets few such identities reach a POST at all, so the handler's own clause is asked directly, with
  // an identity the gate would have built and a run that IS live: only the clause under test can refuse.
  describe('the handler\'s own refusal of a borrowed identity', () => {
    const layer = require('../routes/api.codeBox').stack.find((l) => l.route && l.route.path === '/api/code-box/runs/:id/confirm' && l.route.methods.post);
    const handler = layer.route.stack[layer.route.stack.length - 1].handle;
    const askAs = async (auth) => {
      const out = { status: 200, body: null };
      const res = { status(c) { out.status = c; return this; }, json(x) { out.body = x; return this; }, set() { return this; } };
      await handler({ params: { id: '41' }, body: mintBody(), auth: { userId: 2, username: 'staff2', ...auth }, db, headers: {} }, res);
      return out;
    };
    test('the plain identity is given a token by this handler', async () => {
      expect(await askAs({})).toEqual({ status: 200, body: { status: 'success', token: expect.stringMatching(confirms.TOKEN_RE), expires_in_s: 120 } });
      expect(db.rows).toHaveLength(1);
    });
    test.each([
      ['a View-as session', { viewAs: true }],
      ['a View-as session, by its actor', { impersonator: { userId: 6, username: 'su6' } }],
      ['a connected AI app\'s token', { mcpGrant: { id: 3 } }],
      ['a user id that is not a number', { userId: [2] }],
      ['a user id of nothing', { userId: null }],
    ])('%s: the one 404, nothing minted', async (_n, auth) => {
      expect(await askAs(auth)).toEqual(NOT_FOUND);
      expect(db.rows).toEqual([]);
    });
  });
  test.each(['0', '-1', '1.5', 'abc', '41x', '9'.repeat(17)])('a run id that is not a whole number above zero (%s)', async (id) => {
    expect(strip(await mint({}, bearer(), id))).toEqual(NOT_FOUND);
  });
  test.each([
    ['a method outside the five', { method: 'OPTIONS' }], ['a lower-case method', { method: 'post' }], ['a method list', { method: ['POST'] }],
    ['no path', { path: undefined }], ['a path list', { path: [TARGET] }], ['an absolute address', { path: 'https://app.example.test' + TARGET }],
    ['a fragment', { path: TARGET + '#x' }], ['a path too long', { path: TARGET + '?' + 'a'.repeat(2048) }],
    ['a hash that is not one', { body_sha256: 'x'.repeat(64) }], ['an upper-case hash', { body_sha256: 'A'.repeat(64) }], ['a hash list', { body_sha256: ['a'.repeat(64)] }],
    ['a hash object', { body_sha256: { $ne: 1 } }],
  ])('a field that is not what it must be (%s): 400, nothing minted', async (_n, over) => {
    const r = await mint(over);
    expect(r.status).toBe(400);
    expect(db.rows).toEqual([]);
  });
  test.each([
    ['an ordinary route', { method: 'GET', path: '/api/users/me' }],
    ['a never-allowed route', { path: '/api/cta' }],
    ['a path with two readings', { path: '/api/tasks/%2e%2e/mail/send' }],
    // classified, and not asked about (no `ask` on its rule in lib/codeRunRules.js): no question, so no token either
    ['a client\'s appointment cancelled', { path: '/api/appts/cancel' }],
    ['an appointment booked', { path: '/api/appts' }],
    ['an automation started', { path: '/workflows/7/start' }],
    ['a signature reminder to the stored signer', { path: '/api/esign/7/remind' }],
    ['a public link', { path: '/api/documents/7/share' }],
    ['a public page', { path: '/api/pages' }],
    ['portal access', { method: 'PUT', path: '/api/portal-access-admin/contacts/7' }],
    ['a file deleted at Dropbox', { path: '/api/dropbox/delete' }],
    ['a contact written to Google', { path: '/api/gcontacts/push/7' }],
    ['a firm setting', { method: 'PUT', path: '/api/app-settings/firm_timezone' }],
    ['the closed days', { method: 'PUT', path: '/api/closed-days' }],
    ['the queue run now', { path: '/process-jobs' }],
    ['a court notice applied', { path: '/api/court-review/approve' }],
    ['a scheduled job switched on', { method: 'PATCH', path: '/scheduled-jobs/7/active' }],
    ['a calendar event deleted', { method: 'DELETE', path: '/api/gcal/events/7' }],
    ['a firm calendar event', { path: '/api/events' }],
    ['the attachments notice to the stored reviewer', { path: '/api/mail/attachments/notice' }],
    ['the intake that opens a case', { path: '/api/intake/case' }],
    ['a write route on no list', { path: '/api/zz-nobody-listed-this/7' }],
    ['a route of the ordinary list', { path: '/api/log' }],
    ['a staff task', { path: '/api/tasks' }],
    ['a saved definition', { method: 'PUT', path: '/workflows/7' }],
    ['a published workflow', { path: '/workflows/7/publish' }],
    ['a contact\'s address', { method: 'PATCH', path: '/api/contact-emails/7' }],
    ['a contact', { method: 'PATCH', path: '/api/contacts/7' }],
    ['a follow-up task', { path: '/api/followups/7/task' }],
    ['the follow-up report', { path: '/api/followups/report' }],
    ['a notice to IT', { path: '/api/issue-reports' }],
    ['an intake that opens no case', { path: '/api/intake/contact' }],
    ['a not-asked route with a query string', { path: '/api/followups/7/task?x=1' }],
    ['a not-asked route, one letter escaped', { path: '/api/followups/7/t%61sk' }],
  ])('only a request of the confirm class gets one (%s)', async (_n, over) => {
    const r = await mint(over);
    expect(strip(r)).toEqual({ status: 400, body: { status: 'error', code: 'not_confirm_class', message: 'This request is not one a sealed run needs a confirmation for' } });
    expect(db.rows).toEqual([]);
  });
  test.each([
    ['POST', '/api/mail/send', 'send an email'], ['POST', '/api/email-credentials/7/test', 'send an email'],
    ['POST', '/api/phone-lines/3/sms', 'send a text message'], ['POST', '/api/phone-lines/admin/3/test-sms', 'send a text message'],
    ['POST', '/api/cta/9/send', 'send an action link by email or text'],
    ['POST', '/api/esign/9/resend', 'send a document for signature, or message its signer'],
    ['POST', '/api/gcal/events', INVITE_LABEL], ['PATCH', '/api/gcal/events/7', INVITE_LABEL],
    ['POST', '/scheduled-jobs', JOB_LABEL], ['PATCH', '/scheduled-jobs/7', JOB_LABEL], ['POST', '/api/campaigns', CAMPAIGN_LABEL],
    // the three kinds asked by the owner's ruling, although the request names no destination
    ['PATCH', '/api/campaigns/7', BULK_LABEL], ['POST', '/api/campaigns/transports/7/release', BULK_LABEL],
    ['POST', '/admin/db/query', SQL_LABEL], ['POST', '/admin/db/batch', SQL_LABEL],
    ['POST', '/api/credentials', SENDER_LABEL], ['PUT', '/api/credentials/7', SENDER_LABEL], ['POST', '/api/credentials/7/revoke', SENDER_LABEL],
    ['PUT', '/api/email-credentials/7', SENDER_LABEL], ['PATCH', '/api/mailboxes/7', SENDER_LABEL], ['PUT', '/api/phone-lines/admin/7', SENDER_LABEL],
  ])('a route whose request names where it sends gets one under its own words (%s %s)', async (method, path, label) => {
    const r = await mint({ method, path });
    expect(r.status).toBe(200);
    expect(typeof r.body.token).toBe('string');
    expect(db.rows.map((x) => [x.method, x.path, x.label, x.used_at])).toEqual([[method, path, label, null]]);
  });
  test.each([
    ['/api/dropbox/list'], ['/api/dropbox/download'], ['/api/gcontacts/import-links'], ['/api/mail/attachments/folders'],
  ])('its reading neighbour is not asked about, so gets none (%s)', async (path) => {
    const r = await mint({ path });
    expect(strip(r)).toEqual({ status: 400, body: { status: 'error', code: 'not_confirm_class', message: 'This request is not one a sealed run needs a confirmation for' } });
    expect(db.rows).toEqual([]);
  });
  test('the cap is per run: MAX_PER_RUN tokens, then 429; another run of the same user is not affected', async () => {
    expect(confirms.MAX_PER_RUN).toBe(40);
    for (let i = 0; i < confirms.MAX_PER_RUN; i++) expect((await mint()).status).toBe(200);
    expect(strip(await mint())).toEqual({ status: 429, body: { status: 'error', code: 'code_run_confirm_cap', message: 'This run has used its 40 confirmations' } });
    expect(db.rows.map((r) => r.seq)).toEqual(Array.from({ length: 40 }, (_, i) => i + 1));
    db.runs.set(42, 2);
    expect((await mint({}, bearer(), 42)).status).toBe(200);
  });
});

describe('lib/codeRunConfirm.js on its own', () => {
  test('consume answers false, without asking the database, for anything that is not text or a whole number', async () => {
    const asked = [];
    const d = { query: async (...a) => { asked.push(a); return [{ affectedRows: 1 }]; } };
    const good = { token: 'A'.repeat(43), runId: 1, userId: 2, method: 'POST', path: '/x', bodySha256: 'a'.repeat(64) };
    expect(await confirms.consume(d, good)).toBe(true);
    expect(asked).toHaveLength(1);
    for (const over of [{ token: ['A'.repeat(43)] }, { token: 0 }, { token: null }, { runId: '1' }, { runId: 0 }, { userId: [2] }, { userId: 1.5 }, { method: ['POST'] },
      { path: '' }, { path: ['/x'] }, { path: '/' + 'a'.repeat(2048) }, { bodySha256: 'A'.repeat(64) }, { bodySha256: [] }]) {
      expect([over, await confirms.consume(d, { ...good, ...over })]).toEqual([over, false]);
    }
    expect(asked).toHaveLength(1);
  });
  test('the parameters are the hashes, never the token or a raw comparison of the path', async () => {
    let seen;
    const d = { query: async (sql, params) => { seen = params; return [{ affectedRows: 1 }]; } };
    const tok = 'B'.repeat(43);
    await confirms.consume(d, { token: tok, runId: 7, userId: 2, method: 'POST', path: '/x?a=1', bodySha256: 'c'.repeat(64) });
    expect(seen).toEqual([sha(tok), 7, 2, 'POST', sha('/x?a=1'), 'c'.repeat(64)]);
  });
  test('two mints racing for one number: the loser counts again; a full run answers cap; the table missing is recognised', async () => {
    let n = 0;
    const dup = { query: async () => { if (n++ === 0) throw Object.assign(new Error('dup'), { code: 'ER_DUP_ENTRY', errno: 1062 }); return [{ affectedRows: 1 }]; } };
    const args = { runId: 1, userId: 2, method: 'POST', path: '/x', bodySha256: 'a'.repeat(64), label: 'l' };
    expect(await confirms.mint(dup, args)).toMatchObject({ ok: true, expiresInS: 120 });
    expect(n).toBe(2);
    let m = 0;
    const dead = { query: async () => { if (m++ < 2) throw Object.assign(new Error('deadlock'), { code: 'ER_LOCK_DEADLOCK', errno: 1213 }); return [{ affectedRows: 1 }]; } };
    expect(await confirms.mint(dead, args)).toMatchObject({ ok: true });
    expect(m).toBe(3);
    expect(await confirms.mint({ query: async () => [{ affectedRows: 0 }] }, args)).toEqual({ ok: false, why: 'cap' });
    expect(await confirms.mint({ query: async () => { throw Object.assign(new Error('dup'), { errno: 1062 }); } }, args)).toEqual({ ok: false, why: 'busy' });
    expect(confirms.tableMissing(Object.assign(new Error('x'), { errno: 1146 }))).toBe(true);
    expect(confirms.tableMissing(new Error('x'))).toBe(false);
    await expect(confirms.mint({ query: async () => [{ affectedRows: 1 }] }, { ...args, bodySha256: 'nope' })).rejects.toThrow('bad arguments');
  });
  test('every token is new, and 256 bits of it', async () => {
    const d = { query: async () => [{ affectedRows: 1 }] };
    const args = { runId: 1, userId: 2, method: 'POST', path: '/x', bodySha256: 'a'.repeat(64), label: 'l' };
    const seen = new Set();
    for (let i = 0; i < 50; i++) seen.add((await confirms.mint(d, args)).token);
    expect(seen.size).toBe(50);
    for (const t of seen) expect(Buffer.from(t, 'base64url')).toHaveLength(32);
  });
});

describe('lib/codeRunGate.js bodyShaOf', () => {
  const req = (over) => ({ headers: {}, ...over });
  test('a parsed body: the hash of its JSON text; none announced: the hash of nothing; announced and unread: null', () => {
    expect(gate.bodyShaOf(req({ _body: true, body: { a: 1 } }))).toBe(sha('{"a":1}'));
    expect(gate.bodyShaOf(req({ _body: true, body: [1, 2] }))).toBe(sha('[1,2]'));
    expect(gate.bodyShaOf(req({ body: {} }))).toBe(confirms.EMPTY_SHA);
    // what the JSON parser makes of `Content-Type: application/json` with a length of 0, and of a body of `{}`
    expect(gate.bodyShaOf(req({ _body: true, body: {}, headers: { 'content-length': '0' } }))).toBe(confirms.EMPTY_SHA);
    expect(gate.bodyShaOf(req({ _body: true, body: {}, headers: { 'content-length': '2' } }))).toBe(confirms.EMPTY_SHA);
    expect(gate.bodyShaOf(req({ _body: true, body: [] }))).toBe(sha('[]'));
    expect(gate.bodyShaOf(req({ _body: true, body: { a: {} } }))).toBe(sha('{"a":{}}'));
    expect(gate.bodyShaOf(req({ body: {}, headers: { 'content-length': '0' } }))).toBe(confirms.EMPTY_SHA);
    expect(gate.bodyShaOf(req({ body: {}, headers: { 'content-length': '12' } }))).toBeNull();
    expect(gate.bodyShaOf(req({ body: {}, headers: { 'transfer-encoding': 'chunked' } }))).toBeNull();
    const loop = {}; loop.self = loop;
    expect(gate.bodyShaOf(req({ _body: true, body: loop }))).toBeNull();
  });
});

// ── B1: a request with no content ────────────────────────────────────────────
describe('a confirmed request with no content', () => {
  // Exactly what the shell's apiSend puts on the wire for `apiSend(path, 'POST', null, headers)`: the JSON content
  // type, and a length of 0 (the browser's own). The JSON parser hands the route `{}` for it.
  const asTheShellSendsNothing = { type: 'application/json', bytes: '' };
  const URL_ = '/internal/sms/send';
  const sendEmpty = (tok) => call('POST', URL_, { ...bearer(), ...tag(41), ...(tok ? { [CONFIRM]: tok } : {}) }, undefined, asTheShellSendsNothing);

  test('the shell\'s empty POST goes through: asked, minted for the hash of nothing, sent, the route reached — once', async () => {
    expect(await sendEmpty()).toEqual(NEED('send a text message'));
    const tok = await freshToken({ method: 'POST', path: URL_, body_sha256: sha('') });
    const r = await sendEmpty(tok);
    await settle();
    expect(r.status).not.toBe(428);
    expect(r.status).not.toBe(403);
    expect(reached()).toBe(1);
    expect(db.rows[0].used_at).toBe(db.now);
    expect(await sendEmpty(tok)).toEqual(NEED('send a text message', 'code_run_confirm_invalid'));
  });

  test('no body, a zero-length JSON body and `{}` are one bound value — and no other body is', async () => {
    const ways = {
      'no body at all': (tok) => call('POST', URL_, { ...bearer(), ...tag(41), [CONFIRM]: tok }),
      'JSON type, length 0': (tok) => sendEmpty(tok),
      'the text {}': (tok) => call('POST', URL_, { ...bearer(), ...tag(41), [CONFIRM]: tok }, {}),
    };
    for (const [name, go] of Object.entries(ways)) {
      const tok = await freshToken({ method: 'POST', path: URL_, body_sha256: confirms.EMPTY_SHA });
      expect([name, (await go(tok)).status === 428]).toEqual([name, false]);
    }
    // a token for "nothing" is not a token for something, and the other way round
    const none = await freshToken({ method: 'POST', path: URL_, body_sha256: confirms.EMPTY_SHA });
    expect((await call('POST', URL_, { ...bearer(), ...tag(41), [CONFIRM]: none }, { a: 1 })).body.code).toBe('code_run_confirm_invalid');
    expect((await call('POST', URL_, { ...bearer(), ...tag(41), [CONFIRM]: none }, [])).body.code).toBe('code_run_confirm_invalid');
    const braces = await freshToken({ method: 'POST', path: URL_, body_sha256: sha('{}') });   // the old, wrong value for an empty object
    expect((await call('POST', URL_, { ...bearer(), ...tag(41), [CONFIRM]: braces }, {})).body.code).toBe('code_run_confirm_invalid');
  });

  // ONE table for both sides: what the server binds for a parsed body, and what the shell hashes for the text it sends.
  const BOUND = [
    [null, ''], [{}, ''], [{ a: 1 }, '{"a":1}'], [[], '[]'], [[{}], '[{}]'], [{ a: {} }, '{"a":{}}'], [{ '': null }, '{"":null}'],
    [{ title: 'Call the client back', to: 3 }, '{"title":"Call the client back","to":3}'], [{ a: 'é ‮' }, '{"a":"é ‮"}'],
  ];
  test('lib boundBodyText and the shell\'s boundText agree on every row of one table', () => {
    const w = {};
    require('vm').runInNewContext(fs.readFileSync(path.join(ROOT, 'public', 'js', 'ycSealedBox.js'), 'utf8'), { window: w, document: {}, URL, setTimeout, clearTimeout, Promise });
    expect(typeof w.ycSealedBox._boundText).toBe('function');
    for (const [body, text] of BOUND) {
      expect([body, confirms.boundBodyText(body)]).toEqual([body, text]);
      // the shell: `json` is null for no body, else JSON.stringify of its own copy (confirmThenSend)
      expect([body, w.ycSealedBox._boundText(body === null ? null : JSON.stringify(body))]).toEqual([body, text]);
      // and the gate, for what the parser would hand it
      expect([body, gate.bodyShaOf({ headers: {}, _body: true, body: body === null ? {} : body })]).toEqual([body, sha(text)]);
    }
    expect(confirms.boundBodyText(undefined)).toBe('');
    const loop = {}; loop.self = loop;
    expect(confirms.boundBodyText(loop)).toBeNull();
    expect(confirms.boundBodyText(() => 1)).toBeNull();
  });
});

// ── B2: the two questions ────────────────────────────────────────────────────
describe('a confirmed request the route answers with a question for the person', () => {
  const at2 = (method, url, headers, body) => callAt(base2, method, url, { ...bearer(), ...headers }, body);
  const mint2 = async (p, body, method = 'POST') => {
    const r = await at2('POST', '/api/code-box/runs/41/confirm', {}, { method, path: p, body_sha256: sha(confirms.boundBodyText(body)) });
    expect(r.status).toBe(200);
    return r.body.token;
  };
  const MAIL = { mailbox_id: 1, to: ['someone@example.test'], subject: 'Hello', body: 'Made up.', send_at: '2031-01-04T15:00:00Z' };
  const SCHED = '/api/mail/send/schedule';
  const go = (url, tok, body, extra = {}, run = 41) => at2('POST', url, { ...tag(run), ...(tok ? { [CONFIRM]: tok } : {}), ...extra }, body);
  const used = () => db.rows.map((r) => r.used_at !== null);

  test('scheduled while closed, as a superuser: 428, one confirmation, the password, the closed-office question, then the route — reached once, with one token', async () => {
    expect((await go(SCHED, null, MAIL)).body).toMatchObject({ code: 'code_run_confirm_required', label: 'send an email' });
    const tok = await mint2(SCHED, MAIL);

    // 1st sending: the route asks for the password. Nothing was done; the token is unused again.
    expect(await go(SCHED, tok, MAIL)).toMatchObject({ status: 401, body: { code: 'elevation_required' } });
    expect([acted, used(), db.unspends]).toEqual([[], [false], [true]]);

    // 2nd sending (apiSend, after the password): the same request, the same token. The route asks about the closed office.
    expect(await go(SCHED, tok, MAIL, { 'X-Test-Stepped-Up': '1' })).toMatchObject({ status: 409, body: { code: 'FIRM_CLOSED', scheduled: true } });
    expect([acted, used(), db.unspends]).toEqual([[], [false], [true, true]]);

    // 3rd sending (apiSend, after "schedule anyway"): the same request, the same token, apiSend's own header.
    expect(await go(SCHED, tok, MAIL, { 'X-Test-Stepped-Up': '1', 'X-Send-While-Closed': 'scheduled' })).toEqual(expect.objectContaining({ status: 200, body: { status: 'success', stand_in: true } }));
    expect([acted, used()]).toEqual([[['schedule', MAIL]], [true]]);

    // and that was the one sending the yes was good for
    expect((await go(SCHED, tok, MAIL, { 'X-Test-Stepped-Up': '1', 'X-Send-While-Closed': 'scheduled' })).body.code).toBe('code_run_confirm_invalid');
    expect(acted).toHaveLength(1);
    expect(db.rows).toHaveLength(1);                  // one confirmation was minted for the whole of it
  });

  test('"the office is closed — send anyway?" in front of a send: asked, given back, sent once', async () => {
    const SMS = { to: '5550100', message: 'Made up.' };
    const tok = await mint2('/api/phone-lines/3/sms', SMS);
    expect(await go('/api/phone-lines/3/sms', tok, SMS)).toMatchObject({ status: 409, body: { code: 'FIRM_CLOSED' } });
    expect([acted, used()]).toEqual([[], [false]]);
    expect((await go('/api/phone-lines/3/sms', tok, SMS, { 'X-Send-While-Closed': '1' })).status).toBe(200);
    expect([acted, used()]).toEqual([[['sms', SMS]], [true]]);
  });

  test('a token given back is good for nothing but the identical request', async () => {
    const tok = await mint2(SCHED, MAIL);
    expect((await go(SCHED, tok, MAIL)).status).toBe(401);
    expect(used()).toEqual([false]);
    const no = async (r) => { expect((await r).body).toMatchObject({ code: 'code_run_confirm_invalid' }); expect([acted, used()]).toEqual([[], [false]]); };
    await no(go(SCHED, tok, { ...MAIL, to: ['other@example.test'] }, { 'X-Test-Stepped-Up': '1', 'X-Send-While-Closed': 'scheduled' }));
    await no(go(SCHED + '?x=1', tok, MAIL, { 'X-Test-Stepped-Up': '1', 'X-Send-While-Closed': 'scheduled' }));
    await no(go('/api/phone-lines/3/sms', tok, MAIL, { 'X-Send-While-Closed': '1' }));
    db.runs.set(42, 2);
    await no(go(SCHED, tok, MAIL, { 'X-Test-Stepped-Up': '1', 'X-Send-While-Closed': 'scheduled' }, 42));
    db.runs.set(50, 3);
    expect((await callAt(base2, 'POST', SCHED, { ...bearer({ sub: 3, username: 'staff3' }), ...tag(50), [CONFIRM]: tok, 'X-Test-Stepped-Up': '1', 'X-Send-While-Closed': 'scheduled' }, MAIL)).body.code).toBe('code_run_confirm_invalid');
    expect(acted).toEqual([]);
    // the identical request still goes, once
    expect((await go(SCHED, tok, MAIL, { 'X-Test-Stepped-Up': '1', 'X-Send-While-Closed': 'scheduled' })).status).toBe(200);
    expect(acted).toHaveLength(1);
  });

  test('the two-minute life is not renewed by a give-back: asked again after it, the token is over', async () => {
    const tok = await mint2(SCHED, MAIL);
    db.now += confirms.TTL_S - 1;
    expect((await go(SCHED, tok, MAIL)).status).toBe(401);
    expect(used()).toEqual([false]);
    db.now += 1;                                       // the person stood at the password prompt past the token's life
    expect((await go(SCHED, tok, MAIL, { 'X-Test-Stepped-Up': '1' })).body.code).toBe('code_run_confirm_invalid');
    expect(acted).toEqual([]);
  });

  test.each(['opted_out', 'closed-200', 'closed-500', 'elevation-403', 'plain-401', 'not-json'])('no other answer gives a token back (%s): the route ran, the token stays spent', async (answer) => {
    const body = { title: 'x', to: 3, answer };
    const tok = await mint2(TARGET, body);
    await go(TARGET, tok, body);
    expect(acted).toEqual([['job', body]]);
    expect([used(), db.unspends]).toEqual([[true], []]);
    expect((await go(TARGET, tok, body)).body.code).toBe('code_run_confirm_invalid');
    expect(acted).toHaveLength(1);
  });

  test('isQuestion: exactly 401 elevation_required and 409 FIRM_CLOSED', () => {
    expect(gate.isQuestion(401, { code: 'elevation_required' })).toBe(true);
    expect(gate.isQuestion(409, { code: 'FIRM_CLOSED', scheduled: true })).toBe(true);
    for (const [st, b] of [[409, { code: 'elevation_required' }], [401, { code: 'FIRM_CLOSED' }], [200, { code: 'FIRM_CLOSED' }], [401, {}], [401, null], [401, 'elevation_required'],
      [409, { code: ['FIRM_CLOSED'] }], [409, { code: 'firm_closed' }], [428, { code: 'code_run_confirm_invalid' }], [409, { code: 'opted_out' }]]) {
      expect([st, b, gate.isQuestion(st, b)]).toEqual([st, b, false]);
    }
  });

  test('a store fault while giving back is not the request\'s fault: the question is still answered, and the token stays spent', async () => {
    const tok = await mint2(SCHED, MAIL);
    db.failUnspend = true;
    const err = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await go(SCHED, tok, MAIL)).toMatchObject({ status: 401, body: { code: 'elevation_required' } });
    } finally { err.mockRestore(); }
    expect(used()).toEqual([true]);
  });

  test('the answer leaves only AFTER the give-back: with a slow store the question is not answered until the token is unused again', async () => {
    const tok = await mint2(SCHED, MAIL);
    let open;
    db.holdUnspend = new Promise((r) => { open = r; });
    let answered = null;
    const pending = go(SCHED, tok, MAIL).then((r) => { answered = r; return r; });
    for (let i = 0; i < 200 && db.unspendAsked === 0; i++) await new Promise((r) => setTimeout(r, 10));
    expect(db.unspendAsked).toBe(1);                     // the give-back has reached the store, and is held there
    await new Promise((r) => setTimeout(r, 150));
    expect(answered).toBeNull();                         // the 401 has not left: a second sending now would find the token spent
    expect(used()).toEqual([true]);
    open();
    expect(await pending).toMatchObject({ status: 401, body: { code: 'elevation_required' } });
    expect([used(), db.unspends]).toEqual([[false], [true]]);
    // so the second sending, which the shell makes only after it has the answer, passes with the same token
    expect((await go(SCHED, tok, MAIL, { 'X-Test-Stepped-Up': '1', 'X-Send-While-Closed': 'scheduled' })).status).toBe(200);
    expect(acted).toHaveLength(1);
  });

  test('a request that needed no confirmation is given nothing back, and an untagged one is not touched', async () => {
    expect((await at2('POST', SCHED, {}, MAIL)).status).toBe(401);          // no run: the route's own answer, no store call
    expect(db.unspends).toEqual([]);
  });

  // WHO CAN ANSWER WITH A QUESTION. The give-back is sound only while every site that answers one of the two does
  // so BEFORE it sends or writes anything. Each site below was read for exactly that (2026-12-27).
  // WHAT THIS TEST CHECKS, and no more: per file, the number of code lines that spell either code as a string, and
  // the number of times each of the three helpers is named. A new mention anywhere in routes/, lib/ or services/
  // — a new file, or one more call in a listed file — fails until its number here is changed by someone who read it.
  // WHAT IT CANNOT SEE: an answer whose status or code is computed (`res.status(x).json(y)`), a helper under another
  // name, and a line that kept its count but moved below a write. Those are for the reader of a change to catch.
  test('every mention of elevation_required, FIRM_CLOSED and the three helpers that answer them is counted, per file, as it was when each site was read', () => {
    const SITES = {
      'lib/auth.superuser.js': 1,                 // makeElevationCheck: a middleware in front of every superuser tool's handler
      'lib/codeRunGate.js': 1,                    // isQuestion: one line that reads the two, and answers neither
      'routes/api.mail.js': 2,                    // send and scheduled send: first thing in the handler, before validation and dispatch
      'routes/api.appSettings.js': 1,             // requireSuSelf (a superuser-only setting): a sealed run is refused before it, and it answers before any statement on app_settings
      'routes/api.codeBox.js': 1,                 // the list of named people (PUT snippet-openers): never-allowed to a sealed run, and answered before the list is written
      'routes/api.mailboxes.js': 1,               // rejectNoElevation: called before a route's first write (four callers, and api.mailProvider's one)
      'routes/api.mcpOauthConnections.js': 1,     // never-allowed to a sealed run
      'routes/api.mcpOauthConsent.js': 1,         // never-allowed to a sealed run
      'routes/api.phoneComms.js': 1,              // rejectNoElevation: before the opt-out gate, the limiter and the send
      'services/sendGate.js': 1,                  // closedRefusal: the body of the 409; its two callers are below
    };
    // How many times each file NAMES a helper that answers one of the two (its definition, an import and a
    // middleware mount count too). A second call added to a listed file changes its number and fails here, as a
    // new file does: read the new site, see that nothing is sent or written before it answers, then change the number.
    const CALLERS = {
      'closedRefusal(': { 'routes/api.mail.js': 1, 'services/sendGate.js': 2 },                  // the schedule handler's own ask; the definition and confirmClosed's call
      'confirmClosed': {                                                                          // a middleware in front of the handler, in every file
        'routes/api.cta.js': 1, 'routes/api.mail.js': 1, 'routes/api.phoneComms.js': 1,
        'routes/internal/email.js': 2, 'routes/internal/mms.js': 2, 'routes/internal/sms.js': 2,   // the import and the mount
        'services/sendGate.js': 3,                                                                 // the definition, its authMeta, the export
      },
      'rejectNoElevation(': {
        'routes/api.mailProvider.js': 2,          // the add route: after the superuser check, before the body is read; the create route: after its body was judged and the superuser check, before the limiter and the act
        'routes/api.mailboxes.js': 5,             // the definition; the access helper (a write asked for); labels/snapshot, provider-login and the one gate of retire / bring-back and provider-stop-receiving / provider-receive, each before its body is read
        'routes/api.phoneComms.js': 3,            // the definition; the access helper; the send, before the opt-out gate, the limiter and the dispatch
      },
    };
    const files = [];
    (function walk(dir) {
      for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
        const rel = dir + '/' + e.name;
        if (e.isDirectory()) walk(rel); else if (e.name.endsWith('.js')) files.push(rel);
      }
    })('routes'); // eslint-disable-line no-unused-expressions
    for (const d of ['lib', 'services']) (function walk(dir) {
      for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
        const rel = dir + '/' + e.name;
        if (e.isDirectory()) walk(rel); else if (e.name.endsWith('.js')) files.push(rel);
      }
    })(d);
    expect(files.length).toBeGreaterThan(300);
    const code = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8').split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l));
    const sites = {}, callers = { 'closedRefusal(': {}, 'confirmClosed': {}, 'rejectNoElevation(': {} };
    const times = (line, k) => line.split(k).length - 1;
    for (const rel of files) {
      const lines = code(rel);
      const n = lines.filter((l) => /['"`](elevation_required|FIRM_CLOSED)['"`]/.test(l)).length;
      if (n) sites[rel] = n;
      for (const k of Object.keys(callers)) {
        const c = lines.reduce((sum, l) => sum + times(l, k), 0);
        if (c) callers[k][rel] = c;
      }
    }
    expect(sites).toEqual(SITES);
    expect(callers).toEqual(CALLERS);
    // the one place a handler (not a middleware) asks the closed-office question: before the limiter and the write
    const mail = fs.readFileSync(path.join(ROOT, 'routes', 'api.mail.js'), 'utf8');
    const ask = mail.indexOf('await closedRefusal(sendAt, { scheduled: true })');
    expect(ask).toBeGreaterThan(-1);
    expect(mail.indexOf("idempotentRequest(req, 'mail.schedule'")).toBeGreaterThan(ask);
    expect(mail.indexOf('sched.scheduleSend(')).toBeGreaterThan(ask);
  });
});

// ── what a run is NOT asked about ─────────────────────────────────────────────
// Fred, 2026-12-27: "only ask on external calls". A route of one of these kinds is still CLASSIFIED (kindOf; the
// inventory test pins every route's kind), and a tagged request to it goes on exactly as one to a route of the
// ordinary list does: no 428, the route reached once, a confirmation header taken off and spending nothing — and the
// mint route gives no token for it.
describe('a route of a kind that is not asked about', () => {
  const at2 = (method, url, headers, body) => callAt(base2, method, url, { ...bearer(), ...headers }, body);
  const URL_ = '/api/zz-nobody-listed-this/7';
  const BODY2 = { anything: true };
  const NOT_MINTABLE = { status: 400, body: { status: 'error', code: 'not_confirm_class', message: 'This request is not one a sealed run needs a confirmation for' } };
  const mintAt2 = async (method, url, body) => {
    const r = await at2('POST', '/api/code-box/runs/41/confirm', {}, { method, path: url, body_sha256: sha(JSON.stringify(body)) });
    return { status: r.status, body: r.body };
  };
  // kind, method, a route of that kind (each has a stand-in in the second app)
  const QUIET = [
    ['unlisted', 'POST', URL_],                              // a write route nobody has listed
    ['definition', 'PUT', '/workflows/7'],                   // saving an automation
    ['recipient', 'PATCH', '/api/contact-emails/7'],         // a contact's address
    ['task', 'POST', '/api/followups/7/task'],
    ['notify', 'POST', '/api/issue-reports'],
    // and one route of every other kind: the kind is kept, and the request names no destination of its own
    ['appointment', 'POST', '/api/appts/cancel'],            // the client's stored address
    ['court', 'POST', '/api/court-review/approve'],
    ['esign', 'POST', '/api/esign/7/remind'],                // the stored signer
    ['event', 'POST', '/api/events'],
    ['job', 'PATCH', '/scheduled-jobs/7/active'],            // the stored job
    ['link', 'POST', '/api/documents/7/share'],              // made public, sent nowhere
    ['outside', 'POST', '/api/dropbox/delete'],              // the firm's own account
    ['portal', 'PUT', '/api/portal-access-admin/contacts/7'],
    ['publish', 'POST', '/api/pages'],
    ['runner', 'POST', '/process-jobs'],
    ['send', 'POST', '/api/mail/attachments/notice'],        // the stored reviewer
    ['settings', 'PUT', '/api/app-settings/made_up_key'],
    ['start', 'POST', '/workflows/7/start'],
  ];

  test('the table holds one route of every kind that is classified and not asked about', () => {
    for (const [kind, m, url] of QUIET) {
      expect([url, rules.kindOf(m, url, true)]).toEqual([url, expect.objectContaining({ kind })]);
      expect([url, rules.classify(m, url)]).toEqual([url, { verdict: 'ordinary', path: url, kind }]);
      expect([url, rules.confirmFor(m, url, true)]).toEqual([url, null]);
    }
    const classified = new Set([...rules.CONFIRM.map((r) => r.kind), 'definition', 'unlisted']);
    // every kind has a route that is not asked about, but for the three asked whole by the owner's ruling
    expect([...classified].filter((k) => !['campaign', 'sender', 'sql'].includes(k)).sort()).toEqual(QUIET.map((q) => q[0]).sort());
  });

  test.each(QUIET)('%s — %s %s: tagged, it is not asked; the route is reached once and nothing is minted', async (kind, m, url) => {
    const r = await at2(m, url, tag(41), BODY2);
    await settle();
    expect(r).toEqual(expect.objectContaining({ status: 200, body: { status: 'success', stand_in: true } }));
    expect(acted).toEqual([[kind, BODY2]]);
    expect(sawConfirm).toEqual([undefined]);
    expect(db.rows).toEqual([]);
    expect(db.audit.map((a) => a.auth_status)).toEqual(['authorized']);          // never 'code_run_confirm': nothing was asked
  });

  test.each(QUIET)('%s — %s %s: a confirmation header sent with it is taken off and spends nothing, and no token can be had for it', async (kind, m, url) => {
    // a real, unused token of this run, minted for a request that IS asked about
    const held = await mintAt2('POST', '/api/phone-lines/3/sms', BODY2);
    expect(held.status).toBe(200);
    const r = await at2(m, url, { ...tag(41), [CONFIRM]: held.body.token }, BODY2);
    await settle();
    expect(r.status).toBe(200);
    expect(acted).toEqual([[kind, BODY2]]);
    expect(sawConfirm).toEqual([undefined]);                                     // the handler was given a request without it
    expect(db.rows.map((x) => x.used_at)).toEqual([null]);                       // and it was not spent
    expect(db.unspends).toEqual([]);
    // the held token still does what it was minted for
    expect((await at2('POST', '/api/phone-lines/3/sms', { ...tag(41), [CONFIRM]: held.body.token, 'X-Send-While-Closed': '1' }, BODY2)).status).toBe(200);
    // a token of its own: refused, whatever the body
    expect(await mintAt2(m, url, BODY2)).toEqual(NOT_MINTABLE);
    expect(await mintAt2(m, url + '?x=1', BODY2)).toEqual(NOT_MINTABLE);
    expect(db.rows).toHaveLength(1);
  });

  test('untagged, each is any staff route', async () => {
    for (const [, m, url] of QUIET) expect([url, (await at2(m, url, {}, BODY2)).status]).toEqual([url, 200]);
    expect(acted).toHaveLength(QUIET.length);
    expect(db.rows).toEqual([]);
  });

  // The same on the real routes, behind their real gates (the first app). What each handler then makes of an empty
  // body and a stand-in database is its own affair; the gate's part is that it did not ask and took the header off.
  test.each([
    ['PUT', '/workflows/7'], ['POST', '/api/followups/7/task'],
    ['POST', '/api/appts/cancel'], ['POST', '/api/appts/reschedule'], ['PATCH', '/scheduled-jobs/7/active'],
    ['POST', '/api/intake/case'], ['POST', '/api/portal-access-admin/contacts/7/force-logout'],
    ['POST', '/workflows/7/publish'], ['PUT', '/api/triggers/rules/7'],
  ])('the real %s %s: no 428 with or without a confirmation header; the header is taken off and its token is not spent', async (m, url) => {
    const tok = await freshToken();
    const err = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const bare = await call(m, url, { ...bearer(), ...tag(41) }, {});
      const withOne = await call(m, url, { ...bearer(), ...tag(41), [CONFIRM]: tok }, {});
      await settle();
      for (const r of [bare, withOne]) {
        expect(r.status).not.toBe(428);
        expect(String(r.body && r.body.code)).not.toMatch(/^code_run_/);
      }
    } finally { err.mockRestore(); }
    expect(carried(url)).toEqual([undefined, undefined]);
    expect(db.rows.map((x) => x.used_at)).toEqual([null]);
    expect(db.audit.filter((a) => a.route === url).map((a) => a.auth_status)).toEqual(['authorized', 'authorized']);
  });

  test('a route on the ordinary list is not asked about, tagged or not', async () => {
    expect((await at2('POST', '/api/log', tag(41), { note: 'Made up' })).status).toBe(200);
    expect((await at2('POST', '/api/log', {}, { note: 'Made up' })).status).toBe(200);
    expect(acted).toHaveLength(2);
    expect(db.rows).toEqual([]);
  });

  test('a percent-escape in the path: never matched to the ordinary list, so the request is kind `unlisted` — which is not asked about either; the rules still read the decoded path', async () => {
    // as written: the literal line `POST /api/phone-lines/all/read`, and Express dispatches the literal route
    expect((await at2('POST', '/api/phone-lines/all/read', tag(41), {})).status).toBe(200);
    expect(acted).toEqual([['read-all', {}]]);
    // with one letter escaped Express matches `:id/read` (it compares the path as sent) while the decoded path reads
    // as the literal line. The list is not consulted for it (kind `unlisted`), and it goes where Express sends it.
    expect(rules.classify('POST', '/api/phone-lines/%61ll/read')).toEqual({ verdict: 'ordinary', path: '/api/phone-lines/all/read', kind: 'unlisted' });
    expect((await at2('POST', '/api/phone-lines/%61ll/read', tag(41), {})).status).toBe(200);
    expect(acted[acted.length - 1]).toEqual(['read-one', 'all']);
    // an escape inside a literal part matches no route of Express's at all: refused as a path with no staff route
    expect((await at2('POST', '/api/lo%67', tag(41), { note: 'x' })).body).toMatchObject({ code: 'code_run_refused', rule: 'route-class' });
    // an escape in the query string is not one in the path
    expect((await at2('POST', '/api/log?x=%41', tag(41), { note: 'x' })).status).toBe(200);
    // an ASKED rule still reads the decoded path: an escaped spelling of a send asks
    expect((await at2('POST', '/api/phone-lines/%33/sms', tag(41), { to: '5550100', message: 'Made up.' })).body).toMatchObject({ code: 'code_run_confirm_required', label: 'send a text message' });
    // and the refused spellings are still refused
    for (const p of ['/api/log%2f', '/api/lo%2567', '/api/log%5c', '/api/log%00']) {
      expect([p, (await at2('POST', p, tag(41), {})).body]).toEqual([p, expect.objectContaining({ code: 'code_run_refused', rule: 'path' })]);
    }
  });
});

// ── the three statements, as text ────────────────────────────────────────────
// tests/codeRunConfirm.mysql.test.js runs them on a real engine and is skipped where there is none (CI). These pins
// are what CI has: a changed predicate fails here, and whoever changes one on purpose runs the twin.
describe('the statements of lib/codeRunConfirm.js, word for word', () => {
  test('mint: counted and capped in one statement', () => {
    expect(flat(confirms.MINT_SQL)).toBe('INSERT INTO code_run_confirms (run_id, seq, user_id, method, path, path_sha256, body_sha256, label, token_sha256) '
      + 'SELECT ?, n.c + 1, ?, ?, ?, ?, ?, ?, ? FROM (SELECT COUNT(*) AS c FROM code_run_confirms WHERE run_id = ?) AS n WHERE n.c < ?');
  });
  test('consume: this token, run, user, method, address and body; unused; inside its two minutes', () => {
    expect(flat(confirms.CONSUME_SQL)).toBe('UPDATE code_run_confirms SET used_at = NOW() WHERE token_sha256 = ? AND run_id = ? AND user_id = ? AND method = ? '
      + 'AND path_sha256 = ? AND body_sha256 = ? AND used_at IS NULL AND created_at > NOW() - INTERVAL 120 SECOND');
  });
  test('unspend: the same row and nothing wider — spent, the same request, inside the same two minutes', () => {
    expect(flat(confirms.UNSPEND_SQL)).toBe('UPDATE code_run_confirms SET used_at = NULL WHERE token_sha256 = ? AND run_id = ? AND user_id = ? AND method = ? '
      + 'AND path_sha256 = ? AND body_sha256 = ? AND used_at IS NOT NULL AND created_at > NOW() - INTERVAL 120 SECOND');
  });
  test('the numbers: two minutes, and 20 dialogs × 2 tokens', () => {
    expect([confirms.TTL_S, confirms.MAX_PER_RUN]).toEqual([120, 40]);
  });
  test('the parameters go in the order the statements name them (mint: the cap is the last)', async () => {
    const seen = [];
    const d = { query: async (sql, params) => { seen.push([flat(sql), params]); return [{ affectedRows: 1 }]; } };
    const tok = 'C'.repeat(43);
    const args = { token: tok, runId: 7, userId: 2, method: 'POST', path: '/x?a=1', bodySha256: 'c'.repeat(64) };
    expect(await confirms.unspend(d, args)).toBe(true);
    expect(seen[0]).toEqual([flat(confirms.UNSPEND_SQL), [sha(tok), 7, 2, 'POST', sha('/x?a=1'), 'c'.repeat(64)]]);
    await confirms.mint(d, { ...args, label: 'l' });
    expect(seen[1][1].slice(0, 2)).toEqual([7, 2]);
    expect(seen[1][1].slice(-2)).toEqual([7, confirms.MAX_PER_RUN]);
    for (const over of [{ token: [tok] }, { token: null }, { runId: '7' }, { userId: [2] }, { method: ['POST'] }, { path: '' }, { path: ['/x'] }, { bodySha256: 'C'.repeat(64) }]) {
      expect([over, await confirms.unspend(d, { ...args, ...over })]).toEqual([over, false]);
    }
    expect(seen).toHaveLength(2);
  });
});
