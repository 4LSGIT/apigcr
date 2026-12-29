// tests/emailSendGate.routes.test.js
//
/**
 * E1b — a staff login needs Send on the mailbox an address belongs to, at every
 * route where a person sends email or picks a sender, through the real routers
 * and the real services/mailboxService.js:
 *
 *   POST  /internal/email/send          POST  /api/campaigns (operational email)
 *   PATCH /api/campaigns/:id (resume)   POST  /workflows/test-step (live)
 *   POST  /internal/email-test/send     POST  /api/auth/update-profile (default From)
 *   GET   /api/email-senders/sendable
 *
 * For each: without Send → refused and nothing sent, enqueued or written; with
 * Send → as before; an API key → as before and not one grant read; a From that
 * is not text → 400 before any query. What the SQL answers is
 * tests/emailSendGate.mysql.test.js; the fake database here (answerSenderGate)
 * is held to the engine there. The sends themselves are stubbed at emailService
 * and campaignService.
 */
'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'email-send-gate-routes-test-secret';
process.env.INTERNAL_API_KEY = process.env.INTERNAL_API_KEY || 'email-send-gate-routes-internal';

const express = require('express');
const jwt = require('jsonwebtoken');
const { answerSenderGate, EVERYONE } = require('./helpers/effectiveGrants');
const { answerOptout } = require('./helpers/optoutFake');
const emailService = require('../services/emailService');
const campaignService = require('../services/campaignService');

const SS = 1; const RENA = 5; const SU = 6; const SAM = 9;
const OFFICE = 'office@firm.test'; const PRINT = 'print@firm.test'; const NEWS = 'news@firm.test';

let T; let seen; let sent;
const GATE_SQL = /channel_grants|FROM email_credentials ec\b/;
const db = {
  async query(raw, p = []) {
    const sql = String(raw).replace(/\s+/g, ' ').trim();
    if (/^INSERT INTO jwt_api_audit_log/.test(sql)) return [{ insertId: 1 }];
    seen.push(sql);
    if (T.down) throw new Error('db down');
    const g = answerSenderGate(sql, p, T);
    if (g) return g;
    const o = answerOptout(sql, p, { emails: [], contacts: [], states: [] });
    if (o) return o;
    if (sql === "SELECT sender FROM campaigns WHERE campaign_id = ? AND type = 'email' AND class = 'operational'") {
      return [T.campaigns.filter((c) => c.id === p[0] && c.type === 'email' && c.class === 'operational').map(({ sender }) => ({ sender }))];
    }
    if (sql === 'SELECT email, bulk_ok FROM email_credentials WHERE id = ? LIMIT 1' || sql === 'SELECT * FROM email_credentials WHERE id = ? LIMIT 1') {
      return [T.email_credentials.filter((c) => c.id === Number(p[0])).map((c) => ({ provider: 'smtp', ...c }))];
    }
    if (/^SELECT .* FROM users u? ?.*WHERE (u\.)?user = \?/.test(sql)) return [T.users.filter((u) => u.user === Number(p[0])).map((u) => ({ ...u }))];
    if (/^UPDATE users SET/.test(sql)) { T.profile = { sql, p }; return [{ affectedRows: 1 }]; }
    if (/^(INSERT|UPDATE|DELETE|REPLACE)\b/.test(sql)) throw new Error(`a write nothing here should make: ${sql}`);
    return [[]];
  },
};
db.withTransaction = (fn) => fn(db);

