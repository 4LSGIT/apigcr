/**
 * Payment failed (Clio) — the workflow and email reader that replace Pabbly's
 * sequence, checked on the definition itself (the console script in
 * ref/migrations). The engine walk is tests/paymentFailed.mysql.test.js.
 */
'use strict';
const { definition, email } = require('./helpers/paymentFailedScript');
const calendarService = require('../services/calendarService');
const fns = require('../lib/internal_functions');
const { SHABBOS, YOM_TOV, useRules, clearRules } = require('./helpers/closedDayRules');
const D = definition();
const read = new Function('input', D.CODE);
const live = D.buildSteps(null);
const TRIAL = { phone: '5550001111', email: 'tester@example.test' };
const trial = D.buildSteps(TRIAL);
const isSend = (s) => ['send_sms', 'send_email'].includes(s.config.function_name);

describe('reading the Clio email', () => {
  test('both date formats Clio has used give the same facts', () => {
    const want = { clioContactId: '9000000001', clientName: 'Dana Q. Sample', amount: '$1,098.00', failedDay: 'Monday' };
    expect(read(email())).toMatchObject({ ...want, failedAt: 'Dec 21, 2026 12:06pm EST' });
    expect(read(email({ date: 'Mon Dec 21, 2026 01:04PM EST' }))).toMatchObject({ ...want, failedAt: 'Mon Dec 21, 2026 01:04PM EST' });
  });
  test('nothing is invented when a part is missing', () => {
    expect(read({ subject: 'x', text: 'y' })).toMatchObject({ clioContactId: '', clientName: '', amount: '', failedAt: '', failedDay: '' });
  });
});

describe('the steps', () => {
  /** Every step reachable from `n`, following jumps; stops at a stop. */
  const nextOf = (s, i) => {
    const p = s.config.params || {};
    if (p.branches) return [...p.branches.map((b) => b.then), p.else];
    if (s.config.function_name === 'evaluate_condition') return [p.then, p.else];
    if (['wait_for', 'request_decision'].includes(s.config.function_name)) return [p.nextStep];
    if (s.config.function_name === 'set_next') return p.value === 'end' ? [] : [p.value];
    return i + 2 <= live.length ? [i + 2] : [];
  };
  test('every message to the client sits behind "still pending" and "nothing from the client", with no wait in between', () => {
    const clientSends = live.map((s, i) => [s, i + 1]).filter(([s]) => isSend(s) && ['{{phone}}', '{{email}}'].includes(s.config.params.to));
    expect(clientSends).toHaveLength(8);
    // Walk from the start carrying which of the two were answered since the last wait.
    const seen = new Set(); const reached = new Map();
    const walk = (n, checked) => {
      const k = `${n}|${checked}`; if (seen.has(k)) return; seen.add(k);
      const s = live[n - 1];
      if (isSend(s)) reached.set(n, (reached.get(n) ?? true) && checked === 'both');
      const p = s.config.params || {};
      const isCheck = s.config.function_name === 'evaluate_condition' && p.variable === 'taskStatus';
      if (isCheck) {
        expect(p).toMatchObject({ operator: '==', value: 'pending' });
        expect(live[n - 2].config).toMatchObject({ method: 'GET', url: expect.stringContaining('/tasks/{{clioTaskId}}.json'), set_vars: { taskStatus: '{{this.data.status}}' } });
        walk(p.then, 'paid?'); walk(p.else, ''); return;
      }
      if (s.config.function_name === 'evaluate_condition' && p.variable === 'inboundCount') {
        expect(p).toMatchObject({ operator: '==', value: 0 });
        expect(live[n - 2].config).toMatchObject({ function_name: 'inbound_since', params: { phone: '{{phone}}', since: '{{inboundMark}}', for_user: 5 }, set_vars: { inboundCount: '{{this.output.count}}' } });
        walk(p.then, checked === 'paid?' ? 'both' : ''); walk(p.else, ''); return;
      }
      const after = ['wait_for', 'request_decision'].includes(s.config.function_name) ? '' : checked;
      for (const m of nextOf(s, n - 1)) walk(m, after);
    };
    walk(1, '');
    expect(seen.size).toBeGreaterThan(live.length - 10);
    for (const [, n] of clientSends) expect([n, reached.get(n)]).toEqual([n, true]);
  });
  test('a Clio answer we did not get stops the run; only sends and the late-fee task may fail and go on', () => {
    const goesOn = live.filter((s) => s.error_policy && /ignore/.test(s.error_policy.strategy));
    for (const s of goesOn) expect(isSend(s) || /Late Fee/.test(s.label)).toBe(true);
    for (const s of live.filter((x) => x.type === 'webhook' && !/Late Fee/.test(x.label))) expect([s.label, s.error_policy.strategy]).toEqual([s.label, 'retry_then_abort']);
    expect(goesOn.length).toBeGreaterThan(10);
  });
  test('the old-delinquent branch tells Shoshana and never the client', () => {
    const from = live.findIndex((s) => /^Old delinquent: tell/.test(s.label));
    const sends = live.slice(from).filter(isSend);
    expect(sends.map((s) => s.config.params.to)).toEqual(['shoshana@metrodetroitbankruptcylaw.com']);
    // Nothing but the flag leads there: the step before it only jumps, and only back.
    const entry = live.map((x, i) => [i + 1, nextOf(x, i)]).filter(([n, to]) => n <= from && to.includes(from + 1)).map(([n]) => live[n - 1].label);
    expect(entry).toEqual(['Old delinquent?']);
  });
  test('a trial can reach the tester only, is marked, and never waits days', () => {
    expect(trial).toHaveLength(live.length);
    expect(trial.filter(isSend)).toHaveLength(live.filter(isSend).length);
    const ask = (l) => l.find((s) => s.config.function_name === 'request_decision').config.params;
    expect(ask(trial)).toMatchObject({ recipient_kind: 'raw', recipient_email: TRIAL.email, timeout: '30m', email_subject: expect.stringMatching(/^\[TRIAL\] /) });
    expect(ask(live)).toMatchObject({ recipient_kind: 'raw', recipient_email: 'shoshana@metrodetroitbankruptcylaw.com', timeout: '7d', timeout_value: 'no_answer' });
    for (const s of trial.filter(isSend)) {
      expect(s.config.params.to).toBe(s.config.function_name === 'send_sms' ? TRIAL.phone : TRIAL.email);
      expect(s.config.params.subject || s.config.params.message).toMatch(/^\[TRIAL\] /);
    }
    for (const s of trial.filter((x) => x.config.function_name === 'wait_for')) expect(s.config.params).toMatchObject({ duration: '2m' });
  });
  test('who sends what: Shoshana’s line and address, Stuart on the last day', () => {
    const c = live.filter((s) => isSend(s) && ['{{phone}}', '{{email}}'].includes(s.config.params.to)).map((s) => s.config.params.from);
    const SB = 'shoshana@metrodetroitbankruptcylaw.com';
    expect(c).toEqual(['2489654574', SB, '2489654574', SB, '2489654574', SB, '2485592400', 'stuart@4lsg.com']);
  });
});

