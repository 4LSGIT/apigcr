// tests/followupActions.test.js
//
// Follow-ups F4 — services/followupActionService.js act(): the re-run of a span that lost a lock
// or (restore) a unique-key race, which a real engine cannot produce on demand for every action —
// tests/followupActions.mysql.test.js proves the deadlocks themselves on two connections. Here
// lib/withTransaction is replaced so a span fails the way a lost race does; the module under test
// is real. Also: the user-id bound read against the schema dump, and the history's model-text strip.
// Synthetic data only.
'use strict';

const fs = require('fs');
const path = require('path');

jest.mock('../lib/withTransaction', () => ({ withTransaction: jest.fn() }));
const { withTransaction } = require('../lib/withTransaction');
const act = require('../services/followupActionService');

/** A dropped item's span: nothing open for the party unless `openId` is given. */
function fakeConn(log, { openId = null } = {}) {
  return {
    query: jest.fn(async (sql, params) => {
      const s = String(sql).replace(/\s+/g, ' ').trim();
      log.push([s, params]);
      if (/^SELECT \* FROM followup_items WHERE id = \? FOR UPDATE/.test(s)) {
        return [[{ id: 7, party_key: 'phone:2025550170', contact_id: null, state: 'dismissed', close_reason: 'dismissed', closed_by: null }]];
      }
      if (/^SELECT action FROM followup_events/.test(s)) return [[]];
      if (/contact_phones|contact_emails/.test(s)) return [[]];
      if (/^SELECT id FROM followup_items WHERE open_uniq IN/.test(s)) return [openId ? [{ id: openId }] : []];
      return [{ affectedRows: 1 }];
    }),
  };
}
/** The pool: answers the pre-span peek of the lock key; every other read finds nothing. */
const db = {
  query: jest.fn(async (sql) => (/^SELECT id, open_uniq FROM followup_items WHERE id = \?/.test(String(sql).trim())
    ? [[{ id: 7, open_uniq: null }]] : [[]])),
};
const lost = (code) => async () => { throw Object.assign(new Error('lost'), { code }); };
const runs = (logs, opts) => async (_db, fn, o) => { expect(o).toEqual({ retries: 0 }); const l = []; logs.push(l); return fn(fakeConn(l, opts)); };

beforeEach(() => { withTransaction.mockReset(); db.query.mockClear(); });

test.each(['ER_DUP_ENTRY', 'ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT'])(
  'restore: a first span lost to %s re-runs the SAME span — with nothing open it re-opens, and says so', async (code) => {
    const logs = [];
    withTransaction.mockImplementationOnce(lost(code)).mockImplementationOnce(runs(logs));
    const out = await act.act(db, 7, 'restore', {}, { userId: 5 });
    expect(withTransaction).toHaveBeenCalledTimes(2);
    expect(out).toMatchObject({ changed: true, changes: { state: 'open' } });
    expect('merged_into' in out).toBe(false);
    expect(out.message).toBeUndefined();
    const sql = logs[0].map(([s]) => s);
    expect(sql.filter((s) => /^UPDATE followup_items SET state = 'open'/.test(s))).toHaveLength(1);
    const ev = logs[0].find(([s]) => /^INSERT INTO followup_events/.test(s));
    expect(ev[1].slice(0, 3)).toEqual([7, 'user:5', 'restored']);
    expect(JSON.parse(ev[1][3])).toMatchObject({ merged_into: null });
  });

test('restore: the re-run merges when the racing insert left an open item, and names it', async () => {
  const logs = [];
  withTransaction.mockImplementationOnce(lost('ER_DUP_ENTRY')).mockImplementationOnce(runs(logs, { openId: 9 }));
  const out = await act.act(db, 7, 'restore', {}, { userId: 5 });
  expect(out).toMatchObject({ changed: true, changes: {}, merged_into: 9 });
  expect(logs[0].some(([s]) => /^UPDATE followup_items SET state = 'open'/.test(s))).toBe(false);
  expect(logs[0].filter(([s]) => /^INSERT INTO followup_events/.test(s)).map(([, p]) => p[0])).toEqual([7, 9]);
});

test.each(['ER_DUP_ENTRY', 'ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT'])(
  'restore: a second collision (%s) is 409 busy "try again" — never a success, never a third run', async (code) => {
    withTransaction.mockImplementation(lost(code));
    await expect(act.act(db, 7, 'restore', {}, { userId: 5 })).rejects.toMatchObject({ status: 409, code: 'busy', message: expect.stringMatching(/try again/i) });
    expect(withTransaction).toHaveBeenCalledTimes(2);
  });

