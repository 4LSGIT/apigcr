// tests/leadSummary.test.js
//
/**
 * lead_summary (lib/internal_functions/leadSummary.js) — the DB-free half:
 *   K  classification: lead / dropped / other from the run's own variables;
 *      wf 27 v10's spam_final wins over the model's ai_spam (a capped yes is a
 *      lead, never a drop); a re-entry run (spam_override) is a lead, never a
 *      drop; flags suspicious / reentered / unscreened; an empty submission is
 *      skipped; a dropped run gains `reentry` from a LATER re-entry of the same
 *      email or phone, never an earlier one
 *   B  the email: every submitter-controlled string is escaped; the re-entry
 *      button renders only for an ACTIVE, unexpired, unused link; a re-entered
 *      drop offers no button; case links; counts and subject
 *   F  the function: recipients from lead_summary_to (fresh read) unless "to";
 *      one send per address; no recipient THROWS (the failed-job sweep must see
 *      it); dry_run sends nothing and returns the html; days clamps; the window
 *      and the workflow id reach the SQL; skip_if_empty
 * Fixtures are shaped like live wf 27 runs (variables / init_data keys as the
 * workflow writes them) with every value SCRUBBED: invented names, example.test
 * addresses, 555 phones, no IPs, all-upper placeholder CTA tokens.
 * The SQL itself is real-engine: tests/leadSummary.mysql.test.js.
 */
'use strict';

jest.mock('../lib/firmConfig', () => ({
  ...jest.requireActual('../lib/firmConfig'),
  cfg: jest.fn((k) => (k === 'email_automations' ? 'auto@firm.test'
    : k === 'app_url' ? 'https://app.firm.test/' : null)),
}));
jest.mock('../services/emailService', () => ({
  ...jest.requireActual('../services/emailService'),
  sendEmail: jest.fn(async () => ({ messageId: '<m@test>' })),
}));

const emailService = require('../services/emailService');
const fns = require('../lib/internal_functions/leadSummary');
const classify = fns.__classifyLeadRuns;
const build = fns.__buildLeadSummary;
const ctaState = fns.__leadCtaState;

const NOW = new Date('2026-11-30T18:00:00Z');

function run(id, vars, init = {}, extra = {}) {
  return {
    id, status: 'completed', created_at: new Date(Date.UTC(2026, 10, 24, 15, 0) + id * 60000),
    variables: vars,
    init_data: { body: { form_type: 'general_contact', contact: {}, payload: { message: `message ${id}`, extra: {} } }, ...init },
    ...extra,
  };
}
const lead = (id, more = {}) => run(id, {
  lead_name: `Lead ${id}`, lead_email: `lead${id}@example.test`, lead_email_lc: `lead${id}@example.test`,
  lead_phone: '(555) 010-0' + String(id).padStart(3, '0'), lead_phone_raw: '555010' + String(id).padStart(4, '0'),
  lead_site_short: 'MDBL', lead_form_type: 'general_contact', ai_spam: 'no', lead_case_id: `CASE${id}`, contact_id: String(id),
  contact_action: 'created', ...more,
});
const drop = (id, more = {}) => run(id, {
  lead_name: `Drop ${id}`, lead_email: `drop${id}@example.test`, lead_email_lc: `drop${id}@example.test`,
  lead_phone: '(555) 020-0' + String(id).padStart(3, '0'), lead_phone_raw: '555020' + String(id).padStart(4, '0'),
  lead_site_short: 'LSG', lead_form_type: 'consultation_request', ai_spam: 'yes',
  ai_reason_text: 'Vendor pitch | Timezone UTC+5:30', cta_options_html: '<a>old</a>', ...more,
});

// ═══ K: classification ═══════════════════════════════════════════════════════

