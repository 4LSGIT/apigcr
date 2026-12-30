// tests/schemaDriftWatch.test.js
//
// services/platform/schemaDriftWatch.js (tenancy PC2.5) — the platform
// operator's daily alert for a tenant whose schema is behind tenant 1's —
// over a stand-in for tenant 1's handle: its app_settings rows (the switch,
// the watch's own state row with the two conditional UPDATEs as the engine
// would judge them) and its schema, answered by tests/helpers/
// schemaDriftFake.js. lib/alerting.js is a recorder here: what is asserted is
// what the watch ASKS it to record. The statements on a real engine, and the
// real alert rows: tests/schemaDrift.mysql.test.js.
//
// WHAT IS LOCKED
//   - once in 24 hours, by a LEASE taken in the state row before anything is
//     read: of two runs one compares; `at` is written only when a run
//     finishes, so a run that died is tried again when its lease lapses, the
//     same day; a damaged stamp means due; switched off, or no other tenant,
//     nothing is read at all; a sweep that is not due costs three statements;
//   - the reference is read ONCE however many tenants there are; when it
//     cannot be read nothing is compared, ONE alert says so, and the check is
//     tried again after the lease;
//   - a tenant that is behind: one alert on tenant 1's handle, a warning the
//     first day and an error from the next day that still finds it behind,
//     deduped per tenant and UTC day; the text is the slug, the counts, at
//     most ten differences and the command — never a schema's name;
//   - a tenant in step again is forgotten; one that is only ahead, or differs
//     only in comments or custom columns, raises nothing;
//   - a schema that could not be read is not left a warning: an error at once
//     for a code that does not pass by itself, else a warning the first day
//     and an error from the second day in a row; forgotten when it is read;
//   - past the budget the tenants left are not compared, and the next check
//     starts with them;
//   - `raised` counts rows this run wrote; a result that could not be written
//     is an alert; it never throws.
//
// Every name is made up.
'use strict';

// R2a: the watch takes its two handles by name. One handle is both in every test here, as it is while the wired
// tenant owns the alert sink; the two apart: tests/alertSinkOwner.seam.test.js.
const oneDb = (db) => ({ reference: db, sink: db });

// the recorder writes the row's dedup key where the watch then looks for it, as the real one does
jest.mock('../lib/alerting', () => ({ alert: jest.fn(async (db, o) => { if (db && db.keys && !db.alertsLost) db.keys.add(o.dedup_key); }) }));

const { alert } = require('../lib/alerting');
const watch = require('../services/platform/schemaDriftWatch');
const fake = require('./helpers/schemaDriftFake');

