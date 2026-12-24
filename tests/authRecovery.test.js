// tests/authRecovery.test.js
//
/**
 * The recovery address (routes/auth.recovery.js, lib/resetAddress.js) and the
 * forgotten-password mail that follows it (routes/auth.password.js).
 *
 * The REAL routers behind the REAL staff gate (a JWT signed here with a
 * throwaway secret) and real bcrypt; the database is a scripted fake that
 * THROWS on any statement it was not told about; services/emailService is
 * spied. Held here:
 *   - only the person themselves: no login, no machine key, no View-as, no
 *     disabled user — and never without their CURRENT password, checked
 *     before anything else is said;
 *   - the address is one plain address YisraCase does not read; a superuser
 *     on a firm staff address may not remove theirs;
 *   - a NEW address counts only once the code mailed to it is entered: until
 *     then nothing that reads users.recovery_email changes; the code is one
 *     use, five tries, an hour, kept only as a hash, and the person's own;
 *   - a change is audited and told to the staff address, the reset's old
 *     home and IT — the new address gets only its code;
 *   - a wrong password is 403, never 401 (the shell reads 401 as signed out);
 *   - /auth/forgot-password mails the recovery address when one is set, else
 *     the staff address, and answers the same either way.
 *
 * Every address, name and id here is made up (example.test); 4lsg.com stands
 * for "a firm domain", as in the other suites.
 */
'use strict';

process.env.JWT_SECRET = 'auth-recovery-test-secret';
process.env.JWT_VERSION = '1';

jest.setTimeout(20000);

const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcrypt');

const PW = 'correct horse';
const HASH = bcrypt.hashSync(PW, 4);
const HOME = 'staff.person@home.example.test';

let server; let base; let db; let mail;

