// tests/adminUsersRoles.test.js
//
/**
 * Users pane roles + the A2b access-level shrink — routes/admin.users.js
 * (ref/ACCESS_CONTROL_DESIGN.md §2.2, §2.4 item 5, §2.5).
 *
 * WHAT IS LOCKED
 *   - parseRoles: array or csv; trimmed; de-duplicated; written in SET order;
 *     unknown names / non-string entries / other types refused.
 *   - ROLE_MEMBERS is exactly the users.roles SET in ref/database.sql (a SET
 *     member appended without updating the pane fails here).
 *   - roleChangeRefusal (the su rules): granting OR revoking su needs an SU
 *     caller; nobody removes their own su; non-su changes are free.
 *   - PATCH { roles }: normalized csv reaches the UPDATE and the audit row;
 *     unknown role 400 with no write; own-su removal 400; su grant/revoke on
 *     another user by an SU passes.
 *   - POST create: roles default 'staff'; provided roles normalized.
 *   - GET list carries roles.
 *   - ALLOWED_AUTH = authorized | disabled: 'authorized - SU' is refused on
 *     PATCH and POST. A row STILL holding the legacy string (pre-collapse)
 *     saves through the pane — the form sends 'authorized' and the self-guard
 *     compares login status, not the raw string — and a PATCH that omits
 *     user_auth never trips validation.
 *
 * HARNESS: the REAL router + REAL superuserOnlyFor chain (jwtOrApiKey, the
 * su check, step-up elevation via mintElevationToken, the rate limiter —
 * raised through its documented env knob) over an in-process express app
 * and a scripted users table. Nothing is mocked.
 *
 * Run: npx jest tests/adminUsersRoles.test.js
 */
'use strict';

process.env.JWT_SECRET = 'admin-users-roles-test-secret';
process.env.SU_RATE_LIMIT_USERS = '10000';

const fs = require('fs');
const path = require('path');
const express = require('express');
const http = require('http');
const jwt = require('jsonwebtoken');

const router = require('../routes/admin.users');
const { parseRoles, roleChangeRefusal, ROLE_MEMBERS } = router;
const { mintElevationToken } = require('../lib/auth.superuser');

// ─────────────────────────────────────────────────────────────────────────────
// Harness
// ─────────────────────────────────────────────────────────────────────────────

const seedUsers = () => new Map([
  // Staff addresses outside the firm's mail, so the reset-address rule (R7,
  // its own describe at the foot of this file) never bites a test above it.
  [2, { user: 2, username: 'VS', user_auth: 'authorized', roles: 'staff', task_remind_freq: 'Monday,Thursday', email: 'vs@home.example.test', recovery_email: null }],
  [3, { user: 3, username: 'RR', user_auth: 'authorized', roles: 'staff,su', email: 'rr@home.example.test', recovery_email: null }],
  [6, { user: 6, username: 'IT', user_auth: 'authorized - SU', roles: 'it,admin,form_dev,su', email: 'six@home.example.test', recovery_email: null }],
]);

// What the firm hosts in YisraMail, for the reset-address rule's tests.
const HOSTED = { address: ['desk@hosted.example.test'], domain: ['hosted.example.test'] };

function makeDb(seed) {
  const users = seedUsers();
  const calls = [];
  const d = {
    users, calls,
    query: async (sql, params = []) => {
      const s = String(sql).replace(/\s+/g, ' ').trim();
      calls.push({ sql: s, params });
      const g = d.g.handle(s, params); if (g) return g;
      if (/^UPDATE users SET /.test(s)) d.order.push('users');
      if (/jwt_api_audit_log|admin_audit_log/.test(s)) return [{ affectedRows: 1 }];
      if (/^SELECT user, username, user_name, user_type, ai_as_staff, user_auth, roles, task_remind_freq, email, recovery_email FROM users WHERE user = \?$/.test(s) ||
          /^SELECT user, user_type, user_auth, roles, email, recovery_email FROM users WHERE user = \?$/.test(s)) {
        const u = users.get(Number(params[0]));
        return [u ? [{ ...u }] : []];
      }
      if (/^SELECT user FROM users WHERE username = \?/.test(s)) return [[]];
      if (/^SET SESSION innodb_lock_wait_timeout = (5|DEFAULT)$/.test(s)) return [{}];   // lib/usersLock.js: the short wait around the lock
      // AI user A2b: a create, an enable and an edit that enables or names a name read every row under a lock first (tests/aiUserA2b.routes.test.js holds it)
      if (s === 'SELECT user, username, user_type, ai_as_staff, user_auth, user_name, user_real_name, user_fname, user_lname FROM users FOR UPDATE') {
        return [[...users.values()].map(u => ({ user_type: 1, ai_as_staff: 0, user_real_name: null, user_fname: '', user_lname: '', ...u }))];
      }
      // set-password asks the kind first (an AI user has no password), and lib/userSecrets asks it again under the lock
      if (s === 'SELECT user, user_type FROM users WHERE user = ?') { const u = users.get(Number(params[0])); return [u ? [{ user: u.user, user_type: u.user_type === undefined ? 1 : u.user_type }] : []]; }
      // lib/resetAddress.landsInside: a hosted mailbox's address, then its domain.
      if (/^SELECT 1 FROM mailboxes WHERE address = \? LIMIT 1$/.test(s)) return [HOSTED.address.includes(params[0]) ? [{ 1: 1 }] : []];
      if (/^SELECT 1 FROM mailboxes WHERE domain = \? LIMIT 1$/.test(s)) return [HOSTED.domain.includes(params[0]) ? [{ 1: 1 }] : []];
      if (/^SELECT user, username, user_name/.test(s)) return [[...users.values()].map(u => ({ ...u }))];
      if (/^UPDATE users SET /.test(s)) return [{ affectedRows: d.noRow ? 0 : 1 }];
      if (/^INSERT INTO users/.test(s)) { users.set(30, { user: 30 }); return [{ insertId: 30 }]; }
      throw new Error('unscripted query: ' + s);
    },
  };
  d.g = require('./helpers/grantsFake').grantsFake(d);   // d.grants, d.order, a transaction's connection
  if (seed) seed(users, d);
  return d;
}

