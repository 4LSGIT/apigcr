/**
 * tests/leadsService.test.js — services/leadsService.js, the Leads page.
 *
 *   A  the pure merge (buildLeadRows): one row per person from the two
 *      sources, statuses, channel, appointments, the re-entry button's state
 *   B  the small pure pieces (pickAppts, statusOf, parseWorkflowIds, clampDays)
 *   C  reenterLead: the CTA path, the direct path, and every refusal — over a
 *      fake db, with ctaService and start_workflow mocked
 *
 * The SQL itself is proven on the real engine in tests/leadsService.mysql.test.js.
 */
'use strict';

jest.mock('../services/ctaService', () => ({
  getCtaById: jest.fn(),
  respond: jest.fn(),
}));
jest.mock('../lib/internal_functions', () => ({
  start_workflow: jest.fn(),
}));
jest.mock('../services/caseService', () => ({ updateCase: jest.fn(async () => ({ updated_fields: ['cf_intake_channel'] })) }));
jest.mock('../services/fieldDefService', () => ({ getByKey: jest.fn() }));

const ctaService = require('../services/ctaService');
const registry = require('../lib/internal_functions');
const svc = require('../services/leadsService');
const leadSummary = require('../lib/internal_functions/leadSummary');

const NOW = new Date('2026-12-01T15:00:00Z');
const NOW_LOCAL = '2026-12-01 10:00:00';
const FUTURE = new Date('2026-12-20T00:00:00Z');
const PAST = new Date('2026-11-01T00:00:00Z');

let seq = 100;
function run(vars = {}, init = {}, extra = {}) {
  const id = extra.id || ++seq;
  return {
    id, workflow_id: extra.workflow_id || 27, status: extra.status || 'completed',
    created_at: extra.at || new Date('2026-11-20T12:00:00Z'),
    init_data: { body: { contact: {}, payload: { message: extra.message || '' } }, ...init },
    variables: vars,
  };
}
const classify = (rows) => leadSummary.__classifyLeadRuns(rows).items.map((i) => ({ ...i, workflow_id: 27 }));
const kase = (id, over = {}) => ({
  case_id: id, case_display: id, case_stage: 'Open', case_status: 'Lead', case_type: 'Bankruptcy',
  case_subtype: '', pipeline_phase: 'intake', contact_id: 7, contact_name: 'Ann Lee',
  contact_phone: '3135550100', contact_email: 'ann@x.test', ...over,
});
const stage = (over = {}) => ({
  key: 'lead', label: 'Lead', lane: 'main', terminal: false, template_id: 1,
  template_name: 'Intake', entered_at: '2026-11-20T12:00:00.000Z', days: 11, ...over,
});

