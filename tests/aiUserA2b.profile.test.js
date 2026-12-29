/**
 * tests/aiUserA2b.profile.test.js
 *
 * AI user A2b, second review: a person's OWN name and username
 * (POST /api/auth/update-profile, routes/auth.profile.js).
 *
 * The form derives user_name from first + last and wrote all three with no
 * judgement: a signed-in person could rename themselves to an active AI
 * user's name, after which the admin's edits of their row and both rows'
 * Enable were refused. Now a NEW name is judged under the lock on users
 * (lib/usersLock.js, the same lock and the same judgement as the admin's
 * routes), and so is a new username. A save that changes neither takes no
 * lock and is not judged.
 *
 * Real route, real auth middleware; the database is a scripted fake that
 * fails on any statement it was not given, and tells a statement on the
 * transaction's connection from one on the pool. The real engine is
 * tests/aiUserA2b.mysql.test.js. Every person here is invented.
 *
 * Run: npx jest --runTestsByPath tests/aiUserA2b.profile.test.js
 */
'use strict';

process.env.JWT_SECRET = 'ai-user-a2b-profile-test-secret';

const express = require('express');
const http = require('http');
const jwt = require('jsonwebtoken');

const { PROFILE_COLUMNS } = require('../routes/auth.profile');
const usersLock = require('../lib/usersLock');

const LOCK = usersLock.LOCK_SQL;
const SET = 'SET SESSION innodb_lock_wait_timeout = 5';
const BACK = 'SET SESSION innodb_lock_wait_timeout = DEFAULT';
const ASK = 'SELECT user FROM users WHERE username = ? AND user != ? LIMIT 1';
const HOLDS = 'An AI user is using this name. Ask an admin to rename or disable it first.';
const BUSY = 'Another change to the users list is in progress. Try again in a moment.';
const AI = 40;

const person = (user, user_fname, user_lname, over = {}) => ({
  user, username: 'u' + user, user_type: 1, ai_as_staff: 0, user_fname, user_lname, user_name: `${user_fname} ${user_lname}`.trim(), user_real_name: null, user_initials: 'XX',
  user_auth: 'authorized', roles: 'staff', email: `u${user}@home.example.test`, recovery_email: null, default_email: null, task_email_mode: null, password_hash: 'x', ...over });
const aiRow = (user, user_name, over = {}) => ({
  user, username: 'ai-' + user, user_type: 2, ai_as_staff: 0, user_name, user_real_name: user_name, user_fname: user_name, user_lname: '', user_initials: 'AI',
  user_auth: 'authorized', roles: 'staff', email: null, recovery_email: null, default_email: null, task_email_mode: null, ...over });
// the engine's comparison of users.username: no case, no trailing spaces
const same = (a, b) => String(a).trimEnd().toLowerCase() === String(b).trimEnd().toLowerCase();