function call(method, urlPath, { as = 6, roles = ['it', 'admin', 'form_dev', 'su'], body, seed } = {}) {
  const db = makeDb(seed);
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.db = db; next(); });
  app.use(router);
  const token = jwt.sign({ sub: as, username: 'u' + as, user_type: 1, user_auth: 'authorized', roles, aud: 'staff' },
    process.env.JWT_SECRET, { expiresIn: '5m' });
  return new Promise((resolve, reject) => {
    const server = app.listen(0, () => {
      const payload = body === undefined ? null : JSON.stringify(body);
      const req = http.request({
        port: server.address().port, path: urlPath, method,
        headers: Object.assign(
          { authorization: 'Bearer ' + token, 'x-su-elevation': mintElevationToken(as) },
          payload ? { 'content-type': 'application/json' } : {}),
      }, (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => { server.close(); resolve({ status: res.statusCode, body: JSON.parse(data || '{}'), db }); });
      });
      req.on('error', (e) => { server.close(); reject(e); });
      if (payload) req.write(payload);
      req.end();
    });
  });
}

// the route's own edits; what lib/userSecrets.js writes is db.credentialWrites
const updates = db => db.calls.filter(c => /^UPDATE users SET /.test(c.sql) && !/ password_version = password_version \+ 1 /.test(c.sql));   // lib/userSecrets.js's: db.credentialWrites[].bump
const GONE = { password_hash: null, reset_token: null, reset_expires: null };
const inserts = db => db.calls.filter(c => /^INSERT INTO users/.test(c.sql));
const flush = () => new Promise(r => setImmediate(r));

// ─────────────────────────────────────────────────────────────────────────────
// parseRoles + ROLE_MEMBERS
// ─────────────────────────────────────────────────────────────────────────────