describe('A. buildLeadRows', () => {
  test('a lead run and its case\'s pipeline entry are ONE row, carrying the submission and the case', () => {
    const items = classify([run({ lead_name: 'Ann Lee', lead_email: 'ann@x.test', lead_case_id: 'AAAA1111', spam_final: 'no',
      lead_site_short: 'mdbl' }, {}, { id: 1, message: 'I need help with debt' })]);
    const { rows, counts } = svc.buildLeadRows({
      items, entrants: new Map([['AAAA1111', new Date('2026-11-20T12:00:05Z')]]),
      cases: new Map([['AAAA1111', kase('AAAA1111')]]), stages: new Map([['AAAA1111', stage()]]),
      now: NOW, nowLocal: NOW_LOCAL,
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      key: 'case:AAAA1111', channel: 'web_form', channel_detail: 'mdbl', message: 'I need help with debt',
      status: 'open', name: 'Ann Lee', contact: { id: 7, name: 'Ann Lee' },
      case: { case_id: 'AAAA1111', case_status: 'Lead' }, reentry: null,
    });
    expect(rows[0].at).toBe('2026-11-20T12:00:00.000Z');   // the earlier of run and entry
    expect(rows[0].runs.map((r) => r.id)).toEqual([1]);
    expect(counts).toMatchObject({ all: 1, open: 1, dropped: 0 });
  });

  test('a pipeline entrant with no run is a row of its own: booking when an appointment carries a source, else other', () => {
    const { rows } = svc.buildLeadRows({
      entrants: new Map([['BOOK0001', new Date('2026-11-25T10:00:00Z')], ['HAND0001', new Date('2026-11-24T10:00:00Z')]]),
      cases: new Map([['BOOK0001', kase('BOOK0001')], ['HAND0001', kase('HAND0001')]]),
      appts: new Map([['BOOK0001', [{ type_label: 'ISS', status: 'Scheduled', date: '2026-12-03 14:00:00', source: 'calendly' }]]]),
      now: NOW, nowLocal: NOW_LOCAL,
    });
    expect(rows.map((r) => [r.key, r.channel, r.status])).toEqual([
      ['case:BOOK0001', 'booking', 'booked'],
      ['case:HAND0001', 'staff_entered', 'open'],
    ]);
    expect(rows[0].next_appt).toEqual({ type: 'ISS', date: '2026-12-03 14:00:00', status: 'Scheduled' });
    expect(rows[0].message).toBe('');
  });

  test('a dropped run is its own row with the button state; one already re-entered is not shown', () => {
    const items = classify([
      run({ lead_name: 'Spam Co', lead_email: 'a@spam.test', spam_final: 'yes', ai_reason_text: 'vendor pitch' }, {}, { id: 10 }),
      run({ lead_name: 'Real One', lead_email: 'real@x.test', spam_final: 'yes' }, {}, { id: 11 }),
      run({ lead_name: 'Real One', lead_email: 'real@x.test', lead_case_id: 'REAL0001' }, { spam_override: 1 }, { id: 12 }),
      run({ lead_name: 'Old Drop', lead_email: 'old@x.test', spam_final: 'yes' }, {}, { id: 13 }),
      run({ lead_name: 'Used', lead_email: 'used@x.test', spam_final: 'yes' }, {}, { id: 14 }),
    ]);
    const ctas = new Map([
      [10, { status: 'active', uses_count: 0, expires_at: FUTURE }],
      [13, { status: 'active', uses_count: 0, expires_at: PAST }],
      [14, { status: 'disabled', uses_count: 0, expires_at: FUTURE }],
    ]);
    const { rows, counts } = svc.buildLeadRows({
      items, ctas, cases: new Map([['REAL0001', kase('REAL0001', { contact_name: 'Real One' })]]), now: NOW, nowLocal: NOW_LOCAL,
    });
    const byKey = Object.fromEntries(rows.map((r) => [r.key, r]));
    expect(Object.keys(byKey).sort()).toEqual(['case:REAL0001', 'run:10', 'run:13', 'run:14']);
    expect(byKey['run:10']).toMatchObject({ status: 'dropped', reentry: { execution_id: 10, state: 'active', can: true },
      screening: { verdict: 'yes', reasons: 'vendor pitch' } });
    expect(byKey['run:13'].reentry).toEqual({ execution_id: 13, state: 'expired', can: true });
    expect(byKey['run:14'].reentry).toEqual({ execution_id: 14, state: 'disabled', can: false });
    expect(byKey['case:REAL0001'].screening.flag).toBe('reentered');
    expect(counts).toMatchObject({ all: 4, dropped: 3, open: 1 });
  });

  test('a run that stopped short needs a look and says why; a suspicious lead is a flag, not a status', () => {
    const items = classify([
      run({ lead_name: 'No Contact', lead_email: 'nc@x.test', spam_final: 'no', contact_action: 'ambiguous', contact_msg: '2 matches' }, {}, { id: 20 }),
      run({ lead_name: 'Sus', lead_email: 's@x.test', spam_final: 'suspicious', lead_case_id: 'SUSP0001', ai_reason_text: 'odd link' }, {}, { id: 21 }),
    ]);
    const { rows } = svc.buildLeadRows({ items, cases: new Map([['SUSP0001', kase('SUSP0001')]]), now: NOW, nowLocal: NOW_LOCAL });
    const short = rows.find((r) => r.key === 'run:20');
    expect(short.status).toBe('needs_look');
    expect(short.note).toMatch(/could not be matched/);
    expect(short.reentry).toBeNull();
    const sus = rows.find((r) => r.key === 'case:SUSP0001');
    expect(sus.status).toBe('open');
    expect(sus.screening).toMatchObject({ flag: 'suspicious', reasons: 'odd link' });
  });

  test('two submissions for one case fold into its row; the first one\'s message stays', () => {
    const items = classify([
      run({ lead_name: 'Ann', lead_email: 'ann@x.test', lead_case_id: 'AAAA1111', spam_final: 'no' }, {}, { id: 30, message: 'first', at: new Date('2026-11-10T00:00:00Z') }),
      run({ lead_name: 'Ann', lead_email: 'ann@x.test', lead_case_id: 'AAAA1111', spam_final: 'no' }, {}, { id: 31, message: 'second', at: new Date('2026-11-12T00:00:00Z') }),
    ]);
    const { rows } = svc.buildLeadRows({ items, cases: new Map([['AAAA1111', kase('AAAA1111')]]), now: NOW, nowLocal: NOW_LOCAL });
    expect(rows).toHaveLength(1);
    expect(rows[0].message).toBe('first');
    expect(rows[0].runs.map((r) => r.id)).toEqual([30, 31]);
    expect(rows[0].at).toBe('2026-11-10T00:00:00.000Z');
  });

  test('channel: a value stored on the case wins over the derived one and takes the field option\'s label', () => {
    const items = classify([
      run({ lead_name: 'Web', lead_email: 'w@x.test', lead_case_id: 'WEBS0001', spam_final: 'no' }, {}, { id: 50 }),
      run({ lead_name: 'Ref', lead_email: 'r@x.test', lead_case_id: 'REFS0001', spam_final: 'no' }, {}, { id: 51 }),
      run({ lead_name: 'Drop', lead_email: 'd@x.test', spam_final: 'yes' }, {}, { id: 52 }),
    ]);
    const { rows, channels } = svc.buildLeadRows({
      items,
      entrants: new Map([['PHON0001', new Date('2026-11-25T10:00:00Z')], ['BOOK0001', new Date('2026-11-24T10:00:00Z')],
        ['ODD00001', new Date('2026-11-23T10:00:00Z')], ['HAND0001', new Date('2026-11-22T10:00:00Z')]]),
      cases: new Map([['WEBS0001', kase('WEBS0001')], ['REFS0001', kase('REFS0001', { channel_value: 'referral' })],
        ['PHON0001', kase('PHON0001', { channel_value: 'phone' })], ['BOOK0001', kase('BOOK0001', { channel_value: ' ' })],
        ['ODD00001', kase('ODD00001', { channel_value: 'carrier_pigeon' })], ['HAND0001', kase('HAND0001')]]),
      appts: new Map([['BOOK0001', [{ type_label: 'ISS', status: 'Scheduled', date: '2026-12-03 14:00:00', source: 'calendly' }],
        ['PHON0001', [{ type_label: 'ISS', status: 'Scheduled', date: '2026-12-03 14:00:00', source: 'calendly' }]]]]),
      channelOptions: [{ value: 'phone', label: 'Phone call' }, { value: 'web_form', label: 'Website' }, { value: 'referral', label: 'Referral' }, { value: 'walk_in', label: 'Walk-in' }],
      now: NOW, nowLocal: NOW_LOCAL,
    });
    const ch = Object.fromEntries(rows.map((r) => [r.key, [r.channel, r.channel_label, r.channel_stored]]));
    expect(ch).toEqual({
      'case:WEBS0001': ['web_form', 'Website', false],          // derived, labelled by the option of that value
      'case:REFS0001': ['referral', 'Referral', true],          // came by web form, staff recorded a referral: stored wins
      'case:PHON0001': ['phone', 'Phone call', true],           // stored beats the booking source on its appointment
      'case:BOOK0001': ['booking', 'Booking', false],           // blank stored value → derived
      'case:ODD00001': ['carrier_pigeon', 'carrier_pigeon', true],   // a value no option names is its own label
      'case:HAND0001': ['staff_entered', 'Staff-entered', false],
      'run:52': ['web_form', 'Website', false],
    });
    // the filter's choices: only what is on the list — options first, in their order, then derived, then the rest
    expect(channels).toEqual([{ value: 'phone', label: 'Phone call' }, { value: 'web_form', label: 'Website' }, { value: 'referral', label: 'Referral' },
      { value: 'booking', label: 'Booking' }, { value: 'staff_entered', label: 'Staff-entered' }, { value: 'carrier_pigeon', label: 'carrier_pigeon' }]);
  });

  test('derived booking takes the appointment source\'s own name when the field has an option of that value', () => {
    const base = {
      entrants: new Map([['CALY0001', new Date('2026-11-25T10:00:00Z')], ['VIEW0001', new Date('2026-11-24T10:00:00Z')]]),
      cases: new Map([['CALY0001', kase('CALY0001')], ['VIEW0001', kase('VIEW0001')]]),
      appts: new Map([['CALY0001', [{ type_label: 'ISS', status: 'Attended', date: '2026-11-26 14:00:00', source: null },
        { type_label: 'ISS', status: 'Scheduled', date: '2026-12-03 14:00:00', source: 'calendly' }]],
      ['VIEW0001', [{ type_label: 'ISS', status: 'Scheduled', date: '2026-12-03 14:00:00', source: 'consult-page' }]]]),
      now: NOW, nowLocal: NOW_LOCAL,
    };
    const ch = (o) => Object.fromEntries(svc.buildLeadRows({ ...base, channelOptions: o }).rows.map((r) => [r.key, [r.channel, r.channel_label]]));
    expect(ch([{ value: 'calendly', label: 'Calendly' }, { value: 'phone', label: 'Phone call' }])).toEqual({
      'case:CALY0001': ['calendly', 'Calendly'], 'case:VIEW0001': ['booking', 'Booking'] });
    expect(ch([])).toEqual({ 'case:CALY0001': ['booking', 'Booking'], 'case:VIEW0001': ['booking', 'Booking'] });
  });

  test('newest first; a run whose case is gone still shows, and says so', () => {
    const items = classify([run({ lead_name: 'Gone', lead_email: 'g@x.test', lead_case_id: 'GONE0001' }, {}, { id: 40, at: new Date('2026-11-05T00:00:00Z') })]);
    const { rows } = svc.buildLeadRows({
      items, entrants: new Map([['NEWR0001', new Date('2026-11-30T00:00:00Z')]]),
      cases: new Map([['NEWR0001', kase('NEWR0001')]]), now: NOW, nowLocal: NOW_LOCAL,
    });
    expect(rows.map((r) => r.key)).toEqual(['case:NEWR0001', 'case:GONE0001']);
    expect(rows[1]).toMatchObject({ status: 'needs_look', case: null, name: 'Gone' });
    expect(rows[1].note).toMatch(/no longer exists/);
  });
});