const app = express();
app.use(express.json());
app.use((req, _res, next) => { req.db = db; next(); });
for (const r of ['internal/email', 'internal/emailTest', 'campaign', 'workflows', 'auth.profile', 'api.sending']) app.use(require(`../routes/${r}`));
let server; let base;
beforeAll(async () => {
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(async () => { await new Promise((r) => server.close(r)); });

beforeEach(() => {
  sent = []; seen = [];
  T = {
    users: [[SS, 'staff,attorney'], [RENA, 'staff'], [SU, 'it,admin,su'], [SAM, 'admin']].map(([user, roles]) => ({
      user, username: `u${user}`, user_fname: 'F', user_lname: 'L', user_name: 'F L', user_auth: 'authorized', roles, email: `u${user}@home.test`, recovery_email: null, default_email: null, task_email_mode: null,
    })),
    email_credentials: [{ id: 1, email: OFFICE, from_name: 'Office', bulk_ok: 0 }, { id: 2, email: PRINT, from_name: 'Print', bulk_ok: 0 }, { id: 3, email: NEWS, from_name: 'News', bulk_ok: 1 }],
    mailboxes: [{ id: 11, address: OFFICE, send_credential_id: 1 }, { id: 12, address: 'reader@firm.test', send_credential_id: null }],
    channel_grants: [],
    campaigns: [{ id: 41, type: 'email', class: 'operational', sender: OFFICE }, { id: 42, type: 'email', class: 'operational', sender: PRINT }, { id: 43, type: 'email', class: 'marketing', sender: NEWS },
      { id: 44, type: 'sms', class: 'operational', sender: '2485592400' }, { id: 45, type: 'email', class: 'operational', sender: 'gone@firm.test' }],
  };
  for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation(() => {});
  jest.spyOn(emailService, 'sendEmail').mockImplementation(async (_db, o) => { sent.push(['email', o.from]); return { messageId: '<m>' }; });
  jest.spyOn(emailService, 'sendEmailDirect').mockImplementation(async (_db, _row, o) => { sent.push(['direct', o.from]); return { messageId: '<m>' }; });
  jest.spyOn(campaignService, 'createCampaign').mockImplementation(async (_db, o) => { sent.push(['campaign', o.type, o.sender]); return { campaignId: 77 }; });
  for (const f of ['resumeCampaign', 'pauseCampaign', 'cancelCampaign']) jest.spyOn(campaignService, f).mockImplementation(async (_db, id) => { sent.push([f, id]); return {}; });
});
afterEach(() => jest.restoreAllMocks());

const grant = (user, flags = 's', id = 11) => T.channel_grants.push({ user, channel_type: 'mailbox', channel_id: id, can_read: +flags.includes('r'), can_send: +flags.includes('s'), can_manage: +flags.includes('m') });
const as = (user) => {
  const roles = T.users.find((u) => u.user === user).roles.split(',');
  return { Authorization: `Bearer ${jwt.sign({ sub: String(user), username: `u${user}`, user_auth: 'authorized', roles, aud: 'staff', ver: 1 }, process.env.JWT_SECRET)}` };
};
const KEY = { 'x-api-key': process.env.INTERNAL_API_KEY };
async function call(method, url, who, body) {
  const r = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', ...who }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, json: await r.json() };
}
const NO = `You don't have Send access to ${OFFICE}. Ask a manager of that mailbox, or pick another sender.`;

test('POST /internal/email/send tells the caller when the signature was left off, and says nothing otherwise', async () => {
  const send = () => call('POST', '/internal/email/send', KEY, { ...mail(OFFICE), signature: true });
  expect((await send()).json).toEqual({ status: 'success', messageId: '<m>' });
  emailService.sendEmail.mockImplementation(async () => ({ messageId: '<m>', signature_blocked: true }));
  expect((await send()).json).toEqual({ status: 'success', messageId: '<m>', signature_blocked: true });
});

const mail = (from) => ({ from, to: 'x@y.test', subject: 'S', text: 'T' });
const campaign = (sender, over = {}) => ({ type: 'email', sender, subject: 'S', body: 'B', contactIds: [1], ...over });
const step = (from, over = {}) => ({ step: { type: 'internal_function', config: { function_name: 'send_email', params: mail(from) } }, ...over });
// name, how the route is asked to send from an address, what a send leaves behind, its refusal, who may be asked
const ROUTES = [
  ['POST /internal/email/send', (w, from) => call('POST', '/internal/email/send', w, mail(from)), (a) => ['email', a], { status: 'error', message: NO }, RENA],
  ['POST /api/campaigns', (w, from) => call('POST', '/api/campaigns', w, campaign(from)), (a) => ['campaign', 'email', a], { error: NO, code: 'no_send_access' }, RENA],
  ['POST /workflows/test-step', (w, from) => call('POST', '/workflows/test-step', w, step(from)), (a) => ['email', a], { error: NO }, RENA],
];

describe.each(ROUTES)('%s', (_name, ask, left, refusal, who) => {
  test('a mailbox\'s address without Send → 403 in the route\'s own shape, nothing sent or written; Read and Manage are not Send', async () => {
    grant(SS === who ? RENA : SS, 'rsm'); // somebody else's
    for (const flags of ['', 'rm']) {
      if (flags) grant(who, flags);
      expect(await ask(as(who), OFFICE)).toEqual({ status: 403, json: refusal });
    }
    expect(sent).toEqual([]);
    expect(seen.filter((s) => !/^SELECT/.test(s))).toEqual([]);
  });
  test('with Send, by name or through Everyone → sent, from the stored spelling; a superuser too', async () => {
    grant(who);
    expect((await ask(as(who), OFFICE.toUpperCase())).status).toBe(200);
    T.channel_grants = []; grant(EVERYONE);
    expect((await ask(as(who), OFFICE)).status).toBe(200);
    T.channel_grants = [];
    expect((await ask(as(SU), OFFICE)).status).toBe(200);
    expect(sent).toEqual([left(OFFICE), left(OFFICE), left(OFFICE)]);
  });
  test('an address no mailbox has is open', async () => {
    expect((await ask(as(who), PRINT)).status).toBe(200);
    expect(sent).toEqual([left(PRINT)]);
  });
  test('an API key is not asked: sent, and not one grant read', async () => {
    expect((await ask(KEY, OFFICE)).status).toBe(200);
    expect(sent).toEqual([left(OFFICE)]);
    expect(seen.filter((s) => GATE_SQL.test(s))).toEqual([]);
  });
  test('a From that is not text → 400 for a login and a key alike, before any query', async () => {
    for (const w of [as(who), KEY]) for (const bad of [[0], [OFFICE], { a: 1 }, 7]) expect([bad, (await ask(w, bad)).status]).toEqual([bad, 400]);
    expect([seen, sent]).toEqual([[], []]);
  });
  test('the grants cannot be read → 500, nothing sent', async () => {
    T.down = true;
    expect((await ask(as(who), OFFICE)).status).toBe(500);
    expect(sent).toEqual([]);
  });
});

describe('the staff send route', () => {
  test('sends from the stored spelling; an unknown address goes on to emailService, which says so; an attorney reads, not sends', async () => {
    grant(RENA);
    await call('POST', '/internal/email/send', as(RENA), mail('OFFICE@Firm.test'));
    await call('POST', '/internal/email/send', as(RENA), mail('nobody@firm.test'));
    expect(sent).toEqual([['email', OFFICE], ['email', 'nobody@firm.test']]);
    expect((await call('POST', '/internal/email/send', as(SS), mail(OFFICE))).status).toBe(403);
  });
  test('blank text is a 400', async () => {
    expect((await call('POST', '/internal/email/send', as(SU), mail('   '))).status).toBe(400);
    expect(sent).toEqual([]);
  });
});

describe('campaigns', () => {
  test('only an operational email campaign is judged here: a text or a marketing one goes to the service as sent', async () => {
    expect((await call('POST', '/api/campaigns', as(RENA), campaign('2485592400', { type: 'sms' }))).status).toBe(200);
    expect((await call('POST', '/api/campaigns', as(RENA), campaign(NEWS, { class: 'marketing' }))).status).toBe(200);
    expect(seen.filter((s) => GATE_SQL.test(s))).toEqual([]);
    expect((await call('POST', '/api/campaigns', as(RENA), campaign(OFFICE, { class: ['marketing'] }))).status).toBe(403); // no other spelling of the class dodges it
    expect((await call('POST', '/api/campaigns', as(RENA), campaign([0], { type: 'sms' }))).status).toBe(400);
  });
  const patch = (id, status, who = as(RENA)) => call('PATCH', `/api/campaigns/${id}`, who, { status });
  test('resume asks again, on the stored sender; pause and cancel never ask', async () => {
    expect(await patch(41, 'sending')).toEqual({ status: 403, json: { error: NO, code: 'no_send_access' } });
    expect(sent).toEqual([]);
    seen = [];
    expect([(await patch(41, 'paused')).status, (await patch(41, 'canceled')).status]).toEqual([200, 200]);
    expect(seen).toEqual([]);
    grant(RENA);
    expect((await patch(41, 'sending')).status).toBe(200);
    expect(sent).toEqual([['pauseCampaign', 41], ['cancelCampaign', 41], ['resumeCampaign', 41]]);
  });
  test('resume: an open sender, a marketing or text campaign, a sender deleted since and an API key go on as before', async () => {
    for (const id of [42, 43, 44, 45, 99]) expect([id, (await patch(id, 'sending')).status]).toEqual([id, 200]);
    seen = [];
    expect((await patch(41, 'sending', KEY)).status).toBe(200);
    expect(seen).toEqual([]);
  });
});

describe('a step test', () => {
  const test_ = (body, who = as(RENA)) => call('POST', '/workflows/test-step', who, body);
  test('a dry run is never refused, whatever its From', async () => {
    for (const from of [OFFICE, [0], '{{x}}']) expect([from, (await test_(step(from, { dry_run: true }))).status]).toEqual([from, 200]);
    expect(sent).toEqual([]);
    expect(seen.filter((s) => GATE_SQL.test(s))).toEqual([]);
  });
  test('judged on the From it resolves to: a placeholder hides neither an address nor a non-text value', async () => {
    expect(await test_(step('{{who}}', { variables: { who: OFFICE } }))).toEqual({ status: 403, json: { error: NO } });
    expect(await test_(step('{{who}}', { variables: { who: [0] } }))).toEqual({ status: 400, json: { error: 'from must be text (an email address)' } });
    const whole = { step: { type: 'internal_function', config: { function_name: 'send_email', params: '{{p}}' } }, variables: { p: mail(OFFICE) } };
    expect((await test_(whole)).status).toBe(403);
    expect((await test_({ step: { type: 'internal_function', config: { function_name: ['send_email'], params: mail(OFFICE) } } })).status).toBe(403);
    expect(sent).toEqual([]);
    expect((await test_(step('{{who}}', { variables: { who: ` ${PRINT.toUpperCase()} ` } }))).json.success).toBe(true);
    expect(sent).toEqual([['email', PRINT]]);
  });
  test('a step that names no sender is not judged', async () => {
    await test_({ step: { type: 'internal_function', config: { function_name: 'noop', params: { from: OFFICE } } } });
    await test_(step(''));
    expect(seen.filter((s) => GATE_SQL.test(s))).toEqual([]);
  });
});

describe('the diagnostic send', () => {
  const diag = (body, who = as(SAM)) => call('POST', '/internal/email-test/send', who, { to: 'x@y.test', subject: 'S', text: 'T', ...body });
  test('from_id: the row\'s own address is judged, with overrides or without', async () => {
    for (const body of [{ from_id: 1 }, { from_id: '1' }, { from_id: 1, from_name_override: 'Me' }]) expect([body, await diag(body)]).toEqual([body, { status: 403, json: { ok: false, error: NO } }]);
    expect(sent).toEqual([]);
    grant(SAM);
    expect((await diag({ from_id: 1 })).status).toBe(200);
    expect((await diag({ from_id: 1, from_name_override: 'Me' })).status).toBe(200);
    seen = [];
    expect((await diag({ from_id: 1 }, KEY)).status).toBe(200);
    expect(seen.filter((s) => GATE_SQL.test(s))).toEqual([]);
    expect(sent).toEqual([['email', OFFICE], ['direct', OFFICE], ['email', OFFICE]]);
    T.down = true;
    expect((await diag({ from_id: 1 })).status).toBe(500);
    expect(sent).toHaveLength(3);
  });
  // null too: it clears the row's own value, which is an override
  const OVERRIDES = [{ from_email_override: 'new@firm.test' }, { from_email_override: OFFICE }, { from_email_override: null }, { provider_override: 'smtp' }, { provider_override: null }, { credential_id_override: 9 }, { credential_id_override: null }];
  test.each(OVERRIDES)('%j: a superuser\'s only → 403 for any other login, whatever they hold, with nothing looked up but who they are, and nothing sent', async (over) => {
    grant(SAM, 'rsm');
    for (const body of [{ from_id: 2, ...over }, { from_id: 1, ...over }, { from_id: 2, from_name_override: 'Me', ...over }]) {
      seen = [];
      expect([body, await diag(body)]).toEqual([body, { status: 403, json: { ok: false, error: 'Only a superuser can override the sender address, provider or login on a test send. Pick a configured sender instead.' } }]);
      expect(seen).toEqual(['SELECT user_auth, roles, user_type FROM users WHERE user = ? LIMIT 1']);
    }
    expect(sent).toEqual([]);
    const from = over.from_email_override || PRINT;
    expect((await diag({ from_id: 2, ...over }, as(SU))).status).toBe(200);
    seen = [];
    expect((await diag({ from_id: 2, ...over }, KEY)).status).toBe(200);
    expect(seen.filter((s) => GATE_SQL.test(s) || /FROM users/.test(s))).toEqual([]); // an API key is not asked
    expect(sent).toEqual([['direct', from], ['direct', from]]);
  });
  test('without from_id, an override address is refused the same way; who they are cannot be read → 500, nothing sent', async () => {
    const body = { from_email_override: 'new@firm.test', provider_override: 'smtp' };
    expect((await diag(body)).status).toBe(403);
    expect((await diag(body, as(SU))).status).toBe(200);
    T.down = true;
    expect((await diag(body, as(SU))).status).toBe(500);
    expect(sent).toEqual([['direct', 'new@firm.test']]);
  });
  test('an override that wraps the address, a from_id that is no id → 400, before any query', async () => {
    for (const over of [`Office <${OFFICE}>`, `${OFFICE}, ${PRINT}`, ` ${OFFICE}`, `${OFFICE}\n`, '']) expect([over, (await diag({ from_id: 2, from_email_override: over })).status]).toEqual([over, 400]);
    for (const id of [[1], [[1]], true, { a: 1 }, '1 OR 1', 1.5, -1]) expect([id, (await diag({ from_id: id })).status]).toEqual([id, 400]);
    expect([seen, sent]).toEqual([[], []]);
  });
  test('an override in look-alike letters, or not text → 400 for a login and a key alike, before any query', async () => {
    // JS lower-cases U+212A to "k" and the mailer sends as that; MySQL says it is another address
    const no = { status: 400, json: { ok: false, error: 'from_email_override must be one plain email address' } };
    for (const who of [as(SU), KEY]) for (const from of [[0], [OFFICE], { a: 1 }, 7, 'office@\u212aiss.test', 'office@ki\u017fs.test', 'office@k\u0130ss.test', 'off\u0130ce@kiss.test', 'office@kiss.test\u00a0', 'office@k\u00efss.test']) expect([from, await diag({ from_id: 2, from_email_override: from }, who)]).toEqual([from, no]);
    expect([seen, sent]).toEqual([[], []]);
  });
  test('a display name that could end its quotes, or is not text → 400 for a login and a key alike, before any query', async () => {
    const bad = [`x\\" <${OFFICE}> "`, 'a"b', 'a\\', 'a<b', 'a>b', 'a\r\nBcc: x@y.test', 'a\nb', 'a\rb', 'a\tb', 'a\0b', 'a\x7fb', 'a\u0085b', 'a\u2028b', 'n'.repeat(65), '=?utf-8?B?eCIgPGFAYi5jPg==?=', 'Me =?iso-8859-1?q?=22?=', ['Office'], [`x" <${OFFICE}>`], { a: 1 }, 7, true];
    for (const who of [as(SAM), KEY]) for (const name of bad) {
      const r = await diag({ from_id: 2, from_name_override: name }, who);
      expect([name, r.status, r.json.error]).toEqual([name, 400, expect.stringMatching(/^from_name_override must be plain text of at most 64 characters/)]);
    }
    expect([seen, sent]).toEqual([[], []]);
    for (const name of ["Ren\u00e9 O'Neil, Esq. (Firm) \u05e9", 'Why=? Because?', 'n'.repeat(64), '', null]) expect([name, (await diag({ from_id: 2, from_name_override: name })).status]).toEqual([name, 200]);
    expect(sent).toHaveLength(5);
  });
  test('an id that is no sender keeps its 404; the marketing row its 400', async () => {
    expect((await diag({ from_id: 99 })).status).toBe(404);
    expect((await diag({ from_id: 3 })).status).toBe(400);
    expect(sent).toEqual([]);
  });
});

describe('the default From on My profile', () => {
  const save = (default_email, who = RENA) => {
    const u = T.users.find((x) => x.user === who);
    return call('POST', '/api/auth/update-profile', as(who), { user_fname: 'F', user_lname: 'L', username: u.username, email: u.email, ...(default_email === undefined ? {} : { default_email }) });
  };
  const stored = () => (T.profile ? T.profile.p.filter((v) => typeof v === 'string' && /firm\.test$/.test(v)) : null);
  test('a sender the person may not use → 403, nothing written; with Send, an open one, or a superuser → stored as the row spells it', async () => {
    expect(await save(OFFICE)).toEqual({ status: 403, json: { error: NO } });
    expect(T.profile).toBe(undefined);
    expect((await save(PRINT.toUpperCase())).status).toBe(200);
    expect(stored()).toEqual([PRINT]);
    grant(RENA);
    expect((await save(OFFICE)).status).toBe(200);
    expect(stored()).toEqual([OFFICE]);
    expect((await save(OFFICE, SU)).status).toBe(200);
  });
  test('the value already stored is always accepted, unasked — even one that is no sender any more; in other letter case it is the same one and stays as stored', async () => {
    T.users.find((u) => u.user === RENA).default_email = OFFICE;
    expect((await save(OFFICE)).status).toBe(200);
    expect(seen.filter((s) => GATE_SQL.test(s))).toEqual([]);
    expect(stored()).toEqual([OFFICE]);
    T.profile = undefined;
    expect((await save(OFFICE.toUpperCase())).status).toBe(200);
    expect(stored()).toEqual([OFFICE]);
    expect((await save('\u0130' + OFFICE)).status).toBe(400); // ASCII letters only
    T.profile = undefined;
    T.users.find((u) => u.user === RENA).default_email = 'desk@firm.test'; // plain toLowerCase() folds the Kelvin sign into its k
    expect((await save('des\u212a@firm.test')).status).toBe(400);
    expect(T.profile).toBe(undefined);
    T.users.find((u) => u.user === RENA).default_email = 'gone@firm.test';
    expect((await save('gone@firm.test')).status).toBe(200);
  });
  test('unknown and marketing addresses keep their message; what is not text is a 400; none and absent are not judged', async () => {
    for (const v of ['nobody@firm.test', NEWS]) expect(await save(v)).toEqual({ status: 400, json: { error: 'Default email must be one of the configured sending addresses' } });
    seen = [];
    for (const v of [[0], [OFFICE], { a: 1 }, 5]) expect([v, await save(v)]).toEqual([v, { status: 400, json: { error: 'Default email must be text' } }]);
    expect(seen.filter((s) => GATE_SQL.test(s))).toEqual([]);
    for (const v of ['', null, undefined]) expect([v, (await save(v)).status]).toEqual([v, 200]);
  });
});

describe('GET /api/email-senders/sendable', () => {
  const list = async (who) => (await call('GET', '/api/email-senders/sendable', who)).json;
  test('the senders the caller may use, in the picker\'s shape; an API key has no such list', async () => {
    expect(await list(as(RENA))).toEqual({ status: 'success', senders: [{ id: 2, email: PRINT, from_name: 'Print' }] });
    grant(EVERYONE);
    expect((await list(as(RENA))).senders.map((s) => s.email)).toEqual([OFFICE, PRINT]);
    T.channel_grants = [];
    expect((await list(as(SU))).senders.map((s) => s.email)).toEqual([OFFICE, PRINT]);
    seen = [];
    expect((await call('GET', '/api/email-senders/sendable', KEY)).status).toBe(403);
    expect(seen).toEqual([]);
    expect((await call('GET', '/api/email-senders/sendable', {})).status).toBe(401);
  });
  test('a failed read is a 500 without the database\'s words', async () => {
    T.down = true;
    expect(await call('GET', '/api/email-senders/sendable', as(RENA))).toEqual({ status: 500, json: { status: 'error', message: 'Failed to fetch email senders' } });
  });
});