function makeDb() {
  const d = {
    audits: [], statements: [], mailboxes: ['shared@mail.example.test'], writes: [], synced: [], pending: {},
    users: {
      6: { user: 6, username: 'root.person', user_auth: 'authorized', roles: 'it,admin,su', email: 'root.person@4lsg.com', recovery_email: null, password_hash: HASH },
      7: { user: 7, username: 'staff.person', user_auth: 'authorized', roles: 'staff', email: 'staff.person@4lsg.com', recovery_email: null, password_hash: HASH },
      8: { user: 8, username: 'gone.person', user_auth: 'disabled', roles: 'staff', email: 'gone.person@4lsg.com', recovery_email: null, password_hash: HASH },
      9: { user: 9, username: 'nohash.person', user_auth: 'authorized', roles: 'staff', email: 'nohash@outside.example.test', recovery_email: null, password_hash: null },
    },
    async query(sql, params = []) {
      const f = String(sql).replace(/\s+/g, ' ').trim();
      d.statements.push(f);
      if (f === 'SELECT user, username, user_auth, roles, email, recovery_email, password_hash FROM users WHERE user = ?') return [d.users[params[0]] ? [{ ...d.users[params[0]] }] : [], []];
      if (f === 'UPDATE users SET recovery_email = ?, reset_token = NULL, reset_expires = NULL WHERE user = ?') { d.writes.push([...params]); Object.assign(d.users[params[1]], { recovery_email: params[0], reset_token: null }); return [{ affectedRows: 1 }, []]; }
      if (f === require('../lib/userSecrets').SYNC_SQL) { d.synced.push(params[0]); return [{ affectedRows: 1 }, []]; }   // the copy itself is the .mysql twin's
      // user_recovery_pending — an address asked for and not yet confirmed. (Its clock and its SQL are the .mysql twin's;
      // here a row is live until a test says otherwise with `expired`.)
      const live = (id, max) => { const p = d.pending[id]; return p && !p.expired && p.tries < max ? p : null; };
      if (f === 'SELECT address, expires_at FROM user_recovery_pending WHERE user = ? AND expires_at > UTC_TIMESTAMP() AND tries < ?') { const p = live(params[0], params[1]); return [p ? [{ address: p.address, expires_at: p.expires_at }] : [], []]; }
      if (f === 'INSERT INTO user_recovery_pending (user, address, code_hash, tries, expires_at) VALUES (?, ?, ?, 0, UTC_TIMESTAMP() + INTERVAL 60 MINUTE) ON DUPLICATE KEY UPDATE address = VALUES(address), code_hash = VALUES(code_hash), tries = 0, expires_at = VALUES(expires_at), created_at = UTC_TIMESTAMP()') {
        d.pending[params[0]] = { address: params[1], code_hash: params[2], tries: 0, expires_at: new Date(Date.now() + 3600e3).toISOString() }; return [{ affectedRows: 1 }, []];
      }
      if (f === 'UPDATE user_recovery_pending SET tries = tries + 1 WHERE user = ? AND expires_at > UTC_TIMESTAMP() AND tries < ?') { const p = live(params[0], params[1]); if (p) p.tries += 1; return [{ affectedRows: p ? 1 : 0 }, []]; }
      if (f === 'SELECT password_version FROM users WHERE user = ?') return [d.users[params[0]] ? [{ password_version: d.users[params[0]].password_version || 0 }] : [], []];
      if (f === 'DELETE FROM user_recovery_pending WHERE expires_at < UTC_TIMESTAMP() - INTERVAL 1 DAY') { for (const [k, p] of Object.entries(d.pending)) if (p.longDead) delete d.pending[k]; return [{}, []]; }
      if (f === 'DELETE FROM user_recovery_pending WHERE user = ? AND (expires_at <= UTC_TIMESTAMP() OR tries >= ?)') { const p = d.pending[params[0]]; if (p && (p.expired || p.tries >= params[1])) delete d.pending[params[0]]; return [{}, []]; }
      if (f === 'SELECT address, code_hash FROM user_recovery_pending WHERE user = ?') { const p = d.pending[params[0]]; return [p ? [{ address: p.address, code_hash: p.code_hash }] : [], []]; }
      if (f === 'DELETE FROM user_recovery_pending WHERE user = ? AND code_hash = ?') { const p = d.pending[params[0]]; const hit = !!p && p.code_hash === params[1]; if (hit) delete d.pending[params[0]]; return [{ affectedRows: hit ? 1 : 0 }, []]; }
      if (f === 'DELETE FROM user_recovery_pending WHERE user = ?') { const had = !!d.pending[params[0]]; delete d.pending[params[0]]; return [{ affectedRows: had ? 1 : 0 }, []]; }
      if (f === 'SELECT 1 FROM mailboxes WHERE address = ? LIMIT 1') return [d.mailboxes.includes(params[0]) ? [{ 1: 1 }] : [], []];
      if (f === 'SELECT 1 FROM mailboxes WHERE domain = ? LIMIT 1') return [d.mailboxes.some((m) => m.endsWith('@' + params[0])) ? [{ 1: 1 }] : [], []];
      if (f.startsWith('INSERT INTO admin_audit_log')) { d.audits.push({ tool: params[0], userId: params[1], status: params[5], details: JSON.parse(params[10]), raw: JSON.stringify(params) }); return [{}, []]; }
      if (/^INSERT INTO jwt_api_audit_log/.test(f)) return [{}, []];
      // routes/auth.password.js
      if (f === 'SELECT user, username, email, recovery_email FROM users WHERE username = ? OR email = ? LIMIT 1') {
        const u = Object.values(d.users).find((x) => x.username === params[0] || x.email === params[1]);
        return [u ? [{ user: u.user, username: u.username, email: u.email, recovery_email: u.recovery_email }] : [], []];
      }
      if (f === 'UPDATE users SET reset_token = ?, reset_expires = ? WHERE user = ? AND recovery_email <=> ? AND email <=> ?') {
        if (d.beforeTokenWrite) d.beforeTokenWrite();          // a change landing between the route's read and this write
        const u = d.users[params[2]];
        const same = (a, b) => (a == null && b == null) || (a != null && b != null && String(a).toLowerCase() === String(b).toLowerCase());   // <=> on a _ci column
        if (!same(u.recovery_email, params[3]) || !same(u.email, params[4])) return [{ affectedRows: 0 }, []];
        u.reset_token = params[0];
        return [{ affectedRows: 1 }, []];
      }
      throw new Error('unexpected SQL: ' + f.slice(0, 100));
    },
    // a transaction's connection: the same scripted database (a rollback is the .mysql twin's subject)
    getConnection: async () => ({ beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release() {}, destroy() {}, query: (sql, params) => d.query(sql, params) }),
  };
  return d;
}

const login = (sub = 7, extra = {}) => jwt.sign(
  { sub, username: db.users[sub] ? db.users[sub].username : 'nobody', user_type: 1, user_auth: 'authorized', roles: ['staff'], aud: 'staff', ver: 1, ...extra },
  process.env.JWT_SECRET, { expiresIn: '1h' });

