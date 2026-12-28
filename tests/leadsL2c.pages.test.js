/**
 * Leads L2c — the two staff pages of "also save the answer to", run for REAL in
 * jsdom (each page's own script, its own handlers), plus the public page's
 * silence about it.
 *
 * public/bookingviewsmanager.html   the Questions card: one picker per question,
 *   "Also save the answer to" — contact fields always, case fields only while
 *   the view creates a case, only the fields the question's type fits (the
 *   page's table is held to services/bookingFieldService.js FIT), never a
 *   retired field or one with a default value; a stored field the list does
 *   not hold stays as its own option and is saved back unchanged; the choice
 *   is sent as field_entity + field_key on the question.
 * public/apptform2.html             the Intake answers block: under the answer,
 *   as TEXT, what became of it — its sentences held to lib/bookingQuestions.js
 *   fieldWords.
 * public/book.html                  knows nothing of a mapping.
 *
 * Run:  npx jest tests/leadsL2c.pages.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');
const BQ = require('../lib/bookingQuestions');
const BF = require('../services/bookingFieldService');

const RAW = (name) => fs.readFileSync(path.join(__dirname, '..', 'public', name), 'utf8');
const BARE = (name) => RAW(name).replace(/<script[^>]*\bsrc=[^>]*><\/script>/g, '').replace(/<link [^>]*>/g, '');
const IMG = '<img src=x onerror=window.__pwned=1>';
const SCRIPT = '"><script>window.__pwned=2</script>';

const OPEN = [];
afterEach(() => { while (OPEN.length) OPEN.pop().close(); });
const flush = async (n = 30) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
async function until(pred, what, ms = 3000) {
  const end = Date.now() + ms;
  for (;;) {
    if (pred()) return;
    if (Date.now() > end) throw new Error('never happened: ' + what);
    await new Promise((r) => setTimeout(r, 5));
  }
}

// ═════════════════════════════════════════════════════════════════════════════
describe('public/bookingviewsmanager.html — "Also save the answer to"', () => {
  const NONE = 'Nowhere else \u2014 kept on the appointment only';
  const DEF = (id, field_key, label, field_type, extra = {}) => ({ id, field_key, label, field_type, options: null, validation: null, default_value: null, active: 1, ...extra });
  const CONTACT_DEFS = [
    DEF(1, 'cf_employer', 'Employer', 'text'),
    DEF(2, 'cf_source', 'Lead source', 'select', { options: [{ value: 'search', label: 'Search', active: true }, { value: 'friend', label: 'A friend', active: true }, { value: 'tv', label: 'Television', active: false }] }),
    DEF(3, 'cf_veteran', 'Veteran', 'boolean'),
    DEF(4, 'cf_old', 'Old note', 'text', { active: 0 }),
    DEF(5, 'cf_vip', 'VIP', 'boolean', { default_value: false }),
    DEF(6, 'cf_age', 'Age', 'number'),
    DEF(7, 'cf_born', 'Born', 'date'),
    DEF(8, 'cf_tags', 'Tags', 'multiselect', { options: [{ value: 'search', label: 'Search' }, { value: 'friend', label: 'A friend' }] }),
    DEF(9, 'cf_evil', IMG + SCRIPT, 'text'),
  ];
  const CASE_DEFS = [
    DEF(11, 'cf_garnish', 'Garnishment', 'boolean'),
    DEF(12, 'cf_court', 'Court', 'select', { options: [{ value: 'MIEB', label: 'Michigan Eastern' }, { value: 'MIWB', label: 'Michigan Western' }] }),
    DEF(13, 'cf_matter', 'Matter note', 'text'),
  ];
  const VIEW = (id, slug, extra = {}) => ({
    id, slug, title: `Book ${slug}`, subtitle: null, accent_color: null, logo_url: null, logo_link_url: null, active: 1,
    appt_type: 'Consultation', type_key: 'consult', platform: 'telephone', appt_length: 30, granularity_min: 15, buffer_min: 0,
    min_notice_min: 120, horizon_days: 30, source_tag: null, page_windows: null, provider_mode: 'client_choice', provider_ids: [1],
    identity_mode: 'public', collect_note: 0, confirm_template: 'Confirmed.', confirm_sms: 1, confirm_email: 0, hook_id: null,
    thankyou_html: null, redirect_url: null, footer_html: null, brand_id: null, created_at: '2026-12-01T00:00:00Z',
    create_case_type: null, share_image_url: null, questions: null, ...extra,
  });
  const Q = {
    garnish: { id: 'q_garnish', label: 'Are your wages being garnished?', type: 'yes_no', required: true },
    heard: { id: 'q_heard', label: 'How did you hear about us?', type: 'choice', required: false, options: ['Search', 'A friend'] },
    emp: { id: 'q_emp', label: 'Employer', type: 'short_text', required: false },
    more: { id: 'q_more', label: 'Anything else?', type: 'long_text', required: false },
  };
  const MAPPED = [
    { ...Q.garnish, field_entity: 'case', field_key: 'cf_garnish' },
    { ...Q.heard, field_entity: 'contact', field_key: 'cf_source' },
    { ...Q.emp, field_entity: 'contact', field_key: 'cf_employer' },
    Q.more,
  ];
  const GONE = [
    { ...Q.emp, field_entity: 'contact', field_key: 'cf_old' },                 // retired since
    { ...Q.garnish, field_entity: 'contact', field_key: 'cf_deleted' },          // not in the registry
    { ...Q.heard, id: 'q_c', field_entity: 'case', field_key: 'cf_court' },      // a case field, on a view that creates no case
  ];
  const VIEWS = [
    VIEW(1, 'plain', { questions: [Q.garnish, Q.heard, Q.emp, Q.more] }),
    VIEW(2, 'mapped', { create_case_type: 'Bankruptcy', questions: MAPPED }),
    VIEW(3, 'gone', { questions: GONE }),
    VIEW(4, 'text', { create_case_type: 'Bankruptcy', questions: JSON.stringify(MAPPED) }),
  ];

  async function boot({ defs = 'ok' } = {}) {
    const calls = [];
    const clone = (x) => JSON.parse(JSON.stringify(x));
    async function api(endpoint, method = 'GET', payload) {
      calls.push({ endpoint, method, payload: payload == null ? null : clone(payload) });
      const p = String(endpoint).split('?')[0];
      if (method !== 'GET') return { status: 'success', id: 50 };
      if (p === '/api/booking-views/providers') return { providers: [{ id: 1, name: 'Pat Provider' }] };
      if (p === '/api/hooks') return { hooks: [] };
      if (p === '/api/calendar-types') return { data: [{ type_key: 'consult', label: 'Consultation' }] };
      if (p === '/api/booking-views') return { views: clone(VIEWS) };
      if (p === '/api/brands') return { status: 'success', brands: [] };
      if (p === '/api/field-defs') {
        if (defs === 'down') throw new Error('field defs down');
        if (defs === 'odd') return { status: 'success' };
        return { status: 'success', defs: clone(/entity=contact$/.test(endpoint) ? CONTACT_DEFS : /entity=case$/.test(endpoint) ? CASE_DEFS : []) };
      }
      return {};
    }
    const dom = new JSDOM(BARE('bookingviewsmanager.html'), {
      runScripts: 'dangerously', url: 'https://app.test/bookingviewsmanager.html', pretendToBeVisual: true, virtualConsole: new VirtualConsole(),
      beforeParse(window) {
        window.apiSend = api;
        window.firmData = { settings: { case_types: { Bankruptcy: [], Mediation: [] } }, publicUrl: 'https://firm.example' };
        window.Element.prototype.scrollIntoView = () => {};
        window.confirm = () => { throw new Error('unexpected confirm'); };
      },
    });
    const w = dom.window;
    OPEN.push(w);
    await flush();
    const $ = (sel) => w.document.querySelector(sel);
    const click = async (el) => { el.dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true })); await flush(); };
    const rows = () => [...w.document.querySelectorAll('#f-questions .question-row')];
    const change = (el, v) => { el.value = v; el.dispatchEvent(new w.Event('change', { bubbles: true })); };
    /** A row's picker as staff see it: [value, text] per option, grouped. */
    const picker = (row) => {
      const sel = row.querySelector('.q-field');
      return {
        value: sel.value, disabled: sel.disabled,
        note: row.querySelector('.q-field-note').hidden ? '' : row.querySelector('.q-field-note').textContent,
        options: [...sel.children].map((c) => (c.tagName === 'OPTGROUP'
          ? { group: c.label, options: [...c.children].map((o) => [o.value, o.textContent]) }
          : [c.value, c.textContent])),
      };
    };
    return {
      w, $, calls, click, rows, change, picker,
      openView: (id) => click($(`tr[data-id="${id}"] td`)),
      add: () => click($('#f-questions-add')),
      save: () => click($('#f-save')),
      writes: () => calls.filter((c) => c.method !== 'GET'),
      lastBody: () => calls.filter((c) => c.method !== 'GET').slice(-1)[0].payload,
      err: () => ($('#modal-err').classList.contains('show') ? $('#modal-err').textContent : null),
    };
  }

  test('the page reads the firm\'s custom fields of both entities once, with the shell\'s apiSend', async () => {
    const t = await boot();
    expect(t.calls.filter((c) => /field-defs/.test(c.endpoint)).map((c) => [c.method, c.endpoint])).toEqual([
      ['GET', '/api/field-defs?entity=contact'], ['GET', '/api/field-defs?entity=case'],
    ]);
  });

  test('every question has the picker, labelled; nothing chosen is "Nowhere else" and sends no field key', async () => {
    const t = await boot();
    await t.openView(1);
    expect(t.rows()).toHaveLength(4);
    for (const row of t.rows()) {
      expect(row.querySelector('.q-field-label').textContent).toBe('Also save the answer to');
      expect(row.querySelector('.q-field').getAttribute('aria-label')).toBe('Also save the answer to');
      expect(t.picker(row).value).toBe('');
      expect(t.picker(row).options[0]).toEqual(['', NONE]);
    }
    await t.save();
    expect(t.lastBody().questions).toEqual([Q.garnish, Q.heard, Q.emp, Q.more]);
    expect(JSON.stringify(t.lastBody().questions)).not.toMatch(/field_/);
  });

  test('what is offered follows the question\'s type; a view that creates no case offers contact fields only, and says why', async () => {
    const t = await boot();
    await t.openView(1);                                                  // create_case_type: null
    const [garnish, heard, emp, more] = t.rows().map(t.picker);
    expect(garnish.options).toEqual([['', NONE], { group: 'Contact fields', options: [['contact:cf_veteran', 'Veteran']] }]);
    expect(heard.options).toEqual([['', NONE], { group: 'Contact fields', options: [['contact:cf_employer', 'Employer'], ['contact:cf_source', 'Lead source'], ['contact:cf_evil', IMG + SCRIPT]] }]);
    expect(emp.options).toEqual([['', NONE], { group: 'Contact fields', options: [['contact:cf_employer', 'Employer'], ['contact:cf_evil', IMG + SCRIPT]] }]);
    expect(more.options).toEqual([['', NONE]]);                           // a long text answer is saved nowhere
    expect([more.disabled, more.note]).toEqual([true, 'A long text answer is kept on the appointment only: a custom field holds at most 255 characters.']);
    expect(garnish.note).toBe('Case fields are offered once a case type is picked under \u201cCreate a case when someone books\u201d.');
    expect(garnish.disabled).toBe(false);
    // never offered: the retired field, the one with a default value, number / date / multiselect
    const offered = JSON.stringify([garnish, heard, emp, more].map((p) => p.options));
    expect(offered).not.toMatch(/cf_old|cf_vip|cf_age|cf_born|cf_tags/);
  });

  test('picking a case type offers the case fields too; clearing it takes them away again', async () => {
    const t = await boot();
    await t.openView(1);
    t.change(t.$('#f-case-type'), 'Bankruptcy');
    const [garnish, heard, emp] = t.rows().map(t.picker);
    expect(garnish.options[2]).toEqual({ group: 'Case fields', options: [['case:cf_garnish', 'Garnishment']] });
    expect(heard.options[2]).toEqual({ group: 'Case fields', options: [['case:cf_matter', 'Matter note']] });   // "Search" is not an option of Court
    expect(emp.options[2]).toEqual({ group: 'Case fields', options: [['case:cf_matter', 'Matter note']] });
    expect(garnish.note).toBe('');
    t.change(t.$('#f-case-type'), '');
    expect(t.rows().map(t.picker).map((p) => p.options.length)).toEqual([2, 2, 2, 1]);
  });

  test('the page\'s table is the server\'s: every question type × every field type, both directions', async () => {
    const t = await boot();
    await t.openView(1);
    const page = JSON.parse(JSON.stringify(t.w.eval('FIELD_FIT')));
    expect(page).toEqual(JSON.parse(JSON.stringify(BF.FIT)));
    const fieldFits = t.w.eval('fieldFits');
    const options = ['Search', 'A friend'];
    const defs = {
      text: DEF(1, 'cf_t', 'T', 'text'), number: DEF(2, 'cf_n', 'N', 'number'), date: DEF(3, 'cf_d', 'D', 'date'), boolean: DEF(4, 'cf_b', 'B', 'boolean'),
      select: DEF(5, 'cf_s', 'S', 'select', { options: [{ value: 'search', label: 'Search' }, { value: 'friend', label: 'A friend' }] }),
      multiselect: DEF(6, 'cf_m', 'M', 'multiselect', { options: [{ value: 'search', label: 'Search' }, { value: 'friend', label: 'A friend' }] }),
    };
    let pairs = 0;
    for (const type of BQ.TYPES) {
      for (const [fieldType, def] of Object.entries(defs)) {
        pairs++;
        const question = { type, ...(type === 'choice' ? { options } : {}) };
        expect([type, fieldType, fieldFits(type, type === 'choice' ? options : [], def)]).toEqual([type, fieldType, BF.fit(question, def).ok]);
      }
    }
    expect(pairs).toBe(24);
    // and the three rules beside the table agree with the server too
    for (const def of [{ ...defs.boolean, active: 0 }, { ...defs.boolean, default_value: false }, null]) {
      expect([JSON.stringify(def), fieldFits('yes_no', [], def)]).toEqual([JSON.stringify(def), BF.fit({ type: 'yes_no' }, def).ok]);
    }
    for (const opts of [['Search', 'A friend'], ['search', 'FRIEND'], ['Search', 'Billboard'], ['Search', 'Television']]) {
      const def = CONTACT_DEFS[1];
      expect([opts, fieldFits('choice', opts, def)]).toEqual([opts, BF.fit({ type: 'choice', options: opts }, def).ok]);
    }
  });

  test('a choice is offered a select only while every one of its options is an active option of it — the picker follows the options box', async () => {
    const t = await boot();
    await t.openView(1);
    const row = t.rows()[1];
    const has = (key) => JSON.stringify(t.picker(row).options).includes(key);
    expect(has('contact:cf_source')).toBe(true);
    row.querySelector('.q-options').value = 'Search\nBillboard';
    row.querySelector('.q-options').dispatchEvent(new t.w.Event('change', { bubbles: true }));
    expect(has('contact:cf_source')).toBe(false);
    row.querySelector('.q-options').value = 'Search\nTelevision';        // a retired option of the field
    row.querySelector('.q-options').dispatchEvent(new t.w.Event('change', { bubbles: true }));
    expect(has('contact:cf_source')).toBe(false);
    row.querySelector('.q-options').value = 'search\nA FRIEND';
    row.querySelector('.q-options').dispatchEvent(new t.w.Event('change', { bubbles: true }));
    expect(has('contact:cf_source')).toBe(true);
  });

  test('a stored mapping is shown chosen and saved back unchanged — the row\'s json as text included', async () => {
    for (const id of [2, 4]) {
      const t = await boot();
      await t.openView(id);
      expect(t.rows().map((r) => t.picker(r).value)).toEqual(['case:cf_garnish', 'contact:cf_source', 'contact:cf_employer', '']);
      expect(t.rows().map((r) => t.picker(r).note)).toEqual(['', '', '', 'A long text answer is kept on the appointment only: a custom field holds at most 255 characters.']);
      await t.save();
      expect(t.writes().map((c) => [c.method, c.endpoint])).toEqual([['PATCH', `/api/booking-views/${id}`]]);
      expect(t.lastBody().questions).toEqual(MAPPED);
      expect(t.lastBody().create_case_type).toBe('Bankruptcy');
    }
  });

  test('picking a field sends field_entity + field_key on that question; picking "Nowhere else" sends neither', async () => {
    const t = await boot();
    await t.openView(2);
    const [garnish, heard, emp] = t.rows();
    t.change(garnish.querySelector('.q-field'), 'contact:cf_veteran');
    t.change(heard.querySelector('.q-field'), '');
    t.change(emp.querySelector('.q-field'), 'case:cf_matter');
    await t.save();
    expect(t.lastBody().questions).toEqual([
      { ...Q.garnish, field_entity: 'contact', field_key: 'cf_veteran' },
      Q.heard,
      { ...Q.emp, field_entity: 'case', field_key: 'cf_matter' },
      Q.more,
    ]);
    expect(Object.keys(t.lastBody().questions[1])).toEqual(['id', 'label', 'type', 'required', 'options']);
  });

  test('a stored field the list no longer holds stays as its own option, is said to be unavailable, and is saved back as stored', async () => {
    const t = await boot();
    await t.openView(3);
    const [emp, garnish, court] = t.rows().map(t.picker);
    const NOTE = 'This field is not available for this question (retired, another type, an option it does not have, or a case field on a view that creates no case). Nothing is saved to it. Pick another, or \u201cNowhere else\u201d.';
    expect(emp.value).toBe('contact:cf_old');
    expect(emp.options[emp.options.length - 1]).toEqual(['contact:cf_old', 'Old note (contact field) \u2014 not available']);
    expect(garnish.value).toBe('contact:cf_deleted');
    expect(garnish.options[garnish.options.length - 1]).toEqual(['contact:cf_deleted', 'cf_deleted (contact field) \u2014 not available']);
    expect(court.value).toBe('case:cf_court');
    expect(court.options[court.options.length - 1]).toEqual(['case:cf_court', 'Court (case field) \u2014 not available']);
    expect([emp.note, garnish.note, court.note]).toEqual([NOTE, NOTE, NOTE]);
    expect([emp.disabled, garnish.disabled, court.disabled]).toEqual([false, false, false]);
    await t.save();
    expect(t.lastBody().questions).toEqual(GONE);                         // never silently dropped or re-pointed
    // …and it stays through a re-render (the type changed and back)
    await t.openView(3);
    const row = t.rows()[0];
    t.change(row.querySelector('.q-type'), 'yes_no');
    t.change(row.querySelector('.q-type'), 'short_text');
    expect(t.picker(row).value).toBe('contact:cf_old');
    // staff can leave it: picking another field or none sends that
    t.change(row.querySelector('.q-field'), 'contact:cf_employer');
    await t.save();
    expect(t.lastBody().questions[0]).toEqual({ ...Q.emp, field_entity: 'contact', field_key: 'cf_employer' });
  });

  test('a chosen field that stops fitting after an edit is kept, flagged — changing the type never silently unpicks it', async () => {
    const t = await boot();
    await t.openView(2);
    const row = t.rows()[2];                                              // short text → Employer (text)
    t.change(row.querySelector('.q-type'), 'yes_no');
    const p = t.picker(row);
    expect(p.value).toBe('contact:cf_employer');
    expect(p.options[p.options.length - 1]).toEqual(['contact:cf_employer', 'Employer (contact field) \u2014 not available']);
    expect(p.note).toMatch(/^This field is not available for this question/);
    // clearing the case type does the same to a chosen case field
    t.change(t.$('#f-case-type'), '');
    const g = t.picker(t.rows()[0]);
    expect(g.value).toBe('case:cf_garnish');
    expect(g.options[g.options.length - 1]).toEqual(['case:cf_garnish', 'Garnishment (case field) \u2014 not available']);
    t.change(t.$('#f-case-type'), 'Bankruptcy');
    expect(t.picker(t.rows()[0]).options[t.picker(t.rows()[0]).options.length - 1]).toEqual({ group: 'Case fields', options: [['case:cf_garnish', 'Garnishment']] });
  });

  test.each(['down', 'odd'])('the fields could not be read (%s): every picker keeps what the view stores, offers nothing new, and the save sends the mapping back', async (defs) => {
    const t = await boot({ defs });
    await t.openView(2);
    const ps = t.rows().map(t.picker);
    expect(ps.map((p) => p.value)).toEqual(['case:cf_garnish', 'contact:cf_source', 'contact:cf_employer', '']);
    expect(ps.every((p) => p.disabled)).toBe(true);
    expect(ps[0].options).toEqual([['', NONE], ['case:cf_garnish', 'cf_garnish (case field)']]);
    expect(ps[3].options).toEqual([['', NONE]]);
    expect(ps[0].note).toBe('The firm\u2019s custom fields could not be read here \u2014 reload YisraCase to change where this answer is saved.');
    await t.save();
    expect(t.lastBody().questions).toEqual(MAPPED);
  });

  test('a new question starts with "Nowhere else" and the fields its type fits', async () => {
    const t = await boot();
    await t.openView(2);
    await t.click(t.rows()[3].querySelector('.q-remove'));
    await t.add();
    const row = t.rows()[3];
    expect(t.picker(row).value).toBe('');
    expect(t.picker(row).options.map((o) => (Array.isArray(o) ? o[0] : o.group))).toEqual(['', 'Contact fields', 'Case fields']);
    row.querySelector('.q-label').value = 'County';
    t.change(row.querySelector('.q-field'), 'case:cf_matter');
    await t.save();
    expect(t.lastBody().questions[3]).toEqual({ id: expect.stringMatching(/^q_[a-z0-9]{6}$/), label: 'County', type: 'short_text', required: false, field_entity: 'case', field_key: 'cf_matter' });
  });

  test('a field\'s label is text: markup in it makes no element and runs nothing', async () => {
    const t = await boot();
    await t.openView(1);
    expect(JSON.stringify(t.picker(t.rows()[2]).options)).toContain('cf_evil');
    expect(t.$('#f-questions').querySelectorAll('img, script').length).toBe(0);
    expect(t.w.__pwned).toBeUndefined();
    t.change(t.rows()[2].querySelector('.q-field'), 'contact:cf_evil');
    await t.save();
    expect(t.lastBody().questions[2]).toEqual({ ...Q.emp, field_entity: 'contact', field_key: 'cf_evil' });
    expect(t.w.__pwned).toBeUndefined();
  });

  test('the markup: the picker is built as elements, styled by class, with no inline style and no inline handler', () => {
    const html = RAW('bookingviewsmanager.html');
    const fn = html.slice(html.indexOf('function renderFieldPicker(row)'), html.indexOf('function renderFieldPickers()'));
    expect(fn.length).toBeGreaterThan(800);
    expect(fn).not.toMatch(/innerHTML|insertAdjacentHTML|outerHTML|\.style\b|cssText/);
    const row = html.slice(html.indexOf('function questionRow(q)'), html.indexOf('function syncQuestionRows()'));
    expect(row).toContain("fieldNote.className = 'hint q-field-note';");
    expect(row).not.toMatch(/innerHTML|insertAdjacentHTML|outerHTML|\.style\b|cssText/);
    for (const cls of ['.q-field-wrap', '.q-field-label', 'select.q-field', '.q-field-note']) expect(html).toContain(`.question-row ${cls} {`);
    // the picker may shrink with its row (the q-type rule's own answer to the global 200px control width)
    expect(html).toMatch(/\.question-row select\.q-field \{[^}]*min-width: 0;[^}]*max-width: 100%;/);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe('public/apptform2.html — what became of an answer, under it, as text', () => {
  const APPT = (intake) => ({
    appt_id: 5, appt_status: 'Scheduled', appt_client_id: 77, contact_name: 'Pat Visitor', contact_phone: '3135550100', contact_email: 'pat@example.test',
    appt_type: 'Consult', type_key: 'iss', appt_platform: 'telephone', appt_date: '2026-07-07T14:30:00.000Z', appt_length: 30, appt_with: 1, user_name: 'Sam',
    appt_note: '', appt_case_id: null, appt_intake: intake,
  });
  const F = (extra) => ({ entity: 'case', key: 'cf_garnish', label: 'Garnishment', ...extra });
  const q = (id, field, extra = {}) => ({ id, label: 'Question ' + id, type: 'short_text', required: false, answer: 'Answer ' + id, ...(field === undefined ? {} : { field }), ...extra });

  async function boot(appt) {
    const own = (name) => '<script>' + fs.readFileSync(path.join(__dirname, '..', 'public', 'js', name), 'utf8') + '</script>';
    const html = RAW('apptform2.html')
      .replace('<script src="/js/ycPager.js"></script>', () => own('ycPager.js'))
      .replace('<script src="/js/yc-frame-fit.js"></script>', () => own('yc-frame-fit.js'))
      .replace(/<script[^>]*\bsrc=[^>]*><\/script>/g, '').replace(/<link [^>]*>/g, '');
    const dom = new JSDOM(html, {
      runScripts: 'dangerously', url: 'https://app.test/apptform2.html?apptID=5', pretendToBeVisual: true, virtualConsole: new VirtualConsole(),
      beforeParse(window) {
        window.Swal = { mixin: () => ({ fire: () => {} }), fire: async () => ({}) };
        window.apiSend = async (p) => { if (p === '/api/appts/5') return { data: JSON.parse(JSON.stringify(appt)) }; throw new Error('unscripted: ' + p); };
        window.addFile = () => {};
      },
    });
    const w = dom.window;
    OPEN.push(w);
    await until(() => w.document.getElementById('apptView').style.display === 'block', 'the appointment rendered');
    await flush();
    const doc = w.document;
    const state = [doc.getElementById('apptView').style.display, doc.getElementById('pickerView').style.display, doc.getElementById('statusBadge').textContent];
    if (state.join('|') !== 'block|none|Scheduled' || !doc.getElementById('actionBar').childNodes.length) throw new Error('the appointment did not render whole: ' + state.join('|'));
    return {
      w, doc,
      items: () => [...doc.querySelectorAll('#intakeList .intake-item')].map((x) => [
        x.querySelector('.intake-q').textContent, x.querySelector('.intake-a').textContent,
        x.querySelector('.intake-note') ? x.querySelector('.intake-note').textContent : null,
      ]),
    };
  }

  const OUTCOMES = [
    F({ outcome: 'filled' }),
    F({ outcome: 'differs' }),
    F({ outcome: 'not_written', reason: 'matched_by_email' }),
    F({ outcome: 'not_written', reason: 'invalid' }),
    F({ outcome: 'not_written', reason: 'stale' }),
    F({ outcome: 'not_written', reason: 'failed' }),
    { entity: 'contact', key: 'cf_gone', label: null, outcome: 'not_written', reason: 'stale' },
  ];

  test('"Saved to <field>", "Differs from the value on file…", "Not saved…": the log entry\'s own sentences, one per outcome', async () => {
    const t = await boot(APPT({ v: 1, questions: OUTCOMES.map((f, i) => q('n' + i, f)) }));
    const notes = t.items().map((x) => x[2]);
    expect(notes).toEqual(OUTCOMES.map((f) => BQ.fieldWords({ field: f })));          // the server's words, byte for byte
    expect(notes[0]).toBe('Saved to Garnishment (case field)');
    expect(notes[1]).toBe('Differs from the value on file in Garnishment (case field); the field was not changed');
    expect(notes[6]).toBe('Not saved to cf_gone (contact field): the field is no longer available for this question');
    expect(notes.every((n) => typeof n === 'string' && n.length > 10)).toBe(true);
    // the question and the answer above each are untouched
    expect(t.items().map((x) => [x[0], x[1]])).toEqual(OUTCOMES.map((_f, i) => ['Question n' + i, 'Answer n' + i]));
  });

  test('a value that was already there says so; a blank answer, no mapping, a mapping with no outcome, or anything malformed says nothing', async () => {
    const t = await boot(APPT({ v: 1, questions: [
      q('same', F({ outcome: 'same' })),
      q('blank', F({ outcome: 'no_answer' }), { answer: null }),
      q('plain', undefined),
      q('configured', { entity: 'case', key: 'cf_garnish' }),
      q('odd1', 'case:cf_garnish'), q('odd2', ['x']), q('odd3', { entity: 'appt', key: 'cf_x1', outcome: 'filled' }),
      q('odd4', { entity: 'case', key: ['cf_x1'], outcome: 'filled' }), q('odd5', F({ outcome: ['filled'] })), q('odd6', F({ outcome: 'overwritten' })), q('odd7', null),
    ] }));
    expect(t.items().map((x) => x[2])).toEqual(['Already on file in Garnishment (case field)', null, null, null, null, null, null, null, null, null, null]);
    expect(t.items()[1][1]).toBe('(no answer)');
    expect(t.doc.querySelectorAll('#intakeList .intake-note').length).toBe(1);
  });

  test('hostile values are text: markup in a field\'s label, key, entity, outcome or reason makes no element and runs nothing', async () => {
    const t = await boot(APPT({ v: 1, questions: [
      q('a', { entity: 'contact', key: IMG, label: SCRIPT, outcome: 'filled' }, { label: IMG, answer: SCRIPT }),
      q('b', { entity: 'case', key: 'cf_x1', label: IMG + SCRIPT, outcome: 'differs' }),
      q('c', { entity: 'case', key: SCRIPT, label: null, outcome: 'not_written', reason: IMG }),
      q('d', { entity: IMG, key: 'cf_x1', label: 'L', outcome: 'filled' }),
      q('e', { entity: 'case', key: 'cf_x1', label: { toString: () => IMG }, outcome: 'filled' }),
      q('f', { entity: 'case', key: 'cf_x1', label: 'L', outcome: SCRIPT }),
    ] }));
    const notes = t.items().map((x) => x[2]);
    expect(notes).toEqual([
      'Saved to ' + SCRIPT + ' (contact field)',
      'Differs from the value on file in ' + IMG + SCRIPT + ' (case field); the field was not changed',
      'Not saved to ' + SCRIPT + ' (case field): the write failed, and IT was told',
      null,
      'Saved to cf_x1 (case field)',                                      // a label that is not text is not used
      null,
    ]);
    const list = t.doc.getElementById('intakeList');
    expect(list.querySelectorAll('img, script, b, i').length).toBe(0);
    expect(list.querySelectorAll('*').length).toBe(6 * 3 + 4);            // item + question + answer each, and four notes
    expect(t.w.__pwned).toBeUndefined();
  });

  test('the note is written with textContent, in its own classed element; the block uses no markup sink', () => {
    const html = RAW('apptform2.html');
    const fn = html.slice(html.indexOf('function intakeFieldWords(q)'), html.indexOf('function renderCase()'));
    expect(fn.length).toBeGreaterThan(1500);
    expect(fn).toContain("n.className = 'intake-note';");
    expect(fn).toContain('n.textContent = note;');
    expect(fn).not.toMatch(/innerHTML|insertAdjacentHTML|outerHTML|document\.write/);
    expect(html).toContain('.intake-note {');
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe('public/book.html — the public page knows nothing of a mapping', () => {
  test('its source names no field key, entity or outcome, and its POST body is built from the answers alone', () => {
    const html = RAW('book.html');
    expect(html).not.toMatch(/field_key|field_entity|fieldOutcomes|cf_[a-z]/);
    const collect = html.slice(html.indexOf('function collectAnswers()'));
    expect(collect.length).toBeGreaterThan(200);
    expect(collect.slice(0, collect.indexOf('\n}\n'))).not.toMatch(/\.field\b/);
  });
});
