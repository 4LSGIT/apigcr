// tests/followupList.test.js
//
// Follow-ups F4 — the read model's pure decisions (services/followupListService.js), which
// every consumer (page, routes, F3 digest) takes from it. Runs everywhere; the SQL half is
// tests/followupList.mysql.test.js (real engine, gated on YC_TEST_MYSQL_URL). Synthetic data.
'use strict';

const svc = require('../services/followupListService');

const NOW = new Date('2026-12-10T03:30:00Z');

describe('effectiveState — an expired snooze is open, decided in one place', () => {
  test.each([
    [{ state: 'open' }, 'open'],
    [{ state: 'snoozed', snooze_until: '2026-12-10 03:30:01' }, 'snoozed'],
    [{ state: 'snoozed', snooze_until: '2026-12-10 03:30:00' }, 'open'],
    [{ state: 'snoozed', snooze_until: new Date('2026-12-09T00:00:00Z') }, 'open'],
    [{ state: 'snoozed', snooze_until: null }, 'open'],
    [{ state: 'done' }, 'done'],
    [{ state: 'dismissed' }, 'dismissed'],
  ])('%j → %s', (row, want) => expect(svc.effectiveState(row, NOW)).toBe(want));
});

describe('groupOf', () => {
  const bare = { state: 'open', category: 'unknown', party_key: 'phone:2025550130' };
  test('unknown phone party + bare_call marker → unknown_calls', () => expect(svc.groupOf(bare, 'bare_call', NOW)).toBe('unknown_calls'));
  test('no marker / another kept value → main', () => {
    expect(svc.groupOf(bare, null, NOW)).toBe('main');
    expect(svc.groupOf(bare, 'restored', NOW)).toBe('main');
  });
  test('not unknown, or not a phone party → main', () => {
    expect(svc.groupOf({ ...bare, category: 'lead' }, 'bare_call', NOW)).toBe('main');
    expect(svc.groupOf({ ...bare, category: null }, 'bare_call', NOW)).toBe('main');
    expect(svc.groupOf({ ...bare, party_key: 'contact:7' }, 'bare_call', NOW)).toBe('main');
    expect(svc.groupOf({ ...bare, party_key: 'email:a@example.com' }, 'bare_call', NOW)).toBe('main');
  });
  test('snoozed (running or expired) stays in its group; closed → closed; triage-closed → dropped', () => {
    expect(svc.groupOf({ ...bare, state: 'snoozed', snooze_until: '2026-12-12 00:00:00' }, 'bare_call', NOW)).toBe('unknown_calls');
    expect(svc.groupOf({ ...bare, state: 'snoozed', snooze_until: '2026-12-01 00:00:00' }, 'bare_call', NOW)).toBe('unknown_calls');
    expect(svc.groupOf({ ...bare, state: 'done', close_reason: 'replied', closed_by: null }, null, NOW)).toBe('closed');
    expect(svc.groupOf({ ...bare, state: 'done', close_reason: 'no_reply_needed', closed_by: 5 }, null, NOW)).toBe('closed');
    expect(svc.groupOf({ ...bare, state: 'done', close_reason: 'no_reply_needed', closed_by: null }, null, NOW)).toBe('dropped');
    expect(svc.groupOf({ ...bare, state: 'dismissed' }, null, NOW)).toBe('dropped');
  });
  test('the marker set holds exactly bare_call and no_message (T5)', () => expect([...svc.GROUP_MARKERS]).toEqual(['bare_call', 'no_message']));
});

describe('daysOpen (firm-local calendar days)', () => {
  test('a UTC instant late in the firm day', () => {
    expect(svc.daysOpen('2026-12-09 04:59:00', new Date('2026-12-09T05:00:00Z'))).toBe(1);
    expect(svc.daysOpen('2026-12-09 05:00:00', new Date('2026-12-09T05:00:00Z'))).toBe(0);
  });
  test('never negative', () => expect(svc.daysOpen('2026-12-11 00:00:00', NOW)).toBe(0));
});

describe('formatPhone', () => {
  test('10 digits formatted, anything else as is', () => {
    expect(svc.formatPhone('2025550101')).toBe('(202) 555-0101');
    expect(svc.formatPhone('12025550101')).toBe('12025550101');
  });
});

describe('listFollowups refuses a bad filter before any query', () => {
  const db = { query: jest.fn(async () => { throw new Error('no query expected'); }) };
  test.each([
    [{ owner: 'mine' }],
    [{ owner: 'bob' }],
    [{ state: 'gone' }],
    [{ category: 'nope' }],
    [{ days: 400 }],
  ])('%j → 400', async (o) => {
    await expect(svc.listFollowups(db, { now: NOW, ...o })).rejects.toMatchObject({ status: 400 });
    expect(db.query).not.toHaveBeenCalled();
  });
});