const NOW = Date.parse('2026-12-29T12:00:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;
const STATE = watch.STATE_KEY;
const IDLE = { ran: false, checked: 0, behind: 0, raised: 0, unread: 0, skipped: 0 };
const RAN = { ...IDLE, ran: true };

/** Tenant 1's handle: `settings` is its app_settings, by key; its schema is `snap`; `keys` the dedup keys of its alert rows. */
function tenantOne(settings = {}, snap = fake.base()) {
  const schema = fake.handle(snap, { own: 'yc_the_reference_schema' });
  const sql = [];
  const state = () => { try { const v = JSON.parse(settings[STATE]); return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; } catch (_e) { return {}; } };
  const text = (v) => (typeof v === 'string' ? v : '');
  const db = {
    settings, sql, schema, keys: new Set(),
    query: async (arg, params = []) => {
      if (typeof arg === 'object') return schema.query(arg);
      const s = String(arg).replace(/\s+/g, ' ').trim();
      sql.push(s);
      if (db.fail && db.fail.test(s)) throw Object.assign(new Error('the settings table is locked'), { code: 'ER_LOCK_WAIT_TIMEOUT' });
      if (s === 'SELECT `value` FROM app_settings WHERE `key` = ? LIMIT 1') { const v = settings[params[0]]; return [v === undefined ? [] : [{ value: v }]]; }
      if (s === 'SELECT COUNT(*) AS n FROM system_alerts WHERE dedup_key = ?') return [[{ n: db.keys.has(params[0]) ? 1 : 0 }]];
      if (/^INSERT IGNORE INTO app_settings \(`key`, `value`, is_secret, is_editable\) VALUES \(\?, '\{\}', 0, 0\)$/.test(s)) { if (settings[params[0]] === undefined) settings[params[0]] = '{}'; return [{ affectedRows: 1 }]; }
      // the turn: not while `at` is inside the day, not while a lease is inside its half hour
      if (/^UPDATE app_settings SET `value` = JSON_SET\(.*, '\$\.lease', \?\) WHERE `key` = \? AND NOT \(.*'\$\.at'.* > \? AND .* <= \?\) AND NOT \(.*'\$\.lease'.* > \? AND .* <= \?\)$/.test(s)) {
        const [stamp, key, atFrom, atTo, leaseFrom, leaseTo] = params;
        if (text(state().at) > atFrom && text(state().at) <= atTo) return [{ affectedRows: 0 }];
        if (text(state().lease) > leaseFrom && text(state().lease) <= leaseTo) return [{ affectedRows: 0 }];
        settings[key] = JSON.stringify({ ...state(), lease: stamp });
        return [{ affectedRows: 1 }];
      }
      // the results: only for the lease's holder; a finished run writes `at` and gives the lease back
      const finished = /^UPDATE app_settings SET `value` = JSON_REMOVE\(JSON_SET\(.*, '\$\.behind', CAST\(\? AS JSON\), '\$\.unread', CAST\(\? AS JSON\), '\$\.next', CAST\(\? AS JSON\), '\$\.at', \?\), '\$\.lease'\) WHERE `key` = \? AND .*'\$\.lease'.* = \?$/.test(s);
      const held = /^UPDATE app_settings SET `value` = JSON_SET\(.*, '\$\.behind', CAST\(\? AS JSON\), '\$\.unread', CAST\(\? AS JSON\), '\$\.next', CAST\(\? AS JSON\)\) WHERE `key` = \? AND .*'\$\.lease'.* = \?$/.test(s);
      if (finished || held) {
        const [behind, unread, next] = params.slice(0, 3).map((v) => JSON.parse(v));
        const [key, stamp] = params.slice(-2);
        if (text(state().lease) !== stamp) return [{ affectedRows: 0 }];
        const now = { ...state(), behind, unread, next };
        if (finished) { now.at = params[3]; delete now.lease; }
        settings[key] = JSON.stringify(now);
        return [{ affectedRows: 1 }];
      }
      throw new Error('unscripted statement: ' + s);
    },
  };
  return db;
}
const stateOf = (db) => JSON.parse(db.settings[STATE]);

const behindSnap = (n = 1) => {
  const snap = fake.base();
  delete snap.columns.log.log_data;
  for (let i = 1; i < n; i += 1) delete snap.tables[Object.keys(snap.tables)[0]];
  return snap;
};
const aheadSnap = () => { const snap = fake.base(); snap.tables.only_here = { engine: 'InnoDB', collation: 'utf8mb4_general_ci', comment: '' }; snap.columns.cases.case_name.comment = 'x'; snap.columns.cases.cf_stray = fake.col('int'); return snap; };
const ACME = { id: 2, slug: 'acme' };
const BIRCH = { id: 3, slug: 'birch' };
/** poolFor over { tenant id: a snapshot | an Error | a fake handle's options } */
function pools(by) {
  const handles = {};
  const poolFor = (t) => {
    const how = by[t.id];
    if (how instanceof Error) throw how;
    if (!handles[t.id]) handles[t.id] = how && how.handle ? fake.handle(fake.base(), how.handle) : fake.handle(how || fake.base());
    return handles[t.id];
  };
  return { poolFor, handles };
}
const raised = () => alert.mock.calls.map(([, o]) => o);
const RAN_ONE = () => ({ ...RAN, checked: 1 });
let errors;
beforeEach(() => { alert.mockClear(); errors = []; jest.spyOn(console, 'error').mockImplementation((...a) => { errors.push(a.join(' ')); }); });
afterEach(() => { jest.restoreAllMocks(); });

describe('when it compares', () => {
  test('no other tenant: nothing is read, not even the switch', async () => {
    const db = tenantOne();
    for (const tenants of [[], undefined, null, [{ id: 'x', slug: 'acme' }], [{ id: 2 }]]) {
      expect(await watch.run(oneDb(db), { tenants, poolFor: () => { throw new Error('never'); }, now: NOW })).toEqual({ ...IDLE, reason: 'no_tenants' });
    }
    expect(db.sql).toEqual([]);
    expect(db.schema.sent).toEqual([]);
  });

  test('switched off (the setting is 0): the turn is not taken and no schema is read; any other value is on', async () => {
    const off = tenantOne({ [watch.SWITCH_KEY]: ' 0 ' });
    const p = pools({ 2: behindSnap() });
    expect(await watch.run(oneDb(off), { tenants: [ACME], poolFor: p.poolFor, now: NOW })).toMatchObject({ ran: false, reason: 'switched_off' });
    expect(off.sql).toHaveLength(1);
    expect(off.settings[STATE]).toBeUndefined();
    expect(off.schema.sent).toEqual([]);
    for (const v of ['', '1', 'off', 'false', '00']) {
      expect([v, (await watch.run(oneDb(tenantOne({ [watch.SWITCH_KEY]: v })), { tenants: [ACME], poolFor: p.poolFor, now: NOW })).ran]).toEqual([v, true]);
    }
  });

  test('once in 24 hours: a second run inside the day costs three statements and reads no schema; the next day it compares again', async () => {
    const db = tenantOne();
    const p = pools({ 2: fake.base() });
    expect(await watch.run(oneDb(db), { tenants: [ACME], poolFor: p.poolFor, now: NOW })).toEqual(RAN_ONE());
    expect(stateOf(db)).toEqual({ at: '2026-12-29T12:00:00.000Z', behind: {}, unread: {}, next: null });
    const sent = p.handles[2].sent.length;
    expect([sent, db.schema.sent.length]).toEqual([11, 11]);
    const statements = db.sql.length;
    expect(await watch.run(oneDb(db), { tenants: [ACME], poolFor: p.poolFor, now: NOW + DAY_MS - 1 })).toEqual({ ...IDLE, reason: 'not_due' });
    expect(db.sql.length - statements).toBe(3);
    expect([p.handles[2].sent.length, db.schema.sent.length]).toEqual([sent, 11]);
    expect(await watch.run(oneDb(db), { tenants: [ACME], poolFor: p.poolFor, now: NOW + DAY_MS })).toMatchObject({ ran: true, checked: 1 });
    expect(p.handles[2].sent).toHaveLength(2 * sent);
    expect(watch.CHECK_EVERY_MS).toBe(DAY_MS);
  });

  test('of two runs at once, one compares', async () => {
    const db = tenantOne();
    const p = pools({ 2: behindSnap() });
    const both = await Promise.all([watch.run(oneDb(db), { tenants: [ACME], poolFor: p.poolFor, now: NOW }), watch.run(oneDb(db), { tenants: [ACME], poolFor: p.poolFor, now: NOW + 5 })]);
    expect(both.map((r) => r.ran).sort()).toEqual([false, true]);
    expect(raised()).toHaveLength(1);
  });

  test('the turn is a lease, and the day is stamped only when the run FINISHES: a run that died is tried again half an hour later, the same day', async () => {
    const db = tenantOne();
    const p = pools({ 2: behindSnap() });
    // the first run dies while it reads tenant 2: nothing of it is left but its lease
    const dies = (t) => { if (t.id === 2) { db.fail = /./; } return p.poolFor(t); };
    expect(await watch.run(oneDb(db), { tenants: [ACME], poolFor: dies, now: NOW })).toMatchObject({ ran: true, reason: 'error', code: 'ER_LOCK_WAIT_TIMEOUT' });
    db.fail = null;
    expect(stateOf(db)).toEqual({ lease: '2026-12-29T12:00:00.000Z' });
    // inside the lease nobody else compares
    expect(await watch.run(oneDb(db), { tenants: [ACME], poolFor: p.poolFor, now: NOW + watch.LEASE_MS - 1 })).toEqual({ ...IDLE, reason: 'not_due' });
    // the lease has lapsed: the same day's check runs after all
    const later = NOW + watch.LEASE_MS;
    expect(await watch.run(oneDb(db), { tenants: [ACME], poolFor: p.poolFor, now: later })).toMatchObject({ ran: true, checked: 1, behind: 1, raised: 1 });
    expect(stateOf(db)).toEqual({ at: new Date(later).toISOString(), behind: { 2: { since: '2026-12-29' } }, unread: {}, next: null });
    expect(watch.LEASE_MS).toBe(30 * 60 * 1000);
    expect(watch.LEASE_MS).toBeGreaterThan(10 * watch.BUDGET_MS);
  });

  test.each([
    ['not JSON', 'yesterday'],
    ['an array', '[]'],
    ['a stamp that is no time', '{"at":"soon"}'],
    ['a stamp far in the future', '{"at":"2099-01-01T00:00:00.000Z"}'],
    ['a lease far in the future', '{"lease":"2099-01-01T00:00:00.000Z"}'],
    ['a lease that is no time', '{"lease":"mine"}'],
    ['no stamp', '{"behind":{}}'],
  ])('a damaged state row (%s) means due, never "checked"', async (_what, value) => {
    const db = tenantOne({ [STATE]: value });
    expect((await watch.run(oneDb(db), { tenants: [ACME], poolFor: pools({ 2: fake.base() }).poolFor, now: NOW })).ran).toBe(true);
    expect(stateOf(db)).toEqual({ at: '2026-12-29T12:00:00.000Z', behind: {}, unread: {}, next: null });
  });

  test.each([['at'], ['lease']])('a stamp a few minutes ahead (another instance\'s clock) in `%s` is a turn just taken', async (k) => {
    const db = tenantOne({ [STATE]: JSON.stringify({ [k]: new Date(NOW + 4 * 60 * 1000).toISOString() }) });
    expect((await watch.run(oneDb(db), { tenants: [ACME], poolFor: pools({}).poolFor, now: NOW })).reason).toBe('not_due');
  });
});

describe('what it raises', () => {
  test('a tenant that is behind: ONE alert on tenant 1\'s handle — a warning the first day, deduped by tenant and day; the reference is read once', async () => {
    const db = tenantOne();
    const out = await watch.run(oneDb(db), { tenants: [BIRCH, ACME, { id: 4, slug: 'cedar' }], poolFor: pools({ 2: behindSnap(), 3: fake.base(), 4: fake.base() }).poolFor, now: NOW });
    expect(out).toEqual({ ...RAN, checked: 3, behind: 1, raised: 1 });
    expect(db.schema.sent).toHaveLength(11);                                 // three tenants, one reading of the reference
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert.mock.calls[0][0]).toBe(db);
    expect(raised()[0]).toEqual({
      source: 'app', kind: 'schema_drift', group_key: 'schema_drift:2', severity: 'warning',
      title: "Tenant acme's schema is behind tenant 1's (1 difference)",
      message: [
        "acme: 1 behind, 0 ahead of tenant 1's schema.",
        'missing_column log.log_data.',
        'Every difference: node scripts/tenants.js drift --only acme',
        'What was run through the migration runner: node scripts/tenants.js migrations',
      ].join('\n'),
      context: { tenant_id: 2, behind: 1, ahead: 0, since: '2026-12-29' },
      dedup_key: 'schema_drift:2:2026-12-29',
    });
    expect(stateOf(db).behind).toEqual({ 2: { since: '2026-12-29' } });
  });

  test('still behind at the next day\'s check: an error, since the first day; in step again: forgotten, and a later lapse starts as a warning', async () => {
    const db = tenantOne();
    let p = pools({ 2: behindSnap() });
    await watch.run(oneDb(db), { tenants: [ACME], poolFor: p.poolFor, now: NOW });
    await watch.run(oneDb(db), { tenants: [ACME], poolFor: p.poolFor, now: NOW + DAY_MS });
    await watch.run(oneDb(db), { tenants: [ACME], poolFor: p.poolFor, now: NOW + 2 * DAY_MS });
    expect(raised().map((o) => [o.severity, o.dedup_key, o.context.since])).toEqual([
      ['warning', 'schema_drift:2:2026-12-29', '2026-12-29'],
      ['error', 'schema_drift:2:2026-12-30', '2026-12-29'],
      ['error', 'schema_drift:2:2026-12-31', '2026-12-29'],
    ]);
    p = pools({ 2: fake.base() });
    expect(await watch.run(oneDb(db), { tenants: [ACME], poolFor: p.poolFor, now: NOW + 3 * DAY_MS })).toMatchObject({ checked: 1, behind: 0, raised: 0 });
    expect(stateOf(db).behind).toEqual({});
    p = pools({ 2: behindSnap() });
    await watch.run(oneDb(db), { tenants: [ACME], poolFor: p.poolFor, now: NOW + 4 * DAY_MS });
    expect(raised()[3]).toMatchObject({ severity: 'warning', dedup_key: 'schema_drift:2:2027-01-02', context: { since: '2027-01-02' } });
  });

  test('`raised` is the rows this run wrote: a row already there for the day is not asked for again, and one the sink lost is not counted', async () => {
    const db = tenantOne();
    db.keys.add('schema_drift:2:2026-12-29');
    expect(await watch.run(oneDb(db), { tenants: [ACME, BIRCH], poolFor: pools({ 2: behindSnap(), 3: behindSnap() }).poolFor, now: NOW })).toEqual({ ...RAN, checked: 2, behind: 2, raised: 1 });
    expect(raised().map((o) => o.dedup_key)).toEqual(['schema_drift:3:2026-12-29']);
    const lost = tenantOne();
    lost.alertsLost = true;
    alert.mockClear();
    expect(await watch.run(oneDb(lost), { tenants: [ACME], poolFor: pools({ 2: behindSnap() }).poolFor, now: NOW })).toEqual({ ...RAN, checked: 1, behind: 1, raised: 0 });
    expect(alert).toHaveBeenCalledTimes(1);
  });

  test('only ahead, a comment, a custom column no field accounts for: nothing is raised, and the tenant is not "behind"', async () => {
    const db = tenantOne({ [STATE]: JSON.stringify({ behind: { 2: { since: '2026-12-20' } } }) });
    expect(await watch.run(oneDb(db), { tenants: [ACME], poolFor: pools({ 2: aheadSnap() }).poolFor, now: NOW })).toEqual(RAN_ONE());
    expect(alert).not.toHaveBeenCalled();
    expect(stateOf(db).behind).toEqual({});
  });

  test('the text names at most ten differences, says how many more, and holds no schema name', async () => {
    const snap = fake.base();
    const ref = fake.base();
    for (let i = 0; i < 14; i += 1) ref.tables[`t_${String(i).padStart(2, '0')}`] = { engine: 'InnoDB', collation: 'utf8mb4_general_ci', comment: '' };
    snap.tables.only_here = ref.tables.t_00;
    const db = tenantOne({}, ref);
    await watch.run(oneDb(db), { tenants: [ACME], poolFor: pools({ 2: snap }).poolFor, now: NOW });
    const o = raised()[0];
    expect(o.title).toBe("Tenant acme's schema is behind tenant 1's (14 differences)");
    const lines = o.message.split('\n');
    expect(lines[0]).toBe("acme: 14 behind, 1 ahead of tenant 1's schema.");
    expect(lines[1]).toBe(`${Array.from({ length: 10 }, (_, i) => `missing_table t_${String(i).padStart(2, '0')}`).join('; ')}; … and 4 more.`);
    expect(JSON.stringify(o)).not.toMatch(/yc_the_reference_schema|yc_made_up/);
    expect(watch.MAX_NAMED).toBe(10);
    // only what makes it BEHIND is named: the table it has more is not
    expect(o.message).not.toContain('only_here');
  });
});