describe('parseRoles', () => {
  test('array or csv, trimmed, de-duplicated, written in SET order', () => {
    expect(parseRoles(['su', 'staff', 'it'])).toEqual({ csv: 'it,staff,su' });
    expect(parseRoles(' attorney , staff,staff ')).toEqual({ csv: 'staff,attorney' });
    expect(parseRoles(['form_dev', 'admin', 'admin'])).toEqual({ csv: 'admin,form_dev' });
  });

  test('empty means no roles', () => {
    expect(parseRoles([])).toEqual({ csv: '' });
    expect(parseRoles('')).toEqual({ csv: '' });
    expect(parseRoles(' , ')).toEqual({ csv: '' });
  });

  test('unknown names refused, named in the error', () => {
    expect(parseRoles(['staff', 'paralegal']).error).toMatch(/unknown role\(s\): paralegal/);
    expect(parseRoles('SU').error).toMatch(/unknown role/);          // case-sensitive, like the SET
    expect(parseRoles(['constructor']).error).toMatch(/unknown role/);
  });

  test('non-string entries and other types refused', () => {
    expect(parseRoles([1]).error).toMatch(/role names/);
    expect(parseRoles(null).error).toMatch(/array or a comma-separated/);
    expect(parseRoles({ su: true }).error).toMatch(/array or a comma-separated/);
  });

  test('ROLE_MEMBERS is exactly the users.roles SET in ref/database.sql, in order', () => {
    const sql = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8');
    const m = sql.match(/`roles` set\(([^)]*)\)/);
    expect(m).not.toBeNull();
    expect(m[1].split(',').map(s => s.replace(/'/g, ''))).toEqual(ROLE_MEMBERS);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// roleChangeRefusal — the su rules
// ─────────────────────────────────────────────────────────────────────────────

describe('roleChangeRefusal', () => {
  const SU = { type: 'jwt', userId: 6, roles: ['su'] };
  const ADMIN = { type: 'jwt', userId: 1, roles: ['admin', 'it'] };
  const LEGACY = { type: 'jwt', userId: 1, user_auth: 'authorized - SU', roles: [] };

  test('an SU may grant and revoke su on someone else', () => {
    expect(roleChangeRefusal(SU, 2, 'staff', 'staff,su')).toBeNull();
    expect(roleChangeRefusal(SU, 3, 'staff,su', 'staff')).toBeNull();
    expect(roleChangeRefusal(SU, null, '', 'staff,su')).toBeNull();   // create
  });

  test('a non-SU may neither grant nor revoke su (both directions, create too)', () => {
    for (const who of [ADMIN, LEGACY, { type: 'api_key' }, undefined]) {
      expect(roleChangeRefusal(who, 2, 'staff', 'staff,su')).toMatchObject({ status: 403 });
      expect(roleChangeRefusal(who, 3, 'staff,su', 'staff')).toMatchObject({ status: 403 });
      expect(roleChangeRefusal(who, null, '', 'su')).toMatchObject({ status: 403 });
    }
  });

  test('a non-SU may change everything else, su untouched either way', () => {
    expect(roleChangeRefusal(ADMIN, 2, 'staff', 'staff,attorney')).toBeNull();
    expect(roleChangeRefusal(ADMIN, 3, 'staff,su', 'staff,attorney,su')).toBeNull();
  });

  test('nobody removes their own su; keeping it while editing is fine', () => {
    expect(roleChangeRefusal(SU, 6, 'it,su', 'it')).toEqual(
      { status: 400, message: 'You cannot remove your own su role' });
    expect(roleChangeRefusal(SU, 6, 'it,su', 'it,form_dev,su')).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Routes
// ─────────────────────────────────────────────────────────────────────────────

describe('PATCH /api/admin/users/:id { roles }', () => {
  test('normalized csv reaches the UPDATE and the audit row', async () => {
    const r = await call('PATCH', '/api/admin/users/2', { body: { roles: ['attorney', 'staff', 'staff'] } });
    expect(r.status).toBe(200);
    expect(r.body.updated).toEqual(['roles']);
    expect(updates(r.db)).toHaveLength(1);
    expect(updates(r.db)[0].sql).toMatch(/SET `roles` = \?/);
    expect(updates(r.db)[0].params).toEqual(['staff,attorney', 2]);
    await flush();
    const audit = r.db.calls.filter(c => /admin_audit_log/.test(c.sql)).map(c => c.params.join('|'));
    expect(audit.some(a => a.includes('user_updated') && a.includes('staff,attorney'))).toBe(true);
  });

  test('csv input works the same', async () => {
    const r = await call('PATCH', '/api/admin/users/2', { body: { roles: 'su,it' } });
    expect(r.status).toBe(200);
    expect(updates(r.db)[0].params).toEqual(['it,su', 2]);
  });

  test('unknown role → 400, nothing written', async () => {
    const r = await call('PATCH', '/api/admin/users/2', { body: { roles: ['staff', 'paralegal'] } });
    expect(r.status).toBe(400);
    expect(r.body.message).toMatch(/unknown role\(s\): paralegal/);
    expect(updates(r.db)).toHaveLength(0);
  });

  test('an SU grants su to another user, and revokes it', async () => {
    const g = await call('PATCH', '/api/admin/users/2', { body: { roles: ['staff', 'su'] } });
    expect(g.status).toBe(200);
    expect(updates(g.db)[0].params).toEqual(['staff,su', 2]);
    const v = await call('PATCH', '/api/admin/users/3', { body: { roles: ['staff'] } });
    expect(v.status).toBe(200);
    expect(updates(v.db)[0].params).toEqual(['staff', 3]);
  });

  test('removing your own su → 400, nothing written', async () => {
    const r = await call('PATCH', '/api/admin/users/6', { body: { roles: ['it', 'admin'] } });
    expect(r.status).toBe(400);
    expect(r.body.message).toBe('You cannot remove your own su role');
    expect(updates(r.db)).toHaveLength(0);
  });

  test('editing your own roles while keeping su is fine', async () => {
    const r = await call('PATCH', '/api/admin/users/6', { body: { roles: ['it', 'admin', 'su'] } });
    expect(r.status).toBe(200);
    expect(updates(r.db)[0].params).toEqual(['it,admin,su', 6]);
  });

  test('a non-SU caller never reaches the handler (superuserOnlyFor)', async () => {
    const r = await call('PATCH', '/api/admin/users/2', { as: 1, roles: ['admin', 'it'], body: { roles: ['staff'] } });
    expect(r.status).toBe(403);
    expect(updates(r.db)).toHaveLength(0);
  });
});

describe('POST /api/admin/users roles', () => {
  const base = { username: 'nu', user_fname: 'New', user_lname: 'User', user_initials: 'NU' };
  const rolesParam = db => {
    const ins = inserts(db)[0];
    // INSERT column order: username, user_type, user_real_name, user_name, user_fname,
    // user_lname, user_initials, user_auth, roles, …
    return ins.params[8];
  };

  test("roles default to 'staff'", async () => {
    const r = await call('POST', '/api/admin/users', { body: base });
    expect(r.status).toBe(200);
    expect(inserts(r.db)[0].sql).toMatch(/user_auth, roles, email/);
    expect(rolesParam(r.db)).toBe('staff');
  });

  test('provided roles are normalized', async () => {
    const r = await call('POST', '/api/admin/users', { body: { ...base, roles: ['attorney', 'staff'] } });
    expect(r.status).toBe(200);
    expect(rolesParam(r.db)).toBe('staff,attorney');
  });

  test('unknown role → 400, nothing inserted', async () => {
    const r = await call('POST', '/api/admin/users', { body: { ...base, roles: ['boss'] } });
    expect(r.status).toBe(400);
    expect(inserts(r.db)).toHaveLength(0);
  });
});

describe('GET /api/admin/users', () => {
  test('carries roles', async () => {
    const r = await call('GET', '/api/admin/users');
    expect(r.status).toBe(200);
    expect(r.body.users.find(u => u.user === 2).roles).toBe('staff');
    expect(r.db.calls.find(c => /^SELECT user, username, user_name/.test(c.sql)).sql).toMatch(/user_auth, roles,/);
  });
});

describe("ALLOWED_AUTH = authorized | disabled (A2b)", () => {
  test("'authorized - SU' refused on PATCH and POST", async () => {
    const p = await call('PATCH', '/api/admin/users/2', { body: { user_auth: 'authorized - SU' } });
    expect(p.status).toBe(400);
    expect(p.body.message).toBe('user_auth must be one of: authorized, disabled');
    expect(updates(p.db)).toHaveLength(0);
    const c = await call('POST', '/api/admin/users', {
      body: { username: 'x', user_fname: 'X', user_lname: 'Y', user_initials: 'XY', user_auth: 'authorized - SU' } });
    expect(c.status).toBe(400);
    expect(inserts(c.db)).toHaveLength(0);
  });

  test('a not-yet-collapsed row saves through the pane: own record, form sends authorized', async () => {
    // users.html always sends user_auth; for user 6 (still 'authorized - SU'
    // until scripts/accessA2bCollapse.js runs) the dropdown reads 'authorized'.
    const r = await call('PATCH', '/api/admin/users/6', { body: { user_auth: 'authorized', user_name: 'IT' } });
    expect(r.status).toBe(200);
    expect(updates(r.db)[0].params).toEqual(['IT', 'authorized', 6]);
  });

  test('...but disabling yourself is still refused', async () => {
    const r = await call('PATCH', '/api/admin/users/6', { body: { user_auth: 'disabled' } });
    expect(r.status).toBe(400);
    expect(r.body.message).toBe('You cannot change your own access level');
  });

  test('a PATCH that omits user_auth never trips its validation', async () => {
    const r = await call('PATCH', '/api/admin/users/6', { body: { email: 'it@firm.test' } });
    expect(r.status).toBe(200);
    expect(updates(r.db)[0].params).toEqual(['it@firm.test', 6]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// task_email_mode (lib/taskEmailMode) — the real users row: tests/taskEmailMode.mysql.test.js
// ─────────────────────────────────────────────────────────────────────────────

describe('PATCH /api/admin/users/:id { task_email_mode }', () => {
  test("'digest' → the UPDATE writes digest; 'all' and '' write NULL", async () => {
    const r = await call('PATCH', '/api/admin/users/2', { body: { task_email_mode: 'digest' } });
    expect([r.status, r.body.updated]).toEqual([200, ['task_email_mode']]);
    expect(updates(r.db)[0].sql).toMatch(/SET `task_email_mode` = \?/);
    expect(updates(r.db)[0].params).toEqual(['digest', 2]);
    for (const v of ['all', '']) {
      const a = await call('PATCH', '/api/admin/users/2', { body: { task_email_mode: v } });
      expect(updates(a.db)[0].params).toEqual([null, 2]);
    }
  });

  test("'digest' for a user with no Task Reminder Day → 400, nothing written", async () => {
    const r = await call('PATCH', '/api/admin/users/3', { body: { task_email_mode: 'digest' } });
    expect(r.status).toBe(400);
    expect(r.body.message).toMatch(/at least one Task Reminder Day/);
    expect(updates(r.db)).toHaveLength(0);
    // the same user can still be set to every email
    expect((await call('PATCH', '/api/admin/users/3', { body: { task_email_mode: 'all' } })).status).toBe(200);
  });

  test('an unknown value → 400 naming the two values, nothing written', async () => {
    const r = await call('PATCH', '/api/admin/users/2', { body: { task_email_mode: 'weekly' } });
    expect(r.status).toBe(400);
    expect(r.body.message).toBe('task_email_mode must be "all" or "digest"');
    expect(updates(r.db)).toHaveLength(0);
  });

  test('the list carries the column', async () => {
    const r = await call('GET', '/api/admin/users');
    expect(r.db.calls.find(c => /^SELECT user, username, user_name/.test(c.sql)).sql).toMatch(/user_gcal_id, task_email_mode, user_title, user_pname, user_name_style FROM/);
  });
});

describe('PATCH /api/admin/users/:id { user_title, user_pname, user_name_style } (lib/staffName)', () => {
  test('written trimmed; blank clears; style first is stored as NULL', async () => {
    const r = await call('PATCH', '/api/admin/users/2', { body: { user_title: ' Mr. ', user_pname: '', user_name_style: 'formal' } });
    expect(r.status).toBe(200);
    expect(updates(r.db)[0].params).toEqual(['Mr.', null, 'formal', 2]);
    const f = await call('PATCH', '/api/admin/users/2', { body: { user_name_style: 'first' } });
    expect(updates(f.db)[0].params).toEqual([null, 2]);
  });

  test('a bad style or an over-long title → 400, nothing written', async () => {
    for (const body of [{ user_name_style: 'nickname' }, { user_title: 'x'.repeat(21) }, { user_pname: { a: 1 } }]) {
      const r = await call('PATCH', '/api/admin/users/2', { body });
      expect(r.status).toBe(400);
      expect(updates(r.db)).toHaveLength(0);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// The reset-address rule at elevation (MCP OAuth R7, P1a-3c)
// ─────────────────────────────────────────────────────────────────────────────
// A superuser's forgotten-password link must be mailed somewhere YisraCase does
// not itself read — or anyone who can read firm mail can become that superuser.
// Checked when a row BECOMES a superuser and when a superuser's staff address
// moves; `4lsg.com` is the default firm domain, HOSTED the firm's mailboxes.

describe('a superuser\'s reset address is checked at elevation and when their staff address moves', () => {
  const inside = (email, more = {}) => (users) => Object.assign(users.get(2), { email, recovery_email: null }, more);
  const refused = (r) => {
    expect([r.status, r.body.code]).toEqual([400, 'reset_address']);
    expect(r.body.message).toMatch(/My Settings → Password recovery/);
    expect(updates(r.db)).toHaveLength(0);
    expect(inserts(r.db)).toHaveLength(0);
  };
  const audited = (r, status) => r.db.calls.filter(c => /admin_audit_log/.test(c.sql) && JSON.stringify(c.params).includes(status));

  test.each([
    ['a firm-domain address', 'vs@4lsg.com'],
    ['a subdomain of it', 'vs@mail.4lsg.com'],
    ['a hosted mailbox', 'desk@hosted.example.test'],
    ['any address on a hosted domain', 'vs@hosted.example.test'],
    ['no address at all is NOT inside — nothing can be mailed', null, true],
  ])('giving su to someone whose reset would go to %s', async (_n, email, ok = false) => {
    const r = await call('PATCH', '/api/admin/users/2', { body: { roles: ['staff', 'su'] }, seed: inside(email) });
    if (ok) return expect(r.status).toBe(200);
    refused(r);
    await flush();
    expect(audited(r, 'user_update_refused')).toHaveLength(1);
  });

  test('an outside recovery address lets the elevation through, whatever the staff address', async () => {
    const r = await call('PATCH', '/api/admin/users/2', { body: { roles: ['staff', 'su'] }, seed: inside('vs@4lsg.com', { recovery_email: 'vs@home.example.test' }) });
    expect(r.status).toBe(200);
    expect(updates(r.db)[0].params).toEqual(['staff,su', 2]);
  });

  test('an INSIDE recovery address does not', async () => {
    refused(await call('PATCH', '/api/admin/users/2', { body: { roles: ['staff', 'su'] }, seed: inside('vs@home.example.test', { recovery_email: 'vs@hosted.example.test' }) }));
  });

  test('su and an inside address in the same PATCH: judged on the row as it would be', async () => {
    refused(await call('PATCH', '/api/admin/users/2', { body: { roles: ['staff', 'su'], email: 'vs@4lsg.com' } }));
    const r = await call('PATCH', '/api/admin/users/2', { body: { roles: ['staff', 'su'], email: 'vs@elsewhere.example.test' }, seed: inside('vs@4lsg.com') });
    expect(r.status).toBe(200);
  });

  test('a superuser\'s staff address moved inside is refused; moved outside, or by case only, is not', async () => {
    refused(await call('PATCH', '/api/admin/users/3', { body: { email: 'rr@4lsg.com' } }));
    expect((await call('PATCH', '/api/admin/users/3', { body: { email: 'rr@other.example.test' } })).status).toBe(200);
    const onFirm = (users) => Object.assign(users.get(3), { email: 'rr@4lsg.com' });
    expect((await call('PATCH', '/api/admin/users/3', { body: { email: 'RR@4lsg.com' }, seed: onFirm })).status).toBe(200);
  });

  test('a superuser already on firm mail is not refused an unrelated edit, nor having su taken away', async () => {
    const onFirm = (users) => Object.assign(users.get(3), { email: 'rr@4lsg.com' });
    expect((await call('PATCH', '/api/admin/users/3', { body: { user_title: 'Mr.' }, seed: onFirm })).status).toBe(200);
    expect((await call('PATCH', '/api/admin/users/3', { body: { roles: ['staff'], email: 'rr2@4lsg.com' }, seed: onFirm })).status).toBe(200);
  });

  test('ordinary staff may hold any address', async () => {
    expect((await call('PATCH', '/api/admin/users/2', { body: { email: 'vs@4lsg.com' } })).status).toBe(200);
    expect((await call('PATCH', '/api/admin/users/2', { body: { roles: ['staff', 'admin'] }, seed: inside('vs@4lsg.com') })).status).toBe(200);
  });

  test('a superuser cannot be CREATED on firm mail (a new account has no recovery address); on an outside address, or as staff, they can', async () => {
    const base = { username: 'nu', user_fname: 'New', user_lname: 'User', user_initials: 'NU', email: 'new@4lsg.com' };
    const r = await call('POST', '/api/admin/users', { body: { ...base, roles: ['staff', 'su'] } });
    refused(r);
    await flush();
    expect(audited(r, 'user_create_refused')).toHaveLength(1);
    expect((await call('POST', '/api/admin/users', { body: { ...base, roles: ['staff'] } })).status).toBe(200);
    expect((await call('POST', '/api/admin/users', { body: { ...base, roles: ['staff', 'su'], email: 'new@home.example.test' } })).status).toBe(200);
  });

  test('re-enabling someone who holds su is an elevation; re-enabling staff, or a superuser on an outside address, is not stopped', async () => {
    const off = (id, email) => (users) => Object.assign(users.get(id), { user_auth: 'disabled', email });
    const r = await call('POST', '/api/admin/users/3/enable', { seed: off(3, 'rr@4lsg.com') });
    refused(r);
    await flush();
    expect(audited(r, 'user_enable_refused')).toHaveLength(1);
    expect((await call('POST', '/api/admin/users/3/enable', { seed: off(3, 'rr@home.example.test') })).status).toBe(200);
    expect((await call('POST', '/api/admin/users/2/enable', { seed: off(2, 'vs@4lsg.com') })).status).toBe(200);
    expect((await call('POST', '/api/admin/users/99/enable')).status).toBe(404);
  });

  test('…and so is PATCH user_auth: authorized on a disabled row that holds su', async () => {
    const off = (email) => (users) => Object.assign(users.get(3), { user_auth: 'disabled', email });
    refused(await call('PATCH', '/api/admin/users/3', { body: { user_auth: 'authorized' }, seed: off('rr@4lsg.com') }));
    expect((await call('PATCH', '/api/admin/users/3', { body: { user_auth: 'authorized' }, seed: off('rr@home.example.test') })).status).toBe(200);
  });

  test('the enable refusal says the way round — a disabled person cannot sign in to add an address', async () => {
    const r = await call('POST', '/api/admin/users/3/enable', { seed: (users) => Object.assign(users.get(3), { user_auth: 'disabled', email: 'rr@4lsg.com' }) });
    expect(r.body.message).toMatch(/Take the superuser role off, enable them and set them a password, let them add a recovery address/);
    // the Edit form enables through PATCH (it always sends user_auth): the same words, not "they add one themselves"
    const off = (users) => Object.assign(users.get(3), { user_auth: 'disabled', email: 'rr@4lsg.com' });
    const p = await call('PATCH', '/api/admin/users/3', { body: { user_auth: 'authorized' }, seed: off });
    expect([p.status, p.body.message]).toEqual([400, r.body.message]);
    // …while someone who CAN sign in is told to add one
    const live = await call('PATCH', '/api/admin/users/2', { body: { roles: ['staff', 'su'] }, seed: (users) => Object.assign(users.get(2), { email: 'vs@4lsg.com' }) });
    expect(live.body.message).toMatch(/They add a recovery address themselves/);
  });

  test('a changed staff address ends any reset link already mailed to the old one; an edit that leaves it alone does not', async () => {
    const moved = await call('PATCH', '/api/admin/users/2', { body: { email: 'vs@other.example.test', user_title: 'Mr.' } });
    expect(moved.db.credentialWrites).toEqual([{ user: 2, values: { reset_token: null, reset_expires: null }, bump: false }]);
    expect(updates(moved.db)[0].params).toEqual(['vs@other.example.test', 'Mr.', 2]);
    for (const body of [{ user_title: 'Mr.' }, { email: 'VS@home.example.test' }, { roles: ['staff', 'admin'] }]) {
      const r = await call('PATCH', '/api/admin/users/2', { body });
      expect(r.status).toBe(200);
      expect(r.db.credentialWrites).toEqual([]);
    }
  });

  test('disabled while given su: nothing is elevated yet — the check comes at enable', async () => {
    const off = (users) => Object.assign(users.get(2), { user_auth: 'disabled', email: 'vs@4lsg.com' });
    expect((await call('PATCH', '/api/admin/users/2', { body: { roles: ['staff', 'su'] }, seed: off })).status).toBe(200);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// MCP OAuth P1a-4: a person's AI-app connections end with their password or
// their account (lib/mcpOauthUserRevoke.js). The statements on a real engine:
// tests/mcpOauthP1a4.mysql.test.js.
// ─────────────────────────────────────────────────────────────────────────────

describe('AI-app connections end when an admin sets a password or disables the account', () => {
  const two = (_u, d) => d.grants.push(
    { id: 11, user_id: 2, revoked_at: null }, { id: 12, user_id: 2, revoked_at: null },
    { id: 13, user_id: 3, revoked_at: null }, { id: 14, user_id: 2, revoked_at: 'before', revoked_reason: 'user' });
  const state = (db) => db.grants.map((g) => [g.id, g.revoked_reason || null, g.revoked_by ?? null]);
  const audit = (db) => db.calls.filter((c) => /^INSERT INTO admin_audit_log/.test(c.sql) && c.params.includes('grants_revoked'));

  test('set-password: that person\'s live connections end first, by the admin, and nobody else\'s', async () => {
    const r = await call('POST', '/api/admin/users/2/set-password', { body: { password: 'a new password' }, seed: two });
    expect(r.status).toBe(200);
    expect(state(r.db)).toEqual([[11, 'password_change', 6], [12, 'password_change', 6], [13, null, null], [14, 'user', null]]);
    // ONE transaction: the hash (and password_version + 1) first, then the connections
    expect(r.db.order).toEqual(['credentials', 'grants:2']);
    expect(r.db.credentialWrites).toEqual([{ user: 2, values: { ...GONE, password_hash: expect.stringMatching(/^\$2/) }, bump: true }]);
    expect(updates(r.db)).toEqual([]);
    expect(r.db.tx).toEqual({ begun: 1, committed: 1, rolledBack: 0 });
    expect(audit(r.db)).toHaveLength(1);
    expect(JSON.parse(audit(r.db)[0].params.find((p) => typeof p === 'string' && p.startsWith('{')))).toEqual({ reason: 'password_change', user: 2, grants: [11, 12] });
  });

  test('disable (the button and the Edit form): ended as user_disabled, before the row changes', async () => {
    const a = await call('POST', '/api/admin/users/2/disable', { seed: two });
    expect(a.status).toBe(200);
    expect(state(a.db).slice(0, 3)).toEqual([[11, 'user_disabled', 6], [12, 'user_disabled', 6], [13, null, null]]);
    expect(a.db.order).toEqual(['grants:2', 'users', 'credentials']);
    // the hash goes and the version moves: a sign-in from before approves nothing once the account is enabled again
    expect(updates(a.db).map((u) => u.sql)).toEqual(["UPDATE users SET user_auth = 'disabled' WHERE user = ?"]);
    const ENDED = [{ user: 2, values: GONE, bump: true }];
    expect(a.db.credentialWrites).toEqual(ENDED);
    const b = await call('PATCH', '/api/admin/users/2', { body: { user_auth: 'disabled' }, seed: two });
    expect(b.status).toBe(200);
    expect(state(b.db).slice(0, 3)).toEqual([[11, 'user_disabled', 6], [12, 'user_disabled', 6], [13, null, null]]);
    expect(b.db.order).toEqual(['grants:2', 'users', 'credentials']);
    // the Edit form ends the same way: no hash, no link, the version moved — once, an address change in the same save included
    expect(updates(b.db).map((u) => u.sql)).toEqual(['UPDATE users SET `user_auth` = ? WHERE user = ?']);
    expect(b.db.credentialWrites).toEqual(ENDED);
    const c = await call('PATCH', '/api/admin/users/2', { body: { user_auth: 'disabled', email: 'moved@elsewhere.example.test' }, seed: two });
    expect(c.status).toBe(200);
    expect([updates(c.db).length, c.db.credentialWrites]).toEqual([1, ENDED]);
    // …and only when the save disables: an already-disabled row, or one staying authorized, keeps its hash and version
    const d = await call('PATCH', '/api/admin/users/2', { body: { user_auth: 'disabled', user_fname: 'Renamed' }, seed: (u, db) => { two(u, db); u.get(2).user_auth = 'disabled'; } });
    expect([d.status, updates(d.db).length, d.db.credentialWrites]).toEqual([200, 1, []]);
  });

  // AI user B1: the connections this person APPROVED for an AI user end with the account too (both sites),
  // so that enabling the person again brings none of them back.
  test('disable (the button and the Edit form) also ends the AI users\' connections this person approved, and nobody else\'s', async () => {
    const withAi = (u, d) => { two(u, d); d.grants.push(
      { id: 21, user_id: 9, approved_by: 2, revoked_at: null }, { id: 22, user_id: 9, approved_by: 3, revoked_at: null },
      { id: 23, user_id: 9, approved_by: 2, revoked_at: 'before', revoked_reason: 'user' }); };
    for (const [how, send] of [
      ['the button', () => call('POST', '/api/admin/users/2/disable', { seed: withAi })],
      ['the Edit form', () => call('PATCH', '/api/admin/users/2', { body: { user_auth: 'disabled' }, seed: withAi })],
    ]) {
      const r = await send();
      expect([how, r.status]).toEqual([how, 200]);
      expect([how, state(r.db)]).toEqual([how, [[11, 'user_disabled', 6], [12, 'user_disabled', 6], [13, null, null], [14, 'user', null],
        [21, 'user_disabled', 6], [22, null, null], [23, 'user', null]]]);
      expect(r.db.order).toEqual(['grants:2', 'users', 'credentials']);   // ended before the row changes, as their own are
      expect(JSON.parse(audit(r.db)[0].params.find((p) => typeof p === 'string' && p.startsWith('{')))).toEqual({ reason: 'user_disabled', user: 2, grants: [11, 12, 21] });
    }
    // a save that disables nobody ends none of them
    const stays = await call('PATCH', '/api/admin/users/2', { body: { user_fname: 'Renamed' }, seed: withAi });
    expect([stays.status, state(stays.db)[4]]).toEqual([200, [21, null, null]]);
  });

  test('set-password for a user that is not there: 404, nothing ended, nothing audited', async () => {
    const r = await call('POST', '/api/admin/users/99/set-password', { body: { password: 'a new password' }, seed: (u, d) => { d.noRow = true; } });
    expect([r.status, audit(r.db).length]).toEqual([404, 0]);
  });

  test('nothing to end → nothing audited; and no other edit touches the connections', async () => {
    const none = await call('POST', '/api/admin/users/2/set-password', { body: { password: 'a new password' } });
    expect([none.status, audit(none.db).length, none.db.order]).toEqual([200, 0, ['credentials', 'grants:2']]);
    for (const body of [{ user_fname: 'Renamed' }, { user_auth: 'authorized' }, { roles: ['staff'] }]) {
      const r = await call('PATCH', '/api/admin/users/2', { body, seed: two });
      expect(r.status).toBe(200);
      expect(r.db.order.filter((o) => o.startsWith('grants'))).toEqual([]);
      expect(state(r.db).slice(0, 2)).toEqual([[11, null, null], [12, null, null]]);
    }
  });

  test('the connections cannot be ended → the password and the account are left as they were', async () => {
    const broken = (u, d) => { two(u, d); d.g.failNext = new Error('db down'); };
    const quiet = jest.spyOn(console, 'error').mockImplementation(() => {});
    for (const [m, p, body] of [['POST', '/api/admin/users/2/set-password', { password: 'a new password' }],
      ['POST', '/api/admin/users/2/disable', undefined], ['PATCH', '/api/admin/users/2', { user_auth: 'disabled' }]]) {
      const r = await call(m, p, { body, seed: broken });
      expect(r.status).toBe(500);
      // a password: the hash was written inside the transaction that failed, and rolled back with it; a disable: never reached
      expect([updates(r.db), r.db.credentialWrites.length]).toEqual([[], p.endsWith('set-password') ? 1 : 0]);
      expect(r.db.tx).toEqual({ begun: 1, committed: 0, rolledBack: 1 });
    }
    quiet.mockRestore();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// AI users (AI user A1; lib/userKind.js): users.user_type = 2
// ─────────────────────────────────────────────────────────────────────────────

describe('an AI user through the Users routes', () => {
  const AI = 40;
  const withAi = (extra = {}) => (users) => users.set(AI, { user: AI, username: 'helper', user_type: 2, ai_as_staff: 0, user_auth: 'authorized', roles: 'staff', task_remind_freq: 'Monday', email: null, recovery_email: null, ...extra });
  const patch = (id, body, seed = withAi()) => call('PATCH', `/api/admin/users/${id}`, { body, seed });
  const refused = async (id, body, message, seed) => {
    const r = await patch(id, body, seed);
    expect([r.status, r.body.message]).toEqual([400, message]);
    expect(updates(r.db)).toEqual([]);
    expect(r.db.credentialWrites || []).toEqual([]);
  };

  test.each([
    [{ email: 'ai@home.example.test' }, 'An AI user cannot have an email address'],
    [{ default_email: 'desk@home.example.test' }, 'An AI user cannot have a default sender'],
    [{ phone: '2485550100' }, 'An AI user cannot have a phone number'],
    [{ default_phone: '2485550100' }, 'An AI user cannot have a default phone line'],
    [{ allow_sms: 1 }, 'An AI user cannot have text messages'],
    [{ does_appts: 1 }, 'An AI user cannot have appointments'],
    [{ task_email_mode: 'digest' }, 'An AI user is sent no task emails, so it has no summary'],
    // AI user A2b: its roles are fixed at 'staff'; no edit names them, whatever the value (the earlier allowance of '' and automation is gone)
    [{ roles: ['staff', 'su'] }, 'An AI user\'s roles are fixed and cannot be changed'],
    [{ roles: ['it'] }, 'An AI user\'s roles are fixed and cannot be changed'],
    [{ roles: ['admin'] }, 'An AI user\'s roles are fixed and cannot be changed'],
    [{ roles: ['attorney'] }, 'An AI user\'s roles are fixed and cannot be changed'],
    [{ roles: ['form_dev'] }, 'An AI user\'s roles are fixed and cannot be changed'],
    [{ roles: 'staff,admin,it' }, 'An AI user\'s roles are fixed and cannot be changed'],
    [{ roles: ['staff', 'automation'] }, 'An AI user\'s roles are fixed and cannot be changed'],
    [{ roles: ['staff'] }, 'An AI user\'s roles are fixed and cannot be changed'],
    [{ roles: '' }, 'An AI user\'s roles are fixed and cannot be changed'],
    [{ roles: [] }, 'An AI user\'s roles are fixed and cannot be changed'],
    [{ user_type: 1 }, 'An AI user cannot be turned into a person'],
    [{ user_type: 0 }, 'An AI user cannot be turned into a person'],
  ])('PATCH %j on an AI user → 400 with the reason, nothing written', async (body, message) => {
    await refused(AI, body, message);
  });

  test('a refused key is refused among allowed ones: the whole edit is dropped', async () => {
    await refused(AI, { user_name: 'Helper', email: 'ai@home.example.test' }, 'An AI user cannot have an email address');
  });

  test('what an AI user may be given is written: a name, emptied fields, its own kind again; never its roles', async () => {
    const r = await patch(AI, { user_name: 'Helper', email: '', phone: '', allow_sms: 0, does_appts: 0, task_email_mode: 'all', user_type: 2 });
    expect(r.status).toBe(200);
    expect(updates(r.db)).toHaveLength(1);
    expect(updates(r.db)[0].sql).not.toMatch(/roles/);
  });

  test('show as staff: written 1 / 0 on an AI user, from true / false or 1 / 0 only', async () => {
    for (const [sent, stored] of [[true, 1], [1, 1], [false, 0], [0, 0]]) {
      const r = await patch(AI, { ai_as_staff: sent });
      expect(r.status).toBe(200);
      expect(updates(r.db)).toHaveLength(1);
      expect(updates(r.db)[0].sql).toBe('UPDATE users SET `ai_as_staff` = ? WHERE user = ?');
      expect(updates(r.db)[0].params).toEqual([stored, AI]);
    }
    for (const bad of ['1', 'true', 'no', 2, null, [1]]) await refused(AI, { ai_as_staff: bad }, 'ai_as_staff must be true or false');
  });

  test('a person: the switch is refused, and so is becoming an AI user; turning the switch off is no change to refuse', async () => {
    await refused(2, { ai_as_staff: true }, 'Only an AI user can be shown as staff');
    await refused(2, { user_type: 2 }, 'A person cannot be turned into an AI user');
    await refused(6, { user_type: 2, user_name: 'x' }, 'A person cannot be turned into an AI user');
    expect((await patch(2, { ai_as_staff: false })).status).toBe(200);
    // a person keeps everything an AI user is refused
    const r = await patch(2, { email: 'vs@other.example.test', allow_sms: 1, does_appts: 1, roles: ['staff', 'attorney'], user_type: 1 });
    expect(r.status).toBe(200);
  });

  test('POST: no AI user is made here, and the switch is not taken on create', async () => {
    const base = { username: 'NEW', user_fname: 'N', user_lname: 'U', user_name: 'New User', user_initials: 'NU', user_auth: 'authorized' };
    const ok = await call('POST', '/api/admin/users', { body: base });
    expect(ok.status).toBe(200);                                    // the body is a good one …
    const r = await call('POST', '/api/admin/users', { body: { ...base, user_type: 2 } });
    expect([r.status, r.body.message]).toEqual([400, 'An AI user cannot be created here']);   // … and only the kind refuses it
    expect(inserts(r.db)).toEqual([]);
    const sw = await call('POST', '/api/admin/users', { body: { ...base, ai_as_staff: true } });
    expect(inserts(sw.db).every((c) => !/ai_as_staff/.test(c.sql))).toBe(true);
  });

  test('set-password: 400, nothing stored, no connection ended; a person\'s is stored as before', async () => {
    const seed = (users, d) => { withAi()(users); d.grants.push({ id: 11, user_id: AI, revoked_at: null }); };
    const r = await call('POST', `/api/admin/users/${AI}/set-password`, { body: { password: 'a new password' }, seed });
    expect([r.status, r.body.message]).toEqual([400, 'An AI user cannot have a password']);
    expect(r.db.credentialWrites || []).toEqual([]);
    expect(r.db.grants[0].revoked_at).toBeNull();
    expect((await call('POST', '/api/admin/users/2/set-password', { body: { password: 'a new password' }, seed })).status).toBe(200);
  });

  test('the list: every row carries ai and as_staff as booleans, and the stored column is not sent', async () => {
    const seed = (users) => { withAi()(users); users.set(41, { user: 41, username: 'shown', user_type: 2, ai_as_staff: 1, user_auth: 'authorized', roles: 'staff' }); users.get(2).user_type = 1; users.get(2).ai_as_staff = 1; };
    const r = await call('GET', '/api/admin/users', { seed });
    expect(r.status).toBe(200);
    expect(r.db.calls.find(c => /^SELECT user, username, user_name/.test(c.sql)).sql).toMatch(/ roles, user_type, ai_as_staff, email, /);
    const by = Object.fromEntries(r.body.users.map((u) => [u.user, u]));
    expect([by[AI].ai, by[AI].as_staff, by[AI].user_type]).toEqual([true, false, 2]);
    expect([by[41].ai, by[41].as_staff]).toEqual([true, true]);
    expect([by[2].ai, by[2].as_staff]).toEqual([false, false]);        // the switch means nothing on a person
    expect([by[3].ai, by[3].as_staff]).toEqual([false, false]);        // a row with no user_type in the fake reads as a person
    expect(r.body.users.every((u) => !('ai_as_staff' in u))).toBe(true);
  });
});