function world(seed) {
  const users = new Map([[7, person(7, 'Staff', 'Person')], [8, person(8, 'Other', 'Person')]]);
  const d = {
    users, calls: [], onPoolInTx: [], lockError: null, hook: null,
    query: async (sql, params = [], onConn = false) => {
      const s = String(sql).replace(/\s+/g, ' ').trim();
      const h = !onConn && d.hook && d.hook.match.test(s) ? d.hook : null;
      if (h) d.hook = null;
      const r = await d.answer(s, params, onConn);
      if (h) h.run(users);
      return r;
    },
    answer: async (s, params, onConn) => {
      d.calls.push({ sql: s, params, onConn });
      const open = d.tx.begun - d.tx.committed - d.tx.rolledBack;
      if (open > 0 && !onConn && !/audit_log/.test(s)) d.onPoolInTx.push(s);
      if (/audit_log/.test(s)) return [{ affectedRows: 1 }, []];
      if (/^SELECT u\.user, u\.username, .* s\.password_hash FROM users u LEFT JOIN user_secrets s .* WHERE u\.user = \?$/.test(s)) {
        const u = users.get(Number(params[0])); return [u && u.user_type !== 2 ? [{ ...u }] : (u ? [{ ...u, password_hash: null }] : []), []];
      }
      if (s === 'SELECT user FROM users WHERE username = ? AND user != ?' || s === ASK) {
        return [[...users.values()].filter((u) => same(u.username, params[0]) && u.user !== params[1]).map((u) => ({ user: u.user })), []];
      }
      if (s === SET || s === BACK) return [{}, []];
      if (s === LOCK) {
        if (d.lockError) throw d.lockError;
        return [[...users.values()].map((u) => ({ ...u })), []];
      }
      if (s.startsWith('UPDATE users SET user_fname = ?, user_lname = ?, user_name = ?, user_initials = ?, username = ?')) {
        const u = users.get(params[params.length - 1]);
        Object.assign(u, { user_fname: params[0], user_lname: params[1], user_name: params[2], user_initials: params[3], username: params[4] });
        return [{ affectedRows: 1 }, []];
      }
      if (s === `SELECT ${PROFILE_COLUMNS.join(', ')} FROM users WHERE user = ?`) {
        const u = users.get(Number(params[0])); return [u ? [Object.fromEntries(PROFILE_COLUMNS.map((c) => [c, u[c] === undefined ? null : u[c]]))] : [], []];
      }
      throw new Error('unscripted query: ' + s);
    },
    tx: { begun: 0, committed: 0, rolledBack: 0 },
  };
  d.getConnection = async () => ({
    beginTransaction: async () => { d.tx.begun++; },
    commit: async () => { d.tx.committed++; },
    rollback: async () => { d.tx.rolledBack++; },
    release() {}, destroy() {},
    query: (sql, params) => d.query(sql, params, true),
  });
  if (seed) seed(users);
  return d;
}

function save(db, body, sub = 7) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.db = db; next(); });
  app.use(require('../routes/auth.profile'));
  const u = db.users.get(sub);
  const token = jwt.sign({ sub, username: u ? u.username : 'gone', user_type: 1, user_auth: 'authorized', roles: ['staff'], aud: 'staff' }, process.env.JWT_SECRET, { expiresIn: '5m' });
  const form = u ? { user_fname: u.user_fname, user_lname: u.user_lname, username: u.username, email: u.email, phone: '', allow_sms: 0, task_remind_freq: '' } : {};
  return new Promise((resolve, reject) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const payload = JSON.stringify({ ...form, ...body });
      const req = http.request({ host: '127.0.0.1', port: server.address().port, path: '/api/auth/update-profile', method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' } }, (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => { server.close(); resolve({ status: res.statusCode, body: JSON.parse(data || '{}') }); });
      });
      req.setTimeout(10000, () => req.destroy(new Error('timeout')));
      req.on('error', (e) => { server.close(); reject(e); });
      req.write(payload);
      req.end();
    });
  });
}
const writes = (db) => db.calls.filter((c) => /^UPDATE users /.test(c.sql));
const onConn = (db) => db.calls.filter((c) => c.onConn).map((c) => c.sql.startsWith('UPDATE users SET') ? 'UPDATE' : c.sql);