describe('a schema that could not be read', () => {
  const failing = (code, on = 'columns') => ({ handle: { fail: { on, err: Object.assign(new Error("Unknown database 'yc_acme'"), { code }) } } });

  test('a tenant\'s: a code and no text; what was known about it stays; the others are still compared', async () => {
    const db = tenantOne({ [STATE]: JSON.stringify({ behind: { 2: { since: '2026-12-20' }, 3: { since: '2026-12-21' }, 9: { since: '2026-12-01' } } }) });
    const p = pools({ 2: failing('ECONNRESET'), 3: Object.assign(new Error('not a live tenant'), { code: 'TENANT_NOT_LOADED' }), 4: behindSnap() });
    const out = await watch.run(oneDb(db), { tenants: [ACME, BIRCH, { id: 4, slug: 'cedar' }], poolFor: p.poolFor, now: NOW });
    expect(out).toEqual({ ...RAN, checked: 1, behind: 1, raised: 3, unread: 2 });
    expect(raised().map((o) => [o.kind, o.group_key, o.severity, o.dedup_key, o.message.split('\n')[0]])).toEqual([
      ['schema_drift_unread', 'schema_drift:unread:2', 'warning', 'schema_drift:unread:2:2026-12-29', 'ECONNRESET. Nothing is concluded from this. Try: node scripts/tenants.js drift --only acme'],
      ['schema_drift_unread', 'schema_drift:unread:3', 'warning', 'schema_drift:unread:3:2026-12-29', 'TENANT_NOT_LOADED. Nothing is concluded from this. Try: node scripts/tenants.js drift --only birch'],
      ['schema_drift', 'schema_drift:4', 'warning', 'schema_drift:4:2026-12-29', "cedar: 1 behind, 0 ahead of tenant 1's schema."],
    ]);
    expect(JSON.stringify(raised())).not.toContain('Unknown database');
    // 2 and 3 keep their day; 9 is no longer a tenant handed in and is dropped; 4 is new
    expect(stateOf(db)).toEqual({
      at: '2026-12-29T12:00:00.000Z', next: null,
      behind: { 2: { since: '2026-12-20' }, 3: { since: '2026-12-21' }, 4: { since: '2026-12-29' } },
      unread: { 2: { since: '2026-12-29' }, 3: { since: '2026-12-29' } },
    });
  });

  test('it does not stay a warning: the second day in a row is an error (a warning mails nobody); read again, it is forgotten and starts over', async () => {
    const db = tenantOne();
    const bad = pools({ 2: failing('ECONNRESET') });
    await watch.run(oneDb(db), { tenants: [ACME], poolFor: bad.poolFor, now: NOW });
    await watch.run(oneDb(db), { tenants: [ACME], poolFor: bad.poolFor, now: NOW + DAY_MS });
    await watch.run(oneDb(db), { tenants: [ACME], poolFor: bad.poolFor, now: NOW + 2 * DAY_MS });
    expect(raised().map((o) => [o.severity, o.dedup_key, o.context.since])).toEqual([
      ['warning', 'schema_drift:unread:2:2026-12-29', '2026-12-29'],
      ['error', 'schema_drift:unread:2:2026-12-30', '2026-12-29'],
      ['error', 'schema_drift:unread:2:2026-12-31', '2026-12-29'],
    ]);
    expect(stateOf(db).unread).toEqual({ 2: { since: '2026-12-29' } });
    expect(await watch.run(oneDb(db), { tenants: [ACME], poolFor: pools({ 2: fake.base() }).poolFor, now: NOW + 3 * DAY_MS })).toMatchObject({ checked: 1, unread: 0, raised: 0 });
    expect(stateOf(db).unread).toEqual({});
    await watch.run(oneDb(db), { tenants: [ACME], poolFor: bad.poolFor, now: NOW + 4 * DAY_MS });
    expect(raised()[3]).toMatchObject({ severity: 'warning', context: { since: '2027-01-02' } });
  });

  test.each([
    ['DRIFT_BLIND:triggers', { handle: { grants: fake.NO_SIGHT } }, 'error'],
    ['DRIFT_BLIND:triggers_none_seen', (() => { const s = fake.base(); s.triggers = {}; return s; })(), 'error'],
    ['DRIFT_BLIND:views', (() => { const s = fake.base(); s.views.case_names.definition = ''; return s; })(), 'error'],
    ['ER_BAD_DB_ERROR', failing('ER_BAD_DB_ERROR'), 'error'],
    ['ER_DBACCESS_DENIED_ERROR', failing('ER_DBACCESS_DENIED_ERROR'), 'error'],
    ['ER_ACCESS_DENIED_ERROR', failing('ER_ACCESS_DENIED_ERROR'), 'error'],
    ['ER_TABLEACCESS_DENIED_ERROR', failing('ER_TABLEACCESS_DENIED_ERROR'), 'error'],
    ['ER_NO_SUCH_TABLE', failing('ER_NO_SUCH_TABLE', 'defs'), 'error'],
    ['DRIFT_TIMEOUT', failing('ER_QUERY_TIMEOUT'), 'warning'],                // the server ended the statement: said as on the page
    ['ER_LOCK_WAIT_TIMEOUT', failing('ER_LOCK_WAIT_TIMEOUT'), 'warning'],
    ['PROTOCOL_CONNECTION_LOST', failing('PROTOCOL_CONNECTION_LOST'), 'warning'],
    ['ERROR', failing('a code with spaces'), 'warning'],
  ])('on its first day %s is %s', async (code, how, severity) => {
    const db = tenantOne();
    await watch.run(oneDb(db), { tenants: [ACME], poolFor: pools({ 2: how }).poolFor, now: NOW });
    expect(raised().map((o) => [o.kind, o.context.code, o.severity])).toEqual([['schema_drift_unread', code, severity]]);
    expect(raised()[0].message.startsWith(`${code}. `)).toBe(true);
  });

  test('the reference\'s: nothing is compared, ONE alert whatever the number of tenants, and the check is tried again when the lease lapses', async () => {
    const db = tenantOne({ [STATE]: JSON.stringify({ behind: { 2: { since: '2026-12-20' } }, unread: { 3: { since: '2026-12-28' } }, next: 3 }) });
    db.schema.query = async () => { throw Object.assign(new Error('x'), { code: 'ER_QUERY_TIMEOUT' }); };
    const p = pools({ 2: fake.base(), 3: fake.base() });
    const out = await watch.run(oneDb(db), { tenants: [ACME, BIRCH], poolFor: p.poolFor, now: NOW });
    expect(out).toEqual({ ...RAN, raised: 1, reference: 'DRIFT_TIMEOUT' });
    expect(p.handles).toEqual({});                                            // no tenant's pool was asked for
    expect(raised()).toEqual([{
      source: 'app', kind: 'schema_drift_unread', group_key: 'schema_drift:unread:reference', severity: 'warning',
      title: "Tenant 1's schema could not be read: no tenant's schema was compared with it",
      message: 'DRIFT_TIMEOUT. Nothing is concluded from this about any tenant. Try: node scripts/tenants.js drift',
      context: { code: 'DRIFT_TIMEOUT', since: '2026-12-29' },
      dedup_key: 'schema_drift:unread:reference:2026-12-29',
    }]);
    // what was known stays, the day is NOT stamped, the lease is left to lapse
    expect(stateOf(db)).toEqual({ lease: '2026-12-29T12:00:00.000Z', behind: { 2: { since: '2026-12-20' } }, unread: { 3: { since: '2026-12-28' }, reference: { since: '2026-12-29' } }, next: 3 });
    expect((await watch.run(oneDb(db), { tenants: [ACME, BIRCH], poolFor: p.poolFor, now: NOW + watch.LEASE_MS - 1 })).reason).toBe('not_due');
    // half an hour later, still unreadable: tried, and the day's row is not written twice
    expect(await watch.run(oneDb(db), { tenants: [ACME, BIRCH], poolFor: p.poolFor, now: NOW + watch.LEASE_MS })).toEqual({ ...RAN, raised: 0, reference: 'DRIFT_TIMEOUT' });
    expect(alert).toHaveBeenCalledTimes(1);
    // the next day, still: an error
    await watch.run(oneDb(db), { tenants: [ACME, BIRCH], poolFor: p.poolFor, now: NOW + DAY_MS });
    expect(raised()[1]).toMatchObject({ severity: 'error', dedup_key: 'schema_drift:unread:reference:2026-12-30', context: { since: '2026-12-29' } });
    // readable again: compared from where the last check was to start, the reference forgotten, tenant 3 read and forgotten too
    delete db.schema.query;
    db.schema.query = fake.handle(fake.base(), { own: 'yc_the_reference_schema' }).query;
    expect(await watch.run(oneDb(db), { tenants: [ACME, BIRCH], poolFor: p.poolFor, now: NOW + DAY_MS + watch.LEASE_MS })).toEqual({ ...RAN, checked: 2 });
    expect(stateOf(db)).toEqual({ at: new Date(NOW + DAY_MS + watch.LEASE_MS).toISOString(), behind: {}, unread: {}, next: null });
  });

  test('the reference\'s account cannot see: an error at once', async () => {
    const db = tenantOne();
    db.schema.query = fake.handle(fake.base(), { grants: fake.NO_SIGHT }).query;
    expect(await watch.run(oneDb(db), { tenants: [ACME], poolFor: pools({}).poolFor, now: NOW })).toMatchObject({ reference: 'DRIFT_BLIND:triggers', raised: 1 });
    expect(raised()[0]).toMatchObject({ group_key: 'schema_drift:unread:reference', severity: 'error' });
  });
});