describe.each(['done', 'not_needed', 'snooze', 'reassign', 'task'])('%s', (action) => {
  test.each(['ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT'])('a span lost to %s re-runs once; the re-run answers', async (code) => {
    withTransaction.mockImplementationOnce(lost(code)).mockImplementationOnce(async () => ({ changed: false, message: 'ran again' }));
    const out = await act.act(db, 7, action, {}, { userId: 5 });
    expect(withTransaction).toHaveBeenCalledTimes(2);
    expect(out).toMatchObject({ changed: false, message: 'ran again' });
  });
  test.each(['ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT'])('lost to %s twice → 409 busy, not a 500', async (code) => {
    withTransaction.mockImplementation(lost(code));
    await expect(act.act(db, 7, action, {}, { userId: 5 })).rejects.toMatchObject({ status: 409, code: 'busy' });
    expect(withTransaction).toHaveBeenCalledTimes(2);
  });
  test('a duplicate-key error is not retried (only restore races a unique key)', async () => {
    withTransaction.mockImplementation(lost('ER_DUP_ENTRY'));
    await expect(act.act(db, 7, action, {}, { userId: 5 })).rejects.toMatchObject({ code: 'ER_DUP_ENTRY' });
    expect(withTransaction).toHaveBeenCalledTimes(1);
  });
});

test('the peek is re-read before the re-run (the lock key may have moved)', async () => {
  withTransaction.mockImplementationOnce(lost('ER_LOCK_DEADLOCK')).mockImplementationOnce(async () => ({ changed: false, message: 'x' }));
  await act.act(db, 7, 'done', {}, { userId: 5 });
  expect(db.query.mock.calls.filter(([s]) => /^SELECT id, open_uniq/.test(s))).toHaveLength(2);
});

test('an item that does not exist → 404 before any transaction', async () => {
  const none = { query: jest.fn(async () => [[]]) };
  await expect(act.act(none, 7, 'done', {}, { userId: 5 })).rejects.toMatchObject({ status: 404, code: 'not_found' });
  expect(withTransaction).not.toHaveBeenCalled();
});

test.each([null, 0, 128, 255, 999, '12a', -1])('acting user %p → 403 no_user before any transaction', async (userId) => {
  await expect(act.act(db, 7, 'done', {}, { userId })).rejects.toMatchObject({ status: 403, code: 'no_user' });
  expect(withTransaction).not.toHaveBeenCalled();
});

test('acting user 127 (the bound) is accepted', async () => {
  withTransaction.mockImplementationOnce(async () => ({ changed: false, message: 'x' }));
  await expect(act.act(db, 7, 'done', {}, { userId: 127 })).resolves.toMatchObject({ changed: false });
});

// ── USER_ID_MAX against the schema: read the dump, never a guess ─────────────
test('USER_ID_MAX is the largest id every user column holds (ref/database.sql)', () => {
  const dump = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8');
  const table = (name) => {
    const m = dump.match(new RegExp('CREATE TABLE `' + name + '` \\(([\\s\\S]*?)\\n\\) ENGINE'));
    if (!m) throw new Error(`no ${name} in the dump`);
    return m[1];
  };
  const colType = (body, col) => {
    const m = body.match(new RegExp('^\\s*`' + col + '` ([a-z]+(?:\\(\\d+\\))?(?: unsigned)?)', 'm'));
    if (!m) throw new Error(`no ${col}`);
    return m[1].replace(/\(\d+\)/, '');
  };
  const MAX = { tinyint: 127, 'tinyint unsigned': 255, smallint: 32767, 'smallint unsigned': 65535, mediumint: 8388607, int: 2147483647 };
  const types = [colType(table('followup_items'), 'owner_user_id'), colType(table('followup_items'), 'closed_by'), colType(table('users'), 'user')];
  for (const t of types) expect(Object.keys(MAX)).toContain(t);
  expect(act.USER_ID_MAX).toBe(Math.min(...types.map((t) => MAX[t])));
});

// ── The history never carries the model's text ────────────────────────────────
test('withoutModelText drops a verdict\'s want / suggested_action and keeps the rest', () => {
  const { withoutModelText } = act._test;
  const d = { verdict: { category: 'client', needs_reply: true, priority: 'high', owner_role: 'case', want: 'w', suggested_action: 's' }, kept: 'restored', hash: 'h' };
  expect(withoutModelText(d)).toEqual({ verdict: { category: 'client', needs_reply: true, priority: 'high', owner_role: 'case' }, kept: 'restored', hash: 'h' });
  expect(d.verdict.want).toBe('w');   // the input is not mutated
  expect(withoutModelText({ from: 1, to: 2 })).toEqual({ from: 1, to: 2 });
  expect(withoutModelText(null)).toBe(null);
});
