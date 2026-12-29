/**
 * tests/ownAccountChanges.test.js
 *
 * MCP OAuth P1a-3c — the changes a person makes to their OWN account that
 * decide who can take it: the staff address (POST /api/auth/update-profile)
 * and the password (POST /api/auth/change-password), with the recovery
 * address (routes/auth.recovery.js) sharing their password budget.
 *
 * Why: until a recovery address is set, the forgotten-password link is mailed
 * to the staff address. A borrowed session that could change it with no
 * password could mail itself the link and take the account, with no audit
 * row; and Change Password took unlimited guesses of the same password that
 * passes the superuser step-up.
 *
 * Real routes, real auth middleware, real bcrypt, the real limiter; the
 * database is a scripted fake that fails on any statement it was not given.
 * Addresses are invented (example.test); `4lsg.com` stands for "a firm
 * domain", the convention of the other mail tests.
 *
 * Run: npx jest tests/ownAccountChanges.test.js
 */
'use strict';

process.env.JWT_SECRET = 'own-account-changes-test-secret';

const express = require('express');
const http = require('http');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcrypt');

const PW = 'the right password';
const HASH = bcrypt.hashSync(PW, 4);
const HOME = 'me@home.example.test';
const INSIDE = 'new.name@4lsg.com';

const { answerSenderGate } = require('./helpers/effectiveGrants');
let db; const { PROFILE_COLUMNS } = require('../routes/auth.profile');
let server; let base; let mail;

function makeDb() {
  const d = {
    audits: [], updates: [], mailboxes: ['shared@mail.example.test'],
    users: {
      6: { user: 6, username: 'root.person', user_fname: 'Root', user_lname: 'Person', user_name: 'Root Person', user_auth: 'authorized', roles: 'it,admin,su', email: 'root.person@4lsg.com', recovery_email: null, password_hash: HASH, task_email_mode: null },
      7: { user: 7, username: 'staff.person', user_fname: 'Staff', user_lname: 'Person', user_name: 'Staff Person', user_auth: 'authorized', roles: 'staff', email: 'staff.person@4lsg.com', recovery_email: null, password_hash: HASH, task_email_mode: null, reset_token: 'AnOutstandingLink00001' },
    },
    async query(sql, params = []) {
      const f = String(sql).replace(/\s+/g, ' ').trim();
      const g = d.g.handle(f, params); if (g) return g;
      const row = (id) => (d.users[id] ? [{ ...d.users[id] }] : []);
      if (f === `SELECT ${PROFILE_COLUMNS.join(', ')} FROM users WHERE user = ?`) return [row(params[0]).map((u) => Object.fromEntries(PROFILE_COLUMNS.map((c) => [c, u[c] ?? null]))), []];
      if (f === 'SELECT user FROM users WHERE username = ? AND user != ?') return [[], []];
      // a changed name is judged under the lock on users (lib/usersLock.js): no AI user here, so nothing is refused
      if (/^SET SESSION innodb_lock_wait_timeout = (5|DEFAULT)$/.test(f)) return [{}, []];
      if (/ FROM users FOR UPDATE$/.test(f)) return [Object.values(d.users).map((u) => ({ user_type: 1, ai_as_staff: 0, user_real_name: null, ...u })), []];
      const s = answerSenderGate(f, params, { email_credentials: [{ id: 1, email: 'ops@4lsg.com', bulk_ok: 0 }], mailboxes: [], channel_grants: [], users: [] });
      if (s) return s;                                 // the default email must be a sender this person may use (E1b)
      if (f === 'SELECT 1 FROM mailboxes WHERE address = ? LIMIT 1') return [d.mailboxes.includes(params[0]) ? [{ 1: 1 }] : [], []];
      if (f === 'SELECT 1 FROM mailboxes WHERE domain = ? LIMIT 1') return [d.mailboxes.some((m) => m.endsWith('@' + params[0])) ? [{ 1: 1 }] : [], []];
      if (f.startsWith('UPDATE users SET user_fname = ?')) {
        const id = params[params.length - 1];
        d.updates.push({ sql: f, params: [...params] });
        const at = f.indexOf(' email = ?');             // written only when it changes
        if (at >= 0) d.users[id].email = params[(f.slice(0, at).match(/\?/g) || []).length];
        d.users[id].username = params[4];
        return [{ affectedRows: 1 }, []];
      }
      if (f === 'UPDATE users SET recovery_email = ? WHERE user = ?') { d.updates.push({ sql: f, params: [...params] }); d.users[params[1]].recovery_email = params[0]; return [{ affectedRows: 1 }, []]; }
      if (f.startsWith('INSERT INTO admin_audit_log')) { d.audits.push({ tool: params[0], userId: params[1], status: params[5], details: JSON.parse(params[10]), raw: JSON.stringify(params) }); return [{}, []]; }
      if (/^INSERT INTO jwt_api_audit_log/.test(f)) return [{}, []];
      throw new Error('unexpected SQL: ' + f.slice(0, 120));
    },
  };
  d.g = require('./helpers/grantsFake').grantsFake(d);
  return d;
}