describe('the budget, and where the next check starts', () => {
  const four = [ACME, BIRCH, { id: 4, slug: 'cedar' }, { id: 5, slug: 'dogwood' }];

  test('past its budget the tenants left are not compared this time — what was known about them stays — and the next check starts with them', async () => {
    const db = tenantOne({ [STATE]: JSON.stringify({ behind: { 4: { since: '2026-12-20' } }, unread: { 5: { since: '2026-12-21' } } }) });
    let at = 5000;
    jest.spyOn(Date, 'now').mockImplementation(() => at);
    const p = pools({ 2: fake.base(), 3: behindSnap(), 4: fake.base(), 5: fake.base() });
    const asked = [];
    const slowAfter = (n) => (t) => { asked.push(t.id); const h = p.poolFor(t); if (asked.length === n) at += watch.BUDGET_MS + 1; return h; };
    expect(await watch.run(oneDb(db), { tenants: four, poolFor: slowAfter(2), now: NOW })).toEqual({ ...RAN, checked: 2, behind: 1, raised: 1, skipped: 2 });
    expect(asked).toEqual([2, 3]);
    expect(raised().map((o) => o.kind)).toEqual(['schema_drift']);            // not reached is not "could not be read"
    expect(stateOf(db)).toEqual({ at: '2026-12-29T12:00:00.000Z', next: 4, behind: { 3: { since: '2026-12-29' }, 4: { since: '2026-12-20' } }, unread: { 5: { since: '2026-12-21' } } });
    // the next day starts at tenant 4 and goes round: 4, 5, 2 — then the budget again
    asked.length = 0;
    expect(await watch.run(oneDb(db), { tenants: four, poolFor: slowAfter(3), now: NOW + DAY_MS })).toMatchObject({ checked: 3, skipped: 1 });
    expect(asked).toEqual([4, 5, 2]);
    expect(stateOf(db)).toMatchObject({ next: 3, behind: { 3: { since: '2026-12-29' } }, unread: {} });
    // everyone reached: from the lowest id again
    asked.length = 0;
    expect(await watch.run(oneDb(db), { tenants: four, poolFor: slowAfter(99), now: NOW + 2 * DAY_MS })).toMatchObject({ checked: 4, skipped: 0 });
    expect(asked).toEqual([3, 4, 5, 2]);
    expect(stateOf(db).next).toBeNull();
  });

  test('a start that names no tenant any more begins at the next one, or at the first', async () => {
    for (const [next, order] of [[4, [5, 2, 3]], [99, [2, 3, 5]], [0, [2, 3, 5]], ['3', [2, 3, 5]], [2.5, [2, 3, 5]]]) {
      const db = tenantOne({ [STATE]: JSON.stringify({ next }) });
      const p = pools({});
      const asked = [];
      await watch.run(oneDb(db), { tenants: [{ id: 5, slug: 'dogwood' }, BIRCH, ACME], poolFor: (t) => { asked.push(t.id); return p.poolFor(t); }, now: NOW });
      expect([next, asked]).toEqual([next, order]);
    }
  });
});