describe('classification', () => {
  test('lead, dropped and other come from the run\'s own variables', () => {
    const { items, skipped } = classify([
      lead(1),
      drop(2),
      run(3, { lead_name: 'Odd One', lead_email: 'odd@example.test', ai_spam: 'no', contact_action: 'invalid', contact_msg: 'bad phone' }),
      run(4, { lead_name: 'Busy', ai_spam: 'no' }, {}, { status: 'delayed' }),
    ]);
    expect(skipped).toBe(0);
    expect(items.map((i) => [i.id, i.kind])).toEqual([[1, 'lead'], [2, 'dropped'], [3, 'other'], [4, 'other']]);
    expect(items[2].note).toMatch(/could not be matched or created automatically \(bad phone\).*contact-resolution task/);
    expect(items[3].note).toBe('Still being processed.');
  });

  test('spam_final (wf 27 v10) wins over ai_spam: a capped yes is a lead, not a drop', () => {
    const { items } = classify([
      lead(5, { ai_spam: 'yes', spam_final: 'suspicious', ai_capped: true, ai_category: 'client_inquiry' }),
      drop(6, { ai_spam: 'yes', spam_final: 'yes', ai_category: 'vendor_pitch' }),
    ]);
    expect(items[0]).toMatchObject({ kind: 'lead', flag: 'suspicious', verdict: 'suspicious', capped: true, category: 'client_inquiry' });
    expect(items[1]).toMatchObject({ kind: 'dropped', verdict: 'yes', category: 'vendor_pitch' });
  });

  test('a re-entry run is a lead flagged reentered even though its ai_spam was yes', () => {
    const { items } = classify([lead(7, { ai_spam: 'yes', spam_override: 1 })]);
    expect(items[0]).toMatchObject({ kind: 'lead', flag: 'reentered', override: true });
    const viaInit = classify([run(8, { lead_name: 'X', ai_spam: 'yes', lead_case_id: 'C8' }, { spam_override: 1 })]).items[0];
    expect(viaInit).toMatchObject({ kind: 'lead', flag: 'reentered' });
  });

  test('no verdict at all (the AI step failed open) is an unscreened lead', () => {
    const { items } = classify([lead(9, { ai_spam: undefined })]);
    expect(items[0]).toMatchObject({ kind: 'lead', flag: 'unscreened', verdict: null });
  });

  test('an empty submission is skipped and counted', () => {
    const { items, skipped } = classify([run(10, {}), lead(11)]);
    expect(skipped).toBe(1);
    expect(items.map((i) => i.id)).toEqual([11]);
  });

  test('a drop gains reentry from a LATER re-entry of the same email or phone only', () => {
    const d = drop(20);
    const laterSameEmail = lead(25, { lead_email_lc: 'drop20@example.test', spam_override: 1, lead_case_id: 'NEWCASE' });
    const earlierSamePhone = lead(15, { lead_phone_raw: '5550200020', spam_override: 1 });
    expect(classify([d, laterSameEmail]).items.find((i) => i.id === 20).reentry).toMatchObject({ id: 25, caseId: 'NEWCASE' });
    expect(classify([earlierSamePhone, d]).items.find((i) => i.id === 20).reentry).toBeUndefined();
    const laterSamePhone = lead(30, { lead_phone_raw: '5550200020', spam_override: 1 });
    expect(classify([d, laterSamePhone]).items.find((i) => i.id === 20).reentry).toMatchObject({ id: 30 });
    // a later NON-re-entry run with the same email is not a re-entry
    const laterPlain = lead(31, { lead_email_lc: 'drop20@example.test' });
    expect(classify([d, laterPlain]).items.find((i) => i.id === 20).reentry).toBeUndefined();
  });

  test('init_data / variables arriving as JSON strings parse the same', () => {
    const r = drop(40);
    const asStrings = { ...r, variables: JSON.stringify(r.variables), init_data: JSON.stringify(r.init_data) };
    expect(classify([asStrings]).items[0]).toMatchObject({ kind: 'dropped', name: 'Drop 40', message: 'message 40' });
  });

  test('lead source mirrors the formatter: src, utm_source, then click ids', () => {
    const withSrc = (extra) => classify([run(50, { lead_name: 'S', lead_case_id: 'C' }, { body: { contact: {}, payload: { extra } } })]).items[0].source;
    expect(withSrc({ utm_source: 'chatgpt.com' })).toBe('chatgpt.com');
    expect(withSrc({ src: 'flyer', utm_source: 'x' })).toBe('flyer');
    expect(withSrc({ gclid: 'G' })).toBe('google-ads');
    expect(withSrc({ fbclid: 'F' })).toBe('facebook-ads');
    expect(withSrc({})).toBe('');
  });
});

// ═══ ctaState ════════════════════════════════════════════════════════════════

