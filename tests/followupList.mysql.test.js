// tests/followupList.mysql.test.js
//
/**
 * Follow-ups F4 — the read model on a REAL MySQL engine (services/followupListService.js;
 * ref/FOLLOWUPS_DESIGN.md §6, §13 "As built — F4").
 *
 * Every table is lifted from ref/database.sql as it stands (the follow-up tables as F1
 * created them live: the generated open_uniq + its UNIQUE key, JSON detail, DATE
 * event_date read back as a Date on a timezone 'Z' pool).
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 * Its OWN *_test DB (it drops and rebuilds every table it touches):
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_followups_f4_test npx jest tests/followupList.mysql.test.js --runInBand
 * Server: UTC (--default-time-zone=+00:00), production sql_mode (no STRICT).
 *
 * Nothing is mocked. Fixture data is synthetic: 202-555 numbers, example.com
 * addresses, made-up names and case ids. No captured row.
 */
'use strict';

const mysql = require('mysql2/promise');
const { schemaFor } = require('./helpers/commsArchiveSchema');

const { checkTwinUrl } = require('./helpers/twinUrl');

// The URL is judged ONCE, here, by tests/helpers/twinUrl.js checkTwinUrl()
// (an explicit port that is not 3306, no socket path, a *_test database);
// refused, the suite is skipped — no hook runs, nothing connects. Every
// connection is built from TWIN.config, never from the URL.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[followupList.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;
jest.setTimeout(30_000);

const TABLES = ['followup_items', 'followup_events', 'contacts', 'cases', 'users', 'events'];
// 2026-12-10 03:30 UTC = 2026-12-09 22:30 in Detroit (EST, UTC-5): the firm-local day is the 9th.
const NOW = new Date('2026-12-10T03:30:00Z');

let pool, svc;
const q = async (sql, p) => (await pool.query(sql, p))[0];