describe('the state row', () => {
  test('entries that are not the watch\'s own are not believed', async () => {
    const db = tenantOne({ [STATE]: JSON.stringify({ behind: { 2: { since: 'last week' }, x: { since: '2026-12-01' }, 3: 'yes', reference: { since: '2026-12-01' } }, unread: { 2: { since: 5 }, reference: 'yes' } }) });
    await watch.run(oneDb(db), { tenants: [ACME], poolFor: pools({ 2: behindSnap() }).poolFor, now: NOW });
    expect(raised()[0]).toMatchObject({ severity: 'warning', context: { since: '2026-12-29' } });
    expect(stateOf(db).behind).toEqual({ 2: { since: '2026-12-29' } });
  });

  test('what was found is written only while the lease is still this run\'s', async () => {
    const db = tenantOne();
    const p = pools({ 2: behindSnap() });
    const theirs = { lease: '2026-12-29T12:40:00.000Z', behind: { 7: { since: '2026-12-01' } } };
    const poolFor = (t) => { db.settings[STATE] = JSON.stringify(theirs); return p.poolFor(t); };
    expect(await watch.run(oneDb(db), { tenants: [ACME], poolFor, now: NOW })).toMatchObject({ ran: true, behind: 1 });
    expect(stateOf(db)).toEqual(theirs);
    expect(raised().map((o) => o.kind)).toEqual(['schema_drift']);            // losing the lease is not a failure to write
  });

  test('a result that could not be written is an alert, not only a log line; the run still answers', async () => {
    const db = tenantOne();
    db.fail = /'\$\.behind'/;
    const out = await watch.run(oneDb(db), { tenants: [ACME], poolFor: pools({ 2: behindSnap() }).poolFor, now: NOW });
    expect(out).toEqual({ ...RAN, checked: 1, behind: 1, raised: 1 });
    expect(raised().map((o) => [o.kind, o.group_key, o.severity, o.dedup_key, o.context])).toEqual([
      ['schema_drift', 'schema_drift:2', 'warning', 'schema_drift:2:2026-12-29', { tenant_id: 2, behind: 1, ahead: 0, since: '2026-12-29' }],
      ['schema_drift_state', 'schema_drift:state', 'warning', 'schema_drift:state:2026-12-29', { code: 'ER_LOCK_WAIT_TIMEOUT' }],
    ]);
    expect(raised()[1].message).toBe('ER_LOCK_WAIT_TIMEOUT. The check runs again when its turn lapses (30 minutes); a difference it found may be alerted as new again.');
    expect(errors).toEqual(['[schemaDriftWatch] the state row could not be written (ER_LOCK_WAIT_TIMEOUT)']);
    expect(stateOf(db)).toEqual({ lease: '2026-12-29T12:00:00.000Z' });        // so it is tried again
  });
});

