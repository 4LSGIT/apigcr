// tests/aiUserA2b.routes.test.js
//
// AI user A2b: making and managing an AI user (lib/userKind.js) on the Users
// routes, routes/admin.users.js. The REAL router behind the REAL superuser
// chain (the staff token, the su check, the step-up, the rate limiter raised
// by its env knob) over a scripted users table that is kept across the calls
// of one test. Nothing of the route is mocked.
//
// WHAT IS HELD
//   - POST { kind: 'ai', user_name, as_staff? }: the answer, the one INSERT
//     (its text and every bound value), the order lock → username → insert in
//     one transaction, a credentials row with no password, the audit entry.
//   - The body: `kind` is the text 'ai' or the request is a 400 and makes
//     nobody, a person included; a name is text and passes userKind.aiNameOf
//     (each look-alike spelling is refused in words a person reads, or stored
//     normalised); as_staff is true / false / 1 / 0; any other field is a 400
//     that names it, before any statement runs.
//   - What the server derives: the username ai-<n> (the lowest n free, at most
//     200 tried), the name columns, the initials.
//   - Refused with 409: a name an active user goes by (display name, real
//     name, first + last; no case, no accent), the automations user's name
//     whatever its state, the cap of active AI users, no id left.
//   - THE LOCK: every create, enable and edit that enables or names a name
//     opens its transaction with the one FOR UPDATE read of users, and sends
//     nothing to the pool until it ends.
//   - PATCH on an AI user: its name by the same rule, the derived columns
//     following a changed name; roles, username and the derived columns
//     refused by name; RingCentral and a calendar refused; the count of open
//     tasks when "show as staff" goes 1 → 0; enabling at the cap.
//   - Enable and disable on an AI user: no password is given, the cap holds,
//     its name is checked again.
//   - One active user per name from the person's side: a person's create,
//     enable and rename are refused while an active AI user goes by the name.
//
// The INSERT on a real engine: tests/aiUserA2b.mysql.test.js. A person's
// create and edit: tests/adminUsersRoles.test.js. No name here is real.
//
// Only `//` comments in this file.
//
// Run: npx jest --runTestsByPath tests/aiUserA2b.routes.test.js
'use strict';

process.env.JWT_SECRET = 'ai-user-a2b-routes-test-secret';
process.env.SU_RATE_LIMIT_USERS = '100000';

jest.setTimeout(30000);

const express = require('express');
const http = require('http');
const jwt = require('jsonwebtoken');

const router = require('../routes/admin.users');
const userKind = require('../lib/userKind');
const { mintElevationToken } = require('../lib/auth.superuser');

const SU = 6;
const CAP = 'At most 10 AI users can be active at once. Disable one first.';
const NO_ID = 'No user id is left: a firm holds at most 127 users, and ids are not used twice';
const LOCK = 'SELECT user, username, user_type, ai_as_staff, user_auth, user_name, user_real_name, user_fname, user_lname FROM users FOR UPDATE';
const LOCK_COLS = ['user', 'username', 'user_type', 'ai_as_staff', 'user_auth', 'user_name', 'user_real_name', 'user_fname', 'user_lname'];
const RULE = "The name can hold only plain English letters, digits, single spaces and . ' & ( ) _ - ; it starts with a letter or a digit and ends with a letter, a digit, a full stop or a closing bracket";
const AI_INSERT = 'INSERT INTO users (username, user_type, user_real_name, user_name, user_fname, user_lname, user_initials, user_auth, roles, email, phone, default_phone, default_email, allow_sms, ringcentral, does_appts, user_gcal_id, ai_as_staff) '
  + "VALUES (?, ?, ?, ?, ?, '', ?, 'authorized', 'staff', NULL, NULL, NULL, NULL, 0, 0, 0, NULL, ?)";
const OPEN_TASKS = "SELECT COUNT(*) AS n FROM tasks WHERE task_to = ? AND task_status IN ('Pending', 'Due Today', 'Overdue')";

const person = (user, user_name, over = {}) => ({ user, username: 'u' + user, user_name, user_real_name: null, user_fname: '', user_lname: '', user_type: 1, ai_as_staff: 0, user_auth: 'authorized', roles: 'staff', task_remind_freq: null, email: null, recovery_email: null, ...over });
const aiRow = (user, user_name, over = {}) => ({ user, username: 'ai-' + user, user_name, user_real_name: user_name, user_fname: user_name, user_lname: '', user_type: 2, ai_as_staff: 0, user_auth: 'authorized', roles: 'staff', task_remind_freq: null, email: null, recovery_email: null, ...over });
// the engine's comparison of the two columns: no case, no trailing spaces
const same = (a, b) => String(a).trimEnd().toLowerCase() === String(b).trimEnd().toLowerCase();

