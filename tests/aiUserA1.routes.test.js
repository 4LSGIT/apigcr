// tests/aiUserA1.routes.test.js
//
/**
 * AI user A1 — a users row with user_type 2 (lib/userKind.js) through the real
 * routes and services that must never treat it as a person, and the list
 * routes that say what it is.
 *
 * WHAT IS HELD
 *   - lib/userKind.js: the constants and the row judges.
 *   - lib/auth.superuser.js: never a superuser, by token or by row.
 *   - POST /login: refused with a password hash stored, and refused again when
 *     the statement is made to hand the hash back (the route asks the kind
 *     itself).
 *   - POST /auth/reset-password: a link an AI user holds finds nobody; made to
 *     find it, no password is stored.
 *   - POST /auth/forgot-password: a row with no address gets no link, no mail.
 *   - the own-profile and recovery-address routes refuse an AI user's token.
 *   - GET /api/users and GET /api/firm-data: the row stays, with `ai` and
 *     `as_staff` as booleans; the stored column is not sent.
 *   - entitlementService.createDeny and mailboxService.createGrant refuse a
 *     hidden AI user by name and take one shown as staff.
 *   - commsArchiveAdmin: a listed AI user opens nothing.
 *
 * The statements themselves, on a real engine: tests/userKind.mysql.test.js.
 * The Users pane's rules: tests/adminUsersRoles.test.js. View-as:
 * tests/impersonation.test.js. Every name and value here is made up.
 *
 * Run:  npx jest --runTestsByPath tests/aiUserA1.routes.test.js
 */
'use strict';

process.env.JWT_SECRET = 'ai-user-a1-routes-test-secret';
process.env.JWT_VERSION = '1';

jest.setTimeout(20000);

const http = require('http');
const express = require('express');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcrypt');

const userKind = require('../lib/userKind');

const PASSWORD = 'a made-up password';
const HASH = bcrypt.hashSync(PASSWORD, 4);
const LINK_PERSON = 'Ab3'.repeat(7) + 'Z';      // 22 base62: the shape of a reset link's token; not a real one
const LINK_AI = 'Cd4'.repeat(7) + 'Y';
const PERSON = 7, AI = 40, AI_SHOWN = 41;

const people = () => ({
  [PERSON]: { user: PERSON, username: 'person', user_name: 'A Person', user_type: 1, ai_as_staff: 0, user_auth: 'authorized', roles: 'staff', password_version: 3, password_hash: HASH, reset_token: LINK_PERSON, email: null, recovery_email: null },
  // an AI user that "somehow" holds a hash and a live link: no route stores either
  [AI]: { user: AI, username: 'helper', user_name: 'Helper', user_type: 2, ai_as_staff: 0, user_auth: 'authorized', roles: 'staff,su', password_version: 3, password_hash: HASH, reset_token: LINK_AI, email: null, recovery_email: null },
  [AI_SHOWN]: { user: AI_SHOWN, username: 'shown', user_name: 'Shown Helper', user_type: 2, ai_as_staff: 1, user_auth: 'authorized', roles: 'staff', password_version: 0, email: null, recovery_email: null },
});