describe('it never throws', () => {
  test.each([
    ['the switch cannot be read', /^SELECT `value`/],
    ['the turn cannot be taken', /'\$\.lease', \?\) WHERE/],
    ['the alert rows cannot be read', /system_alerts/],
  ])('%s: { reason: "error" }, a code in the log and no text', async (_what, fail) => {
    const db = tenantOne();
    db.fail = fail;
    const out = await watch.run(oneDb(db), { tenants: [ACME], poolFor: pools({ 2: behindSnap() }).poolFor, now: NOW });
    expect(out.reason).toBe('error');
    expect(errors).toEqual(['[schemaDriftWatch] the check did not finish (ER_LOCK_WAIT_TIMEOUT)']);
  });
});

// R2a: the reference schema and the operator's database are two handles, by name.
describe('two handles: `reference` is read for its schema and nothing else, `sink` holds the alerts, the state and the switch', () => {
  const apart = (sinkSettings = {}, refSnap = fake.base(), refSettings = {}) => {
    const reference = tenantOne(refSettings, refSnap);
    const sink = tenantOne(sinkSettings, fake.base());
    jest.spyOn(reference.schema, 'query');
    jest.spyOn(sink.schema, 'query');
    return { reference, sink };
  };

  test('a tenant behind: every statement and the alert on the sink; the reference is asked for its schema alone', async () => {
    const { reference, sink } = apart();
    const out = await watch.run({ reference, sink }, { tenants: [ACME], poolFor: pools({ 2: behindSnap() }).poolFor, now: NOW });
    expect(out).toEqual({ ...RAN, checked: 1, behind: 1, raised: 1 });
    expect(reference.sql).toEqual([]);
    expect(reference.settings).toEqual({});
    expect(reference.keys.size).toBe(0);
    expect(reference.schema.query).toHaveBeenCalled();
    expect(sink.schema.query).not.toHaveBeenCalled();
    expect(sink.sql.length).toBeGreaterThan(3);
    expect(alert.mock.calls.map(([db]) => db)).toEqual([sink]);
    expect(stateOf(sink).behind).toEqual({ 2: { since: '2026-12-29' } });
    expect(stateOf(sink).at).toBe(new Date(NOW).toISOString());
  });

  test('the schema compared with is the REFERENCE\'s, never the sink\'s own', async () => {
    // the reference lacks a column, and so does the tenant: in step. (The sink's own schema has it.)
    const { reference, sink } = apart({}, behindSnap());
    expect(await watch.run({ reference, sink }, { tenants: [ACME], poolFor: pools({ 2: behindSnap() }).poolFor, now: NOW })).toEqual(RAN_ONE());
    expect(raised()).toEqual([]);
    // and a tenant in step with the SINK's schema is ahead of that reference: still nothing raised, and not "behind"
    const again = apart({}, behindSnap());
    expect(await watch.run(again, { tenants: [ACME], poolFor: pools({ 2: fake.base() }).poolFor, now: NOW })).toEqual(RAN_ONE());
  });

  test('the switch is the sink\'s row: off there is off; off on the reference alone is not', async () => {
    const off = apart({ [watch.SWITCH_KEY]: '0' });
    expect(await watch.run(off, { tenants: [ACME], poolFor: pools({}).poolFor, now: NOW })).toMatchObject({ ran: false, reason: 'switched_off' });
    expect(off.reference.schema.query).not.toHaveBeenCalled();
    const on = apart({}, fake.base(), { [watch.SWITCH_KEY]: '0' });
    expect(await watch.run(on, { tenants: [ACME], poolFor: pools({}).poolFor, now: NOW })).toEqual(RAN_ONE());
    expect(on.reference.sql).toEqual([]);
  });

  test('the turn is taken on the sink: a lease on the reference\'s row holds nobody back', async () => {
    const held = apart({}, fake.base(), { [STATE]: JSON.stringify({ lease: new Date(NOW - 1000).toISOString(), at: new Date(NOW - 1000).toISOString() }) });
    expect(await watch.run(held, { tenants: [ACME], poolFor: pools({}).poolFor, now: NOW })).toEqual(RAN_ONE());
    const mine = apart({ [STATE]: JSON.stringify({ at: new Date(NOW - 1000).toISOString() }) });
    expect(await watch.run(mine, { tenants: [ACME], poolFor: pools({}).poolFor, now: NOW })).toEqual({ ...IDLE, reason: 'not_due' });
  });

  test('a reference that cannot be read: ONE alert, on the sink, and what was known is kept there', async () => {
    const { reference, sink } = apart();
    reference.schema.query.mockImplementation(async () => { throw Object.assign(new Error('x'), { code: 'ER_QUERY_TIMEOUT' }); });
    const out = await watch.run({ reference, sink }, { tenants: [ACME, BIRCH], poolFor: pools({}).poolFor, now: NOW });
    expect(out).toEqual({ ...RAN, raised: 1, reference: 'DRIFT_TIMEOUT' });
    expect(alert.mock.calls.map(([db, o]) => [db === sink, o.group_key])).toEqual([[true, 'schema_drift:unread:reference']]);
    expect(stateOf(sink).unread).toEqual({ reference: { since: '2026-12-29' } });
    expect(reference.sql).toEqual([]);
  });

  test('a compared tenant that cannot be read: its alert is on the sink, and so is the day it was first unread', async () => {
    const { reference, sink } = apart();
    const out = await watch.run({ reference, sink }, { tenants: [ACME], poolFor: pools({ 2: Object.assign(new Error('x'), { code: 'ECONNRESET' }) }).poolFor, now: NOW });
    expect(out).toEqual({ ...RAN, unread: 1, raised: 1 });
    expect(alert.mock.calls.map(([db, o]) => [db === sink, o.group_key])).toEqual([[true, 'schema_drift:unread:2']]);
    expect(stateOf(sink).unread).toEqual({ 2: { since: '2026-12-29' } });
    expect(reference.sql).toEqual([]);
  });

  test('a result that cannot be written is said on the sink, where it could not be written', async () => {
    const { reference, sink } = apart();
    sink.fail = /'\$\.behind'/;
    expect(await watch.run({ reference, sink }, { tenants: [ACME], poolFor: pools({ 2: behindSnap() }).poolFor, now: NOW })).toMatchObject({ ran: true, behind: 1 });
    expect(alert.mock.calls.map(([db, o]) => [db === sink, o.kind])).toEqual([[true, 'schema_drift'], [true, 'schema_drift_state']]);
    expect(reference.sql).toEqual([]);
  });

  test('a call that does not name both handles does not run, and reads nothing', async () => {
    const db = tenantOne();
    jest.spyOn(db.schema, 'query');
    for (const handles of [db, { sink: db }, { reference: db }, { reference: {}, sink: db }, { reference: db, sink: null }, undefined, null]) {
      expect(await watch.run(handles, { tenants: [ACME], poolFor: pools({ 2: behindSnap() }).poolFor, now: NOW })).toEqual({ ...IDLE, reason: 'error', code: 'DRIFT_WATCH_HANDLES' });
    }
    expect(db.sql).toEqual([]);
    expect(db.schema.query).not.toHaveBeenCalled();
    expect(raised()).toEqual([]);
    expect(errors).toEqual(Array(7).fill('[schemaDriftWatch] the check did not finish (DRIFT_WATCH_HANDLES)'));
  });
});