const login = (sub = 7, extra = {}) => jwt.sign(
  { sub, username: db.users[sub].username, user_type: 1, user_auth: 'authorized', roles: ['staff'], aud: 'staff', ver: 1, ...extra },
  process.env.JWT_SECRET, { expiresIn: '1h' });

beforeEach(async () => {
  jest.resetModules();                       // a fresh limiter (lib/ownPassword.js) per test
  db = makeDb();
  const firmConfig = require('../lib/firmConfig');
  const realCfg = firmConfig.cfg;
  jest.spyOn(firmConfig, 'cfg').mockImplementation((k) => ({ email_automations: 'robot@mail.example.test', email_it: 'it.desk@mail.example.test', app_url: 'https://app.example.test' }[k] ?? realCfg(k)));
  mail = jest.spyOn(require('../services/emailService'), 'sendEmail').mockResolvedValue({});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.db = db; next(); });
  app.use(require('../routes/auth.profile'));
  app.use(require('../routes/auth.password'));
  app.use(require('../routes/auth.recovery'));
  app.use((err, _req, res, _next) => { res.status(500).json({ error: String(err && err.message) }); });
  await new Promise((r) => { server = http.createServer(app).listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
afterEach(async () => { jest.restoreAllMocks(); await new Promise((r) => server.close(r)); });

async function call(p, body, { token = login() } = {}) {
  const r = await fetch(base + p, {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(8000),
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch (_) { /* not json */ }
  return { status: r.status, json, text };
}
const flush = () => new Promise((r) => setTimeout(r, 20));
const form = (sub, extra) => ({ user_fname: db.users[sub].user_fname, user_lname: db.users[sub].user_lname, username: db.users[sub].username, email: db.users[sub].email, phone: '', allow_sms: 0, task_remind_freq: '', ...extra });
const profile = (extra, o, sub = 7) => call('/api/auth/update-profile', form(sub, extra), o);
const changePw = (body, o) => call('/api/auth/change-password', { current_password: PW, new_password: 'a new password', ...body }, o);
const recovery = (body, o) => call('/api/auth/recovery-email', { recovery_email: HOME, current_password: PW, ...body }, o);
const sentTo = () => mail.mock.calls.map((c) => c[1].to).sort();

describe('POST /api/auth/update-profile — the staff address', () => {
  test('a save that leaves the address alone asks for no password, audits nothing, and leaves a pending reset link alone', async () => {
    for (const extra of [{}, { user_fname: 'Stef' }, { email: 'Staff.Person@4LSG.com' }, { email: ' staff.person@4lsg.com ' }]) {
      const r = await profile(extra);
      expect(r.status).toBe(200);
    }
    expect(db.updates).toHaveLength(4);
    expect(db.credentialWrites || []).toEqual([]);
    expect(db.users[7].reset_token).toBe('AnOutstandingLink00001');
    await flush();
    expect(db.audits).toEqual([]);
    expect(mail).not.toHaveBeenCalled();
  });

  // P1a-3c review: users.email is varchar(50) and the SQL mode is relaxed, so
  // MySQL cuts a long value to fit. Forty leading spaces made the address
  // compare equal here (trimmed) and be STORED with its last letter cut off
  // — "…@4lsg.com" became "…@4lsg.co", another domain — with no password.
  // (tests/authResetHardening.mysql.test.js shows the engine doing the cutting.)
  test('padding is not a way round: the value judged is the value stored, and nothing MySQL would shorten is accepted', async () => {
    const padded = await profile({ email: ' '.repeat(40) + 'staff.person@4lsg.com' });
    expect(padded.status).toBe(200);
    expect(db.updates).toHaveLength(1);
    expect(db.updates[0].sql).not.toMatch(/email = \?/);       // unchanged, so not written at all
    for (const v of db.updates[0].params) expect(String(v)).not.toMatch(/^\s|\s$/);
    expect(db.users[7].email).toBe('staff.person@4lsg.com');
    db.updates.length = 0;

    for (const email of ['a'.repeat(41) + '@4lsg.com.home.example.test', ' '.repeat(10) + 'x'.repeat(40) + '@home.test.x', 'x'.repeat(39) + '@home.test.x']) {
      const r = await profile({ email, current_password: PW });
      expect([r.status, r.json.error]).toEqual([400, 'Email is too long (50 characters at most)']);
    }
    for (const extra of [{ username: 'u'.repeat(51) }, { user_fname: 'f'.repeat(21) }, { user_lname: 'l'.repeat(51) }]) {
      expect((await profile(extra)).status).toBe(400);
    }
    for (const extra of [{ username: '   ' }, { email: '   ' }]) {
      expect((await profile(extra)).json.error).toBe('First name, last name, username, and email are required');
    }
    expect(db.updates).toEqual([]);
    expect(db.audits).toEqual([]);                             // …and none of it spent a password try

    const moved = await profile({ email: '  ' + 'y'.repeat(33) + '@home.example.te  ', username: '  staff.person ', current_password: PW });
    expect(moved.status).toBe(200);
    expect(db.users[7].email).toBe('y'.repeat(33) + '@home.example.te');     // exactly 50, trimmed
    expect(db.users[7].username).toBe('staff.person');
    expect(db.audits[0].details.to).toBe(db.users[7].email);                  // the audit row names what was stored
  });

  test('a new address must be one plain address — refused before the password is looked at', async () => {
    for (const email of ['me@home.example.test, you@home.example.test', 'Me <me@home.example.test>', 'me@home', 'not an address', 'me@home.example.test\nbcc: x@y.test']) {
      for (let i = 0; i < 3; i++) {
        const r = await profile({ email, current_password: 'not it' });
        expect([r.status, r.json.code]).toEqual([400, 'bad_address']);
      }
    }
    expect(db.audits).toEqual([]);
    expect(db.updates).toEqual([]);
    expect((await profile({ email: HOME, current_password: PW })).status).toBe(200);   // fifteen refusals spent nothing
  });

  test('a new address with no password → 400 password_required; a password that is not text is the same; nothing written', async () => {
    for (const current_password of [undefined, '', ['x'], { length: 9 }, 7]) {
      const r = await profile({ email: HOME, current_password });
      expect([r.status, r.json.code]).toEqual([400, 'password_required']);
    }
    expect(db.updates).toEqual([]);
    expect(db.users[7].email).toBe('staff.person@4lsg.com');
  });

  test('a wrong password → 403 (never the 401 the shell reads as an expired sign-in), audited, nothing written', async () => {
    const r = await profile({ email: HOME, current_password: 'not it' });
    expect([r.status, r.json.code]).toEqual([403, 'bad_password']);
    expect(db.updates).toEqual([]);
    expect(db.audits.map((a) => [a.tool, a.userId, a.status, a.details])).toEqual([['users', 7, 'email_change_refused', { reason: 'bad_password' }]]);
    expect(db.audits[0].raw).not.toContain('not it');
    await flush();
    expect(mail).not.toHaveBeenCalled();
  });

  test('the right password: written, the pending reset link dies, one audit row, the OLD address and IT are told — never the new one', async () => {
    const r = await profile({ email: HOME, current_password: PW });
    expect(r.status).toBe(200);
    expect(r.json.user.email).toBe(HOME);
    expect(r.text).not.toContain(HASH);
    expect(db.updates).toHaveLength(1);
    expect(db.credentialWrites).toEqual([{ user: 7, values: { reset_token: null, reset_expires: null }, bump: false }]);
    expect(db.updates[0].params).not.toContain(PW);
    expect(db.users[7].reset_token).toBe(null);
    expect(db.audits.map((a) => [a.tool, a.userId, a.status, a.details])).toEqual([['users', 7, 'email_changed', { from: 'staff.person@4lsg.com', to: HOME }]]);
    expect(db.audits[0].raw).not.toContain(PW);
    await flush();
    expect(sentTo()).toEqual(['it.desk@mail.example.test', 'staff.person@4lsg.com']);
    for (const c of mail.mock.calls) {
      expect(c[1].from).toBe('robot@mail.example.test');
      expect(c[1].text).toContain(HOME);
      expect(c[1].text).toContain('"staff.person"');
      expect(Object.keys(c[1]).sort()).toEqual(['from', 'purpose', 'sent_by', 'subject', 'text', 'to']);   // no cc, no bcc
      expect(c[1].purpose).toBe('reply');   // a security notice is not held for a closed day (services/sendGate.js)
    }
  });

  test('a notice that cannot be sent does not undo or fail the change', async () => {
    mail.mockRejectedValue(new Error('relay down'));
    expect((await profile({ email: HOME, current_password: PW })).status).toBe(200);
    await flush();
    mail.mockImplementation(() => { throw new Error('boom'); });
    expect((await profile({ email: 'second@home.example.test', current_password: PW })).status).toBe(200);
    expect(db.users[7].email).toBe('second@home.example.test');
  });

  test('only as yourself: a View-as session is refused whatever the password, and no try is spent', async () => {
    for (const extra of [{ view_as: true, view_as_mode: 'live', act: { sub: 6, username: 'root.person' } }, { view_as: true, view_as_mode: 'readonly', act: { sub: 6, username: 'root.person' } }, { view_as: true }]) {
      for (let i = 0; i < 4; i++) {
        const r = await profile({ email: HOME, current_password: i ? 'guess' : PW }, { token: login(7, extra) });
        expect(r.status).toBe(403);
        expect(r.json.code).not.toBe('bad_password');
      }
    }
    expect(db.updates.filter((u) => u.params.includes(HOME))).toEqual([]);
    expect(db.users[7].email).toBe('staff.person@4lsg.com');
    expect((await profile({ email: HOME, current_password: PW })).status).toBe(200);     // twelve refusals spent nothing
  });

  test('some other mistake in the form is answered first and spends no password try', async () => {
    for (let i = 0; i < 11; i++) {
      const r = await profile({ email: HOME, current_password: 'not it', default_email: 'nobody@nowhere.example.test' });
      expect([r.status, r.json.error]).toEqual([400, 'Default email must be one of the configured sending addresses']);
    }
    expect(db.audits).toEqual([]);
    expect((await profile({ email: HOME, current_password: PW, default_email: 'ops@4lsg.com' })).status).toBe(200);
  });

  test('the four required fields are text: an array or object is a 400 before the row is read', async () => {
    for (const extra of [{ username: ['staff.person'] }, { email: [HOME] }, { user_fname: { a: 1 } }, { user_lname: [0] }]) {
      const r = await profile({ current_password: PW, ...extra });
      expect(r.status).toBe(400);
    }
    expect(db.updates).toEqual([]);
  });
});

describe('a superuser\'s staff address (R7)', () => {
  const rootProfile = (extra) => profile(extra, { token: login(6) }, 6);

  test('no recovery address: a move to another address the firm reads is refused, nothing written; a move outside is fine', async () => {
    for (const email of [INSIDE, 'shared@mail.example.test', 'anyone@mail.example.test']) {
      const r = await rootProfile({ email, current_password: PW });
      expect([r.status, r.json.code]).toEqual([400, 'reset_address']);
      expect(r.json.error).toMatch(/Password recovery/);
    }
    expect(db.updates).toEqual([]);
    expect((await rootProfile({ email: 'root@home.example.test', current_password: PW })).status).toBe(200);
  });

  test('with an outside recovery address the staff address may be any', async () => {
    db.users[6].recovery_email = HOME;
    expect((await rootProfile({ email: INSIDE, current_password: PW })).status).toBe(200);
    expect(db.users[6].email).toBe(INSIDE);
  });

  test('ordinary staff are not held to it', async () => {
    expect((await profile({ email: INSIDE, current_password: PW })).status).toBe(200);
  });

  test('the rule is asked only of someone who has shown the password', async () => {
    const r = await rootProfile({ email: INSIDE, current_password: 'not it' });
    expect([r.status, r.json.code]).toEqual([403, 'bad_password']);
  });
});

describe('POST /api/auth/change-password', () => {
  test('a wrong current password → 403, audited, nothing written', async () => {
    const r = await changePw({ current_password: 'not it' });
    expect([r.status, r.json.error]).toEqual([403, 'Current password is incorrect']);
    expect(db.updates).toEqual([]);
    expect(db.audits.map((a) => [a.tool, a.userId, a.status, a.details])).toEqual([['users', 7, 'password_change_refused', { reason: 'bad_password' }]]);
    expect(db.audits[0].raw).not.toContain('not it');
  });

  test('the password moved while this change was being made: 409, nothing written, not audited as changed', async () => {
    db.users[7].password_version = 3;
    const before = db.users[7].password_hash;
    db.beforeLock = (u) => { u.password_version += 1; };            // another change finished while this one hashed
    const r = await changePw();
    expect([r.status, r.json.error]).toEqual([409, 'Your password was changed while this was in progress. Sign in again and retry.']);
    expect([db.credentialWrites, db.users[7].password_hash === before]).toEqual([[], true]);
    expect(db.audits.map((a) => a.status)).toEqual([]);
  });

  test('the right one: the new hash is stored, a pending reset link dies, one audit row that holds neither password', async () => {
    db.users[7].password_version = 3;
    const r = await changePw();
    expect(r.status).toBe(200);
    expect(db.credentialWrites.map((w) => [w.user, w.bump, w.values.reset_token, w.values.reset_expires])).toEqual([[7, true, null, null]]);
    expect(db.users[7].password_version).toBe(4);
    expect(await bcrypt.compare('a new password', db.users[7].password_hash)).toBe(true);
    expect(db.users[7].reset_token).toBe(null);
    expect(db.audits.map((a) => [a.tool, a.userId, a.status])).toEqual([['users', 7, 'password_changed']]);
    expect(db.audits[0].raw).not.toContain(PW);
    expect(db.audits[0].raw).not.toContain('a new password');
  });

  test('only as yourself: a View-as session is refused, right password or wrong, and spends none of the owner\'s tries', async () => {
    for (const extra of [{ view_as: true, view_as_mode: 'live', act: { sub: 6, username: 'root.person' } }, { view_as: true }]) {
      for (let i = 0; i < 6; i++) {
        const r = await changePw({ current_password: i ? 'guess' : PW }, { token: login(7, extra) });
        expect(r.status).toBe(403);   // a read-only View-as is stopped by the gate; a LIVE one by the route
        if (extra.view_as_mode === 'live') expect(r.json.error).toBe('A password can be changed only by its owner, signed in as themselves.');
      }
    }
    expect(db.updates).toEqual([]);
    expect(db.audits).toEqual([]);
    expect((await changePw()).status).toBe(200);
  });

  test('ten tries in fifteen minutes, then 429 — the right password included; someone else is not stopped', async () => {
    for (let i = 0; i < 10; i++) expect((await changePw({ current_password: 'nope' })).status).toBe(403);
    expect((await changePw()).status).toBe(429);
    expect(db.updates).toEqual([]);
    expect((await changePw({}, { token: login(6) })).status).toBe(200);
  });
});

describe('one budget for the three routes that ask for the current password', () => {
  test('wrong tries on any of them count together: 4 + 3 + 3, then each of the three says wait', async () => {
    for (let i = 0; i < 4; i++) expect((await profile({ email: HOME, current_password: 'nope' })).status).toBe(403);
    for (let i = 0; i < 3; i++) expect((await changePw({ current_password: 'nope' })).status).toBe(403);
    for (let i = 0; i < 3; i++) expect((await recovery({ current_password: 'nope' })).status).toBe(403);
    expect((await profile({ email: HOME, current_password: PW })).status).toBe(429);
    expect((await changePw()).status).toBe(429);
    expect((await recovery()).status).toBe(429);
    expect(db.updates).toEqual([]);
    expect(db.audits).toHaveLength(10);
  });
});

// MCP OAuth P1a-4 (lib/mcpOauthUserRevoke.js). Real statements: tests/mcpOauthP1a4.mysql.test.js.
describe('a changed password ends the AI-app connections made under the old one', () => {
  const seed = () => db.grants.push(
    { id: 21, user_id: 7, revoked_at: null }, { id: 22, user_id: 6, revoked_at: null }, { id: 23, user_id: 7, revoked_at: null });
  const state = () => db.grants.map((g) => [g.id, g.revoked_reason || null, g.revoked_by ?? null]);
  const ended = () => db.audits.filter((a) => a.status === 'grants_revoked');

  test('the caller\'s own, before the password is written, and audited', async () => {
    seed();
    const r = await changePw({});
    expect(r.status).toBe(200);
    expect(state()).toEqual([[21, 'password_change', 7], [22, null, null], [23, 'password_change', 7]]);
    expect(db.order).toEqual(['credentials', 'grants:7']);   // one transaction: the hash first, then the connections
    expect(db.tx).toEqual({ begun: 1, committed: 1, rolledBack: 0 });
    expect(ended().map((a) => [a.tool, a.userId, a.details])).toEqual([['mcpOauth', 7, { reason: 'password_change', user: 7, grants: [21, 23] }]]);
  });

  test('a wrong current password ends nothing; no connections → no audit row', async () => {
    seed();
    expect((await changePw({ current_password: 'not it' })).status).toBe(403);
    expect([state().filter((g) => g[1]).length, db.order]).toEqual([0, []]);
    db.grants.length = 0;
    expect((await changePw({})).status).toBe(200);
    expect(ended()).toEqual([]);
  });

  test('the connections cannot be ended → the old password stands', async () => {
    seed();
    db.g.failNext = new Error('db down');
    expect((await changePw({})).status).toBe(500);
    // the hash was written inside the transaction that failed: rolled back with it (this fake cannot undo; the real engine: tests/mcpOauthP1a4.mysql.test.js)
    expect([db.order, db.tx]).toEqual([['credentials', 'grants:7'], { begun: 1, committed: 0, rolledBack: 1 }]);
    expect(db.audits.filter((a) => a.status === 'password_changed')).toEqual([]);
  });
});

// What the save answers with is what it read: a users column is either in PROFILE_COLUMNS or left out here, by name.
test('the save reads every users column but the recovery address, the password version and the credentials', () => {
  const lines = require('fs').readFileSync(require('path').join(__dirname, '..', 'ref', 'database.sql'), 'utf8').split('\n');
  const at = lines.findIndex((l) => l.startsWith('CREATE TABLE `users`'));
  const cols = [];
  for (let i = at + 1; /^ {2}`/.test(lines[i]); i++) cols.push(/^ {2}`(\w+)`/.exec(lines[i])[1]);
  // ai_as_staff: the "show as staff" switch of an AI user (ref/MCP_OAUTH_DESIGN.md); not part of a person's own profile.
  const OUT = ['recovery_email', 'password_version', 'ai_as_staff', ...require('../lib/userSecrets').SECRET_COLUMNS];
  expect(cols.length).toBeGreaterThan(25);
  expect(cols.filter((c) => !OUT.includes(c)).sort()).toEqual([...PROFILE_COLUMNS].sort());
  expect(PROFILE_COLUMNS.filter((c) => OUT.includes(c))).toEqual([]);
});