beforeEach(() => { jest.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => { jest.restoreAllMocks(); });

describe('POST /api/auth/update-profile: a person does not take an active AI user\'s name', () => {
  test.each([
    ['first + last spell its name', { user_fname: 'Helper', user_lname: 'Bot' }, 'Helper Bot'],
    ['in other capitals and spacing', { user_fname: ' helper', user_lname: 'BOT ' }, 'Helper Bot'],
    ['across a look-alike spelling', { user_fname: 'Helper', user_lname: 'B\u00f8t' }, 'Helper Bot'],
    ['joined by a hyphen in its name', { user_fname: 'Helper', user_lname: 'Bot' }, 'Helper-Bot'],
  ])('%s → 409 in a sentence that says who can help, nothing written', async (_what, body, aiName) => {
    const db = world((users) => users.set(AI, aiRow(AI, aiName)));
    expect(await save(db, body)).toEqual({ status: 409, body: { error: HOLDS } });
    expect(writes(db)).toEqual([]);
    expect([onConn(db), db.onPoolInTx, db.tx]).toEqual([[SET, LOCK, BACK], [], { begun: 1, committed: 1, rolledBack: 0 }]);
    expect(db.users.get(7).user_name).toBe('Staff Person');
  });

  test('the name is free when the AI user is disabled, and when no AI user holds it: written under the lock, on its connection', async () => {
    for (const seed of [(users) => users.set(AI, aiRow(AI, 'Helper Bot', { user_auth: 'disabled' })), (users) => users.set(AI, aiRow(AI, 'Somebody Else')), undefined]) {
      const db = world(seed);
      const r = await save(db, { user_fname: 'Helper', user_lname: 'Bot' });
      expect([r.status, r.body.user.user_name]).toEqual([200, 'Helper Bot']);
      expect([onConn(db), db.onPoolInTx, db.tx]).toEqual([[SET, LOCK, BACK, 'UPDATE'], [], { begun: 1, committed: 1, rolledBack: 0 }]);
    }
  });

  test('another PERSON\'s name is taken as before: only an AI user\'s is kept apart', async () => {
    const db = world();
    expect((await save(db, { user_fname: 'Other', user_lname: 'Person' })).status).toBe(200);
    expect(db.users.get(7).user_name).toBe('Other Person');
  });

  test('a save that changes no name is not judged and takes no lock, even for a person who already shares a name with an AI user', async () => {
    for (const stored of [{}, { user_fname: 'Staff ', user_lname: ' Person', user_name: ' Staff Person ' }]) {
      const db = world((users) => { Object.assign(users.get(7), stored); users.set(AI, aiRow(AI, 'Staff Person')); });
      expect((await save(db, { user_fname: 'Staff', user_lname: 'Person', phone: '3135550100' })).status).toBe(200);
      expect(writes(db)).toHaveLength(1);
      expect([onConn(db), db.tx, db.calls.filter((c) => c.sql === LOCK)]).toEqual([[], { begun: 0, committed: 0, rolledBack: 0 }, []]);
    }
  });

  test('padding before the first name or after the last is not a change (the display name they make is the same): no lock', async () => {
    for (const body of [{ user_fname: ' Staff' }, { user_lname: 'Person ' }]) {
      const db = world((users) => users.set(AI, aiRow(AI, 'Staff Person')));
      expect((await save(db, body)).status).toBe(200);
      expect([onConn(db), db.tx.begun]).toEqual([[], 0]);
    }
  });

  test('a word moved between first and last is a change of both, though the display name stays: written under the lock', async () => {
    for (const [stored, body] of [[{ user_fname: 'Mary Jane', user_lname: 'Doe' }, { user_fname: 'Mary', user_lname: 'Jane Doe' }], [{ user_fname: 'Mary', user_lname: 'Jane Doe' }, { user_fname: 'Mary Jane', user_lname: 'Doe' }]]) {
      for (const only of ['user_fname', 'user_lname']) {
        // one of the two stored as the form will send it, so that exactly one column changes
        const db = world((users) => Object.assign(users.get(7), { ...stored, user_name: 'Mary Jane Doe', [only === 'user_fname' ? 'user_lname' : 'user_fname']: body[only === 'user_fname' ? 'user_lname' : 'user_fname'] }));
        expect((await save(db, body)).status).toBe(200);
        expect(onConn(db)).toEqual([SET, LOCK, BACK, 'UPDATE']);
      }
    }
  });

  test.each([
    ['the first name', { user_fname: 'Stef' }], ['the last name', { user_lname: 'Persons' }],
  ])('a change of %s alone is judged', async (_what, body) => {
    const db = world((users) => users.set(AI, aiRow(AI, `${body.user_fname || 'Staff'} ${body.user_lname || 'Person'}`)));
    expect(await save(db, body)).toEqual({ status: 409, body: { error: HOLDS } });
    expect(writes(db)).toEqual([]);
  });

  test('a display name an admin set, which the form now replaces with first + last, is a change and is judged', async () => {
    const seed = (users) => { users.get(7).user_name = 'Staffy'; users.set(AI, aiRow(AI, 'Staff Person')); };
    const db = world(seed);
    expect(await save(db, {})).toEqual({ status: 409, body: { error: HOLDS } });
    expect(db.users.get(7).user_name).toBe('Staffy');
  });

  test('the row is judged as it stands under the lock: disabled in between, the person is not active after the save and is not judged', async () => {
    const db = world((users) => users.set(AI, aiRow(AI, 'Helper Bot')));
    db.hook = { match: /s\.password_hash FROM users u/, run: (users) => { users.get(7).user_auth = 'disabled'; } };
    expect((await save(db, { user_fname: 'Helper', user_lname: 'Bot' })).status).toBe(200);
  });
});

describe('POST /api/auth/update-profile: a new username is asked again under the lock', () => {
  test('taken when first asked → 409 as before, no lock', async () => {
    const db = world();
    expect(await save(db, { username: 'U8' })).toEqual({ status: 409, body: { error: 'That username is already taken' } });
    expect([writes(db), db.tx.begun]).toEqual([[], 0]);
  });

  test('free when first asked, taken by the time the lock is given → 409, nothing written', async () => {
    const db = world();
    db.hook = { match: /^SELECT user FROM users WHERE username = \? AND user != \?$/, run: (users) => users.set(AI, aiRow(AI, 'Helper', { username: 'ai-1' })) };
    expect(await save(db, { username: 'AI-1' })).toEqual({ status: 409, body: { error: 'That username is already taken' } });
    expect(writes(db)).toEqual([]);
    expect(onConn(db)).toEqual([SET, LOCK, BACK, ASK]);
  });

  test('a free one is written under the lock; the same one takes no lock', async () => {
    const db = world();
    expect((await save(db, { username: 'fresh' })).status).toBe(200);
    expect([onConn(db), db.users.get(7).username]).toEqual([[SET, LOCK, BACK, ASK, 'UPDATE'], 'fresh']);
    const sameName = world();
    expect((await save(sameName, {})).status).toBe(200);
    expect(sameName.tx.begun).toBe(0);
  });
});

describe('POST /api/auth/update-profile: a lock that is not given', () => {
  test.each([[1205], [1213]])('errno %i → 503 in a plain sentence, nothing written', async (errno) => {
    const db = world();
    db.lockError = Object.assign(new Error('Lock wait timeout exceeded'), { errno });
    expect(await save(db, { user_fname: 'Stef' })).toEqual({ status: 503, body: { error: BUSY } });
    expect([writes(db), db.tx, onConn(db)]).toEqual([[], { begun: 1, committed: 0, rolledBack: 1 }, [SET, LOCK, BACK]]);
    expect(console.error).not.toHaveBeenCalled();
  });

  test('any other failure is the 500 it was', async () => {
    const db = world();
    db.lockError = Object.assign(new Error('gone away'), { errno: 2006 });
    expect(await save(db, { user_fname: 'Stef' })).toEqual({ status: 500, body: { error: 'Failed to update profile' } });
  });
});

describe('POST /api/auth/update-profile: an AI user still has no profile', () => {
  test('400 before anything is judged or written', async () => {
    const db = world((users) => users.set(7, { ...aiRow(7, 'Helper'), email: 'x@home.example.test' }));
    expect(await save(db, { user_fname: 'A', user_lname: 'B', username: 'ai-7', email: 'x@home.example.test' })).toEqual({ status: 400, body: { error: 'An AI user has no profile to edit' } });
    expect([writes(db), db.tx.begun]).toEqual([[], 0]);
  });
});