// R2c: the state row and the switch are the SINK's rows. Two stores, the wired tenant's (also the reference) and the
// platform tenant's; `owner` says whose sweep runs the watch at that hour. See the watch's header, THE DAY THE SINK'S
// OWNER CHANGES.
describe('the day the sink\'s owner changes', () => {
  const HOUR = 60 * 60 * 1000;
  const world = () => {
    const wired = tenantOne();
    const plat = tenantOne();
    const p = pools({ 2: behindSnap() });
    const run = (sink, at) => watch.run({ reference: wired, sink }, { tenants: [ACME], poolFor: p.poolFor, now: NOW + at });
    const rows = () => alert.mock.calls.map(([db, o]) => [db === wired ? 'wired' : 'plat', o.severity, o.dedup_key]);
    return { wired, plat, run, rows };
  };

  test('the new store starts empty: its first sweep checks at once, and what it finds is a WARNING there, whatever the old store knew', async () => {
    const { wired, plat, run, rows } = world();
    wired.settings[STATE] = JSON.stringify({ at: new Date(NOW - HOUR).toISOString(), behind: { 2: { since: '2026-12-20' } }, unread: {}, next: null });
    const before = wired.settings[STATE];
    expect(await run(plat, 0)).toEqual({ ...RAN_ONE(), behind: 1, raised: 1 });
    expect(rows()).toEqual([['plat', 'warning', 'schema_drift:2:2026-12-29']]);
    expect(stateOf(plat).behind).toEqual({ 2: { since: '2026-12-29' } });
    // the store that was left is not written to: only its schema is read
    expect(wired.settings[STATE]).toBe(before);
    expect(wired.sql).toEqual([]);
    // the next day's check on the new store is an error, as for any difference found the day before
    alert.mockClear();
    expect(await run(plat, DAY_MS)).toMatchObject({ ran: true, behind: 1, raised: 1 });
    expect(rows()).toEqual([['plat', 'error', 'schema_drift:2:2026-12-30']]);
  });

  test('an owner that changes every sweep of a day: each store is checked once, one row per subject and day on each, never more', async () => {
    const { wired, plat, run, rows } = world();
    const ran = [];
    for (let i = 0; i < 24; i += 1) ran.push((await run(i % 2 ? plat : wired, i * (HOUR / 4))).ran);
    expect(ran.filter(Boolean)).toHaveLength(2);
    expect(ran.slice(0, 2)).toEqual([true, true]);
    expect(rows()).toEqual([['wired', 'warning', 'schema_drift:2:2026-12-29'], ['plat', 'warning', 'schema_drift:2:2026-12-29']]);
  });

  test('the sink comes back: inside the day nothing runs; later the store it left is checked with the days it kept', async () => {
    const { wired, plat, run, rows } = world();
    wired.settings[STATE] = JSON.stringify({ at: new Date(NOW - HOUR).toISOString(), behind: { 2: { since: '2026-12-20' } }, unread: {}, next: null });
    expect(await run(plat, 0)).toMatchObject({ ran: true });
    expect(await run(wired, HOUR)).toEqual({ ...IDLE, reason: 'not_due' });
    alert.mockClear();
    expect(await run(wired, DAY_MS)).toMatchObject({ ran: true, behind: 1, raised: 1 });
    expect(rows()).toEqual([['wired', 'error', 'schema_drift:2:2026-12-30']]);
    expect(stateOf(wired).behind).toEqual({ 2: { since: '2026-12-20' } });
  });

  test('the switch is not carried: off on the store that was left is on at the new one', async () => {
    const { wired, plat, run } = world();
    wired.settings[watch.SWITCH_KEY] = '0';
    expect(await run(wired, 0)).toMatchObject({ ran: false, reason: 'switched_off' });
    expect(await run(plat, 0)).toMatchObject({ ran: true, behind: 1 });
    plat.settings[watch.SWITCH_KEY] = '0';
    expect(await run(plat, DAY_MS)).toMatchObject({ ran: false, reason: 'switched_off' });
  });
});