describe('B. pure pieces', () => {
  test('statusOf precedence: closed > converted > offramp > booked > open', () => {
    const k = (o) => kase('X', o);
    const next = { date: '2026-12-05 10:00:00' };
    expect(svc.statusOf({ kase: null })).toBe('needs_look');
    expect(svc.statusOf({ kase: k({ case_stage: 'Closed', pipeline_phase: 'case' }), next })).toBe('closed');
    expect(svc.statusOf({ kase: k(), stage: stage({ terminal: true, lane: 'offramp' }) })).toBe('closed');
    expect(svc.statusOf({ kase: k({ pipeline_phase: 'case' }), stage: stage({ lane: 'offramp' }), next })).toBe('converted');
    expect(svc.statusOf({ kase: k(), stage: stage({ lane: 'offramp' }), next })).toBe('offramp');
    expect(svc.statusOf({ kase: k(), stage: stage(), next })).toBe('booked');
    expect(svc.statusOf({ kase: k(), stage: stage(), next: null })).toBe('open');
  });

  test('pickAppts: next = earliest Scheduled from now on; last = latest past one that happened', () => {
    const a = (date, status) => ({ date, status, type_label: 'ISS' });
    const { next, last } = svc.pickAppts([
      a('2026-12-10 09:00:00', 'Scheduled'), a('2026-12-03 09:00:00', 'Scheduled'), a('2026-12-02 09:00:00', 'Canceled'),
      a('2026-11-20 09:00:00', 'No Show'), a('2026-11-28 09:00:00', 'Rescheduled'), a('2026-11-10 09:00:00', 'Attended'),
      a('2026-11-29 09:00:00', 'Canceled'),
    ], NOW_LOCAL);
    expect(next.date).toBe('2026-12-03 09:00:00');
    expect(last).toMatchObject({ date: '2026-11-20 09:00:00', status: 'No Show' });
    expect(svc.pickAppts([], NOW_LOCAL)).toEqual({ next: null, last: null });
    // a still-"Scheduled" row in the past is the last appointment, never the next
    expect(svc.pickAppts([a('2026-11-30 09:00:00', 'Scheduled')], NOW_LOCAL)).toMatchObject({ next: null, last: { status: 'Scheduled' } });
  });

  test('parseWorkflowIds and clampDays', () => {
    expect(svc.parseWorkflowIds(' 27, 31 ,27, x, -2, 0, 4.5,')).toEqual([27, 31]);
    expect(svc.parseWorkflowIds(null)).toEqual([]);
    expect([undefined, '7', '0', 'x', '500', 90].map(svc.clampDays)).toEqual([30, 7, 30, 30, 90, 90]);
  });
});