describe('ctaState', () => {
  const future = new Date(NOW.getTime() + 86400000);
  const past = new Date(NOW.getTime() - 1000);
  test.each([
    [null, 'none'],
    [{ status: 'active', uses_count: 0, expires_at: future }, 'active'],
    [{ status: 'active', uses_count: 0, expires_at: past }, 'expired'],
    [{ status: 'used', uses_count: 1, expires_at: future }, 'used'],
    [{ status: 'active', uses_count: 1, expires_at: future }, 'used'],
    [{ status: 'disabled', uses_count: 0, expires_at: future }, 'disabled'],
    [{ status: 'cancelled', uses_count: 0, expires_at: future }, 'cancelled'],
    [{ status: 'active', uses_count: 0, expires_at: 'not a date' }, 'expired'],
  ])('%j → %s', (cta, want) => expect(ctaState(cta, NOW)).toBe(want));
});

// ═══ B: the email ════════════════════════════════════════════════════════════

describe('the email', () => {
  const buttons = jest.fn((options, token) => `<a href="https://firm.test/c/${token}/not_spam">BTN-${token}</a>`);
  const model = (rows, ctas = [], cases = []) => {
    const { items, skipped } = classify(rows);
    return {
      items, skipped, truncated: false, days: 7, now: NOW, firmTz: 'America/Detroit',
      cases: new Map(cases.map((c) => [c.case_id, c])),
      ctas: new Map(ctas.map((c) => [c.source_execution_id, c])),
      caseLink: (id) => `https://app.firm.test/?case=${id}`,
      runLink: (id) => `https://app.firm.test/?open=run~${id}`,
      buttonsHtml: buttons,
    };
  };
  const future = new Date(NOW.getTime() + 86400000);

  test('submitter-controlled text is escaped everywhere it renders', () => {
    const evil = '<script>alert(1)</script>"&';
    const rows = [
      lead(1, { lead_name: evil, lead_email: 'a"<b>@example.test', lead_site_short: '<b>x</b>' }),
      drop(2, { lead_name: evil, ai_reason_text: '<img src=x onerror=1>' }),
    ];
    rows[1].init_data.body.payload.message = '</div><script>steal()</script>';
    const { html } = build(model(rows));
    expect(html).not.toMatch(/<script>|<img src=x|<b>x<\/b>|"<b>/);
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;&quot;&amp;');
    expect(html).toContain('&lt;/div&gt;&lt;script&gt;steal()&lt;/script&gt;');
  });

  test('the button renders only for an active link; other states say why', () => {
    const rows = [drop(1), drop(2), drop(3), drop(4)];
    const ctas = [
      { source_execution_id: 1, token: 'TOKENACTIVE', status: 'active', uses_count: 0, expires_at: future, options: [{ value: 'not_spam' }] },
      { source_execution_id: 2, token: 'TOKENUSED', status: 'used', uses_count: 1, expires_at: future, options: [] },
      { source_execution_id: 3, token: 'TOKENOLD', status: 'active', uses_count: 0, expires_at: new Date(NOW.getTime() - 1), options: [] },
    ];
    const { html, counts, subject } = build(model(rows, ctas));
    expect(html).toContain('BTN-TOKENACTIVE');
    expect(html).not.toMatch(/BTN-TOKENUSED|BTN-TOKENOLD/);
    expect(html).toMatch(/re-entry button was already used/);
    expect(html).toMatch(/re-entry button has expired/);
    expect(html).toMatch(/it has no re-entry button/);
    expect(counts).toMatchObject({ dropped: 4, dropped_open: 1 });
    expect(subject).toMatch(/0 leads, 4 dropped as spam - please check$/);
    expect(html).toMatch(/1 dropped submission can still be re-entered/);
  });

  test('a re-entered drop offers no button and links the new case', () => {
    const rows = [drop(1), lead(9, { lead_email_lc: 'drop1@example.test', spam_override: 1, lead_case_id: 'NEW9' })];
    const ctas = [{ source_execution_id: 1, token: 'TOKENLIVE', status: 'active', uses_count: 0, expires_at: future, options: [] }];
    const { html, counts } = build(model(rows, ctas, [{ case_id: 'NEW9', case_status: 'Lead' }]));
    expect(html).not.toContain('BTN-TOKENLIVE');
    expect(html).toMatch(/Re-entered .* - now a lead \(<a href="https:\/\/app\.firm\.test\/\?case=NEW9"/);
    expect(counts).toMatchObject({ dropped: 1, dropped_open: 0, leads: 1, reentered: 1 });
  });

  test('leads carry the case link, its status, and the suspicious reason', () => {
    const rows = [lead(1), lead(2, { ai_spam: 'suspicious', ai_reason_text: 'Odd timezone' })];
    const cases = [{ case_id: 'CASE1', case_status: 'Consult booked' }, { case_id: 'CASE2', case_status: 'Lead' }];
    const { html, counts, subject } = build(model(rows, [], cases));
    expect(html).toContain('href="https://app.firm.test/?case=CASE1"');
    expect(html).toContain('status: <strong style="color:#111827;">Consult booked</strong>');
    expect(html).toContain('AI: suspicious');
    expect(html).toContain('Odd timezone');
    expect(counts).toMatchObject({ leads: 2, suspicious: 1, dropped: 0 });
    expect(subject).toMatch(/: 2 leads, 0 dropped as spam$/);
  });

  test('an empty window still renders (liveness) and the other section only when needed', () => {
    const { html, counts } = build(model([]));
    expect(counts.submissions).toBe(0);
    expect(html).toMatch(/0<\/strong> website submissions/);
    expect(html).not.toMatch(/Needs a look/);
    const withOther = build(model([run(3, { lead_name: 'Odd', contact_action: 'invalid' })])).html;
    expect(withOther).toMatch(/Needs a look/);
    expect(withOther).toContain('https://app.firm.test/?open=run~3');
  });

  test('section order: Needs a look first, then Dropped as spam, then New leads; the subject counts it', () => {
    const rows = [lead(1), drop(2), run(3, { lead_name: 'Odd', contact_action: 'invalid' })];
    const { html, subject } = build(model(rows));
    const at = (t) => html.indexOf('>' + t + ' <span');
    expect(at('Needs a look')).toBeGreaterThan(-1);
    expect(at('Needs a look')).toBeLessThan(at('Dropped as spam'));
    expect(at('Dropped as spam')).toBeLessThan(at('New leads'));
    expect(subject).toMatch(/: 1 needs a look, 1 lead, 1 dropped as spam - please check$/);
    // nothing needing a look and no open button: no count, no nudge
    expect(build(model([lead(1)])).subject).toMatch(/: 1 lead, 0 dropped as spam$/);
    // a needs-a-look run alone still nudges
    expect(build(model([run(4, { lead_name: 'Odd', contact_action: 'invalid' })])).subject)
      .toMatch(/: 1 needs a look, 0 leads, 0 dropped as spam - please check$/);
  });
});

// ═══ F: the function ═════════════════════════════════════════════════════════

describe('lead_summary', () => {
  function stubDb({ rows = [], setting = 'ss@example.test, rg@example.test', cases = [], ctas = [] } = {}) {
    const calls = [];
    return {
      calls,
      query: jest.fn(async (sql, params) => {
        calls.push({ sql, params });
        if (/FROM workflow_executions/.test(sql)) return [rows];
        if (/FROM cases/.test(sql)) return [cases];
        if (/FROM cta_links/.test(sql)) return [ctas];
        if (/FROM app_settings/.test(sql)) return [[setting == null ? undefined : { value: setting }].filter(Boolean)];
        throw new Error('unexpected SQL ' + sql);
      }),
    };
  }
  beforeEach(() => emailService.sendEmail.mockClear());

  test('workflow_id is required', async () => {
    await expect(fns.lead_summary({}, stubDb())).rejects.toThrow(/workflow_id is required/);
    await expect(fns.lead_summary({ workflow_id: 'abc' }, stubDb())).rejects.toThrow(/workflow_id is required/);
  });

  test('sends one email per lead_summary_to address, read fresh', async () => {
    const db = stubDb({ rows: [lead(1), drop(2)] });
    const out = await fns.lead_summary({ workflow_id: 27, days: 7 }, db);
    expect(out.output).toMatchObject({ sent: true, leads: 1, dropped: 1, to: 'ss@example.test, rg@example.test' });
    expect(emailService.sendEmail).toHaveBeenCalledTimes(2);
    expect(emailService.sendEmail.mock.calls.map((c) => c[1].to)).toEqual(['ss@example.test', 'rg@example.test']);
    expect(emailService.sendEmail.mock.calls[0][1]).toMatchObject({ from: 'auto@firm.test' });
    expect(db.calls.find((c) => /app_settings/.test(c.sql)).params).toEqual(['lead_summary_to']);
  });

  test('"to" overrides the setting', async () => {
    const db = stubDb({ rows: [] });
    await fns.lead_summary({ workflow_id: 27, to: 'one@example.test' }, db);
    expect(emailService.sendEmail.mock.calls.map((c) => c[1].to)).toEqual(['one@example.test']);
    expect(db.calls.some((c) => /app_settings/.test(c.sql))).toBe(false);
  });

  test('no recipient anywhere THROWS — the failed-job sweep must see it', async () => {
    await expect(fns.lead_summary({ workflow_id: 27 }, stubDb({ setting: '  ' }))).rejects.toThrow(/no recipient/);
    await expect(fns.lead_summary({ workflow_id: 27 }, stubDb({ setting: null }))).rejects.toThrow(/no recipient/);
    expect(emailService.sendEmail).not.toHaveBeenCalled();
  });

  test('every send failing throws; one failing does not sink the rest', async () => {
    emailService.sendEmail.mockImplementationOnce(async () => { throw new Error('smtp down'); });
    const ok = await fns.lead_summary({ workflow_id: 27 }, stubDb());
    expect(ok.output).toMatchObject({ sent: true, failed: ['ss@example.test'] });
    emailService.sendEmail.mockImplementation(async () => { throw new Error('smtp down'); });
    await expect(fns.lead_summary({ workflow_id: 27 }, stubDb())).rejects.toThrow(/every send failed/);
    emailService.sendEmail.mockImplementation(async () => ({ messageId: '<m@test>' }));
  });

  test('dry_run builds and returns the email, sends nothing', async () => {
    const out = await fns.lead_summary({ workflow_id: 27, dry_run: true }, stubDb({ rows: [lead(1)] }));
    expect(out.output).toMatchObject({ sent: false, dry_run: true, leads: 1 });
    expect(out.output.html).toMatch(/Website leads/);
    expect(out.output.subject).toMatch(/1 lead, 0 dropped as spam/);
    expect(emailService.sendEmail).not.toHaveBeenCalled();
  });

  test('the workflow id and the clamped window reach the SQL', async () => {
    for (const [days, want] of [[undefined, 7], [0, 7], ['x', 7], [1, 1], [30, 30], [500, 90]]) {
      const db = stubDb();
      await fns.lead_summary({ workflow_id: '27', days, dry_run: true }, db);
      expect(db.calls[0].params).toEqual([27, want]);
    }
  });

  test('cases and links are looked up only for what the window holds', async () => {
    const db = stubDb({
      rows: [lead(1), drop(2)],
      cases: [{ case_id: 'CASE1', case_status: 'Lead' }],
      ctas: [{ source_execution_id: '2', token: 'TOKENX', status: 'active', uses_count: 0, expires_at: new Date(Date.now() + 86400000), options: JSON.stringify([{ value: 'not_spam', label: 'Not spam - re-run intake' }]) }],
    });
    const out = await fns.lead_summary({ workflow_id: 27, dry_run: true }, db);
    expect(db.calls.find((c) => /FROM cases/.test(c.sql)).params).toEqual([['CASE1']]);
    expect(db.calls.find((c) => /FROM cta_links/.test(c.sql)).params).toEqual([[2]]);
    // the real ctaLinks button builder, from options that arrived as a JSON string
    expect(out.output.html).toMatch(/href="[^"]*\/c\/TOKENX\/not_spam"[^>]*>[\s\S]*Not spam - re-run intake/);
    expect(out.output.dropped_open).toBe(1);
    // no leads → no cases query; no drops → no cta query
    const quiet = stubDb({ rows: [] });
    await fns.lead_summary({ workflow_id: 27, dry_run: true }, quiet);
    expect(quiet.calls.some((c) => /FROM cases|FROM cta_links/.test(c.sql))).toBe(false);
  });

  test('skip_if_empty sends nothing for an empty window and still sends otherwise', async () => {
    const empty = await fns.lead_summary({ workflow_id: 27, skip_if_empty: true }, stubDb({ rows: [] }));
    expect(empty.output).toMatchObject({ sent: false, submissions: 0 });
    expect(emailService.sendEmail).not.toHaveBeenCalled();
    await fns.lead_summary({ workflow_id: 27, skip_if_empty: true }, stubDb({ rows: [lead(1)] }));
    expect(emailService.sendEmail).toHaveBeenCalledTimes(2);
  });
});