// T8d-5: the reference is the implicit tenant. Its id is in the WORDS; no key holds it.
describe('the reference is named by the implicit tenant\'s id', () => {
  const KEYS = ['IMPLICIT_TENANT_ID', 'TENANT_SLUG', 'database'];
  const saved = {};
  beforeAll(() => { for (const k of KEYS) saved[k] = process.env[k]; });
  afterEach(() => { for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } jest.resetModules(); });
  // the three alerts that name the reference, raised by a watch loaded where the implicit tenant has `id`
  async function alerts(id) {
    for (const k of KEYS) delete process.env[k];
    if (id !== null) process.env.IMPLICIT_TENANT_ID = String(id);
    jest.resetModules();
    const w = require('../services/platform/schemaDriftWatch');
    const a = require('../lib/alerting').alert;
    const said = () => a.mock.calls.map(([, o]) => [o.kind, o.group_key, o.dedup_key, o.title, o.message.split('\n')[0]]);
    // a compared tenant with id 1 (the platform tenant after the renumber) and one that cannot be read
    const db = tenantOne();
    await w.run(oneDb(db), { tenants: [{ id: 1, slug: 'platform' }, ACME], poolFor: pools({ 1: behindSnap(), 2: Object.assign(new Error('x'), { code: 'ECONNRESET' }) }).poolFor, now: NOW });
    const first = said();
    a.mockClear();
    const blind = tenantOne();
    blind.schema.query = async () => { throw Object.assign(new Error('x'), { code: 'ER_QUERY_TIMEOUT' }); };
    await w.run(oneDb(blind), { tenants: [ACME], poolFor: pools({}).poolFor, now: NOW });
    return { text: w.behindText('acme', { behind: 2, ahead: 1 }, []).split('\n')[0], rows: [...first, ...said()], state: stateOf(db) };
  }
  const expected = (n) => ({
    text: `acme: 2 behind, 1 ahead of tenant ${n}'s schema.`,
    rows: [
      ['schema_drift', 'schema_drift:1', 'schema_drift:1:2026-12-29', `Tenant platform's schema is behind tenant ${n}'s (1 difference)`, `platform: 1 behind, 0 ahead of tenant ${n}'s schema.`],
      ['schema_drift_unread', 'schema_drift:unread:2', 'schema_drift:unread:2:2026-12-29', `Tenant acme's schema could not be compared with tenant ${n}'s`, 'ECONNRESET. Nothing is concluded from this. Try: node scripts/tenants.js drift --only acme'],
      ['schema_drift_unread', 'schema_drift:unread:reference', 'schema_drift:unread:reference:2026-12-29', `Tenant ${n}'s schema could not be read: no tenant's schema was compared with it`, 'DRIFT_TIMEOUT. Nothing is concluded from this about any tenant. Try: node scripts/tenants.js drift'],
    ],
    // keyed by the COMPARED tenant's id, the reference by its word: nothing here moves when the reference's id does
    state: { at: '2026-12-29T12:00:00.000Z', next: null, behind: { 1: { since: '2026-12-29' } }, unread: { 2: { since: '2026-12-29' } } },
  });
  test('unset, and 1: "tenant 1", as it always read', async () => {
    expect(await alerts(null)).toEqual(expected(1));
    expect(await alerts(1)).toEqual(expected(1));
  });
  test('3 (the firm after the renumber): the words say tenant 3; every group key, dedup key and state entry is the same', async () => {
    expect(await alerts(3)).toEqual(expected(3));
  });
});