describe('lib/userKind.js', () => {
  test('the numbers, and the roles an AI user is refused', () => {
    expect([userKind.AUTOMATION, userKind.PERSON, userKind.AI]).toEqual([0, 1, 2]);
    expect([...userKind.AI_REFUSED_ROLES]).toEqual(['su', 'it', 'admin', 'attorney', 'form_dev']);
  });

  test('isAi / isPerson / shownAsStaff / isHiddenAi, on numbers, strings and rows with no kind', () => {
    const rows = [
      [{ user_type: 2, ai_as_staff: 0 }, [true, false, false, true]],
      [{ user_type: 2, ai_as_staff: 1 }, [true, false, true, false]],
      [{ user_type: '2', ai_as_staff: '1' }, [true, false, true, false]],
      [{ user_type: 1, ai_as_staff: 0 }, [false, true, true, false]],
      [{ user_type: 1, ai_as_staff: 1 }, [false, true, true, false]],
      [{ user_type: 0 }, [false, false, false, false]],
      [{ user_type: 3 }, [false, true, true, false]],            // a legacy number reads as a person, as before
      [{}, [false, false, false, false]],                        // a row read without the column is judged neither: a caller selects it
      [null, [false, false, false, false]],
    ];
    for (const [row, want] of rows) {
      expect([JSON.stringify(row), userKind.isAi(row), userKind.isPerson(row), userKind.shownAsStaff(row), userKind.isHiddenAi(row)]).toEqual([JSON.stringify(row), ...want]);
    }
  });

  test('flagsOf: two real booleans, and as_staff only ever true on an AI user', () => {
    expect(userKind.flagsOf({ user_type: 2, ai_as_staff: 1 })).toStrictEqual({ ai: true, as_staff: true });
    expect(userKind.flagsOf({ user_type: 2, ai_as_staff: 0 })).toStrictEqual({ ai: true, as_staff: false });
    expect(userKind.flagsOf({ user_type: 1, ai_as_staff: 1 })).toStrictEqual({ ai: false, as_staff: false });
    expect(userKind.flagsOf({ user_type: 0, ai_as_staff: 0 })).toStrictEqual({ ai: false, as_staff: false });
  });

  test('the SQL fragments, by alias; an alias that is not a plain name is refused', () => {
    expect(userKind.personSql()).toBe('(user_type NOT IN (0, 2))');
    expect(userKind.personSql('u')).toBe('(u.user_type NOT IN (0, 2))');
    expect(userKind.staffSql('u')).toBe('(u.user_type <> 0 AND (u.user_type <> 2 OR u.ai_as_staff = 1))');
    expect(userKind.shownSql('users')).toBe('(users.user_type <> 2 OR users.ai_as_staff = 1)');
    expect(userKind.notAiSql()).toBe('(user_type <> 2)');
    for (const bad of ['u;', 'u u', '1=1 OR u', '`u`']) expect(() => userKind.staffSql(bad)).toThrow();
  });
});

describe('lib/auth.superuser.js: an AI user is never a superuser', () => {
  const { isSuperuser, rowIsSuperuser } = require('../lib/auth.superuser');
  test('by row: su on an authorized row counts for a person only', () => {
    expect(rowIsSuperuser({ user_auth: 'authorized', roles: 'staff,su', user_type: 1 })).toBe(true);
    expect(rowIsSuperuser({ user_auth: 'authorized', roles: 'staff,su', user_type: 2 })).toBe(false);
    expect(rowIsSuperuser({ user_auth: 'authorized', roles: 'staff,su', user_type: 2, ai_as_staff: 1 })).toBe(false);
  });
  test('by token: the su role on a token that says user_type 2 opens nothing', () => {
    expect(isSuperuser({ type: 'jwt', roles: ['su'], user_type: 1 })).toBe(true);
    expect(isSuperuser({ type: 'jwt', roles: ['su'], user_type: 2 })).toBe(false);
  });
});