beforeEach(async () => {
  jest.resetModules();
  db = makeDb();
  const firmConfig = require('../lib/firmConfig');
  const realCfg = firmConfig.cfg;
  jest.spyOn(firmConfig, 'cfg').mockImplementation((k) => ({ email_automations: 'robot@mail.example.test', email_it: 'it.desk@mail.example.test', app_url: 'https://app.example.test' }[k] ?? realCfg(k)));
  mail = jest.spyOn(require('../services/emailService'), 'sendEmail').mockResolvedValue({});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.db = db; next(); });
  app.use(require('../routes/auth.recovery'));
  app.use(require('../routes/auth.password'));
  app.use((err, _req, res, _next) => { res.status(500).json({ error: String(err && err.message) }); });
  await new Promise((r) => { server = http.createServer(app).listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
afterEach(async () => { jest.restoreAllMocks(); await new Promise((r) => server.close(r)); });

async function call(method, p, body, { token = login(), headers = {} } = {}) {
  const r = await fetch(base + p, {
    method, redirect: 'manual', signal: AbortSignal.timeout(8000),
    headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch (_) { /* not json */ }
  return { status: r.status, headers: r.headers, json, text };
}
const show = (o) => call('GET', '/api/auth/recovery-email', undefined, o);
// ask = the first step alone (with the password); confirm = the second (the mailed code); save = both, as a person does it.
const ask = (body, o) => call('POST', '/api/auth/recovery-email', { recovery_email: HOME, current_password: PW, ...body }, o);
const confirm = (code, o) => call('POST', '/api/auth/recovery-email/confirm', { code }, o);
const codeMails = () => mail.mock.calls.filter((c) => /^Confirm your YisraCase/.test(c[1].subject));
const lastCode = () => { const m = codeMails().pop(); const hit = m && /([A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4})/.exec(m[1].text); return hit ? hit[1] : null; };
async function save(body, o) {
  const n = codeMails().length;
  const r = await ask(body, o);
  if (r.status !== 200 || !r.json.sent || codeMails().length === n) return r;   // refused, removed, or no change: one step
  return confirm(lastCode(), o);
}
const sentTo = () => mail.mock.calls.map((c) => c[1].to).sort();

describe('GET /api/auth/recovery-email', () => {
  test('a firm staff address and no recovery address: the reset goes to firm mail, and a superuser is told one is required', async () => {
    expect((await show()).json).toEqual({ status: 'ok', recovery_email: null, resetTo: 'staff.person@4lsg.com', resetVia: 'staff', inside: true, required: false, pending: null });
    expect((await show({ token: login(6) })).json).toMatchObject({ resetVia: 'staff', inside: true, required: true });
  });

  test('one set: it is where the reset goes, and that is outside', async () => {
    db.users[7].recovery_email = HOME;
    const r = await show();
    expect(r.json).toEqual({ status: 'ok', recovery_email: HOME, resetTo: HOME, resetVia: 'recovery', inside: false, required: false, pending: null });
    expect(r.headers.get('cache-control')).toBe('no-store');
  });

  test('no address at all: nothing can be mailed', async () => {
    db.users[7].email = null;
    expect((await show()).json).toMatchObject({ resetTo: null, resetVia: 'none', inside: false });
  });

  test('the password hash never leaves', async () => {
    db.users[7].recovery_email = HOME;
    for (const r of [await show(), await save({ recovery_email: 'other@home.example.test' })]) {
      expect(r.text).not.toContain(HASH);
      expect(Object.keys(r.json)).not.toContain('password_hash');
    }
  });
});

describe('who may', () => {
  test('no login, or a machine key: refused by the staff gate before the handler', async () => {
    expect((await show({ token: null })).status).toBe(401);
    expect((await save({}, { token: null })).status).toBe(401);
    expect((await save({}, { token: null, headers: { 'x-api-key': 'yck_not_a_real_key' } })).status).toBe(401);   // secret-scan: allow
    expect(db.writes).toEqual([]);
  });

  test('View-as in every form is refused, to read and to write: only as yourself', async () => {
    for (const extra of [{ view_as: true, view_as_mode: 'readonly', act: { sub: 6, username: 'root.person' } }, { view_as: true, view_as_mode: 'live', act: { sub: 6, username: 'root.person' } }, { view_as: true, act: 'nobody' }, { view_as: true }]) {
      const token = login(7, extra);
      expect((await show({ token })).status).toBe(403);
      expect((await save({}, { token })).status).toBe(403);
    }
    const live = login(7, { view_as: true, view_as_mode: 'live', act: { sub: 6, username: 'root.person' } });
    expect((await show({ token: live })).json.code).toBe('not_as_someone_else');
    expect((await save({}, { token: live })).json.code).toBe('not_as_someone_else');
    expect(db.writes).toEqual([]);
    expect(db.statements.filter((q) => q.startsWith('SELECT user, username')).length).toBe(0);
  });

  test('a user disabled since their login, or gone: the ROW decides', async () => {
    for (const sub of [8, 99]) {
      expect((await show({ token: login(sub) })).json.code).toBe('not_authorized');
      expect((await save({}, { token: login(sub) })).json.code).toBe('not_authorized');
    }
    expect(db.writes).toEqual([]);
  });

  test('the user is the login\'s — a body naming someone else changes nothing for them', async () => {
    expect((await save({ user: 6, userId: 6, id: 6 })).status).toBe(200);
    expect(db.writes).toEqual([[HOME, 7]]);
    expect(db.users[6].recovery_email).toBe(null);
  });
});

describe('the current password', () => {
  test('missing, empty or not text: 400 and nothing is written', async () => {
    for (const current_password of [undefined, '', null, 5, ['x'], { a: 1 }]) {
      const r = await save({ current_password });
      expect([r.status, r.json.code]).toEqual([400, 'password_required']);
    }
    expect(db.writes).toEqual([]);
  });

  test('wrong: 403 bad_password (never 401), audited, nothing written, nobody mailed', async () => {
    const r = await save({ current_password: PW + 'x' });
    expect([r.status, r.json.code]).toEqual([403, 'bad_password']);
    expect(db.writes).toEqual([]);
    expect(db.audits.map((a) => [a.tool, a.userId, a.status, a.details.reason])).toEqual([['users', 7, 'recovery_email_refused', 'bad_password']]);
    expect(mail).not.toHaveBeenCalled();
  });

  test('it is checked FIRST: a wrong password learns nothing about the address it sent', async () => {
    for (const recovery_email of ['staff.person@4lsg.com', 'not an address', HOME, '']) {
      const r = await save({ recovery_email, current_password: 'nope' }, { token: login(6) });
      expect([r.status, r.json.code]).toEqual([403, 'bad_password']);
    }
  });

  test('an account with no password hash cannot set one', async () => {
    const r = await save({}, { token: login(9) });
    expect([r.status, r.json.code]).toEqual([403, 'bad_password']);
    expect(db.writes).toEqual([]);
  });

  test('ten tries in fifteen minutes, then 429 — the right password included; someone else is not stopped', async () => {
    for (let i = 0; i < 10; i++) expect((await save({ current_password: 'nope' })).status).toBe(403);
    const over = await save();
    expect([over.status, over.json.code]).toEqual([429, 'slow_down']);
    expect(db.writes).toEqual([]);
    expect((await save({ recovery_email: 'root@home.example.test' }, { token: login(6) })).status).toBe(200);
  });

  test('no answer of the route is a 401 or a redirect, and the password is never logged or audited', async () => {
    const src = fs.readFileSync(path.join(__dirname, '../routes/auth.recovery.js'), 'utf8').replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
    expect(src).not.toMatch(/status\(\s*401\s*\)|fail\(res,\s*401/);
    expect(src).not.toMatch(/\.redirect\(/);
    await save();
    await save({ current_password: 'a wrong one' });
    expect(db.audits.map((a) => a.status)).toEqual(['recovery_email_requested', 'recovery_email_set', 'recovery_email_refused']);
    for (const a of db.audits) { expect(a.raw).not.toContain(PW); expect(a.raw).not.toContain('a wrong one'); }
  });
});

describe('the address', () => {
  test('set: stored trimmed and lower-cased, audited, and the answer says where a reset goes now', async () => {
    const r = await save({ recovery_email: '  Staff.Person@Home.Example.test ' });
    expect(r.json).toEqual({ status: 'ok', changed: true, recovery_email: HOME, resetTo: HOME, resetVia: 'recovery', inside: false, required: false, pending: null });
    expect(db.writes).toEqual([[HOME, 7]]);
    expect(db.audits.map((a) => [a.tool, a.userId, a.status, a.details])).toEqual([
      ['users', 7, 'recovery_email_requested', { had_one: false, address: HOME }],
      ['users', 7, 'recovery_email_set', { had_one: false, address: HOME, confirmed: true }]]);
  });

  const INSIDE = [['a firm domain', 'me@4lsg.com'], ['a subdomain of one', 'me@mail.4lsg.com'], ['a YisraCase mailbox', 'shared@mail.example.test'],
    ['another address on a mailbox\'s domain (a catch-all)', 'anyone@mail.example.test'], ['a firm domain in capitals', 'ME@4LSG.COM']];
  test.each(INSIDE)('%s is refused for everyone — the field exists to leave firm mail', async (_n, recovery_email) => {
    for (const sub of [6, 7]) {
      const r = await save({ recovery_email }, { token: login(sub) });
      expect([r.status, r.json.code]).toEqual([400, 'inside_address']);
    }
    expect(db.writes).toEqual([]);
  });

  test.each([['two addresses', 'a@home.example.test, b@home.example.test'], ['a display name', 'Me <me@home.example.test>'], ['a stray semicolon', 'me@home.example.test;'],
    ['no domain dot', 'me@localhost'], ['a trailing dot', 'me@home.example.test.'], ['not an address', 'not an address'], ['a control character', 'me\u0000x@home.example.test'], ['a quoted local part', '"me"@home.example.test'], ['a non-ASCII local part', 'mé@home.example.test'], ['too long', `${'a'.repeat(250)}@home.example.test`]])(
    '%s is not one plain address: 400', async (_n, recovery_email) => {
      const r = await save({ recovery_email });
      expect([r.status, r.json.code]).toEqual([400, 'bad_address']);
      expect(db.writes).toEqual([]);
    });

  test('not text: 400', async () => {
    for (const recovery_email of [5, ['a@home.example.test'], { a: 1 }, true]) {
      expect((await save({ recovery_email })).json.code).toBe('bad_request');
    }
    expect(db.writes).toEqual([]);
  });

  test('a reset link already sent dies with the change — it was mailed to the reset\'s OLD home', async () => {
    db.users[7].reset_token = 'AnOutstandingLink00001';
    expect((await save()).status).toBe(200);
    expect(db.users[7].reset_token).toBe(null);
  });

  test('the same address again: no write, no audit, no mail', async () => {
    db.users[7].recovery_email = HOME;
    expect((await save()).json).toMatchObject({ changed: false, recovery_email: HOME });
    expect([db.writes, db.audits]).toEqual([[], []]);
    expect(mail).not.toHaveBeenCalled();
  });

  test('removed with an empty string, null, or blanks: stored NULL, audited as cleared', async () => {
    for (const v of ['', null, '   ']) {
      db.users[7].recovery_email = HOME; db.writes.length = 0; db.audits.length = 0;
      const r = await save({ recovery_email: v });
      expect(r.json).toMatchObject({ changed: true, recovery_email: null, resetVia: 'staff', inside: true });
      expect(db.writes).toEqual([[null, 7]]);
      expect(db.audits.map((a) => [a.status, a.details])).toEqual([['recovery_email_cleared', { had_one: true, address: null }]]);
    }
  });

  test('a superuser on a firm staff address may change theirs but not remove it; on an outside staff address they may', async () => {
    db.users[6].recovery_email = 'root@home.example.test';
    const t = { token: login(6) };
    const r = await save({ recovery_email: '' }, t);
    expect([r.status, r.json.code]).toEqual([400, 'needed']);
    expect(db.writes).toEqual([]);
    expect((await save({ recovery_email: 'root2@home.example.test' }, t)).status).toBe(200);
    db.users[6].email = 'root.person@outside.example.test';
    expect((await save({ recovery_email: '' }, t)).json).toMatchObject({ changed: true, recovery_email: null, inside: false });
  });

  test('a token CLAIMING su does not make the rule apply, and staff may always remove theirs', async () => {
    db.users[7].recovery_email = HOME;
    expect((await save({ recovery_email: '' }, { token: login(7, { roles: ['staff', 'su'] }) })).status).toBe(200);
  });
});

describe('a new address counts only once its code is entered', () => {
  const crypto = require('crypto');

  test('asked for: nothing that reads the address changes — the row, where a reset goes, a reset link already out', async () => {
    db.users[7].recovery_email = 'old@home.example.test';
    db.users[7].reset_token = 'a-link-already-mailed';
    const r = await ask();
    expect(r.json).toMatchObject({ status: 'ok', changed: false, sent: true, recovery_email: 'old@home.example.test', resetTo: 'old@home.example.test', resetVia: 'recovery' });
    expect(r.json.pending.address).toBe(HOME);
    expect([db.writes, db.users[7].recovery_email, db.users[7].reset_token]).toEqual([[], 'old@home.example.test', 'a-link-already-mailed']);
    expect((await show()).json.pending.address).toBe(HOME);
    // the forgotten-password mail still goes to the old home
    mail.mockClear();
    await call('POST', '/auth/forgot-password', { identifier: 'staff.person' }, { token: null });
    await new Promise((res) => setTimeout(res, 20));
    expect(mail.mock.calls.map((c) => c[1].to)).not.toContain(HOME);
  });

  test('the code is stored only as a hash bound to the person, and is twelve characters no one mistakes', async () => {
    await ask();
    const typed = lastCode();
    const bare = typed.replace(/-/g, '');
    expect(bare).toMatch(/^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{12}$/);
    expect(db.pending[7].code_hash).toBe(crypto.createHash('sha256').update(`recovery:7:${bare}`).digest('hex'));
    expect(JSON.stringify([db.pending, db.audits])).not.toContain(bare);
    expect(JSON.stringify(db.audits)).not.toContain(typed);
    await ask({ recovery_email: 'second@home.example.test' });
    expect(lastCode()).not.toBe(typed);                    // a new request, a new code
  });

  test('entered as typed — lower case, spaces, no dashes — it takes effect: written once, the old link dies, the request is gone', async () => {
    db.users[7].reset_token = 'a-link-already-mailed';
    await ask();
    const typed = lastCode();
    const r = await confirm(`  ${typed.toLowerCase().replace(/-/g, ' ')} `);
    expect([r.status, r.json.changed, r.json.recovery_email, r.json.pending]).toEqual([200, true, HOME, null]);
    expect([db.writes, db.users[7].reset_token, db.pending[7]]).toEqual([[[HOME, 7]], null, undefined]);
    // one use
    const again = await confirm(typed);
    expect([again.status, again.json.code]).toEqual([400, 'no_request']);
    expect(db.writes).toHaveLength(1);
  });

  test.each([['nothing', undefined], ['empty', ''], ['too short', 'ABCD-EFGH'], ['a letter the codes never use', 'ABCD-EFGH-IJKL'], ['a list', ['ABCDEFGHJKMN']], ['a number', 123456789012], ['an object', { $ne: null }], ['very long', 'A'.repeat(5000)]])(
    'a code that is %s is a 400 and is not counted as a try', async (_n, code) => {
      await ask();
      const r = await confirm(code);
      expect([r.status, r.json.code]).toEqual([400, 'bad_code']);
      expect([db.pending[7].tries, db.writes]).toEqual([0, []]);
    });

  test('a wrong code: 403 (never 401), audited, nothing written; five tries and the request is dead — the right code included', async () => {
    await ask();
    const typed = lastCode();
    const wrong = typed[0] === 'A' ? 'B' + typed.slice(1) : 'A' + typed.slice(1);
    for (let i = 0; i < 5; i++) {
      const r = await confirm(wrong);
      expect([i, r.status, r.json.code]).toEqual([i, 403, 'bad_code']);
    }
    expect(db.audits.filter((a) => a.status === 'recovery_email_refused').map((a) => a.details)).toEqual(Array(5).fill({ reason: 'bad_code' }));
    const r = await confirm(typed);
    expect([r.status, r.json.code]).toEqual([400, 'no_request']);
    expect([db.writes, (await show()).json.pending, db.pending[7]]).toEqual([[], null, undefined]);   // dead, and deleted
    // asking again starts over
    await ask();
    expect((await confirm(lastCode())).status).toBe(200);
  });

  test('an expired request, or none: 400 no_request', async () => {
    expect((await confirm('ABCD-EFGH-JKMN')).json.code).toBe('no_request');
    await ask();
    db.pending[7].expired = true;
    const r = await confirm(lastCode());
    expect([r.status, r.json.code, db.writes, db.pending[7]]).toEqual([400, 'no_request', [], undefined]);
    expect((await show()).json.pending).toBeNull();
  });

  test('only the person who asked: another person\'s code, no login, a machine key, View-as, a disabled row', async () => {
    await ask();
    const typed = lastCode();
    const other = await confirm(typed, { token: login(6) });
    expect([other.status, other.json.code]).toEqual([400, 'no_request']);
    await ask({}, { token: login(6) });                    // user 6 asks too: 7's code is not 6's
    const cross = await confirm(typed, { token: login(6) });
    expect([cross.status, cross.json.code]).toEqual([403, 'bad_code']);
    expect((await confirm(typed, { token: null })).status).toBe(401);
    expect((await call('POST', '/api/auth/recovery-email/confirm', { code: typed }, { token: null, headers: { 'x-api-key': 'not-a-key' } })).status).toBe(401);
    const viewing = await confirm(typed, { token: login(7, { view_as: true, view_as_mode: 'live', act: { sub: 6, username: 'root.person' } }) });
    expect(viewing.status).toBe(403);
    db.users[7].user_auth = 'disabled';
    expect((await confirm(typed)).status).toBe(403);
    expect(db.writes).toEqual([]);
  });

  test('judged again when it is entered: an address that became firm mail meanwhile is refused and the request dropped', async () => {
    await ask();
    db.mailboxes.push('someone@home.example.test');        // the firm now holds a mailbox on that domain
    const r = await confirm(lastCode());
    expect([r.status, r.json.code, db.writes, db.pending[7]]).toEqual([400, 'inside_address', [], undefined]);
  });

  test('asking for the address already in force, or removing it, withdraws a request in waiting', async () => {
    db.users[7].recovery_email = 'old@home.example.test';
    await ask();
    const typed = lastCode();
    const same = await ask({ recovery_email: 'old@home.example.test' });
    expect([same.json.changed, same.json.pending, db.pending[7]]).toEqual([false, null, undefined]);
    expect((await confirm(typed)).json.code).toBe('no_request');
    await ask();
    const gone = await ask({ recovery_email: '' });
    expect([gone.json.changed, gone.json.recovery_email, gone.json.pending, db.pending[7]]).toEqual([true, null, null, undefined]);
    expect((await confirm(lastCode())).json.code).toBe('no_request');
  });

  test('a password change kills a request in waiting: a sign-in from before it confirms nothing, with the right code', async () => {
    // (the attack: a stolen password asks for its own address; the owner, told, changes the password)
    const before = login(7, { pwv: 0 });
    await ask({}, { token: before });
    const typed = lastCode();
    db.users[7].password_version = 1;                      // the owner changed the password
    const r = await confirm(typed, { token: before });
    expect([r.status, r.json.code]).toEqual([403, 'sign_in_again']);
    expect([db.writes, db.pending[7], db.users[7].recovery_email]).toEqual([[], undefined, null]);
    expect(db.audits.slice(-1).map((a) => [a.status, a.details])).toEqual([['recovery_email_refused', { reason: 'old_session' }]]);
    // a token with no version at all is version 0 — refused the same once the row has moved on
    await ask({}, { token: login(7, { pwv: 1 }) });
    const noVersion = await confirm(lastCode(), { token: login(7) });
    expect([noVersion.status, noVersion.json.code, db.pending[7]]).toEqual([403, 'sign_in_again', undefined]);
    // signed in afresh, with the new password: the whole thing works
    const fresh = { token: login(7, { pwv: 1 }) };
    await ask({}, fresh);
    expect((await confirm(lastCode(), fresh)).status).toBe(200);
  });

  test('with no address in force, saving an empty one only withdraws the request — a superuser on firm mail included', async () => {
    const t = { token: login(6) };
    await ask({}, t);
    expect(db.pending[6]).toBeDefined();
    const r = await ask({ recovery_email: '' }, t);
    expect([r.status, r.json.changed, r.json.pending, db.pending[6], db.writes]).toEqual([200, false, null, undefined, []]);
  });

  test('requests dead for a day are cleared whenever anyone asks; a live one of someone else is not', async () => {
    db.pending[6] = { address: 'x@home.example.test', code_hash: 'h', tries: 0, expired: true, longDead: true };
    db.pending[9] = { address: 'y@home.example.test', code_hash: 'h', tries: 0 };
    await ask();
    expect(Object.keys(db.pending).sort()).toEqual(['7', '9']);
  });

  test('the answer says so when no code could be mailed (no sending address configured)', async () => {
    require('../lib/firmConfig').cfg.mockImplementation((k) => ({ email_it: 'it.desk@mail.example.test' }[k] ?? null));
    const r = await ask();
    expect([r.status, r.json.sent, codeMails().length]).toEqual([200, false, 0]);
  });

  test('a superuser on firm mail is not "set" by asking: the rule the consent screen reads still sees no outside address', async () => {
    const { superuserResetInside } = require('../lib/resetAddress');
    await ask({}, { token: login(6) });
    expect(await superuserResetInside(db, db.users[6])).toBe(true);
    await confirm(lastCode(), { token: login(6) });
    expect(await superuserResetInside(db, db.users[6])).toBe(false);
  });
});

describe('who is told', () => {
  const flush = () => new Promise((r) => setTimeout(r, 20));

  test('added: the staff address and IT — plain text, system-sent — when it is asked for and again when it takes effect; the new address gets only its code', async () => {
    await ask();
    await flush();
    expect(sentTo()).toEqual(['it.desk@mail.example.test', 'staff.person@4lsg.com', HOME]);
    const asked = mail.mock.calls.map((c) => c[1]).filter((m) => m.to !== HOME);
    for (const m of asked) {
      expect(m).toMatchObject({ from: 'robot@mail.example.test', sent_by: 0, purpose: 'reply', subject: 'Password recovery address change asked for: staff.person' });
      expect(Object.keys(m).sort()).toEqual(['from', 'purpose', 'sent_by', 'subject', 'text', 'to']);
      expect(m.text).toMatch(/Nothing has changed yet/);
      expect(m.text).not.toContain(HOME);                  // where it would go is not told to a mailbox the firm reads
      expect(m.text).not.toMatch(/[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}/);   // …and never the code
    }
    const code = mail.mock.calls.map((c) => c[1]).find((m) => m.to === HOME);
    expect(code).toMatchObject({ from: 'robot@mail.example.test', sent_by: 0, purpose: 'reply', subject: 'Confirm your YisraCase password recovery address' });
    expect(Object.keys(code).sort()).toEqual(['from', 'purpose', 'sent_by', 'subject', 'text', 'to']);
    expect(code.text).toMatch(/Until it is entered, nothing changes/);
    expect(code.text).not.toContain(PW);
    expect(code.text).not.toMatch(/https?:/);              // a code to type, never a link to click
    const typed = lastCode();
    mail.mockClear();
    expect((await confirm(typed)).status).toBe(200);
    await flush();
    expect(sentTo()).toEqual(['it.desk@mail.example.test', 'staff.person@4lsg.com']);
    for (const [, m] of mail.mock.calls) {
      expect(m).toMatchObject({ from: 'robot@mail.example.test', sent_by: 0, subject: 'Password recovery address changed: staff.person' });
      expect(Object.keys(m).sort()).toEqual(['from', 'purpose', 'sent_by', 'subject', 'text', 'to']);   // no cc, no bcc, no html
      expect(m.text).toMatch(/was added at /);
      expect(m.text).toMatch(/If this was not you/);
      expect(m.text).not.toContain(HOME);
      expect(m.text).not.toContain(PW);
    }
  });

  test('changed: the OLD recovery address is told too; removed: it is told it no longer holds', async () => {
    db.users[7].recovery_email = 'old@home.example.test';
    await ask();
    await flush();
    expect(sentTo()).toEqual(['it.desk@mail.example.test', 'old@home.example.test', 'staff.person@4lsg.com', HOME]);   // asked for: the old one hears first
    const typed = lastCode();
    mail.mockClear();
    await confirm(typed);
    await flush();
    expect(sentTo()).toEqual(['it.desk@mail.example.test', 'old@home.example.test', 'staff.person@4lsg.com']);
    expect(mail.mock.calls[0][1].text).toMatch(/was changed at /);
    mail.mockClear();
    await save({ recovery_email: '' });
    await flush();
    expect(sentTo()).toEqual(['it.desk@mail.example.test', 'staff.person@4lsg.com', HOME]);
    expect(mail.mock.calls[0][1].text).toMatch(/was removed at [^\n]+\nA forgotten-password link for this account now goes to the staff address\./);
  });

  test('a send that fails, or throws, does not fail the change', async () => {
    mail.mockRejectedValue(new Error('relay down'));
    expect((await save()).status).toBe(200);
    await flush();
    mail.mockImplementation(() => { throw new Error('boom'); });
    expect((await save({ recovery_email: 'second@home.example.test' })).status).toBe(200);
    expect(db.users[7].recovery_email).toBe('second@home.example.test');
  });
});

describe('POST /auth/forgot-password follows it', () => {
  const forgot = (identifier) => call('POST', '/auth/forgot-password', { identifier }, { token: null });
  const flush = () => new Promise((r) => setTimeout(r, 20));
  const link = () => mail.mock.calls.find((c) => c[1].subject === 'Password Reset Request');

  test('no recovery address: the link goes to the staff address, as before', async () => {
    const r = await forgot('staff.person');
    await flush();
    expect(r.json.status).toBe('success');
    expect(link()[1].to).toBe('staff.person@4lsg.com');
    expect(link()[1].html).toContain(db.users[7].reset_token);
  });

  test('one set: the link goes THERE and nowhere else — found by username or by staff address', async () => {
    db.users[7].recovery_email = HOME;
    for (const id of ['staff.person', 'staff.person@4lsg.com']) {
      mail.mockClear();
      await forgot(id);
      await flush();
      expect(link()[1].to).toBe(HOME);
      const withToken = mail.mock.calls.filter((c) => JSON.stringify(c[1]).includes(db.users[7].reset_token));
      expect(withToken.map((c) => c[1].to)).toEqual([HOME]);
      expect(Object.keys(withToken[0][1]).sort()).toEqual(['from', 'html', 'purpose', 'sent_by', 'subject', 'to']);   // no cc, no bcc
    }
  });

  test('IT is told which kind of address got it, never the recovery address itself', async () => {
    db.users[7].recovery_email = HOME;
    await forgot('staff.person');
    await flush();
    const it = mail.mock.calls.find((c) => c[1].to !== HOME)[1];
    expect(it.text).toMatch(/sent to their recovery address\.$/);
    expect(it.text).not.toContain(HOME);
    mail.mockClear();
    await forgot('root.person');
    await flush();
    expect(mail.mock.calls.find((c) => /Requested:/.test(c[1].subject))[1].text).toMatch(/sent to their staff address\.$/);
  });

  test('a recovery address is not a way to FIND an account, and the answer is the same for anyone', async () => {
    db.users[7].recovery_email = HOME;
    const a = await forgot(HOME);
    const b = await forgot('nobody.at.all');
    const c = await forgot('staff.person');
    await flush();
    expect(a.text).toBe(b.text);
    expect(a.text).toBe(c.text);
    expect(mail.mock.calls.filter((x) => x[1].subject === 'Password Reset Request')).toHaveLength(1);
  });

  // The route reads the row, then stores the token. A recovery-address or
  // staff-address change that lands in between NULLs the token and moves the
  // reset address — a token stored after it would be a live link at the OLD
  // address. The write is conditional on both addresses being as read.
  test.each([
    ['the recovery address is set', (u) => { u.recovery_email = HOME; }],
    ['the recovery address is cleared', (u) => { u.recovery_email = null; }, HOME],
    ['the staff address changes', (u) => { u.email = 'moved@outside.example.test'; }],
  ])('a change in between — %s — and no token is stored, no link is mailed, the answer is the same', async (_n, change, startWith = null) => {
    db.users[7].recovery_email = startWith;
    const quiet = await forgot('nobody.at.all');
    db.beforeTokenWrite = () => change(db.users[7]);
    const r = await forgot('staff.person');
    await flush();
    expect(r.text).toBe(quiet.text);
    expect(db.users[7].reset_token).toBeUndefined();
    expect(mail).not.toHaveBeenCalled();
  });

  test('no address of either kind: nothing is sent and no token is set', async () => {
    db.users[7].email = null;
    expect((await forgot('staff.person')).json.status).toBe('success');
    await flush();
    expect(mail).not.toHaveBeenCalled();
    expect(db.users[7].reset_token).toBeUndefined();
  });
});

describe('lib/resetAddress', () => {
  const R = require('../lib/resetAddress');
  test('resetAddressOf: recovery first, trimmed and lower-cased; blanks fall through; nothing → empty', () => {
    expect(R.resetAddressOf({ email: 'A@X.example.test', recovery_email: ' B@Y.example.test ' })).toBe('b@y.example.test');
    for (const v of [null, undefined, '', '  ']) expect(R.resetAddressOf({ email: ' A@X.example.test', recovery_email: v })).toBe('a@x.example.test');
    for (const row of [null, undefined, {}, { email: '', recovery_email: null }]) expect(R.resetAddressOf(row)).toBe('');
  });
  test('landsInside: nothing is outside; anything that is not one plain address is inside without asking the database', async () => {
    const none = { query: async () => { throw new Error('asked'); } };
    for (const v of [null, '', '  ']) await expect(R.landsInside(none, v)).resolves.toBe(false);
    for (const v of ['a b@x.example.test', 'a@x.example.test, c@x.example.test', 'Me <a@x.example.test>', 'a@x', `${'a'.repeat(250)}@x.example.test`]) {
      await expect(R.landsInside(none, v)).resolves.toBe(true);
    }
  });
});