async function item({ party, contact = null, kase = null, state = 'open', opened = '2026-12-08 15:00:00', last = null,
  channels = 'sms', category = 'client', want = 'Wants a call back.', action = 'Call back.', priority = 'normal',
  owner = null, snooze = null, closedAt = null, closeReason = null, closedBy = null, count = 1 }) {
  const r = await q(
    `INSERT INTO followup_items (party_key, contact_id, case_id, state, opened_at, last_inbound_at, channels, inbound_count,
       category, want, suggested_action, priority, owner_user_id, snooze_until, closed_at, close_reason, closed_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [party, contact, kase, state, opened, last || opened, channels, count, category, want, action, priority, owner, snooze,
      closedAt, closeReason, closedBy]);
  return r.insertId;
}
const ev = (itemId, action, detail, actor = 'system') =>
  q('INSERT INTO followup_events (item_id, actor, action, detail) VALUES (?, ?, ?, ?)', [itemId, actor, action, detail ? JSON.stringify(detail) : null]);
const list = (o = {}) => svc.listFollowups(pool, { now: NOW, ...o });
const ids = (res) => res.rows.map((r) => r.id).sort((a, b) => a - b);

d('followupListService (real MySQL)', () => {
  beforeAll(async () => {
    const dbName = TWIN.config.database;
    const root = await mysql.createConnection({ host: TWIN.config.host, port: TWIN.config.port, user: TWIN.config.user,
      password: TWIN.config.password });
    await root.query(`CREATE DATABASE IF NOT EXISTS \`${dbName}\``);
    await root.end();
    pool = mysql.createPool({ ...TWIN.config, timezone: 'Z', connectionLimit: 5 });
    await q('SET FOREIGN_KEY_CHECKS = 0');
    for (const t of TABLES) await q(`DROP TABLE IF EXISTS \`${t}\``);
    const { creates, alters } = schemaFor(TABLES);
    if (creates.length !== TABLES.length) throw new Error(`schemaFor found ${creates.length} of ${TABLES.length} tables`);
    for (const s of creates) await q(s);
    for (const s of alters) await q(s);
    svc = require('../services/followupListService');
  });
  afterAll(async () => { if (pool) await pool.end(); });
  beforeEach(async () => {
    for (const t of TABLES) await q(`TRUNCATE TABLE \`${t}\``);
    await q(`INSERT INTO users (user, username, user_name, user_fname, user_lname, user_initials, user_auth, roles, ringcentral) VALUES
      (1, 'att', 'Avery Attorney', 'Avery', 'Attorney', 'AA', 'authorized', 'admin,staff,attorney', 0),
      (5, 'cs', 'Casey Staff', 'Casey', 'Staff', 'CS', 'authorized', 'staff', 0)`);
    await q("INSERT INTO contacts (contact_id, contact_name, contact_type) VALUES (101, 'Pat Doe', 'Client'), (102, '', 'Client')");
    await q("INSERT INTO contacts (contact_id, contact_fname, contact_lname, contact_type) VALUES (103, 'Lee', 'Roe', 'Client')");
    await q(`INSERT INTO cases (case_id, case_number, case_number_full, case_caption, case_type, case_stage, case_status, case_rec)
             VALUES ('CASEAAAA', '26-40001', '2:26-bk-40001', 'In re Pat Doe', 'Chapter 7', 'Filed', '', '')`);
  });

  test('row shape: who / case / next event / owner / priority raise / days open', async () => {
    // Events on the case: one past, one superseded, one canceled, the next real one in 2 firm days → priority raised.
    await q(`INSERT INTO events (event_link_type, event_link_id, event_title, event_date, event_status, superseded_by_event_id) VALUES
      ('case', 'CASEAAAA', 'Old hearing', '2026-12-01', 'Scheduled', NULL),
      ('case', 'CASEAAAA', 'Moved hearing', '2026-12-10', 'Scheduled', 99),
      ('case', 'CASEAAAA', 'Canceled one', '2026-12-10', 'Canceled', NULL),
      ('case', 'CASEAAAA', 'Meeting of creditors', '2026-12-11', 'Scheduled', NULL),
      ('case', 'CASEAAAA', 'Later', '2026-12-20', 'Scheduled', NULL)`);
    const a = await item({ party: 'contact:101', contact: 101, kase: 'CASEAAAA', owner: 5, priority: 'low',
      opened: '2026-12-08 04:59:59' }); // Detroit: 12-07 23:59:59 → 2 firm days before the 9th
    const b = await item({ party: 'phone:2025550101', channels: 'call,voicemail', category: null, want: null, action: null, priority: null,
      opened: '2026-12-09 05:00:00' }); // Detroit: 12-09 00:00 → 0 days
    const c = await item({ party: 'email:pat@example.com', channels: 'email', opened: '2026-12-10 03:00:00' }); // Detroit 12-09 22:00 → 0
    const e = await item({ party: 'contact:102', contact: 102 });
    const f = await item({ party: 'contact:103', contact: 103 });
    const res = await list();
    const by = Object.fromEntries(res.rows.map((r) => [r.id, r]));
    expect(by[a].who).toEqual({ kind: 'contact', contact_id: 101, name: 'Pat Doe', display: 'Pat Doe' });
    expect(by[a].case).toEqual({ case_id: 'CASEAAAA', number: '2:26-bk-40001', caption: 'In re Pat Doe', type: 'Chapter 7', stage: 'Filed' });
    expect(by[a].next_event).toEqual({ event_id: 4, date: '2026-12-11', title: 'Meeting of creditors', type: null });
    expect(by[a].priority).toBe('low');
    expect(by[a].effective_priority).toBe('high');
    expect(by[a].owner).toEqual({ user_id: 5, name: 'Casey Staff' });
    expect(by[a].days_open).toBe(2);
    expect(by[a].opened_at).toBe('2026-12-08T04:59:59.000Z');
    expect(by[b].who).toEqual({ kind: 'phone', contact_id: null, name: null, display: '(202) 555-0101' });
    expect(by[b].channels).toEqual(['call', 'voicemail']);
    expect(by[b].days_open).toBe(0);
    expect(by[b].category).toBeNull();
    expect(by[b].case).toBeNull();
    expect(by[b].next_event).toBeNull();
    expect(by[b].owner).toBeNull();
    expect(by[c].who.display).toBe('pat@example.com');
    expect(by[c].days_open).toBe(0);
    expect(by[e].who.display).toBe('Contact #102');
    expect(by[f].who.name).toBe('Lee Roe');
    // Sort: high first; then newest inbound first.
    expect(res.rows[0].id).toBe(a);
  });

  test('a contact with several numbers is one row (one item per party; no join multiplies it)', async () => {
    await q("INSERT INTO events (event_link_type, event_link_id, event_title, event_date, event_status) VALUES ('case', 'CASEAAAA', 'A', '2026-12-12', 'Scheduled'), ('case', 'CASEAAAA', 'B', '2026-12-12', 'Scheduled')");
    const a = await item({ party: 'contact:101', contact: 101, kase: 'CASEAAAA', channels: 'sms,call,email', count: 4 });
    await ev(a, 'triaged', { kept: null });
    await ev(a, 'triaged', { kept: null });
    const res = await list();
    expect(res.rows.map((r) => r.id)).toEqual([a]);
    expect(res.rows[0].inbound_count).toBe(4);
  });

  test('filters: owner mine / user / unowned / includeUnowned; category incl. untriaged', async () => {
    const mine = await item({ party: 'phone:2025550102', owner: 5, category: 'lead' });
    const other = await item({ party: 'phone:2025550103', owner: 1, category: 'client' });
    const none = await item({ party: 'phone:2025550104', owner: null, category: null });
    expect(ids(await list())).toEqual([mine, other, none]);
    expect(ids(await list({ owner: 'mine', userId: 5 }))).toEqual([mine]);
    expect(ids(await list({ owner: 'mine', userId: 5, includeUnowned: true }))).toEqual([mine, none]);
    expect(ids(await list({ owner: '1' }))).toEqual([other]);
    expect(ids(await list({ owner: 'unowned' }))).toEqual([none]);
    expect(ids(await list({ category: 'lead' }))).toEqual([mine]);
    expect(ids(await list({ category: 'untriaged' }))).toEqual([none]);
    await expect(list({ owner: 'mine' })).rejects.toMatchObject({ status: 400 });
    await expect(list({ owner: 'bob' })).rejects.toMatchObject({ status: 400 });
    await expect(list({ category: 'nope' })).rejects.toMatchObject({ status: 400 });
    await expect(list({ state: 'gone' })).rejects.toMatchObject({ status: 400 });
    await expect(list({ days: 0 })).rejects.toMatchObject({ status: 400 });
  });

  test('state: active / open / snoozed / closed / all, and an expired snooze is open everywhere (filters and counts)', async () => {
    const open = await item({ party: 'phone:2025550110' });
    const running = await item({ party: 'phone:2025550111', state: 'snoozed', snooze: '2026-12-11 05:00:00' });
    const expired = await item({ party: 'phone:2025550112', state: 'snoozed', snooze: '2026-12-10 03:30:00' }); // == now → ended
    const done = await item({ party: 'phone:2025550113', state: 'done', closedAt: '2026-12-09 12:00:00', closeReason: 'manual', closedBy: 5 });
    const replied = await item({ party: 'phone:2025550114', state: 'done', closedAt: '2026-12-09 12:00:00', closeReason: 'replied' });
    const old = await item({ party: 'phone:2025550115', state: 'done', closedAt: '2026-11-01 12:00:00', closeReason: 'manual', closedBy: 5 });
    const dismissed = await item({ party: 'phone:2025550116', state: 'dismissed', category: 'spam', closedAt: '2026-12-09 12:00:00', closeReason: 'dismissed' });
    const noReplySys = await item({ party: 'phone:2025550117', state: 'done', closedAt: '2026-12-09 12:00:00', closeReason: 'no_reply_needed' });
    const noReplyUser = await item({ party: 'phone:2025550118', state: 'done', closedAt: '2026-12-09 12:00:00', closeReason: 'no_reply_needed', closedBy: 5 });

    const active = await list();
    expect(ids(active)).toEqual([open, running, expired]);
    const byId = Object.fromEntries(active.rows.map((r) => [r.id, r]));
    expect(byId[expired]).toMatchObject({ state: 'open', stored_state: 'snoozed', snooze_ended: true });
    expect(byId[running]).toMatchObject({ state: 'snoozed', snooze_ended: false });
    expect(active.counts).toEqual({ open: 2, snoozed: 1 });

    expect(ids(await list({ state: 'open' }))).toEqual([open, expired]);
    expect(ids(await list({ state: 'snoozed' }))).toEqual([running]);
    expect(ids(await list({ state: 'closed' }))).toEqual([done, replied, noReplyUser]);
    expect(ids(await list({ state: 'closed', days: 60 }))).toEqual([done, replied, old, noReplyUser]);
    expect(ids(await list({ dropped: true }))).toEqual([dismissed, noReplySys]);
    expect(ids(await list({ dropped: 'true', state: 'open' }))).toEqual([dismissed, noReplySys]); // dropped wins
    const all = await list({ state: 'all' });
    expect(ids(all)).toEqual([open, running, expired, done, replied, dismissed, noReplySys, noReplyUser]);
    const g = Object.fromEntries(all.rows.map((r) => [r.id, r.group]));
    expect([g[dismissed], g[noReplySys], g[noReplyUser], g[done]]).toEqual(['dropped', 'dropped', 'closed', 'closed']);
    expect(all.groups.map((x) => x.key)).toEqual(['main', 'closed', 'dropped']);
  });

  test('group: unknown_calls only from the latest triaged event\'s kept marker — never channels or text', async () => {
    const bare = await item({ party: 'phone:2025550120', category: 'unknown', channels: 'call', want: null });
    await ev(bare, 'opened', { channel: 'call' });
    await ev(bare, 'triaged', { kept: 'bare_call' });
    // Call-only unknown WITH content: triaged normally → main.
    const hospital = await item({ party: 'phone:2025550121', category: 'unknown', channels: 'call', want: 'A hospital asks for a call back.' });
    await ev(hospital, 'triaged', { kept: null });
    // Was bare, later re-triaged with content (a text arrived) → the LATEST triaged event decides → main.
    const later = await item({ party: 'phone:2025550122', category: 'unknown', channels: 'call,sms' });
    await ev(later, 'triaged', { kept: 'bare_call' });
    await ev(later, 'inbound', { channel: 'sms' });
    await ev(later, 'triaged', { kept: null });
    // The latest triaged is bare; non-triage events after it do not matter.
    const bare2 = await item({ party: 'phone:2025550123', category: 'unknown', channels: 'call' });
    await ev(bare2, 'triaged', { kept: null });
    await ev(bare2, 'triaged', { kept: 'bare_call' });
    await ev(bare2, 'marked', { channel: 'voicemail' });
    // bare_call marker but a known contact, or a known category → main.
    const contactBare = await item({ party: 'contact:101', contact: 101, category: 'unknown', channels: 'call' });
    await ev(contactBare, 'triaged', { kept: 'bare_call' });
    const clientBare = await item({ party: 'phone:2025550124', category: 'client', channels: 'call' });
    await ev(clientBare, 'triaged', { kept: 'bare_call' });
    // kept 'restored' is not a group marker.
    const restored = await item({ party: 'phone:2025550125', category: 'unknown', channels: 'call' });
    await ev(restored, 'triaged', { kept: 'restored' });
    // Untriaged call-only unknown phone party (no triaged event) → main.
    const fresh = await item({ party: 'phone:2025550126', category: 'unknown', channels: 'call' });
    // A snoozed bare one stays in the group.
    const snoozedBare = await item({ party: 'phone:2025550127', category: 'unknown', channels: 'call', state: 'snoozed', snooze: '2026-12-12 00:00:00' });
    await ev(snoozedBare, 'triaged', { kept: 'bare_call' });

    const res = await list();
    const g = Object.fromEntries(res.rows.map((r) => [r.id, r.group]));
    expect(g).toEqual({
      [bare]: 'unknown_calls', [hospital]: 'main', [later]: 'main', [bare2]: 'unknown_calls', [contactBare]: 'main',
      [clientBare]: 'main', [restored]: 'main', [fresh]: 'main', [snoozedBare]: 'unknown_calls',
    });
    expect(res.groups).toEqual([
      { key: 'main', label: 'Waiting', count: 6 },
      { key: 'unknown_calls', label: 'Unknown callers, no message', count: 3 },
    ]);
    // Render order: every main row before every unknown_calls row.
    const order = res.rows.map((r) => r.group);
    expect(order.lastIndexOf('main')).toBeLessThan(order.indexOf('unknown_calls'));
  });

  test('groupOf: the marker set is the one place a second marker goes', () => {
    const r = { state: 'open', category: 'unknown', party_key: 'phone:2025550130' };
    expect(svc.groupOf(r, 'bare_call', NOW)).toBe('unknown_calls');
    expect(svc.groupOf(r, 'no_message', NOW)).toBe('unknown_calls');       // T5
    expect(svc.groupOf({ ...r, category: 'lead' }, 'no_message', NOW)).toBe('main');
    expect(svc.groupOf({ ...r, party_key: 'contact:7' }, 'no_message', NOW)).toBe('main');
    expect(svc.groupOf(r, 'greeting_only', NOW)).toBe('main');
    expect([...svc.GROUP_MARKERS]).toEqual(['bare_call', 'no_message']);
    svc.GROUP_MARKERS.add('greeting_only');
    try { expect(svc.groupOf(r, 'greeting_only', NOW)).toBe('unknown_calls'); } finally { svc.GROUP_MARKERS.delete('greeting_only'); }
    expect(svc.groupOf(r, null, NOW)).toBe('main');
    expect(svc.groupOf({ ...r, state: 'dismissed' }, 'bare_call', NOW)).toBe('dropped');
    expect(svc.groupOf({ ...r, state: 'done', close_reason: 'manual', closed_by: 5 }, 'bare_call', NOW)).toBe('closed');
  });

  test('personal items carry no want / suggested_action, whatever the row holds', async () => {
    const p = await item({ party: 'phone:2025550140', category: 'personal', want: 'should never show', action: 'nor this' });
    const res = await list();
    expect(res.rows.find((r) => r.id === p)).toMatchObject({ category: 'personal', want: null, suggested_action: null });
  });

  test('hostile text passes through verbatim as data (the page renders it as text)', async () => {
    const s = '<img src=x onerror=alert(1)>"\'&';
    const h = await item({ party: 'phone:2025550141', want: s });
    const res = await list();
    expect(res.rows.find((r) => r.id === h).want).toBe(s);
  });

  test('days open across the firm zone and a DST change', () => {
    // Opened 2026-11-01 05:30 UTC = 01:30 EDT on the fall-back day; now 2026-11-02 05:30 UTC = 00:30 EST next day → 1.
    expect(svc.daysOpen('2026-11-01 05:30:00', new Date('2026-11-02T05:30:00Z'))).toBe(1);
    // 04:59 UTC on Dec 9 is still Dec 8 in Detroit.
    expect(svc.daysOpen('2026-12-09 04:59:00', new Date('2026-12-09T05:00:00Z'))).toBe(1);
    expect(svc.daysOpen('2026-12-09 05:00:00', new Date('2026-12-09T05:00:00Z'))).toBe(0);
    expect(svc.daysOpen(null, NOW)).toBeNull();
  });
});