describe('lib/capabilities.js can(): an AI token gets nothing by the su / it short-cuts', () => {
  const { can, CAPABILITIES } = require('../lib/capabilities');
  const token = (roles, user_type) => ({ type: 'jwt', roles, user_type });
  const root = Object.keys(CAPABILITIES).find((c) => CAPABILITIES[c].root);
  const plain = 'users.impersonate';

  test('su: every capability for a person, none for an AI user', () => {
    expect(root).toBeTruthy();
    expect([can(token(['su'], 1), root), can(token(['su'], 1), plain)]).toEqual([true, true]);
    expect([can(token(['su'], 2), root), can(token(['su'], 2), plain)]).toEqual([false, false]);
  });

  test('it: every non-root capability for a person, none for an AI user', () => {
    expect([can(token(['it'], 1), plain), can(token(['it'], 1), root)]).toEqual([true, false]);
    expect([can(token(['it'], 2), plain), can(token(['it', 'su'], 2), plain)]).toEqual([false, false]);
  });

  test('the roles an AI user may hold still give what they give: staff is judged as staff', () => {
    for (const cap of Object.keys(CAPABILITIES)) {
      expect([cap, can(token(['staff'], 2), cap)]).toEqual([cap, can(token(['staff'], 1), cap)]);
      expect([cap, can(token(['staff', 'su', 'it'], 2), cap)]).toEqual([cap, can(token(['staff'], 1), cap)]);
    }
  });

  test('a token with no user_type (minted before the claim mattered) is judged as before', () => {
    expect(can({ type: 'jwt', roles: ['su'] }, root)).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// the sign-in, reset, profile and recovery routes
// ─────────────────────────────────────────────────────────────────────────────

describe('the account routes', () => {
  let server; let base; let db; let mail;

  function makeDb() {
    const d = {
      statements: [], users: people(), unguarded: false,
      async query(sql, params = []) {
        const f = String(sql).replace(/\s+/g, ' ').trim();
        d.statements.push([f, params]);
        const all = Object.values(d.users);
        // "the statement hands it back anyway": what the two reads would answer without their AI clause
        if (d.unguarded && /, s\.password_hash FROM users u LEFT JOIN user_secrets s /.test(f)) {
          return [all.filter((u) => u.username === params[0] || u.user === Number(params[0])).map((u) => ({ ...u })), []];
        }
        if (d.unguarded && /FROM user_secrets s JOIN users u .* WHERE s\.reset_token = \?/.test(f)) {
          return [all.filter((u) => u.reset_token === params[0]).map((u) => ({ user: u.user, username: u.username })), []];
        }
        const g = d.g.handle(f, params); if (g) return g;
        if (/^INSERT INTO (jwt_api_audit_log|admin_audit_log)/.test(f)) return [{}, []];
        if (f.startsWith('SELECT user, username, email, recovery_email FROM users WHERE username = ? OR email = ?')) {
          return [all.filter((u) => u.username === params[0] || (u.email && u.email === params[1])).map((u) => ({ user: u.user, username: u.username, email: u.email, recovery_email: u.recovery_email })), []];
        }
        throw new Error('unexpected SQL: ' + f.slice(0, 120));
      },
    };
    d.g = require('./helpers/grantsFake').grantsFake(d);
    return d;
  }

  beforeEach(async () => {
    jest.resetModules();
    db = makeDb();
    mail = jest.spyOn(require('../services/emailService'), 'sendEmail').mockResolvedValue({});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.db = db; next(); });
    app.use(require('../routes/auth.password'));
    app.use(require('../routes/auth.login'));
    app.use(require('../routes/auth.profile'));
    app.use(require('../routes/auth.recovery'));
    app.use((err, _req, res, _next) => { res.status(500).json({ error: String(err && err.message) }); });
    await new Promise((r) => { server = http.createServer(app).listen(0, '127.0.0.1', r); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterEach(async () => { jest.restoreAllMocks(); await new Promise((r) => server.close(r)); });

  async function post(p, body, token) {
    const r = await fetch(base + p, {
      method: 'POST', signal: AbortSignal.timeout(8000),
      headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
      body: JSON.stringify(body),
    });
    let json = null; try { json = await r.json(); } catch (_) { /* not json */ }
    return { status: r.status, json };
  }
  const tokenOf = (u) => jwt.sign({ sub: u.user, username: u.username, user_type: u.user_type, user_auth: 'authorized', roles: u.roles.split(','), aud: 'staff', ver: 1, pwv: u.password_version },
    process.env.JWT_SECRET, { expiresIn: '5m' });

  test('login: a person signs in; an AI user with the same stored hash does not', async () => {
    const ok = await post('/login', { username: 'person', password: PASSWORD });
    expect(ok.status).toBe(200);
    expect(jwt.verify(ok.json.token, process.env.JWT_SECRET)).toMatchObject({ sub: PERSON, user_type: 1 });
    const no = await post('/login', { username: 'helper', password: PASSWORD });
    expect([no.status, no.json]).toEqual([403, { error: 'Account not enabled for login' }]);
  });

  test('login: the hash handed back all the same → still refused, by kind; a person on the same path signs in', async () => {
    db.unguarded = true;
    const no = await post('/login', { username: 'helper', password: PASSWORD });
    expect([no.status, no.json]).toEqual([403, { error: 'Account not enabled for login' }]);
    expect((await post('/login', { username: 'person', password: PASSWORD })).status).toBe(200);
  });

  test('reset-password: the link an AI user holds finds nobody; a person\'s sets the password', async () => {
    const no = await post('/auth/reset-password', { token: LINK_AI, new_password: 'another password' });
    expect([no.status, no.json.error]).toEqual([400, 'Invalid or expired reset link. Please request a new one.']);
    expect(db.credentialWrites || []).toEqual([]);
    const ok = await post('/auth/reset-password', { token: LINK_PERSON, new_password: 'another password' });
    expect([ok.status, ok.json.status]).toEqual([200, 'success']);
    expect(db.credentialWrites).toHaveLength(1);
    expect(db.credentialWrites[0].user).toBe(PERSON);
  });

  test('reset-password: the link made to find the AI user all the same → no password is stored for it', async () => {
    db.unguarded = true;
    const no = await post('/auth/reset-password', { token: LINK_AI, new_password: 'another password' });
    expect([no.status, no.json.error]).toEqual([400, 'Invalid or expired reset link. Please request a new one.']);
    expect(db.credentialWrites || []).toEqual([]);
    expect(db.users[AI].password_hash).toBe(HASH);
  });

  test('forgot-password: an AI user has no address, so no link is stored and nothing is sent', async () => {
    const r = await post('/auth/forgot-password', { identifier: 'helper' });
    expect(r.status).toBe(200);
    await new Promise((res) => setImmediate(res));
    expect(mail).not.toHaveBeenCalled();
    expect(db.users[AI].reset_token).toBe(LINK_AI);                 // not replaced
    expect(db.statements.filter(([f]) => /^UPDATE user_secrets|^INSERT INTO user_secrets/.test(f))).toEqual([]);
  });

  test('the own-profile form and the recovery address refuse an AI user\'s token, before any write', async () => {
    const t = tokenOf(db.users[AI]);
    const p = await post('/api/auth/update-profile', { current_password: PASSWORD, user_fname: 'Helper', user_lname: 'Two', user_name: 'Helper Two', user_initials: 'HT', username: 'helper', email: 'ai@home.example.test' }, t);
    expect([p.status, p.json.error]).toEqual([400, 'An AI user has no profile to edit']);
    const r = await post('/api/auth/recovery-email', { current_password: PASSWORD, recovery_email: 'ai@home.example.test' }, t);
    // refused as an account that may not do this, before the password is even asked about
    expect([r.status, r.json.code]).toEqual([403, 'not_authorized']);
    expect(db.statements.filter(([f]) => /^(UPDATE|INSERT INTO) users\b/.test(f))).toEqual([]);
    expect(db.statements.filter(([f]) => /^(UPDATE|INSERT INTO) user_(secrets|recovery)/.test(f))).toEqual([]);
    expect(mail).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// the list routes
// ─────────────────────────────────────────────────────────────────────────────

describe('the list routes keep the row and say what it is', () => {
  const ROWS = [
    { user: 0, user_name: 'Automations', user_type: 0, ai_as_staff: 0, active: 1 },
    { user: PERSON, user_name: 'A Person', user_type: 1, ai_as_staff: 1, active: 1 },     // a switch left on a person means nothing
    { user: AI, user_name: 'Helper', user_type: 2, ai_as_staff: 0, active: 1 },
    { user: AI_SHOWN, user_name: 'Shown Helper', user_type: 2, ai_as_staff: 1, active: 0 },
  ];
  const WANT = { 0: [false, false], [PERSON]: [false, false], [AI]: [true, false], [AI_SHOWN]: [true, true] };

  async function get(router, path) {
    const sent = [];
    const db = { query: async (sql) => { const f = String(sql).replace(/\s+/g, ' ').trim(); sent.push(f); return [/ FROM users ORDER BY user_name ASC$/.test(f) ? ROWS.map((r) => ({ ...r })) : [], []]; } };
    const app = express();
    app.use((req, _res, next) => { req.db = db; next(); });
    app.use(router);
    const server = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
    try {
      const token = jwt.sign({ sub: PERSON, username: 'person', user_type: 1, user_auth: 'authorized', roles: ['staff'], aud: 'staff', ver: 1 }, process.env.JWT_SECRET, { expiresIn: '5m' });
      const r = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { headers: { authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(8000) });
      return { status: r.status, json: await r.json(), sent };
    } finally { await new Promise((r) => server.close(r)); }
  }
  const check = (users, sent) => {
    expect(users.map((u) => u.user)).toEqual(ROWS.map((r) => r.user));          // nobody dropped: names resolve through this list
    for (const u of users) {
      expect([u.user, u.ai, u.as_staff]).toStrictEqual([u.user, ...WANT[u.user]]);
      expect(u).not.toHaveProperty('ai_as_staff');
      expect(u.user_type).toBe(ROWS.find((r) => r.user === u.user).user_type);  // what the pages read today is as it was
    }
    expect(sent.find((f) => / FROM users ORDER BY user_name ASC$/.test(f))).toMatch(/\bai_as_staff\b/);
  };

  test('GET /api/users', async () => {
    const r = await get(require('../routes/api.users'), '/api/users');
    expect(r.status).toBe(200);
    check(r.json.users, r.sent);
  });

  test('GET /api/firm-data: and `active` is still a boolean beside them', async () => {
    const r = await get(require('../routes/api.firmData'), '/api/firm-data');
    expect(r.status).toBe(200);
    check(r.json.users, r.sent);
    expect(r.json.users.map((u) => u.active)).toStrictEqual([true, true, true, false]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// naming a user on a rule
// ─────────────────────────────────────────────────────────────────────────────

describe('naming a user: a hidden AI user is refused, one shown as staff is taken', () => {
  const byId = people();
  const fake = (extra) => {
    const sent = [];
    return { sent, query: async (sql, params = []) => {
      const f = String(sql).replace(/\s+/g, ' ').trim(); sent.push(f);
      const m = /^SELECT `?user`?, user_type, ai_as_staff FROM users WHERE `?user`? = \? LIMIT 1$/.test(f);
      if (m) { const u = byId[Number(params[0])]; return [u ? [{ user: u.user, user_type: u.user_type, ai_as_staff: u.ai_as_staff }] : [], []]; }
      const r = extra(f, params); if (r) return r;
      throw new Error('unexpected SQL: ' + f.slice(0, 120));
    } };
  };

  test('entitlementService.createDeny, scope user', async () => {
    const svc = require('../services/entitlementService');
    const item = 'firm:made-up-item';
    const db = () => fake((f) => (/^INSERT INTO entitlement_denies/.test(f) ? [{ insertId: 5 }, []] : /^SELECT/.test(f) ? [[{ id: 5 }], []] : null));
    let d = db();
    await expect(svc.createDeny(d, { scope: 'user', scope_ref: AI, item_key: item }, PERSON)).rejects.toThrow(`user ${AI} is an AI user not shown as staff`);
    expect(d.sent.filter((f) => /^INSERT/.test(f))).toEqual([]);
    for (const id of [AI_SHOWN, PERSON]) {
      d = db();
      await svc.createDeny(d, { scope: 'user', scope_ref: id, item_key: item }, PERSON);
      expect(d.sent.filter((f) => /^INSERT INTO entitlement_denies/.test(f))).toHaveLength(1);
    }
  });

  test('mailboxService.createGrant, on a phone line', async () => {
    const svc = require('../services/mailboxService');
    const db = () => fake((f) => {
      if (f === 'SELECT id FROM phone_lines WHERE id = ? LIMIT 1') return [[{ id: 3 }], []];
      if (/^INSERT INTO channel_grants/.test(f)) return [{ insertId: 9 }, []];
      if (/FROM channel_grants/.test(f)) return [[{ id: 9, user: 1, channel_type: 'phone_line', channel_id: 3, can_read: 1, can_send: 0, can_manage: 0 }], []];
      return null;
    });
    const grant = (d, user) => svc.createGrant(d, { channelType: 'phone_line', channelId: 3, body: { user, can_read: true }, grantedBy: PERSON });
    let d = db();
    await expect(grant(d, AI)).rejects.toMatchObject({ status: 400, message: `user ${AI} is an AI user not shown as staff` });
    expect(d.sent.filter((f) => /^INSERT/.test(f))).toEqual([]);
    for (const id of [AI_SHOWN, PERSON]) {
      d = db();
      await grant(d, id);
      expect(d.sent.filter((f) => /^INSERT INTO channel_grants/.test(f))).toHaveLength(1);
    }
  });
});

describe('commsArchiveAdmin: a listed id that is an AI user\'s opens nothing', () => {
  const byId = people();
  const db = { query: async (sql, params = []) => {
    const f = String(sql).replace(/\s+/g, ' ').trim();
    if (f === 'SELECT `value` FROM app_settings WHERE `key` = ? LIMIT 1') return [[{ value: `${PERSON},${AI},${AI_SHOWN}` }], []];
    if (/^SELECT user_auth, (roles, )?user_type FROM users WHERE user = \? LIMIT 1$/.test(f)) { const u = byId[Number(params[0])]; return [u ? [{ user_auth: u.user_auth, roles: 'staff', user_type: u.user_type }] : [], []]; }
    throw new Error('unexpected SQL: ' + f.slice(0, 120));
  } };
  test('isArchiveAdmin and isEvalReviewer: the listed person yes, the listed AI users no, whatever the switch', async () => {
    const svc = require('../services/commsArchiveAdmin');
    for (const gate of [svc.isArchiveAdmin, svc.isEvalReviewer]) {
      const got = {};
      for (const id of [PERSON, AI, AI_SHOWN]) got[id] = await gate(db, { type: 'jwt', userId: id, roles: ['staff'] });
      expect(got).toEqual({ [PERSON]: true, [AI]: false, [AI_SHOWN]: false });
    }
  });
});

describe('a task given to an AI user shown as staff: nobody is emailed or texted', () => {
  test('taskService.notifyAssignment reads the row and stops: an AI user has no address (the Users routes refuse it one)', async () => {
    jest.resetModules();
    const email = jest.spyOn(require('../services/emailService'), 'sendEmail').mockResolvedValue({});
    const sent = [];
    const db = { query: async (sql, params = []) => {
      const f = String(sql).replace(/\s+/g, ' ').trim(); sent.push(f);
      if (f === 'SELECT email, phone, allow_sms, task_email_mode FROM users WHERE user = ?') return [[Number(params[0]) === AI_SHOWN ? { email: null, phone: null, allow_sms: 0, task_email_mode: null } : { email: 'person@home.example.test', phone: null, allow_sms: 0, task_email_mode: null }], []];
      return [[], []];
    } };
    const svc = require('../services/taskService');
    const task = (to) => ({ id: 1, title: 'A task', desc: '', to: { id: to, name: 'x' }, from: { id: PERSON, name: 'A Person' }, due: null, link: null });
    await svc.notifyAssignment(db, task(AI_SHOWN));
    expect(email).not.toHaveBeenCalled();
    expect(sent).toEqual(['SELECT email, phone, allow_sms, task_email_mode FROM users WHERE user = ?']);
    await svc.notifyAssignment(db, task(PERSON));                     // the same call for a person does send
    expect(email).toHaveBeenCalledTimes(1);
    jest.restoreAllMocks();
  });
});