describe('D. the entry dialogs\' channel: getChannelField / setChannel', () => {
  const caseService = require('../services/caseService');
  const fieldDefService = require('../services/fieldDefService');
  const DEF = { field_key: 'cf_intake_channel', label: 'Intake channel', active: 1,
    options: [{ value: 'phone', label: 'Phone call', active: true }, { value: 'fax', label: 'Fax', active: false }] };
  const db = ({ setting = 'cf_intake_channel', row = { case_id: 'AAAA1111', cf_intake_channel: null } } = {}) => ({
    query: jest.fn(async (sql) => {
      if (/FROM app_settings/.test(sql)) return [setting == null ? [] : [{ value: setting }]];
      if (/FROM cases WHERE case_id/.test(sql)) return [row ? [row] : []];
      throw new Error('unexpected sql: ' + sql);
    }),
  });
  const code = async (p) => { try { await p; } catch (e) { return [e.status, e.code]; } return 'resolved'; };
  beforeEach(() => { caseService.updateCase.mockClear(); fieldDefService.getByKey.mockReset(); fieldDefService.getByKey.mockResolvedValue(DEF); });

  test('getChannelField: the configured active field with its ACTIVE options (a retired one is not offered), else null', async () => {
    expect(await svc.getChannelField(db())).toEqual({ field: { key: 'cf_intake_channel', label: 'Intake channel', options: [{ value: 'phone', label: 'Phone call' }] } });
    expect(await svc.getChannelField(db({ setting: null }))).toEqual({ field: null });
    fieldDefService.getByKey.mockResolvedValue(null);
    expect(await svc.getChannelField(db())).toEqual({ field: null });
  });

  test('setChannel fills an empty channel as the acting user, and never overwrites one', async () => {
    const d = db();
    expect(await svc.setChannel(d, 'AAAA1111', ' phone ', { userId: 5 })).toEqual({ stamped: true, channel: 'phone' });
    expect(caseService.updateCase).toHaveBeenCalledWith(d, 'AAAA1111', { cf_intake_channel: 'phone' }, { userId: 5, source: 'manual' });

    caseService.updateCase.mockClear();
    const held = db({ row: { case_id: 'AAAA1111', cf_intake_channel: 'web_form' } });
    expect(await svc.setChannel(held, 'AAAA1111', 'phone', { userId: 5 })).toEqual({ stamped: false, channel: 'web_form' });
    expect(caseService.updateCase).not.toHaveBeenCalled();
    // a blank stored value is empty
    expect((await svc.setChannel(db({ row: { case_id: 'AAAA1111', cf_intake_channel: '  ' } }), 'AAAA1111', 'phone')).stamped).toBe(true);
  });

  test('refusals: missing input, no field configured, unknown case; the field\'s own validation error passes through', async () => {
    expect(await code(svc.setChannel(db(), '', 'phone'))).toEqual([400, 'bad_input']);
    expect(await code(svc.setChannel(db(), 'AAAA1111', ' '))).toEqual([400, 'bad_input']);
    expect(await code(svc.setChannel(db({ setting: null }), 'AAAA1111', 'phone'))).toEqual([409, 'no_channel_field']);
    expect(await code(svc.setChannel(db({ row: null }), 'NOPE0000', 'phone'))).toEqual([404, 'not_found']);
    const bad = Object.assign(new Error('"pigeon" is not one of its options'), { status: 400 });
    caseService.updateCase.mockRejectedValueOnce(bad);
    await expect(svc.setChannel(db(), 'AAAA1111', 'pigeon')).rejects.toBe(bad);
    expect(caseService.updateCase).toHaveBeenCalledTimes(1);
  });
});