function world(seed) {
  const users = new Map([[0, person(0, 'Automations', { user_type: 0, username: 'automations', roles: 'automation' })], [SU, person(SU, 'Made Up Six', { roles: 'it,admin,su' })], [7, person(7, 'Made Up Seven')]]);
  const d = {
    users, calls: [], audits: [], nextId: 30, insertError: null, insertId: undefined, openTasks: 0, openTasksError: null, onPoolInTx: [], txFirst: [], waits: [], restoreError: null, lockError: null,
    // `hook` = { match, run }: run(users) once, AFTER the pool has answered the first statement `match` fits — another request's
    // committed change landing between this request's read and its transaction
    hook: null,
    query: async (sql, params = [], onConn = false) => {
      const s = String(sql).replace(/\s+/g, ' ').trim();
      const h = !onConn && d.hook && d.hook.match.test(s) ? d.hook : null;
      if (h) d.hook = null;
      const r = await d.answer(s, params, onConn);
      if (h) h.run(users);
      return r;
    },
    answer: async (s, params, onConn) => {
      d.calls.push({ sql: s, params });
      // a statement sent to the POOL while a transaction is open (the audit rows are written after the answer)
      const open = d.tx.begun - d.tx.committed - d.tx.rolledBack;
      if (open > 0 && !onConn && !/audit_log/.test(s)) d.onPoolInTx.push(s);
      // lib/usersLock.js: the short wait is set before the lock and put back straight after it, on the same connection
      if (/^SET SESSION innodb_lock_wait_timeout = /.test(s)) { d.waits.push([s, onConn]); if (d.restoreError && / DEFAULT$/.test(s)) throw d.restoreError; return [{}]; }
      if (onConn && d.fresh) { d.fresh = false; d.txFirst.push(s); }
      const g = d.g.handle(s, params); if (g) return g;
      if (/^INSERT INTO admin_audit_log/.test(s)) { d.audits.push({ status: params[5], details: params[10] ? JSON.parse(params[10]) : null }); return [{ affectedRows: 1 }]; }
      if (/jwt_api_audit_log/.test(s)) return [{ affectedRows: 1 }];
      if (s === LOCK && d.lockError) throw d.lockError;
      if (s === LOCK) return [[...users.values()].map((u) => Object.fromEntries(LOCK_COLS.map((k) => [k, u[k] === undefined ? null : u[k]])))];
      if (s === 'SELECT user FROM users WHERE username = ? LIMIT 1') return [[...users.values()].filter((u) => same(u.username, params[0])).map((u) => ({ user: u.user }))];
      if (s === 'SELECT user FROM users WHERE username = ? AND user != ? LIMIT 1') return [[...users.values()].filter((u) => same(u.username, params[0]) && u.user !== params[1]).map((u) => ({ user: u.user }))];
      if (s === AI_INSERT) {
        if (d.insertError) throw d.insertError;
        const id = d.insertId !== undefined ? d.insertId : d.nextId++;
        const [username, user_type, user_real_name, user_name, user_fname, user_initials, ai_as_staff] = params;
        users.set(id, { user: id, username, user_type, user_real_name, user_name, user_fname, user_lname: '', user_initials, user_auth: 'authorized', roles: 'staff', email: null, recovery_email: null, ai_as_staff });
        return [{ insertId: id, affectedRows: 1 }];
      }
      if (/^INSERT INTO users /.test(s)) { const id = d.nextId++; users.set(id, person(id, params[3], { username: params[0], user_type: params[1], user_real_name: params[2], user_fname: params[4], user_lname: params[5], user_auth: params[7] })); return [{ insertId: id, affectedRows: 1 }]; }
      if (s === 'SELECT user, username, user_name, user_type, ai_as_staff, user_auth, roles, task_remind_freq, email, recovery_email FROM users WHERE user = ?'
        || s === 'SELECT user, user_type, user_auth, roles, email, recovery_email FROM users WHERE user = ?') {
        const u = users.get(Number(params[0])); return [u ? [{ ...u }] : []];
      }
      if (s === OPEN_TASKS) { if (d.openTasksError) throw d.openTasksError; return [[{ n: d.openTasks }]]; }
      if (s === 'SELECT user, user_type FROM users WHERE user = ?') { const u = users.get(Number(params[0])); return [u ? [{ user: u.user, user_type: u.user_type }] : []]; }
      if (/^SELECT user, username, user_name, user_real_name/.test(s)) return [[...users.values()].map((u) => ({ ...u }))];
      let m = /^UPDATE users SET user_auth = '(disabled|authorized)' WHERE user = \?$/.exec(s);
      if (m) { const u = users.get(params[0]); if (u) u.user_auth = m[1]; return [{ affectedRows: u ? 1 : 0 }]; }
      m = /^UPDATE users SET (.+) WHERE user = \?$/.exec(s);
      if (m) {
        const u = users.get(params[params.length - 1]);
        if (u) m[1].split(', ').forEach((c, i) => { u[c.replace(/`/g, '').replace(' = ?', '')] = params[i]; });
        return [{ affectedRows: u ? 1 : 0 }];
      }
      throw new Error('unscripted query: ' + s);
    },
  };
  d.g = require('./helpers/grantsFake').grantsFake(d);
  // the transaction's own connection: its statements are told from the pool's
  d.getConnection = async () => ({
    beginTransaction: async () => { d.tx.begun++; d.fresh = true; },
    commit: async () => { d.tx.committed++; },
    rollback: async () => { d.tx.rolledBack++; },
    release() {}, destroy() {},
    query: (sql, params) => d.query(sql, params, true),
  });
  if (seed) seed(users, d);
  return d;
}

// raw: the request body as text, for a key JSON.stringify cannot write
function send(db, method, urlPath, body, { raw } = {}) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.db = db; next(); });
  app.use(router);
  const token = jwt.sign({ sub: SU, username: 'u' + SU, user_type: 1, user_auth: 'authorized', roles: ['it', 'admin', 'su'], aud: 'staff' }, process.env.JWT_SECRET, { expiresIn: '5m' });
  return new Promise((resolve, reject) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const payload = raw !== undefined ? raw : (body === undefined ? null : JSON.stringify(body));
      const req = http.request({ host: '127.0.0.1', port: server.address().port, path: urlPath, method,
        headers: { authorization: 'Bearer ' + token, 'x-su-elevation': mintElevationToken(SU), ...(payload ? { 'content-type': 'application/json' } : {}) } }, (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => { server.close(); resolve({ status: res.statusCode, body: JSON.parse(data || '{}') }); });
      });
      req.setTimeout(10000, () => req.destroy(new Error('timeout')));
      req.on('error', (e) => { server.close(); reject(e); });
      if (payload) req.write(payload);
      req.end();
    });
  });
}
const create = (db, body, opts) => send(db, 'POST', '/api/admin/users', body, opts);
const patch = (db, id, body) => send(db, 'PATCH', `/api/admin/users/${id}`, body);
const userInserts = (db) => db.calls.filter((c) => /^INSERT INTO users /.test(c.sql));
const userWrites = (db) => db.calls.filter((c) => /^(INSERT INTO|UPDATE) users /.test(c.sql) && !/password_version = password_version \+ 1/.test(c.sql));
const onUsers = (db) => db.calls.filter((c) => /\busers\b/.test(c.sql) && !/audit_log/.test(c.sql));
const secretStatements = (db) => db.calls.filter((c) => /user_secrets/.test(c.sql));
const flush = () => new Promise((r) => setImmediate(r));

beforeEach(() => { jest.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => { jest.restoreAllMocks(); });

describe('lib/userKind.js: the cap and the fragment the count uses', () => {
  test('ten, and (user_type = 2) by alias', () => {
    expect(userKind.AI_USER_CAP).toBe(10);
    expect([userKind.aiSql(), userKind.aiSql('u')]).toEqual(['(user_type = 2)', '(u.user_type = 2)']);
    expect(() => userKind.aiSql('u;')).toThrow();
  });
});

describe('POST /api/admin/users { kind: \'ai\' }: an AI user is made', () => {
  test('the answer, the one INSERT with every value, one transaction in order, no credentials, the audit entry', async () => {
    const db = world();
    const r = await create(db, { kind: 'ai', user_name: '  Intake Helper ', as_staff: true });
    expect(r).toEqual({ status: 200, body: { status: 'success', user: 30, username: 'ai-1', user_name: 'Intake Helper', ai: true, as_staff: true } });
    expect(userInserts(db)).toEqual([{ sql: AI_INSERT, params: ['ai-1', 2, 'Intake Helper', 'Intake Helper', 'Intake Helper', 'IH', 1] }]);
    // the lock is the first statement on users, then the username, then the insert, inside one committed transaction
    expect(onUsers(db).map((c) => c.sql)).toEqual([LOCK, AI_INSERT, 'SELECT password_version FROM users WHERE user = ? FOR UPDATE']);
    expect(onUsers(db)[0].params).toEqual([]);
    expect([db.txFirst, db.onPoolInTx]).toEqual([[LOCK], []]);
    expect(db.tx).toEqual({ begun: 1, committed: 1, rolledBack: 0 });
    // its credentials row, written after the insert in the same transaction: no password, no link, no version bump
    expect(db.credentialWrites).toEqual([{ user: 30, values: { password_hash: null, reset_token: null, reset_expires: null }, bump: false }]);
    const sqls = db.calls.map((c) => c.sql);
    expect(sqls.findIndex((x) => /^INSERT INTO user_secrets /.test(x))).toBeGreaterThan(sqls.indexOf(AI_INSERT));
    await flush();
    expect(db.audits).toEqual([{ status: 'user_created', details: { new_user_id: 30, username: 'ai-1', user_name: 'Intake Helper', user_auth: 'authorized', roles: 'staff', with_password: false, ai: true, as_staff: true } }]);
    // and the list says what it is
    const list = await send(db, 'GET', '/api/admin/users');
    const made = list.body.users.find((u) => u.user === 30);
    expect([made.ai, made.as_staff, made.user_type, made.has_hash, 'ai_as_staff' in made]).toEqual([true, true, 2, false, false]);
  });

  test.each([[undefined, 0, false], [false, 0, false], [0, 0, false], [true, 1, true], [1, 1, true]])('as_staff %j is stored %j', async (sent, stored, said) => {
    const db = world();
    const body = { kind: 'ai', user_name: 'Helper' };
    if (sent !== undefined) body.as_staff = sent;
    const r = await create(db, body);
    expect([r.status, r.body.as_staff]).toEqual([200, said]);
    expect(userInserts(db)[0].params[6]).toBe(stored);
  });

  test('a name of exactly 20 characters is taken; the roles are staff and nothing else, whatever exists', async () => {
    const db = world();
    const name = 'Deadline Watcher Two';
    expect(name).toHaveLength(20);
    const r = await create(db, { kind: 'ai', user_name: name });
    expect(r.status).toBe(200);
    expect(userInserts(db)[0].sql).toContain("'authorized', 'staff', NULL, NULL, NULL, NULL, 0, 0, 0, NULL, ?)");
    for (const role of userKind.AI_REFUSED_ROLES) expect(userInserts(db)[0].sql).not.toMatch(new RegExp(`'[^']*\\b${role}\\b[^']*'`));
  });
});

describe('the body of an AI user\'s create', () => {
  const PERSON_BODY = { username: 'NEW', user_fname: 'N', user_lname: 'U', user_name: 'New User', user_initials: 'NU', user_auth: 'authorized' };
  const nothing = (db) => { expect(userWrites(db)).toEqual([]); expect(onUsers(db)).toEqual([]); expect(db.tx.begun).toBe(0); expect(db.credentialWrites || []).toEqual([]); };

  test.each([[['ai']], [2], ['AI'], [' ai'], ['ai '], [null], [true], [{}], [''], ['person'], [['a', 'i']], [0]])('kind %j → 400, and nobody is made', async (kind) => {
    const db = world();
    const r = await create(db, { kind, user_name: 'Helper' });
    expect(r).toEqual({ status: 400, body: { status: 'error', message: "kind must be 'ai'" } });
    nothing(db);
  });

  test('a person\'s whole body with a kind that is not \'ai\' makes no person either; without the key it makes one, as before', async () => {
    for (const kind of ['AI', ['ai'], 'person', null]) {
      const db = world();
      const r = await create(db, { ...PERSON_BODY, kind });
      expect([r.status, r.body.message]).toEqual([400, "kind must be 'ai'"]);
      nothing(db);
    }
    const db = world();
    const ok = await create(db, PERSON_BODY);
    expect(ok.status).toBe(200);
    expect(userInserts(db)).toHaveLength(1);
    expect(userInserts(db)[0].sql).not.toMatch(/ai_as_staff/);
    expect(userInserts(db)[0].params[1]).toBe(1);
    // and a person's create still refuses the AI kind
    const db2 = world();
    const no = await create(db2, { ...PERSON_BODY, user_type: 2 });
    expect([no.status, no.body.message]).toEqual([400, 'An AI user cannot be created here']);
    expect(userInserts(db2)).toEqual([]);
  });

  test.each([
    [['Helper'], 'The name must be text'], [{ a: 1 }, 'The name must be text'], [7, 'The name must be text'], [null, 'The name must be text'], [true, 'The name must be text'],
    ['', 'A name is required'], ['   ', 'A name is required'], ['\u00a0', 'A name is required'], ['\u3000 \u2003', 'A name is required'], ['\ufeff', 'A name is required'],
    ['x'.repeat(21), 'The name is longer than 20 characters'], [' ' + 'x'.repeat(21) + ' ', 'The name is longer than 20 characters'], ['\ufdfa\ufdfa', 'The name is longer than 20 characters'],
    ['a\nb', 'CONTROL'], ['Helper\n', 'CONTROL'], ['\tHelper', 'CONTROL'], ['a\u0000b', 'CONTROL'], ['a\rb', 'CONTROL'], ['a\u001fb', 'CONTROL'], ['a\u007fb', 'CONTROL'], ['a\u0085b', 'CONTROL'], ['a\u009fb', 'CONTROL'], ['\u2028x', 'CONTROL'], ['x\u2029', 'CONTROL'],
  ])('user_name %j → 400', async (user_name, message) => {
    const db = world();
    const r = await create(db, { kind: 'ai', user_name });
    expect(r).toEqual({ status: 400, body: { status: 'error', message: message === 'CONTROL' ? 'The name cannot hold a line break or a control character' : message } });
    expect(r.body.message).not.toMatch(/user_name|_/);
    nothing(db);
  });

  test('no user_name at all → 400', async () => {
    const db = world();
    expect((await create(db, { kind: 'ai' })).body.message).toBe('The name must be text');
    nothing(db);
  });

  test.each([['true'], ['false'], ['1'], [2], [-1], [[1]], [[true]], [null], [{}], ['']])('as_staff %j → 400', async (as_staff) => {
    const db = world();
    const r = await create(db, { kind: 'ai', user_name: 'Helper', as_staff });
    expect(r).toEqual({ status: 400, body: { status: 'error', message: 'as_staff must be true or false' } });
    nothing(db);
  });

  test.each([
    ['roles', ['staff']], ['roles', 'su'], ['password', 'a made-up password'], ['email', 'ai@home.example.test'], ['phone', '2485550100'], ['default_email', 'desk@home.example.test'],
    ['default_phone', '2485550100'], ['allow_sms', 0], ['does_appts', 0], ['task_email_mode', 'digest'], ['user_type', 2], ['user_type', 1], ['user_auth', 'authorized'], ['username', 'chosen'],
    ['user_fname', 'F'], ['user_lname', 'L'], ['user_initials', 'FL'], ['user_real_name', 'F L'], ['ringcentral', 0], ['user_gcal_id', ''], ['ai_as_staff', true], ['recovery_email', null],
    ['user_title', 'Dr.'], ['user', 5], ['password_version', 9], ['anything_else', null],
  ])('%s in the body → 400 naming it, before any statement', async (field, value) => {
    const db = world();
    const r = await create(db, { kind: 'ai', user_name: 'Helper', as_staff: true, [field]: value });
    expect(r).toEqual({ status: 400, body: { status: 'error', message: `An AI user cannot be given "${field}": only user_name and as_staff` } });
    nothing(db);
  });

  test('a key JSON writes as its own property (__proto__) is refused too; a long key is named by its first 40 characters', async () => {
    let db = world();
    let r = await create(db, undefined, { raw: '{"kind":"ai","user_name":"Helper","__proto__":{"roles":"su"}}' });
    expect([r.status, r.body.message]).toEqual([400, 'An AI user cannot be given "__proto__": only user_name and as_staff']);
    nothing(db);
    db = world();
    r = await create(db, { kind: 'ai', user_name: 'Helper', ['k'.repeat(90)]: 1 });
    expect([r.status, r.body.message]).toEqual([400, `An AI user cannot be given "${'k'.repeat(40)}": only user_name and as_staff`]);
    nothing(db);
  });
});

describe('what the server derives', () => {
  test.each([
    ['Intake Helper', 'IH'], ['helper', 'H'], ['a b c d', 'ABC'], ['2nd line', '2L'], ['Filing-desk AI', 'FDA'], ['O\'Neil & Co.', 'ONC'], ['x', 'X'], ['a_b (c)', 'ABC'], ['7', '7'],
  ])('the name %j → first, real and display name as given, last name empty, initials %j', async (name, initials) => {
    const db = world();
    const r = await create(db, { kind: 'ai', user_name: name });
    expect(r.status).toBe(200);
    expect(userInserts(db)[0].params).toEqual(['ai-1', 2, name, name, name, initials, 0]);
    expect(userInserts(db)[0].params[5].length).toBeLessThanOrEqual(3);
  });

  test('the username is ai-<n>, the lowest n no row holds, compared as the engine compares (no case)', async () => {
    const db = world((users) => { users.set(8, aiRow(8, 'First Helper', { username: 'ai-1' })); users.set(9, person(9, 'Made Up Nine', { username: 'AI-2' })); users.set(10, aiRow(10, 'Fourth Helper', { username: 'ai-4' })); });
    const r = await create(db, { kind: 'ai', user_name: 'Helper' });
    expect([r.status, r.body.username]).toEqual([200, 'ai-3']);
    // read off the locked rows: no statement asks for a username, on the connection or on the pool
    expect(db.calls.filter((c) => /WHERE username = /.test(c.sql))).toEqual([]);
    expect(db.onPoolInTx).toEqual([]);
    // the next one takes the next gap
    expect((await create(db, { kind: 'ai', user_name: 'Helper Two' })).body.username).toBe('ai-5');
  });

  test('200 usernames tried and none free → 409, nobody made, the transaction ends clean', async () => {
    // more rows than the table can hold, so the fake gives them ids no real row has (below 0: not at the id ceiling)
    const db = world((users) => { for (let n = 1; n <= 200; n++) users.set(-n, person(-n, 'Filler ' + n, { username: 'ai-' + n, user_auth: 'disabled' })); });
    const r = await create(db, { kind: 'ai', user_name: 'Helper' });
    expect(r).toEqual({ status: 409, body: { status: 'error', message: 'No username is free for an AI user' } });
    expect(userInserts(db)).toEqual([]);
    expect(db.tx).toEqual({ begun: 1, committed: 1, rolledBack: 0 });
    // with ai-200 free it is the one taken
    const one = world((users) => { for (let n = 1; n <= 199; n++) users.set(-n, person(-n, 'Filler ' + n, { username: 'ai-' + n, user_auth: 'disabled' })); });
    expect((await create(one, { kind: 'ai', user_name: 'Helper' })).body.username).toBe('ai-200');
  });
});

describe('refused with 409', () => {
  test('a name an ACTIVE user has (any kind, any case) is refused; a disabled user\'s name is free', async () => {
    for (const taken of [person(8, 'intake helper'), aiRow(8, 'INTAKE HELPER'), person(8, 'Intake Helper', { user_auth: 'authorized - SU' })]) {
      const db = world((users) => users.set(8, taken));
      const r = await create(db, { kind: 'ai', user_name: 'Intake Helper' });
      expect(r).toEqual({ status: 409, body: { status: 'error', message: 'The name "Intake Helper" is already an active user\'s' } });
      expect(userInserts(db)).toEqual([]);
    }
    const auto = world();
    expect((await create(auto, { kind: 'ai', user_name: 'automations' })).status).toBe(409);       // the automations user's name too
    const db = world((users) => users.set(8, person(8, 'Intake Helper', { user_auth: 'disabled' })));
    expect((await create(db, { kind: 'ai', user_name: 'Intake Helper' })).status).toBe(200);
  });

  test('the cap: ten AI users that are not disabled → 409; nine and any number disabled → made; people do not count', async () => {
    const fill = (active, disabled) => (users) => {
      for (let i = 0; i < active; i++) users.set(40 + i, aiRow(40 + i, 'Active ' + i));
      for (let i = 0; i < disabled; i++) users.set(60 + i, aiRow(60 + i, 'Off ' + i, { user_auth: 'disabled' }));
      for (let i = 0; i < 12; i++) users.set(80 + i, person(80 + i, 'Person ' + i));
    };
    let db = world(fill(10, 0));
    let r = await create(db, { kind: 'ai', user_name: 'Helper' });
    expect(r).toEqual({ status: 409, body: { status: 'error', message: CAP } });
    expect(userInserts(db)).toEqual([]);
    db = world(fill(9, 7));
    r = await create(db, { kind: 'ai', user_name: 'Helper' });
    expect(r.status).toBe(200);
    // that one was the tenth: the next is refused
    expect((await create(db, { kind: 'ai', user_name: 'Helper Two' })).body.message).toBe(CAP);
  });

  test('no id left: a row at 127 → 409 with no insert tried', async () => {
    const db = world((users) => users.set(127, person(127, 'Made Up Last', { user_auth: 'disabled' })));
    const r = await create(db, { kind: 'ai', user_name: 'Helper' });
    expect(r).toEqual({ status: 409, body: { status: 'error', message: NO_ID } });
    expect(userInserts(db)).toEqual([]);
  });

  test.each([[1062], [1467]])('no id left: the insert fails with errno %j → 409; any other error is a 500', async (errno) => {
    const db = world();
    db.insertError = Object.assign(new Error('made-up engine error'), { errno });
    const r = await create(db, { kind: 'ai', user_name: 'Helper' });
    expect(r).toEqual({ status: 409, body: { status: 'error', message: NO_ID } });
    const other = world();
    other.insertError = Object.assign(new Error('made-up engine error'), { errno: 1205 });
    const r2 = await create(other, { kind: 'ai', user_name: 'Helper' });
    expect(r2).toEqual({ status: 500, body: { status: 'error', message: 'Failed to create user' } });
    expect(other.tx.rolledBack).toBe(1);
    await flush();
    expect(other.audits).toEqual([]);
  });

  test.each([[0], [128], [-3], ['31'], [31.5], [NaN], [null]])('an id the column cannot hold (%j) coming back from the insert is a 500, not a made user', async (insertId) => {
    const db = world();
    db.insertId = insertId;
    const r = await create(db, { kind: 'ai', user_name: 'Helper' });
    expect(r.status).toBe(500);
    expect(db.tx.rolledBack).toBe(1);
  });
});

describe('PATCH on an AI user', () => {
  const AI = 40;
  const withAi = (over = {}, more) => (users, d) => { users.set(AI, aiRow(AI, 'Helper', { user_fname: 'Helper', user_real_name: 'Helper', user_initials: 'H', ...over })); if (more) more(users, d); };
  const refusedWith = async (seed, body, status, message) => {
    const db = world(seed);
    const r = await patch(db, AI, body);
    expect(r).toEqual({ status, body: { status: 'error', message } });
    expect(userWrites(db)).toEqual([]);
  };

  test('a changed name is written with the columns derived from it', async () => {
    const db = world(withAi());
    const r = await patch(db, AI, { user_name: ' Filing Desk ' });
    expect(r).toEqual({ status: 200, body: { status: 'success', user: AI, updated: ['user_name', 'user_fname', 'user_real_name', 'user_initials'] } });
    expect(userWrites(db)).toEqual([{ sql: 'UPDATE users SET `user_name` = ?, `user_fname` = ?, `user_real_name` = ?, `user_initials` = ? WHERE user = ?', params: ['Filing Desk', 'Filing Desk', 'Filing Desk', 'FD', AI] }]);
  });

  test.each([
    ['roles', 'staff', 'An AI user\'s roles are fixed and cannot be changed'], ['roles', '', 'An AI user\'s roles are fixed and cannot be changed'],
    ['roles', 'automation', 'An AI user\'s roles are fixed and cannot be changed'], ['roles', [], 'An AI user\'s roles are fixed and cannot be changed'],
    ['roles', ['staff', 'automation'], 'An AI user\'s roles are fixed and cannot be changed'], ['roles', 'su', 'An AI user\'s roles are fixed and cannot be changed'],
    ['username', 'chosen', 'An AI user\'s username is set by YisraCase and cannot be changed'], ['username', 'ai-40', 'An AI user\'s username is set by YisraCase and cannot be changed'],
    ['user_real_name', 'Made Up Seven', 'An AI user\'s real name follows its name and cannot be changed by itself'],
    ['user_fname', 'Made', 'An AI user\'s first name follows its name and cannot be changed by itself'],
    ['user_lname', 'Up Seven', 'An AI user has no last name'],
    ['user_initials', 'MU', 'An AI user\'s initials follow its name and cannot be changed by themselves'],
  ])('%s = %j on an AI user → 400, alone or beside a rename, and nothing is written', async (key, value, message) => {
    await refusedWith(withAi(), { [key]: value }, 400, message);
    await refusedWith(withAi(), { user_name: 'Filing Desk', ai_as_staff: true, [key]: value }, 400, message);
  });

  test('a person keeps every one of those', async () => {
    const p = world();
    const r = await patch(p, 7, { roles: 'staff,admin', username: 'seven', user_real_name: 'Made Up Seven', user_fname: 'Made', user_lname: 'Up Seven', user_initials: 'MU' });
    expect(r.status).toBe(200);
    expect(p.users.get(7).roles).toBe('admin,staff');
  });

  test('the same name again: written as it is, nothing derived; the edit still runs under the lock', async () => {
    const db = world(withAi({ user_initials: 'XY' }));
    const r = await patch(db, AI, { user_name: 'Helper', ai_as_staff: true });
    expect(r.body.updated).toEqual(['user_name', 'ai_as_staff']);
    expect(db.users.get(AI).user_initials).toBe('XY');
    expect([db.txFirst, db.onPoolInTx, db.tx]).toEqual([[LOCK], [], { begun: 1, committed: 1, rolledBack: 0 }]);
  });

  test('the name stored is the normalised one: fullwidth letters, a no-break space and runs of spaces', async () => {
    const db = world(withAi());
    const r = await patch(db, AI, { user_name: '  \uff26iling\u00a0\u00a0 Desk ' });
    expect(r.status).toBe(200);
    expect(userWrites(db)[0].params).toEqual(['Filing Desk', 'Filing Desk', 'Filing Desk', 'FD', AI]);
  });

  test('a rename is judged on the row as the lock reads it, not on the earlier read', async () => {
    // between the route's first read and its lock another request renamed the row
    const db = world(withAi());
    const real = db.query;
    db.query = async (sql, params, onConn) => {
      if (String(sql).replace(/\s+/g, ' ').trim() === LOCK) Object.assign(db.users.get(AI), { user_name: 'Other Name', user_fname: 'Other Name', user_real_name: 'Other Name', user_initials: 'ON' });
      return real(sql, params, onConn);
    };
    const r = await patch(db, AI, { user_name: 'Helper' });
    expect(r.body.updated).toEqual(['user_name', 'user_fname', 'user_real_name', 'user_initials']);
    const u = db.users.get(AI);
    expect([u.user_name, u.user_fname, u.user_real_name, u.user_initials]).toEqual(['Helper', 'Helper', 'Helper', 'H']);
  });

  test('a row that is gone by the time the lock is taken → 404, nothing written', async () => {
    const db = world(withAi());
    const real = db.query;
    db.query = async (sql, params, onConn) => { if (String(sql).replace(/\s+/g, ' ').trim() === LOCK) db.users.delete(AI); return real(sql, params, onConn); };
    expect(await patch(db, AI, { user_name: 'Filing Desk' })).toEqual({ status: 404, body: { status: 'error', message: 'User not found' } });
    expect(userWrites(db)).toEqual([]);
  });

  test.each([
    [['Filing Desk'], 400, 'The name must be text'], ['', 400, 'A name is required'], ['  ', 400, 'A name is required'], [null, 400, 'The name must be text'],
    ['a\nb', 400, 'The name cannot hold a line break or a control character'], ['Filing\u0000', 400, 'The name cannot hold a line break or a control character'],
    ['x'.repeat(21), 400, 'The name is longer than 20 characters'], ['x'.repeat(300), 400, 'The name is longer than 20 characters'],
    ['Filing D\u0435sk', 400, RULE], ['Filing Desk\u200b', 400, RULE], ['-Filing', 400, RULE],
  ])('user_name %j → refused, nothing written', async (user_name, status, message) => {
    await refusedWith(withAi(), { user_name, ai_as_staff: true }, status, message);
  });

  test('a name the general check refuses: a person is told as before, a missing row is a 404, and another bad field is told first', async () => {
    const p = world();
    expect(await patch(p, 7, { user_name: 'x'.repeat(21) })).toEqual({ status: 400, body: { status: 'error', message: 'user_name exceeds 20 characters' } });
    expect(userWrites(p)).toEqual([]);
    // a body the general check refuses is a 400 whether or not the row exists, as it was before AI users; a good one is a 404
    expect(await patch(world(), 99, { user_name: 'x'.repeat(21) })).toEqual({ status: 400, body: { status: 'error', message: 'user_name exceeds 20 characters' } });
    expect(await patch(world(), 99, { user_name: 'Fine' })).toEqual({ status: 404, body: { status: 'error', message: 'User not found' } });
    const both = world(withAi());
    expect((await patch(both, AI, { user_name: 'x'.repeat(21), ai_as_staff: 'yes' })).body.message).toBe('user_name exceeds 20 characters; ai_as_staff must be true or false');
    // a name of 20 after the spaces between its words are made one: the general check counts 22, the AI rule 20
    const ok = world(withAi());
    const r = await patch(ok, AI, { user_name: 'Deadline   Watcher Two' });
    expect([r.status, ok.users.get(AI).user_name]).toEqual([200, 'Deadline Watcher Two']);
  });

  test('a name another ACTIVE user has → 409; a disabled user\'s is free; its own name in another case is no collision', async () => {
    await refusedWith(withAi({}, (users) => users.set(8, person(8, 'filing desk'))), { user_name: 'Filing Desk' }, 409, 'The name "Filing Desk" is already an active user\'s');
    const db = world(withAi({}, (users) => users.set(8, person(8, 'filing desk', { user_auth: 'disabled' }))));
    expect((await patch(db, AI, { user_name: 'Filing Desk' })).status).toBe(200);
    const own = world(withAi());
    expect((await patch(own, AI, { user_name: 'HELPER' })).status).toBe(200);
    expect(own.users.get(AI).user_name).toBe('HELPER');
  });

  test('RingCentral and a calendar are refused; emptying either is not', async () => {
    await refusedWith(withAi(), { ringcentral: 1 }, 400, 'An AI user cannot have RingCentral');
    await refusedWith(withAi(), { ringcentral: true, user_name: 'Filing Desk' }, 400, 'An AI user cannot have RingCentral');
    await refusedWith(withAi(), { user_gcal_id: 'made-up@group.calendar.example.test' }, 400, 'An AI user cannot have a calendar');
    const db = world(withAi());
    expect((await patch(db, AI, { ringcentral: 0, user_gcal_id: '' })).status).toBe(200);
    // a person keeps both
    const p = world();
    expect((await patch(p, 7, { ringcentral: 1, user_gcal_id: 'made-up@group.calendar.example.test' })).status).toBe(200);
  });

  test('"show as staff" turned off: the answer carries how many open tasks it holds, and the count is read after the write', async () => {
    const db = world(withAi({ ai_as_staff: 1 }));
    db.openTasks = 3;
    const r = await patch(db, AI, { ai_as_staff: false });
    expect(r).toEqual({ status: 200, body: { status: 'success', user: AI, updated: ['ai_as_staff'], open_tasks: 3 } });
    const sqls = db.calls.map((c) => c.sql);
    expect(sqls.indexOf(OPEN_TASKS)).toBeGreaterThan(sqls.indexOf('UPDATE users SET `ai_as_staff` = ? WHERE user = ?'));
    expect(db.calls.find((c) => c.sql === OPEN_TASKS).params).toEqual([AI]);
    // none held: the count is still said, as 0
    const none = world(withAi({ ai_as_staff: 1 }));
    expect((await patch(none, AI, { ai_as_staff: 0 })).body.open_tasks).toBe(0);
  });

  test.each([[0, false], [0, true], [1, true]])('the switch stored %j and sent %j: no count is read or sent', async (stored, sent) => {
    const db = world(withAi({ ai_as_staff: stored }));
    db.openTasks = 3;
    const r = await patch(db, AI, { ai_as_staff: sent });
    expect(r.status).toBe(200);
    expect('open_tasks' in r.body).toBe(false);
    expect(db.calls.filter((c) => c.sql === OPEN_TASKS)).toEqual([]);
  });

  test('a person\'s edit never reads or sends the count; a count that cannot be read leaves the edit a success', async () => {
    const p = world();
    const r = await patch(p, 7, { ai_as_staff: false, user_name: 'Made Up Seven' });
    expect('open_tasks' in r.body).toBe(false);
    expect(p.calls.filter((c) => c.sql === OPEN_TASKS)).toEqual([]);
    const db = world(withAi({ ai_as_staff: 1 }));
    db.openTasksError = new Error('made-up read failure');
    const f = await patch(db, AI, { ai_as_staff: false });
    expect(f).toEqual({ status: 200, body: { status: 'success', user: AI, updated: ['ai_as_staff'] } });
    expect(db.users.get(AI).ai_as_staff).toBe(0);
  });

  test('enabled through the edit at the cap → 409; below it → written; an edit of an active one at the cap is not refused', async () => {
    const full = (users) => { for (let i = 0; i < 10; i++) users.set(50 + i, aiRow(50 + i, 'Active ' + i)); };
    await refusedWith(withAi({ user_auth: 'disabled' }, full), { user_auth: 'authorized' }, 409, CAP);
    const nine = world(withAi({ user_auth: 'disabled' }, (users) => { for (let i = 0; i < 9; i++) users.set(50 + i, aiRow(50 + i, 'Active ' + i)); }));
    expect((await patch(nine, AI, { user_auth: 'authorized' })).status).toBe(200);
    // ten active, this one among them: its own edits go through
    const among = world(withAi({}, (users) => { for (let i = 0; i < 9; i++) users.set(50 + i, aiRow(50 + i, 'Active ' + i)); }));
    expect((await patch(among, AI, { user_auth: 'authorized', ai_as_staff: true })).status).toBe(200);
  });
});

describe('enable and disable on an AI user', () => {
  const AI = 40;
  const off = (more) => (users, d) => { users.set(AI, aiRow(AI, 'Helper', { user_auth: 'disabled' })); if (more) more(users, d); };

  test('enable: user_auth only, no password given, and the answer does not speak of one', async () => {
    const db = world(off());
    const r = await send(db, 'POST', `/api/admin/users/${AI}/enable`);
    expect(r).toEqual({ status: 200, body: { status: 'success', user: AI, message: 'AI user enabled' } });
    expect(userWrites(db).map((c) => c.sql)).toEqual(["UPDATE users SET user_auth = 'authorized' WHERE user = ?"]);
    expect(secretStatements(db)).toEqual([]);
    expect(db.credentialWrites || []).toEqual([]);
    // a person's answer is as it was
    const p = world((users) => { users.get(7).user_auth = 'disabled'; });
    expect((await send(p, 'POST', '/api/admin/users/7/enable')).body.message).toBe('User enabled — set a password before they can log in');
  });

  test('enable at the cap → 409 and nothing written; with nine others → enabled; enabling an active one again is not a cap question', async () => {
    const ten = (n) => (users) => { for (let i = 0; i < n; i++) users.set(50 + i, aiRow(50 + i, 'Active ' + i)); };
    const full = world(off(ten(10)));
    const r = await send(full, 'POST', `/api/admin/users/${AI}/enable`);
    expect(r).toEqual({ status: 409, body: { status: 'error', message: CAP } });
    expect(userWrites(full)).toEqual([]);
    expect((await send(world(off(ten(9))), 'POST', `/api/admin/users/${AI}/enable`)).status).toBe(200);
    const active = world((users) => { users.set(AI, aiRow(AI, 'Helper')); ten(9)(users); });
    expect((await send(active, 'POST', `/api/admin/users/${AI}/enable`)).status).toBe(200);
    // ten people disabled and re-enabled: the cap is about AI users only
    const people = world((users) => { ten(10)(users); users.get(7).user_auth = 'disabled'; });
    expect((await send(people, 'POST', '/api/admin/users/7/enable')).status).toBe(200);
  });

  test('disable: works on a row with no connection and no credentials, stores no password, and counts it out of the cap', async () => {
    const db = world((users) => { for (let i = 0; i < 10; i++) users.set(50 + i, aiRow(50 + i, 'Active ' + i)); });
    const r = await send(db, 'POST', '/api/admin/users/50/disable');
    expect([r.status, r.body.status]).toEqual([200, 'success']);
    expect(db.users.get(50).user_auth).toBe('disabled');
    expect(db.credentialWrites).toEqual([{ user: 50, values: { password_hash: null, reset_token: null, reset_expires: null }, bump: true }]);
    // one place under the cap is free again
    expect((await create(db, { kind: 'ai', user_name: 'Helper' })).status).toBe(200);
  });
});

describe('an AI user\'s name cannot be mistaken for a colleague\'s (lib/userKind.js aiNameOf, nameHolder)', () => {
  // each spelling of person 7's name, "Made Up Seven", the reviewer got past the first rule
  test.each([
    ['a zero-width space after it', 'Made Up Seven\u200b', 400, RULE],
    ['a zero-width joiner inside it', 'Made\u200d Up Seven', 400, RULE],
    ['a soft hyphen inside it', 'Made Up Sev\u00aden', 400, RULE],
    ['a combining accent', 'Made Up Seve\u0301n', 400, RULE],
    ['an accented letter', 'Mad\u00e9 Up Seven', 400, RULE],
    ['Cyrillic look-alikes', 'M\u0430d\u0435 Up S\u0435v\u0435n', 400, RULE],
    ['a right-to-left override', '\u202eneveS pU edaM', 400, RULE],
    ['a tag character', 'Made Up Seven\u{E0041}', 400, RULE],
    ['a no-break space', 'Made\u00a0Up Seven', 409, 'The name "Made Up Seven" is already an active user\'s'],
    ['fullwidth letters', '\uff2dade Up Seven', 409, 'The name "Made Up Seven" is already an active user\'s'],
    ['two spaces', 'Made  Up Seven', 409, 'The name "Made Up Seven" is already an active user\'s'],
    ['another case', 'MADE UP SEVEN', 409, 'The name "MADE UP SEVEN" is already an active user\'s'],
    ['spaces round it', '  Made Up Seven  ', 409, 'The name "Made Up Seven" is already an active user\'s'],
  ])('%s → refused in plain words, nobody made', async (_what, user_name, status, message) => {
    const db = world();
    expect(await create(db, { kind: 'ai', user_name })).toEqual({ status, body: { status: 'error', message } });
    expect(userInserts(db)).toEqual([]);
    expect(message).not.toMatch(/user_name/);
  });

  test.each([
    ['only a zero-width space', '\u200b'], ['only a Hangul filler', '\u3164'], ['only a word joiner', '\u2060'],
    ['emoji', '\u{1F600}'.repeat(3)], ['markup', '<b>Helper</b>'], ['a quote and an ampersand first', '"&x'], ['a leading hyphen', '-Helper'], ['a trailing hyphen', 'Helper-'],
    ['a trailing apostrophe', 'Helper\''], ['a leading bracket', '(Helper)'], ['a slash', 'Help/er'], ['a comma', 'Helper, Two'], ['a German sharp s', 'Stra\u00dfe'],
  ])('%s → 400 with the rule', async (_what, user_name) => {
    const db = world();
    expect(await create(db, { kind: 'ai', user_name })).toEqual({ status: 400, body: { status: 'error', message: RULE } });
    expect(db.tx.begun).toBe(0);
  });

  test.each([['Helper'], ['Helper 2'], ['H'], ['9'], ['Intake (East)'], ['O\'Neil & Co.'], ['a_b-c.d'], ['Deadline Watcher Two'], ['A.'], ['Q&A']])('%j is a name', async (user_name) => {
    expect((await create(world(), { kind: 'ai', user_name })).status).toBe(200);
  });

  test('the rule itself: the pattern\'s edges, and what is stored', () => {
    const ok = (v) => userKind.aiNameOf(v).name;
    expect([ok('a'), ok('ab'), ok('a.'), ok('a)'), ok('a b'), ok('x'.repeat(20))]).toEqual(['a', 'ab', 'a.', 'a)', 'a b', 'x'.repeat(20)]);
    // a byte-order mark is whitespace to the engine that runs this: it is stored as the space it is made into
    expect([ok('  A \u00a0 B  '), ok('\uff28elper'), ok('\u2460'), ok('Hel\ufeffper')]).toEqual(['A B', 'Helper', '1', 'Hel per']);
    for (const bad of ['a ', ' a', '.a', 'a-', 'a_', 'a&', 'a(', 'a\'', '_a', 'a+b', 'a,b', 'a:b', 'a/b', 'a\\b', 'a"b', 'a<b', 'a@b', 'a\u00e9', '\u00e9']) {
      const r = userKind.aiNameOf(bad.trim() === bad ? bad : 'a' + bad.trim() + '\u200b');
      expect([bad, r.name, typeof r.error]).toEqual([bad, undefined, 'string']);
    }
    expect(userKind.aiNameOf('x'.repeat(21)).error).toBe('The name is longer than 20 characters');
    expect(userKind.AI_NAME_MAX).toBe(20);
  });

  test('the rule is linear: a megabyte of each worst case is answered at once', () => {
    const big = 1 << 20;
    for (const v of [' '.repeat(big), 'a '.repeat(big / 2), 'a' + ' '.repeat(big) + '!', 'a' + '-'.repeat(big), 'a\u0301'.repeat(big / 2), '\uff21'.repeat(big), ('a' + '.'.repeat(18)).repeat(big / 19), ' \u00a0'.repeat(big / 2) + '!']) {
      const t0 = process.hrtime.bigint();
      const r = userKind.aiNameOf(v);
      const ms = Number(process.hrtime.bigint() - t0) / 1e6;
      expect(typeof r.error).toBe('string');
      expect(ms).toBeLessThan(1500);
    }
    // the pattern alone, on the longest string it is ever tried on and far past it
    const t0 = process.hrtime.bigint();
    for (let i = 0; i < 20000; i++) userKind.aiNameOf('a' + '-'.repeat(19));
    expect(Number(process.hrtime.bigint() - t0) / 1e6).toBeLessThan(1500);
  });

  test('"the same name": no case, no accent, runs of spaces one; every name a row goes by; who counts', () => {
    const k = userKind.nameKey;
    expect([k('  MADE   Up\u00a0Seven '), k('Mad\u00e9 Up Seve\u0301n'), k('\uff2dade Up Seven'), k(null), k(['Made Up Seven']), k(7)]).toEqual(['made up seven', 'made up seven', 'made up seven', '', '', '']);
    const row = { user: 8, user_type: 1, user_auth: 'authorized', user_name: 'Nickname', user_real_name: 'Real N\u00e1me', user_fname: 'First', user_lname: 'Last' };
    // both keys of each name: as written, and with spaces and . ' _ - ( ) & removed
    expect(userKind.nameKeysOf(row)).toEqual(['nickname', 'real name', 'realname', 'first last', 'firstlast']);
    expect(userKind.nameKeysOf({ user_name: 'Solo', user_real_name: null, user_fname: '', user_lname: '' })).toEqual(['solo']);
    const rows = [row, { ...row, user: 9, user_name: 'Gone', user_real_name: 'Gone', user_fname: 'Gone', user_lname: '', user_auth: 'disabled' },
      { user: 0, user_type: 0, user_auth: 'disabled', user_name: 'Automations', user_real_name: null, user_fname: '', user_lname: '' },
      { ...row, user: 10, user_type: 2, user_name: 'Helper', user_real_name: 'Helper', user_fname: 'Helper', user_lname: '' }];
    const who = (names, opts) => { const u = userKind.nameHolder(rows, names, opts); return u ? u.user : null; };
    expect([who('nickname'), who('REAL NAME'), who('First  Last'), who('first'), who('Gone'), who('automations'), who('helper'), who(''), who([null, 'Helper'])]).toEqual([8, 8, 8, null, null, 0, 10, null, 10]);
    expect([who('nickname', { excludeId: 8 }), who('nickname', { excludeId: '8' }), who('nickname', { only: userKind.isAi }), who('helper', { only: userKind.isAi }), who('automations', { only: userKind.isAi })]).toEqual([null, null, null, 10, null]);
    expect([userKind.isActive({ user_auth: 'authorized' }), userKind.isActive({ user_auth: 'authorized - SU' }), userKind.isActive({ user_auth: 'disabled' }), userKind.isActive({ user_auth: '' }), userKind.isActive(null)]).toEqual([true, true, false, false, false]);
  });

  test('refused when an active user goes by it under ANY of their names; the automations user\'s name whatever its state', async () => {
    const taken = 'The name "Intake Helper" is already an active user\'s';
    for (const over of [{ user_real_name: 'Intake Helper' }, { user_fname: 'Intake', user_lname: 'Helper' }, { user_fname: 'INTAKE ', user_lname: ' helper' }, { user_real_name: '\u00cdntake  Helper' }]) {
      const db = world((users) => users.set(8, person(8, 'Nickname', over)));
      expect(await create(db, { kind: 'ai', user_name: 'Intake Helper' })).toEqual({ status: 409, body: { status: 'error', message: taken } });
      // the same person disabled: free
      const off = world((users) => users.set(8, person(8, 'Nickname', { ...over, user_auth: 'disabled' })));
      expect((await create(off, { kind: 'ai', user_name: 'Intake Helper' })).status).toBe(200);
    }
    const auto = world((users) => { users.get(0).user_auth = 'disabled'; });
    expect((await create(auto, { kind: 'ai', user_name: 'AUTOMATIONS' })).status).toBe(409);
    const renamed = world((users) => users.set(40, aiRow(40, 'Helper')));
    expect(await patch(renamed, 40, { user_name: 'automations' })).toEqual({ status: 409, body: { status: 'error', message: 'The name "automations" is already an active user\'s' } });
  });
});

describe('one active user per name, from both sides', () => {
  const AI = 40;
  const HOLDS = 'An AI user is using this name: "Made Up Seven" (user 40). Rename or disable it first.';
  // person 7 was disabled and an AI user then took their name
  const taken = (over = {}) => (users) => { Object.assign(users.get(7), { user_auth: 'disabled', ...over }); users.set(AI, aiRow(AI, 'Made Up Seven')); };

  test('(a) a person is not enabled while an active AI user goes by their name, by the button or by an edit', async () => {
    let db = world(taken());
    expect(await send(db, 'POST', '/api/admin/users/7/enable')).toEqual({ status: 409, body: { status: 'error', message: HOLDS } });
    expect([userWrites(db), db.txFirst, db.onPoolInTx]).toEqual([[], [LOCK], []]);
    db = world(taken());
    expect(await patch(db, 7, { user_auth: 'authorized' })).toEqual({ status: 409, body: { status: 'error', message: HOLDS } });
    expect(userWrites(db)).toEqual([]);
    // by their real name, or by first + last
    for (const over of [{ user_name: 'Sev', user_real_name: 'made up  seven' }, { user_name: 'Sev', user_fname: 'Made', user_lname: 'Up Seven' }]) {
      expect((await send(world(taken(over)), 'POST', '/api/admin/users/7/enable')).body.message).toBe(HOLDS);
    }
    // the AI user disabled, or renamed: the person is enabled
    db = world((users) => { taken()(users); users.get(AI).user_auth = 'disabled'; });
    expect((await send(db, 'POST', '/api/admin/users/7/enable')).status).toBe(200);
    db = world((users) => { taken()(users); users.set(AI, aiRow(AI, 'Helper')); });
    expect((await send(db, 'POST', '/api/admin/users/7/enable')).status).toBe(200);
    expect([db.txFirst, db.onPoolInTx, db.tx]).toEqual([[LOCK], [], { begun: 1, committed: 1, rolledBack: 0 }]);
  });

  test('(b) an AI user is not enabled while another active user goes by its name; the cap is told first', async () => {
    const twin = (more) => (users) => { users.set(AI, aiRow(AI, 'Twin', { user_auth: 'disabled' })); users.set(41, aiRow(41, 'twin')); if (more) more(users); };
    const message = 'This AI user\'s name, "Twin", is now another active user\'s (user 41). Rename it first.';
    let db = world(twin());
    expect(await send(db, 'POST', `/api/admin/users/${AI}/enable`)).toEqual({ status: 409, body: { status: 'error', message } });
    expect(userWrites(db)).toEqual([]);
    db = world(twin());
    expect(await patch(db, AI, { user_auth: 'authorized' })).toEqual({ status: 409, body: { status: 'error', message } });
    // against a person's name too
    db = world((users) => { users.set(AI, aiRow(AI, 'Made Up Seven', { user_auth: 'disabled' })); });
    expect((await send(db, 'POST', `/api/admin/users/${AI}/enable`)).body.message).toBe('This AI user\'s name, "Made Up Seven", is now another active user\'s (user 7). Rename it first.');
    // renamed in the same edit that enables it: enabled
    db = world(twin());
    expect((await patch(db, AI, { user_auth: 'authorized', user_name: 'Twin Two' })).status).toBe(200);
    // renamed to the clash in the edit that enables it: the rename's own sentence
    db = world((users) => { users.set(AI, aiRow(AI, 'Solo', { user_auth: 'disabled' })); users.set(41, aiRow(41, 'twin')); });
    expect((await patch(db, AI, { user_auth: 'authorized', user_name: 'Twin' })).body.message).toBe('The name "Twin" is already an active user\'s');
    // at the cap as well: the cap is the answer
    db = world(twin((users) => { for (let i = 0; i < 9; i++) users.set(50 + i, aiRow(50 + i, 'Active ' + i)); }));
    expect((await send(db, 'POST', `/api/admin/users/${AI}/enable`)).body.message).toBe(CAP);
  });

  test('a person is not renamed to an active AI user\'s name, by any of the four columns; an edit that changes no name is not asked', async () => {
    const seed = (users) => users.set(AI, aiRow(AI, 'Intake Helper'));
    const holds = 'An AI user is using this name: "Intake Helper" (user 40). Rename or disable it first.';
    for (const body of [{ user_name: 'intake helper' }, { user_real_name: 'Intake  Helper' }, { user_fname: 'Intake', user_lname: 'Helper' }, { user_lname: 'Helper' }, { user_name: '\u00cdntake Helper' }]) {
      const db = world((users) => { seed(users); Object.assign(users.get(7), { user_fname: 'Intake', user_lname: 'Up' }); });
      expect([body, await patch(db, 7, body)]).toEqual([body, { status: 409, body: { status: 'error', message: holds } }]);
      expect([userWrites(db), db.txFirst, db.onPoolInTx]).toEqual([[], [LOCK], []]);
    }
    // a person who already goes by it (made before the rule) is not locked out of other edits, or of the same names sent again
    const db = world((users) => { seed(users); users.get(7).user_name = 'Intake Helper'; });
    expect((await patch(db, 7, { allow_sms: 1 })).status).toBe(200);
    expect((await patch(db, 7, { user_name: 'Intake Helper', user_fname: '', does_appts: 1 })).status).toBe(400);   // the form's own rule: a first name is required
    expect((await patch(db, 7, { user_name: 'Intake Helper', does_appts: 1 })).status).toBe(200);
    // a disabled person may be given it; a disabled AI user's name is free; another person's name is nobody's business here
    const off = world((users) => { seed(users); users.get(7).user_auth = 'disabled'; });
    expect((await patch(off, 7, { user_name: 'Intake Helper' })).status).toBe(200);
    const free = world((users) => users.set(AI, aiRow(AI, 'Intake Helper', { user_auth: 'disabled' })));
    expect((await patch(free, 7, { user_name: 'Intake Helper' })).status).toBe(200);
    const people = world((users) => users.set(8, person(8, 'Made Up Eight')));
    expect((await patch(people, 7, { user_name: 'Made Up Eight' })).status).toBe(200);
  });

  test('a person is not MADE with an active AI user\'s name; made disabled, or with another name, they are', async () => {
    const seed = (users) => users.set(AI, aiRow(AI, 'New User'));
    const body = { username: 'new', user_fname: 'N', user_lname: 'U', user_name: 'New User', user_initials: 'NU' };
    const holds = 'An AI user is using this name: "New User" (user 40). Rename or disable it first.';
    for (const b of [body, { ...body, user_name: 'Nu', user_real_name: 'new user' }, { ...body, user_name: 'Nu', user_fname: 'New', user_lname: 'User' },
      { ...body, user_name: 'Nu', user_real_name: 'Somebody Else', user_fname: 'New', user_lname: 'User' }]) {
      const db = world(seed);
      expect(await create(db, b)).toEqual({ status: 409, body: { status: 'error', message: holds } });
      expect([userInserts(db), db.txFirst, db.onPoolInTx]).toEqual([[], [LOCK], []]);
      expect(db.credentialWrites || []).toEqual([]);
    }
    expect((await create(world(seed), { ...body, user_auth: 'disabled' })).status).toBe(200);
    expect((await create(world(seed), { ...body, user_name: 'Other' })).status).toBe(200);
    // two PEOPLE may share a name, as before: only an AI user's name is kept apart
    let theirs;
    const twin = world((users) => { seed(users); theirs = users.get(7).user_name; });
    expect(typeof theirs === 'string' && theirs.length > 0).toBe(true);
    expect((await create(twin, { ...body, user_name: theirs })).status).toBe(200);
    const none = world();
    expect((await create(none, body)).status).toBe(200);
    expect([none.txFirst, none.onPoolInTx]).toEqual([[LOCK], []]);
  });
});

describe('THE LOCK: every writer that must agree opens with it, and reads nothing from the pool inside', () => {
  const AI = 40;
  const seed = (users) => { users.set(AI, aiRow(AI, 'Helper', { user_auth: 'disabled', ai_as_staff: 1 })); users.get(7).user_auth = 'disabled'; };
  test.each([
    ['an AI user\'s create', (db) => create(db, { kind: 'ai', user_name: 'Helper Two' })],
    ['a person\'s create', (db) => create(db, { username: 'new', user_fname: 'N', user_lname: 'U', user_initials: 'NU' })],
    ['an AI user\'s enable', (db) => send(db, 'POST', `/api/admin/users/${AI}/enable`)],
    ['a person\'s enable', (db) => send(db, 'POST', '/api/admin/users/7/enable')],
    ['an AI user enabled by an edit', (db) => patch(db, AI, { user_auth: 'authorized' })],
    ['a person enabled by an edit', (db) => patch(db, 7, { user_auth: 'authorized' })],
    ['an AI user renamed', (db) => patch(db, AI, { user_name: 'Filing Desk' })],
    ['an AI user renamed and switched off', (db) => patch(db, AI, { user_name: 'Filing Desk', ai_as_staff: false })],
    ['a person renamed', (db) => patch(db, 7, { user_real_name: 'Made Up Renamed' })],
    ['a person renamed with a new address', (db) => patch(db, 7, { user_name: 'Renamed', email: 'seven@home.example.test' })],
  ])('%s', async (_what, act) => {
    const db = world(seed);
    const r = await act(db);
    expect(r.status).toBe(200);
    expect(db.txFirst).toEqual([LOCK]);
    expect(db.onPoolInTx).toEqual([]);
    expect(db.tx).toEqual({ begun: 1, committed: 1, rolledBack: 0 });
    // and the write is inside it: after the lock, before the commit
    const sqls = db.calls.map((c) => c.sql);
    const w = sqls.findIndex((x) => /^(INSERT INTO|UPDATE) users /.test(x));
    expect(w).toBeGreaterThan(sqls.indexOf(LOCK));
  });

  test('an edit that names no name, no username and no authorized user_auth takes no lock; nor does a disable', async () => {
    const db = world((users) => users.set(AI, aiRow(AI, 'Helper', { ai_as_staff: 1 })));
    expect((await patch(db, AI, { ai_as_staff: false })).status).toBe(200);
    expect((await patch(db, 7, { allow_sms: 1, email: 'seven@home.example.test' })).status).toBe(200);
    expect((await patch(db, 7, { user_auth: 'disabled' })).status).toBe(200);
    expect((await send(db, 'POST', '/api/admin/users/7/disable')).status).toBe(200);
    expect(db.calls.filter((c) => c.sql === LOCK)).toEqual([]);
    expect(db.waits).toEqual([]);
  });

  test.each([
    ['an authorized user_auth on a row read as active', 7, { allow_sms: 1, user_auth: 'authorized' }],
    ['a username, the same one', 7, { username: 'u7' }],
    ['a username, a new one', 7, { username: 'seven' }],
    ['a name, the same one', 7, { user_name: 'Made Up Seven' }],
  ])('%s takes the lock: what the edit changes is decided on the locked row', async (_what, id, body) => {
    const db = world();
    expect((await patch(db, id, body)).status).toBe(200);
    expect([db.txFirst, db.onPoolInTx, db.tx]).toEqual([[LOCK], [], { begun: 1, committed: 1, rolledBack: 0 }]);
  });

  test('the source: nothing between a transaction\'s opening and its end names the pool', () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'routes', 'admin.users.js'), 'utf8');
    const spans = src.split('withTransaction(req.db, async (conn) => {').slice(1).map((rest) => rest.slice(0, rest.search(/\n\s*\}\);/)));
    expect(spans).toHaveLength(5);
    for (const body of spans) expect(body).not.toMatch(/req\.db|usernameTaken\((?!conn, )|credentialFlags\(/);
    // the lock is one statement, in one function of lib/usersLock.js, and each writer that needs it calls it
    const lib = require('fs').readFileSync(require('path').join(__dirname, '..', 'lib', 'usersLock.js'), 'utf8');
    const profile = require('fs').readFileSync(require('path').join(__dirname, '..', 'routes', 'auth.profile.js'), 'utf8');
    expect([src, profile].map((t) => t.split('FROM users FOR UPDATE').length - 1)).toEqual([0, 0]);
    expect(lib.split("FROM users FOR UPDATE'").length - 1).toBe(1);
    expect(src.split('await lockUsers(conn)').length - 1).toBe(4);   // an AI user's create, a person's, an edit, an enable
    expect(profile.split('await usersLock.lockUsers(conn)').length - 1).toBe(1);
    // and the own-profile transaction reads nothing from the pool either
    const own = profile.split('withTransaction(req.db, async (conn) => {').slice(1).map((rest) => rest.slice(0, rest.search(/\n\s*\}\);/)));
    expect(own).toHaveLength(1);
    expect(own[0]).not.toMatch(/req\.db/);
  });
});

// ── second review ────────────────────────────────────────────────────────────

describe('what an edit changes is decided on the LOCKED row, never on the row read before the lock', () => {
  const AI = 40;
  const READ = /^SELECT user, username, user_name, user_type, ai_as_staff, user_auth, roles, task_remind_freq, email, recovery_email FROM users WHERE user = \?$/;

  test('an AI user read as active, disabled and its place taken before the lock: the edit that re-enables it meets the cap', async () => {
    const db = world((users) => { for (let i = 0; i < 10; i++) users.set(AI + i, aiRow(AI + i, 'Helper ' + i)); });
    // between the read and the lock: user 40 is disabled, and an eleventh is made in its place
    db.hook = { match: READ, run: (users) => { users.get(AI).user_auth = 'disabled'; users.set(60, aiRow(60, 'Taker')); } };
    expect(await patch(db, AI, { user_auth: 'authorized' })).toEqual({ status: 409, body: { status: 'error', message: 'At most 10 AI users can be active at once. Disable one first.' } });
    expect([userWrites(db), db.txFirst, db.tx.rolledBack + db.tx.committed]).toEqual([[], [LOCK], 1]);
    expect(db.users.get(AI).user_auth).toBe('disabled');
  });

  test('a person read as active, disabled and their name taken by an AI user before the lock: the edit that re-enables them is refused', async () => {
    const db = world();
    db.hook = { match: READ, run: (users) => { users.get(7).user_auth = 'disabled'; users.set(AI, aiRow(AI, 'Made Up Seven')); } };
    expect(await patch(db, 7, { user_auth: 'authorized' })).toEqual({ status: 409, body: { status: 'error', message: 'An AI user is using this name: "Made Up Seven" (user 40). Rename or disable it first.' } });
    expect(userWrites(db)).toEqual([]);
    expect(db.users.get(7).user_auth).toBe('disabled');
  });

  test('a row deleted before the lock → 404, nothing written', async () => {
    const db = world();
    db.hook = { match: READ, run: (users) => users.delete(7) };
    expect(await patch(db, 7, { user_auth: 'authorized' })).toEqual({ status: 404, body: { status: 'error', message: 'User not found' } });
    expect(userWrites(db)).toEqual([]);
  });
});

describe('a username is one row\'s: asked again on the connection that holds the lock', () => {
  const AI = 40;
  const ASKED = /^SELECT user FROM users WHERE username = \?/;
  const taken = (name) => ({ status: 409, body: { status: 'error', message: `Username "${name}" already exists` } });

  test('a person\'s create: free when first asked, taken by the time the lock is given → 409, nobody made', async () => {
    const db = world();
    db.hook = { match: ASKED, run: (users) => users.set(AI, aiRow(AI, 'Helper', { username: 'ai-1' })) };
    expect(await create(db, { username: 'AI-1', user_fname: 'N', user_lname: 'U', user_initials: 'NU' })).toEqual(taken('AI-1'));
    expect([userInserts(db), db.txFirst, db.onPoolInTx, db.tx]).toEqual([[], [LOCK], [], { begun: 1, committed: 1, rolledBack: 0 }]);
    // asked twice: once on the pool before the transaction, once on its connection after the lock
    const asks = db.calls.map((c) => c.sql).filter((x) => ASKED.test(x) || x === LOCK);
    expect(asks).toEqual(['SELECT user FROM users WHERE username = ? LIMIT 1', LOCK, 'SELECT user FROM users WHERE username = ? LIMIT 1']);
  });

  test('a person\'s create with a free username is made, under the lock', async () => {
    const db = world();
    expect((await create(db, { username: 'fresh', user_fname: 'N', user_lname: 'U', user_initials: 'NU' })).status).toBe(200);
    expect([userInserts(db).length, db.txFirst, db.onPoolInTx]).toEqual([1, [LOCK], []]);
  });

  test('an edit that changes the username: taken by the time the lock is given → 409, nothing written; the same username is never asked', async () => {
    const db = world();
    db.hook = { match: ASKED, run: (users) => users.set(8, person(8, 'Made Up Eight', { username: 'Wanted' })) };
    expect(await patch(db, 7, { username: 'wanted' })).toEqual(taken('wanted'));
    expect([userWrites(db), db.txFirst, db.onPoolInTx]).toEqual([[], [LOCK], []]);
    // the row's own username, sent back by the form: nothing to ask, whatever another row holds
    const same = world((users) => users.set(8, person(8, 'Made Up Eight', { username: 'u7' })));
    expect((await patch(same, 7, { username: 'u7', allow_sms: 1 })).status).toBe(200);
    expect(same.calls.filter((c) => ASKED.test(c.sql))).toEqual([]);
    // changed between the read and the lock by someone else: judged against the LOCKED row's username
    const moved = world((users) => users.set(8, person(8, 'Made Up Eight', { username: 'other' })));
    moved.hook = { match: /^SELECT user, username, user_name, user_type/, run: (users) => { users.get(7).username = 'elsewhere'; } };
    expect(await patch(moved, 7, { username: 'u7' })).toMatchObject({ status: 200 });
    expect(moved.calls.filter((c) => ASKED.test(c.sql)).map((c) => c.params)).toEqual([['u7', 7]]);
  });
});

describe('a stored leading or trailing space is not a change of name', () => {
  const AI = 40;
  test('a person whose stored names carry spaces and who shares a name with an active AI user saves their page as before', async () => {
    // the clash is older than the rule (or the AI user was made while they were disabled): a save that changes no name is not judged
    const seed = (users) => {
      users.set(8, person(8, ' Lee Park ', { user_real_name: 'Lee Park ', user_fname: 'Lee ', user_lname: ' Park' }));
      users.set(AI, aiRow(AI, 'Lee Park'));
    };
    const db = world(seed);
    expect((await patch(db, 8, { user_name: 'Lee Park', user_real_name: 'Lee Park', user_fname: 'Lee', user_lname: 'Park', allow_sms: 1 })).status).toBe(200);
    expect(db.users.get(8).allow_sms).toBe(1);
    // a real change of any one of them is judged
    for (const body of [{ user_name: 'Lee Parks' }, { user_real_name: 'L Park' }, { user_fname: 'Leigh' }, { user_lname: 'Parke' }]) {
      const again = world(seed);
      expect(await patch(again, 8, body)).toEqual({ status: 409, body: { status: 'error', message: 'An AI user is using this name: "Lee Park" (user 40). Rename or disable it first.' } });
      expect(userWrites(again)).toEqual([]);
    }
  });

  test('an AI user whose stored name carries a space: its own name sent back is no rename', async () => {
    const db = world((users) => { users.set(AI, aiRow(AI, 'Helper ', { user_initials: 'XX' })); users.set(8, person(8, 'helper')); });
    // an active person holds the name: a rename to it would be 409; the same name is not a rename
    expect((await patch(db, AI, { user_name: 'Helper', ai_as_staff: true })).status).toBe(200);
    expect(db.users.get(AI).user_initials).toBe('XX');   // the columns that follow a NEW name were not rewritten
    expect((await patch(db, AI, { user_name: 'helper' })).status).toBe(409);
  });
});

describe('an AI user renamed while disabled', () => {
  const AI = 40;
  test('to an active user\'s name → 409, nothing written; to a free name → 200', async () => {
    const seed = (users) => users.set(AI, aiRow(AI, 'Helper', { user_auth: 'disabled' }));
    const db = world(seed);
    expect(await patch(db, AI, { user_name: 'Made Up Seven' })).toEqual({ status: 409, body: { status: 'error', message: 'The name "Made Up Seven" is already an active user\'s' } });
    expect(userWrites(db)).toEqual([]);
    const free = world(seed);
    expect((await patch(free, AI, { user_name: 'Filing Desk' })).status).toBe(200);
    expect([free.users.get(AI).user_name, free.users.get(AI).user_auth]).toEqual(['Filing Desk', 'disabled']);
  });
});

describe('"the same name", second review: look-alike spellings meet (lib/userKind.js nameKey, nameKeyLoose)', () => {
  const k = userKind.nameKey; const l = userKind.nameKeyLoose;
  test.each([
    ['O\u2019Neil', "O'Neil"], ['O\u02bcNeil', "O'Neil"], ['O\u2018Neil', "O'Neil"], ['O`Neil', "O'Neil"], ['O\uff07Neil', "O'Neil"],
    ['Smith\u2010Jones', 'Smith-Jones'], ['Smith\u2011Jones', 'Smith-Jones'], ['Smith\u2012Jones', 'Smith-Jones'], ['Smith\u2013Jones', 'Smith-Jones'], ['Smith\u2014Jones', 'Smith-Jones'], ['Smith\u2212Jones', 'Smith-Jones'],
    ['S\u00f8ren', 'Soren'], ['S\u00d8REN', 'soren'], ['\u0141ukasz', 'Lukasz'], ['\u0142ukasz', 'lukasz'], ['\u0110or\u0111e', 'Dorde'], ['\u00c6sop', 'AEsop'], ['\u00e6sop', 'aesop'],
    ['\u0152uvre', 'Oeuvre'], ['\u0153uvre', 'oeuvre'], ['Stra\u00dfe', 'strasse'], ['STRASSE', 'stra\u00dfe'], ['Ipek', '\u0131pek'], ['\u0130pek', 'ipek'],
    ['Sam\u200bStone', 'SamStone'], ['Sam\u200dStone', 'SamStone'], ['Sam\u00adStone', 'SamStone'], ['Sam\u2060Stone', 'SamStone'], ['Sam\u202eStone', 'SamStone'], ['\ufeffSam', 'Sam'], ['Sam\u{e0041}', 'Sam'],
    ['Jos\u00e9 N\u00fa\u00f1ez', 'Jose Nunez'], ['Sam\u00a0Stone', 'Sam Stone'], ['\u017fam', 'sam'], ['\uff33\uff41\uff4d', 'Sam'],
  ])('%j is %j', (a, b) => {
    expect(k(a)).toBe(k(b));
    expect(k(a)).not.toBe('');
  });

  test.each([['Al', 'AI'], ['Bill', 'BiII'], ['Bob0', 'BobO'], ['S\u0430m', 'Sam'], ['Sam', 'Sam Stone'], ['Sam Stone', 'Stone Sam']])('%j is NOT %j: different letters are left alone', (a, b) => {
    expect(k(a)).not.toBe(k(b));
    expect(l(a)).not.toBe(l(b));
  });

  test('the second key: spaces and . \' _ - ( ) & removed', () => {
    for (const a of ['Sam-Stone', 'Sam_Stone', 'Sam.Stone', 'SamStone', 'Sam  Stone', "Sam'Stone", 'Sam (Stone)', 'S.a.m & Stone', 'Sam\u2013Stone']) expect(l(a)).toBe('samstone');
    expect([l('Sam,Stone'), l('Sam/Stone'), l('Sam+Stone'), l(null), l('. - _'), l(['Sam'])]).toEqual(['sam,stone', 'sam/stone', 'sam+stone', '', '', '']);
    expect(k('Sam-Stone')).not.toBe(k('Sam Stone'));   // the first key keeps them apart: only the second joins them
  });

  test('a clash on either key is a clash, in nameHolder and from both sides of the routes', async () => {
    const P = (o) => ({ user: 9, user_type: 1, user_auth: 'authorized', user_name: null, user_real_name: null, user_fname: '', user_lname: '', ...o });
    const held = (name, row) => !!userKind.nameHolder([row], [name]);
    expect([held('Sam-Stone', P({ user_name: 'Sam Stone' })), held('SamStone', P({ user_fname: 'Sam', user_lname: 'Stone' })), held('Sam.Stone', P({ user_real_name: 'sam stone' })),
      held("O'Neil", P({ user_name: 'O\u2019Neil' })), held('Soren', P({ user_name: 'S\u00f8ren' })), held('J.R. Bot', P({ user_name: 'JR Bot' })), held('Smith Jones', P({ user_name: 'Smith-Jones' })),
    ]).toEqual([true, true, true, true, true, true, true]);
    // a name that is only punctuation has no second key: it meets its own spelling and nothing else
    expect([held('-', P({ user_name: '-' })), held('.', P({ user_name: '-' })), held('', P({ user_name: '' })), held('Sam', P({ user_name: 'Sam Stone' }))]).toEqual([true, false, false, false]);
    // an AI user is not made, and a person is not renamed, across the look-alikes
    const db = world((users) => users.set(8, person(8, 'Sam Stone')));
    expect(await create(db, { kind: 'ai', user_name: 'Sam-Stone' })).toEqual({ status: 409, body: { status: 'error', message: 'The name "Sam-Stone" is already an active user\'s' } });
    const other = world((users) => users.set(40, aiRow(40, 'Sam.Stone')));
    expect((await patch(other, 7, { user_real_name: 'Sam Stone' })).status).toBe(409);
    expect((await patch(other, 7, { user_fname: 'S\u00e1m', user_lname: 'St\u00f8ne' })).status).toBe(409);
    expect((await patch(other, 7, { user_real_name: 'Sam Stones' })).status).toBe(200);
  });

  test('both keys are linear: a megabyte of each worst case is answered at once', () => {
    const M = 1024 * 1024;
    const t0 = Date.now();
    for (const v of ['a' + '\u0301'.repeat(M / 2), ' a'.repeat(M / 2), '\ufdfa'.repeat(M / 16), '\u200b'.repeat(M), '-'.repeat(M), '\u00df'.repeat(M / 2), "a.'_-()& ".repeat(M / 8), '\u2019\u2013'.repeat(M / 2)]) { k(v); l(v); }
    expect(Date.now() - t0).toBeLessThan(4000);
  });
});

describe('the wait for the lock is short, and a lock that is not given is a 503', () => {
  const AI = 40;
  const BUSY = 'Another change to the users list is in progress. Try again in a moment.';
  const SET = ['SET SESSION innodb_lock_wait_timeout = 5', true]; const BACK = ['SET SESSION innodb_lock_wait_timeout = DEFAULT', true];
  const seed = (users) => { users.set(AI, aiRow(AI, 'Helper', { user_auth: 'disabled' })); users.get(7).user_auth = 'disabled'; };
  const ACTS = [
    ['an AI user\'s create', (db) => create(db, { kind: 'ai', user_name: 'Helper Two' })],
    ['a person\'s create', (db) => create(db, { username: 'new', user_fname: 'N', user_lname: 'U', user_initials: 'NU' })],
    ['an enable', (db) => send(db, 'POST', `/api/admin/users/${AI}/enable`)],
    ['an edit that enables', (db) => patch(db, 7, { user_auth: 'authorized' })],
    ['an edit that renames', (db) => patch(db, 7, { user_name: 'Renamed' })],
  ];

  test.each(ACTS)('%s: the wait is set for the lock and put back straight after it, on the transaction\'s connection', async (_what, act) => {
    const db = world(seed);
    expect((await act(db)).status).toBe(200);
    expect(db.waits).toEqual([SET, BACK]);
    const sqls = db.calls.map((c) => c.sql).filter((x) => /innodb_lock_wait_timeout/.test(x) || x === LOCK || /^(INSERT INTO|UPDATE) users /.test(x));
    expect(sqls.slice(0, 3)).toEqual([SET[0], LOCK, BACK[0]]);   // nothing else runs on the short wait
    expect(sqls.length).toBeGreaterThan(3);
  });

  test.each(ACTS.flatMap(([what, act]) => [[what, 1205, act], [what, 1213, act]]))('%s, the lock not given (errno %i) → 503 in a plain sentence, nothing written, the wait put back', async (_what, errno, act) => {
    const db = world(seed);
    db.lockError = Object.assign(new Error('Lock wait timeout exceeded; try restarting transaction'), { errno, code: 'ER_LOCK_WAIT_TIMEOUT' });
    expect(await act(db)).toEqual({ status: 503, body: { status: 'error', message: BUSY } });
    expect([userWrites(db), db.waits, db.tx]).toEqual([[], [SET, BACK], { begun: 1, committed: 0, rolledBack: 1 }]);
    expect(console.error).not.toHaveBeenCalled();
  });

  test('any other failure of the lock is a 500 as before, and the wait is still put back', async () => {
    const db = world(seed);
    db.lockError = Object.assign(new Error('gone away'), { errno: 2006 });
    expect((await send(db, 'POST', `/api/admin/users/${AI}/enable`)).status).toBe(500);
    expect([userWrites(db), db.waits]).toEqual([[], [SET, BACK]]);
  });

  test('a wait that cannot be put back fails the request: nothing is written on a connection left with the short wait', async () => {
    const db = world(seed);
    db.restoreError = new Error('could not restore');
    expect((await send(db, 'POST', `/api/admin/users/${AI}/enable`)).status).toBe(500);
    expect([userWrites(db), db.tx]).toEqual([[], { begun: 1, committed: 0, rolledBack: 1 }]);
  });
});

describe('PATCH on an AI user: what is fixed is refused first, in its own sentence', () => {
  const AI = 40;
  const seed = (users) => users.set(AI, aiRow(AI, 'Helper'));
  test.each([
    [{ username: '' }, 'An AI user\'s username is set by YisraCase and cannot be changed'],
    [{ user_lname: '' }, 'An AI user has no last name'],
    [{ roles: null }, 'An AI user\'s roles are fixed and cannot be changed'],
    [{ user_fname: '' }, 'An AI user\'s first name follows its name and cannot be changed by itself'],
    [{ user_initials: 'toolong' }, 'An AI user\'s initials follow its name and cannot be changed by themselves'],
    [{ username: '', email: 'not an address', user_name: 'x'.repeat(40) }, 'An AI user\'s username is set by YisraCase and cannot be changed'],
  ])('%j → 400 %j', async (body, message) => {
    const db = world(seed);
    expect(await patch(db, AI, body)).toEqual({ status: 400, body: { status: 'error', message } });
    expect(userWrites(db)).toEqual([]);
    expect(message).not.toMatch(/user_|username must|roles must/);
  });

  test('a person is told by the general check, as before', async () => {
    const db = world();
    const r = await patch(db, 7, { username: '' });
    expect([r.status, /username/.test(r.body.message), /AI user/.test(r.body.message)]).toEqual([400, true, false]);
  });
});