describe('business_deadline: orNow and noSunday', () => {
  const realFetch = global.fetch;
  beforeEach(() => useRules([SHABBOS, YOM_TOV]));
  afterEach(() => { global.fetch = realFetch; clearRules(); });
  const holidays = (dates) => { global.fetch = jest.fn(async () => ({ ok: true, json: async () => ({ items: dates.map((date) => ({ date, title: 'Shavuot I', category: 'holiday', yomtov: true })) }) })); };
  const at = async (from, params) => (await fns.business_deadline({ from, time: '09:00', ...params })).output.deadline_at;
  const iso = (v) => new Date(v).toISOString();
  test.each([
    ['Friday noon is open: now', '2026-12-18T17:05:00Z', { days: 0, orNow: true, noSunday: true }, '2026-12-18T17:05:00.000Z'],
    ['Shabbos noon: Monday 9:00, Sunday skipped', '2026-12-19T17:07:00Z', { days: 0, orNow: true, noSunday: true }, '2026-12-21T14:00:00.000Z'],
    ['Sunday noon: Monday 9:00', '2026-12-13T17:08:00Z', { days: 0, orNow: true, noSunday: true }, '2026-12-14T14:00:00.000Z'],
    ['Sunday noon without noSunday: now', '2026-12-13T17:08:00Z', { days: 0, orNow: true }, '2026-12-13T17:08:00.000Z'],
    ['without orNow, noon is past 9:00: the next day', '2026-12-16T17:00:00Z', { days: 0 }, '2026-12-17T14:00:00.000Z'],
    ['the next day after a Friday, Sunday skipped', '2026-12-18T18:00:00Z', { days: 1, noSunday: true }, '2026-12-21T14:00:00.000Z'],
    ['the next day after a Friday, as before', '2026-12-18T18:00:00Z', { days: 1 }, '2026-12-20T14:00:00.000Z'],
    ['switches arrive as text too', '2026-12-13T17:08:00Z', { days: 0, orNow: 'true', noSunday: 'true' }, '2026-12-14T14:00:00.000Z'],
    ['"false" is off', '2026-12-13T17:08:00Z', { days: 0, orNow: 'true', noSunday: 'false' }, '2026-12-13T17:08:00.000Z'],
  ])('%s', async (_l, from, params, want) => {
    holidays([]);
    expect(iso(await at(from, params))).toBe(want);
  });
  test('a Yom Tov is not "now"', async () => {
    holidays(['2026-12-16']);
    expect(iso(await at('2026-12-16T17:00:00Z', { days: 0, orNow: true, noSunday: true }))).toBe('2026-12-17T14:00:00.000Z');
  });
  test('nextBusinessDay is unchanged for callers that pass neither', async () => {
    holidays([]);
    expect(iso(await calendarService.nextBusinessDay(new Date('2026-12-13T17:08:00Z'), { timeOfDay: '13:00' }))).toBe('2026-12-13T18:00:00.000Z');
  });
});