describe('C. reenterLead', () => {
  function fakeDb({ runs = [], setting = '27', cta = [] } = {}) {
    const calls = [];
    return {
      calls,
      query: jest.fn(async (sql, params) => {
        calls.push({ sql, params });
        if (/FROM workflow_executions WHERE id = \?/.test(sql)) return [runs.filter((r) => r.id === params[0])];
        if (/FROM app_settings/.test(sql)) return [setting == null ? [] : [{ value: setting }]];
        if (/FROM workflow_executions/.test(sql)) return [runs.filter((r) => r.workflow_id === params[0] && r.id >= params[1])];
        if (/FROM cta_links/.test(sql)) return [cta];
        throw new Error('unexpected sql: ' + sql);
      }),
    };
  }
  const dropped = (id, email = 'd@x.test') => run({ lead_name: 'D', lead_email: email, spam_final: 'yes' },
    { headers: { h: 1 }, meta: { m: 1 } }, { id });
  const code = async (p) => { try { await p; } catch (e) { return [e.status, e.code]; } return 'resolved'; };

  beforeEach(() => { ctaService.getCtaById.mockReset(); ctaService.respond.mockReset(); registry.start_workflow.mockReset(); });

  test('an active link is claimed through the CTA service, as the app, attributed to the user', async () => {
    const db = fakeDb({ runs: [dropped(50)], cta: [{ id: 9, source_execution_id: 50, status: 'active', uses_count: 0, expires_at: new Date(Date.now() + 864e5) }] });
    ctaService.getCtaById.mockResolvedValue({ id: 9, options: [{ value: 'not_spam' }] });
    ctaService.respond.mockResolvedValue({ ok: true, status: 'success', execution_id: 77 });
    await expect(svc.reenterLead(db, '50', { userId: 6, ip: '1.2.3.4' })).resolves.toEqual({ via: 'cta', execution_id: 50 });
    expect(ctaService.getCtaById).toHaveBeenCalledWith(db, 9);
    expect(ctaService.respond).toHaveBeenCalledWith(db, { row: { id: 9, options: [{ value: 'not_spam' }] },
      value: 'not_spam', via: 'app', responderUserId: 6, ip: '1.2.3.4' });
    expect(registry.start_workflow).not.toHaveBeenCalled();
  });

  test('an expired or absent link starts the run\'s own workflow with its init_data plus spam_override', async () => {
    for (const cta of [[], [{ id: 9, source_execution_id: 51, status: 'active', uses_count: 0, expires_at: new Date(Date.now() - 864e5) }]]) {
      registry.start_workflow.mockReset();
      registry.start_workflow.mockResolvedValue({ success: true, output: { workflow_execution_id: 900 } });
      const db = fakeDb({ runs: [dropped(51)], cta });
      await expect(svc.reenterLead(db, 51, { userId: 6 })).resolves.toEqual({ via: 'direct', execution_id: 51, started: 900 });
      const [params, passedDb] = registry.start_workflow.mock.calls[0];
      expect(passedDb).toBe(db);
      expect(params.workflow_id).toBe(27);
      expect(params.init_data).toMatchObject({ headers: { h: 1 }, meta: { m: 1 }, spam_override: 1 });
      expect(params.init_data.body).toBeDefined();
      expect(ctaService.respond).not.toHaveBeenCalled();
    }
  });

  test('refusals: bad id, unknown run, not a lead workflow, not dropped, already re-entered, used / disabled / cancelled links', async () => {
    expect(await code(svc.reenterLead(fakeDb(), 'x'))).toEqual([400, 'bad_id']);
    expect(await code(svc.reenterLead(fakeDb(), 60))).toEqual([404, 'not_found']);
    expect(await code(svc.reenterLead(fakeDb({ runs: [dropped(60)], setting: '31' }), 60))).toEqual([403, 'not_lead_workflow']);
    expect(await code(svc.reenterLead(fakeDb({ runs: [dropped(60)], setting: null }), 60))).toEqual([403, 'not_lead_workflow']);
    const lead = run({ lead_name: 'L', lead_email: 'l@x.test', lead_case_id: 'LEAD0001', spam_final: 'no' }, {}, { id: 61 });
    expect(await code(svc.reenterLead(fakeDb({ runs: [lead] }), 61))).toEqual([409, 'not_dropped']);
    const again = run({ lead_name: 'D', lead_email: 'd@x.test' }, { spam_override: 1 }, { id: 63 });
    expect(await code(svc.reenterLead(fakeDb({ runs: [dropped(62), again] }), 62))).toEqual([409, 'already_reentered']);
    const link = (status, uses = 0) => [{ id: 9, source_execution_id: 64, status, uses_count: uses, expires_at: new Date(Date.now() + 864e5) }];
    expect(await code(svc.reenterLead(fakeDb({ runs: [dropped(64)], cta: link('used', 1) }), 64))).toEqual([409, 'already_reentered']);
    expect(await code(svc.reenterLead(fakeDb({ runs: [dropped(64)], cta: link('disabled') }), 64))).toEqual([409, 'link_disabled']);
    expect(await code(svc.reenterLead(fakeDb({ runs: [dropped(64)], cta: link('cancelled') }), 64))).toEqual([409, 'link_cancelled']);
    expect(ctaService.respond).not.toHaveBeenCalled();
    expect(registry.start_workflow).not.toHaveBeenCalled();
  });

  test('a claim lost to the emailed button reads as already re-entered; a failed plan and a refused start are reported', async () => {
    const active = [{ id: 9, source_execution_id: 70, status: 'active', uses_count: 0, expires_at: new Date(Date.now() + 864e5) }];
    ctaService.getCtaById.mockResolvedValue({ id: 9, options: [{ value: 'not_spam' }] });
    ctaService.respond.mockResolvedValueOnce({ ok: false, code: 'used' });
    expect(await code(svc.reenterLead(fakeDb({ runs: [dropped(70)], cta: active }), 70))).toEqual([409, 'already_reentered']);
    ctaService.respond.mockResolvedValueOnce({ ok: false, code: 'minter_inactive' });
    expect(await code(svc.reenterLead(fakeDb({ runs: [dropped(70)], cta: active }), 70))).toEqual([409, 'conflict']);
    ctaService.respond.mockResolvedValueOnce({ ok: true, status: 'failed', execution_id: 1 });
    expect(await code(svc.reenterLead(fakeDb({ runs: [dropped(70)], cta: active }), 70))).toEqual([502, 'failed']);
    registry.start_workflow.mockRejectedValueOnce(new Error('start_workflow: workflow #27 is inactive'));
    expect(await code(svc.reenterLead(fakeDb({ runs: [dropped(71)] }), 71))).toEqual([409, 'refused']);
  });
});
