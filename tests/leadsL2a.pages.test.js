// tests/leadsL2a.pages.test.js
//
/**
 * Leads L2a — the three pages, each run whole in jsdom from its own markup and
 * inline script, driven on the rendered controls only.
 *
 * public/book.html            the view's questions (cfg.questions) after the
 *   contact fields: a text input, a textarea, Yes / No radios, a select. The
 *   wording and the options are written as TEXT. A required question left
 *   blank is said in the page's own error box and nothing is posted; the
 *   answers ride the POST as `answers`; a view that asks nothing posts the
 *   payload it always did.
 * public/bookingviewsmanager.html   the "Questions" card: add, remove, reorder,
 *   at most five; a question's id is made once and sent back unchanged; the
 *   options box shows for a choice only; mistakes are said before the save.
 * public/apptform2.html       the read-only "Intake answers" block: every
 *   label and answer — a visitor's own words — is text, never markup.
 *
 * jsdom applies no CSS: nothing here is a claim about layout (the six-width
 * survey is). The hostile strings are the two of tests/headerEscape.test.js.
 *
 * Run:  npx jest tests/leadsL2a.pages.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');

const RAW = (name) => fs.readFileSync(path.join(__dirname, '..', 'public', name), 'utf8');
const BARE = (name) => RAW(name).replace(/<script[^>]*\bsrc=[^>]*><\/script>/g, '').replace(/<link [^>]*>/g, '');
const IMG = '<img src=x onerror=window.__pwned=1>';
const SCRIPT = '"><script>window.__pwned=2</script>';

const OPEN = [];
afterEach(() => { while (OPEN.length) OPEN.pop().close(); });
const flush = async (n = 30) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
/** Wait (bounded) until pred() holds. */
async function until(pred, what, ms = 3000) {
  const end = Date.now() + ms;
  for (;;) {
    if (pred()) return;
    if (Date.now() > end) throw new Error('never happened: ' + what);
    await new Promise((r) => setTimeout(r, 5));
  }
}

// ═════════════════════════════════════════════════════════════════════════════
describe('public/book.html — the view\'s questions', () => {
  const DAY = '2026-07-07';
  const SLOT = DAY + ' 14:30';
  const QUESTIONS = [
    { id: 'q_garnish', label: 'Are your wages being garnished?', type: 'yes_no', required: true },
    { id: 'q_heard', label: 'How did you hear about us?', type: 'choice', required: false, options: ['Search', 'A friend', 'Radio'] },
    { id: 'q_emp', label: 'Employer', type: 'short_text', required: false },
    { id: 'q_more', label: 'Anything else?', type: 'long_text', required: true },
  ];
  const CFG = {
    title: 'Book', subtitle: null, accent_color: null, logo_url: null, logo_link_url: null, favicon_url: null, footer_html: null,
    platform: 'telephone', appt_type: 'Consult', appt_length: 30, identity_mode: 'public', collect_note: false,
    horizon_days: 30, bookable_dates: [DAY], page_expired: false, providers: null, ts: 1, sig: 'x', firm_tz: 'America/Detroit',
  };

  /** Boot on a pinned clock, pick the day and the slot, stand on step 3. */
  async function toStep3(questions, { url = 'https://book.example.test/book/mediate', post = { status: 200, body: { success: true, thankyou_html: '<p>Booked.</p>', redirect_url: null } } } = {}) {
    const asked = [];
    const cfg = questions === undefined ? CFG : { ...CFG, questions };
    const routes = {
      'GET /api/book/mediate/config': { status: 200, body: cfg },
      'GET /api/book/mediate/slots': { status: 200, body: { success: true, slots: [SLOT] } },
      'GET /api/book/mediate/contact': { status: 404, body: {} },
      'POST /api/book/mediate': post,
    };
    const dom = new JSDOM(RAW('book.html'), {
      url, runScripts: 'dangerously', virtualConsole: new VirtualConsole(),
      beforeParse(w) {
        w.eval('(() => { const R = Date, T = R.parse("2026-07-02T16:00:00.000Z"); globalThis.Date = class extends R { constructor(...a) { if (a.length) super(...a); else super(T); } static now() { return T; } }; })();');
        w.scrollTo = () => {};
        w.fetch = (p, init = {}) => {
          const method = (init.method || 'GET').toUpperCase();
          const key = method + ' ' + String(p).split('?')[0];
          asked.push({ method, url: String(p), body: init.body ? JSON.parse(init.body) : null });
          const hit = routes[key];
          if (!hit) return Promise.reject(new Error('unscripted request: ' + key));
          return Promise.resolve({ ok: hit.status < 400, status: hit.status, json: () => Promise.resolve(hit.body) });
        };
      },
    });
    OPEN.push(dom.window);
    const doc = dom.window.document;
    const visible = (id) => !doc.getElementById(id).classList.contains('hidden');
    const click = (el) => el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    await until(() => visible('main'), 'the page booted');
    click(doc.querySelector('#date-strip .date-chip'));
    await until(() => doc.querySelector('#slots-region .slot'), 'the slots loaded');
    click(doc.querySelector(`#slots-region .slot[data-slot="${SLOT}"]`));
    await until(() => visible('step-3'), 'step 3');
    const set = (id, v) => { const el = doc.getElementById(id); el.value = v; el.dispatchEvent(new dom.window.Event('input', { bubbles: true })); };
    return {
      dom, doc, asked, visible, click, set,
      identity: () => { set('f-first', 'Pat'); set('f-last', 'Visitor'); set('f-phone', '313-555-0199'); },
      book: () => click(doc.getElementById('book-btn')),
      posts: () => asked.filter((r) => r.method === 'POST' && !/\/visit$/.test(r.url)),   // the bookings; the page's visit report (leads L3a) is its own POST
      err: () => (doc.getElementById('err-msg').classList.contains('show') ? doc.getElementById('err-msg').textContent : null),
      fields: () => [...doc.querySelectorAll('#questions .q-field')],
    };
  }

  test('each type gets its control, in the view\'s order, after the contact fields and before the note', async () => {
    const p = await toStep3(QUESTIONS);
    const f = p.fields();
    expect(f.map((x) => x.getAttribute('data-qid'))).toEqual(['q_garnish', 'q_heard', 'q_emp', 'q_more']);
    expect(f.map((x) => x.querySelector('label').textContent)).toEqual(['Are your wages being garnished? *', 'How did you hear about us?', 'Employer', 'Anything else? *']);
    // yes / no: two radios of one name
    expect([...f[0].querySelectorAll('input[type=radio]')].map((r) => [r.name, r.value, r.checked])).toEqual([['q-q_garnish', 'yes', false], ['q-q_garnish', 'no', false]]);
    expect([...f[0].querySelectorAll('label.q-opt')].map((l) => l.textContent)).toEqual(['Yes', 'No']);
    // choice: a select with a blank first option
    expect(f[1].querySelector('select').id).toBe('q-q_heard');
    expect([...f[1].querySelectorAll('option')].map((o) => [o.value, o.textContent])).toEqual([['', 'Select\u2026'], ['Search', 'Search'], ['A friend', 'A friend'], ['Radio', 'Radio']]);
    // short and long text, with the server's limits
    expect([f[2].querySelector('input').type, f[2].querySelector('input').maxLength]).toEqual(['text', 200]);
    expect([f[3].querySelector('textarea').id, f[3].querySelector('textarea').maxLength]).toEqual(['q-q_more', 1000]);
    // a label points at its control
    expect([f[1].querySelector('label').htmlFor, f[2].querySelector('label').htmlFor, f[3].querySelector('label').htmlFor]).toEqual(['q-q_heard', 'q-q_emp', 'q-q_more']);
    // only a required question carries the star
    expect(f.map((x) => !!x.querySelector('label .req'))).toEqual([true, false, false, true]);
    // where: after #identity-fields, before #note-field
    const box = p.doc.getElementById('questions');
    expect(box.previousElementSibling.id).toBe('identity-fields');
    expect(box.nextElementSibling.id).toBe('note-field');
  });

  test('the answers ride the POST as `answers`, keyed by question id, trimmed; a blank optional one is left out', async () => {
    const p = await toStep3(QUESTIONS);
    p.identity();
    p.click(p.doc.getElementById('q-q_garnish-no'));
    p.doc.getElementById('q-q_garnish-no').checked = true;
    p.doc.getElementById('q-q_heard').value = 'A friend';
    p.set('q-q_more', '  two\nlines  ');
    p.book();
    await until(() => p.visible('thankyou'), 'the thank-you');
    expect(p.posts()).toHaveLength(1);
    expect(p.posts()[0].body.answers).toEqual({ q_garnish: 'no', q_heard: 'A friend', q_more: 'two\nlines' });
    expect(p.posts()[0].body).toMatchObject({ start: SLOT, first: 'Pat', last: 'Visitor' });
  });

  test('a required question left blank: said in the page\'s error box by its wording, and nothing is posted', async () => {
    const p = await toStep3(QUESTIONS);
    p.identity();
    p.book();
    await flush();
    expect(p.err()).toBe('Please answer: Are your wages being garnished?');
    expect(p.posts()).toEqual([]);
    p.doc.getElementById('q-q_garnish-yes').checked = true;
    p.book();
    await flush();
    expect(p.err()).toBe('Please answer: Anything else?');
    p.set('q-q_more', '   ');                                             // white space is not an answer
    p.book();
    await flush();
    expect([p.err(), p.posts()]).toEqual(['Please answer: Anything else?', []]);
    p.set('q-q_more', 'ok');
    p.book();
    await until(() => p.visible('thankyou'), 'the thank-you');
    expect(p.posts()[0].body.answers).toEqual({ q_garnish: 'yes', q_more: 'ok' });
  });

  test('a view that asks nothing — and a server that sends no `questions` at all — posts no `answers` key', async () => {
    for (const q of [[], undefined, null, 'x']) {
      const p = await toStep3(q);
      expect(p.fields()).toEqual([]);
      p.identity();
      p.book();
      await until(() => p.visible('thankyou'), 'the thank-you');
      expect([q, 'answers' in p.posts()[0].body]).toEqual([q, false]);
      expect(Object.keys(p.posts()[0].body).sort()).toEqual(['first', 'last', 'phone', 'sig', 'start', 'ts', 'website']);
    }
  });

  test('with a saved-details link the questions are asked all the same', async () => {
    const p = await toStep3(QUESTIONS.slice(0, 1), { url: 'https://book.example.test/book/mediate?c=AbCdEfGhIjKlMnOpQrStUv' });
    expect(p.visible('identity-fields')).toBe(false);
    expect(p.fields()).toHaveLength(1);
    p.book();
    await flush();
    expect(p.err()).toBe('Please answer: Are your wages being garnished?');
    p.doc.getElementById('q-q_garnish-yes').checked = true;
    p.book();
    await until(() => p.visible('thankyou'), 'the thank-you');
    expect(p.posts()[0].body).toMatchObject({ c: 'AbCdEfGhIjKlMnOpQrStUv', answers: { q_garnish: 'yes' } });
  });

  test('the wording and the options are text: markup in them makes no element and runs nothing', async () => {
    const p = await toStep3([
      { id: 'q_a', label: IMG, type: 'choice', required: true, options: [SCRIPT, IMG] },
      { id: 'q_b', label: SCRIPT, type: 'yes_no', required: false },
      { id: 'q_c', label: IMG, type: 'short_text', required: true },
    ]);
    const box = p.doc.getElementById('questions');
    expect(box.querySelectorAll('img, script').length).toBe(0);
    expect(p.fields().map((x) => x.querySelector('label').firstChild.textContent)).toEqual([IMG, SCRIPT, IMG]);
    expect([...box.querySelectorAll('select option')].map((o) => [o.value, o.textContent])).toEqual([['', 'Select\u2026'], [SCRIPT, SCRIPT], [IMG, IMG]]);
    p.identity();
    p.book();
    await flush();
    expect(p.err()).toBe('Please answer: ' + IMG);                        // the error box writes text too
    expect(p.doc.getElementById('err-msg').querySelectorAll('*').length).toBe(0);
    box.querySelector('select').value = SCRIPT;
    p.set('q-q_c', 'x');
    p.book();
    await until(() => p.visible('thankyou'), 'the thank-you');
    expect(p.posts()[0].body.answers).toEqual({ q_a: SCRIPT, q_c: 'x' });
    expect(p.dom.window.__pwned).toBeUndefined();
  });

  test('a question the page cannot show is not shown and not sent: an unknown type, a bad id, a choice with no list, a sixth', async () => {
    const odd = [
      { id: 'q_num', label: 'How many?', type: 'number', required: true },
      { id: 'Bad Id"', label: 'x', type: 'short_text', required: true },
      { id: 'q_nolist', label: 'x', type: 'choice', required: true },
      null, 'text',
      ...['a', 'b', 'c', 'd', 'e', 'f'].map((x) => ({ id: 'q_' + x, label: x, type: 'short_text', required: false })),
    ];
    const p = await toStep3(odd);
    expect(p.fields().map((x) => x.getAttribute('data-qid'))).toEqual(['q_a', 'q_b', 'q_c', 'q_d', 'q_e']);
    p.identity();
    p.set('q-q_a', 'one');
    p.book();
    await until(() => p.visible('thankyou'), 'the thank-you');
    expect(p.posts()[0].body.answers).toEqual({ q_a: 'one' });
  });

  test('the server\'s two refusals are said in plain words, and the form stays', async () => {
    for (const [code, words] of [
      ['missing_answer', 'Please answer every question marked with *.'],
      ['invalid_answers', 'This form has changed \u2014 please reload the page and try again.'],
    ]) {
      const p = await toStep3(QUESTIONS.slice(1, 2), { post: { status: 400, body: { status: 'error', code } } });
      p.identity();
      p.book();
      await until(() => p.err() !== null, 'the error');
      expect([code, p.err(), p.visible('thankyou'), p.visible('main')]).toEqual([code, words, false, true]);
      expect(p.doc.getElementById('book-btn').disabled).toBe(false);
    }
  });

  test('the markup: the box is empty until the script fills it, and the page builds no question from a string of HTML', () => {
    const html = RAW('book.html');
    expect(html).toContain('<div id="questions"></div>');
    const fn = html.slice(html.indexOf('function renderQuestions()'), html.indexOf('function collectAnswers()'));
    expect(fn.length).toBeGreaterThan(500);
    expect(fn).not.toMatch(/innerHTML|insertAdjacentHTML|outerHTML|document\.write/);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe('public/bookingviewsmanager.html — the Questions card', () => {
  const VIEW = (id, slug, extra = {}) => ({
    id, slug, title: `Book ${slug}`, subtitle: null, accent_color: null, logo_url: null, logo_link_url: null, active: 1,
    appt_type: 'Consultation', type_key: 'consult', platform: 'telephone', appt_length: 30, granularity_min: 15, buffer_min: 0,
    min_notice_min: 120, horizon_days: 30, source_tag: null, page_windows: null, provider_mode: 'client_choice', provider_ids: [1],
    identity_mode: 'public', collect_note: 0, confirm_template: 'Confirmed.', confirm_sms: 1, confirm_email: 0, hook_id: null,
    thankyou_html: null, redirect_url: null, footer_html: null, brand_id: null, created_at: '2026-12-01T00:00:00Z',
    create_case_type: null, share_image_url: null, questions: null, ...extra,
  });
  const STORED = [
    { id: 'q_garnish', label: 'Are your wages being garnished?', type: 'yes_no', required: true },
    { id: 'q_heard', label: 'How did you hear about us?', type: 'choice', required: false, options: ['Search', 'A friend'] },
    { id: 'q_more', label: 'Anything else?', type: 'long_text', required: false },
  ];
  const BARE_VIEW = (() => { const v = VIEW(4, 'bare'); delete v.questions; return v; })();
  const VIEWS = [VIEW(1, 'plain'), VIEW(2, 'asks', { questions: STORED }), VIEW(3, 'text', { questions: JSON.stringify(STORED) }), BARE_VIEW,
    VIEW(5, 'evil', { questions: [{ id: 'q_x', label: SCRIPT, type: 'choice', required: false, options: [IMG, SCRIPT] }] })];

  async function boot() {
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
      return {};
    }
    const dom = new JSDOM(BARE('bookingviewsmanager.html'), {
      runScripts: 'dangerously', url: 'https://app.test/bookingviewsmanager.html', pretendToBeVisual: true, virtualConsole: new VirtualConsole(),
      beforeParse(window) {
        window.apiSend = api;
        window.firmData = { settings: { case_types: { Bankruptcy: [] } }, publicUrl: 'https://firm.example' };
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
    return {
      w, $, calls, click, rows, change,
      openView: (id) => click($(`tr[data-id="${id}"] td`)),
      add: () => click($('#f-questions-add')),
      save: () => click($('#f-save')),
      shown: () => rows().map((r) => ({
        id: r.dataset.qid, label: r.querySelector('.q-label').value, type: r.querySelector('.q-type').value,
        required: r.querySelector('.q-required').checked, options: r.querySelector('.q-options').value, optionsHidden: r.querySelector('.q-options-wrap').hidden,
      })),
      writes: () => calls.filter((c) => c.method !== 'GET'),
      lastBody: () => calls.filter((c) => c.method !== 'GET').slice(-1)[0].payload,
      err: () => ($('#modal-err').classList.contains('show') ? $('#modal-err').textContent : null),
    };
  }

  test('a view with no questions shows none and saves null', async () => {
    for (const id of [1, 4]) {                                            // 4: a row from before the column
      const t = await boot();
      await t.openView(id);
      expect(t.rows()).toEqual([]);
      expect(t.$('#f-questions-add').disabled).toBe(false);
      await t.save();
      expect([id, t.lastBody().questions]).toEqual([id, null]);
    }
  });

  test('stored questions are shown as they are and saved back unchanged — ids included', async () => {
    for (const id of [2, 3]) {                                            // 3: the row's json read as text
      const t = await boot();
      await t.openView(id);
      expect(t.shown()).toEqual([
        { id: 'q_garnish', label: 'Are your wages being garnished?', type: 'yes_no', required: true, options: '', optionsHidden: true },
        { id: 'q_heard', label: 'How did you hear about us?', type: 'choice', required: false, options: 'Search\nA friend', optionsHidden: false },
        { id: 'q_more', label: 'Anything else?', type: 'long_text', required: false, options: '', optionsHidden: true },
      ]);
      await t.save();
      expect(t.writes().map((c) => [c.method, c.endpoint])).toEqual([['PATCH', `/api/booking-views/${id}`]]);
      expect(t.lastBody().questions).toEqual(STORED);
    }
  });

  test('Add makes a row with a new id of the server\'s shape; five is the most', async () => {
    const t = await boot();
    await t.openView(2);
    await t.add();
    await t.add();
    expect(t.rows()).toHaveLength(5);
    const ids = t.shown().map((q) => q.id);
    expect(ids.slice(0, 3)).toEqual(['q_garnish', 'q_heard', 'q_more']);
    for (const id of ids.slice(3)) expect(id).toMatch(/^q_[a-z0-9]{6}$/);
    expect(new Set(ids).size).toBe(5);
    expect(t.shown()[3]).toMatchObject({ label: '', type: 'short_text', required: false, optionsHidden: true });
    expect(t.$('#f-questions-add').disabled).toBe(true);
    expect(t.$('#f-questions-hint').textContent).toBe('A booking view asks at most 5 questions.');
    await t.add();                                                        // a click that gets through all the same adds nothing
    t.$('#f-questions-add').disabled = false;
    await t.add();
    expect(t.rows()).toHaveLength(5);
  });

  test('Remove takes the row away and frees the Add button', async () => {
    const t = await boot();
    await t.openView(2);
    await t.add(); await t.add();
    await t.click(t.rows()[1].querySelector('.q-remove'));
    expect(t.shown().map((q) => q.id).slice(0, 2)).toEqual(['q_garnish', 'q_more']);
    expect([t.rows().length, t.$('#f-questions-add').disabled, t.$('#f-questions-hint').textContent]).toEqual([4, false, '']);
  });

  test('the arrows reorder; the first has no way up and the last no way down; the saved order is the shown one', async () => {
    const t = await boot();
    await t.openView(2);
    const ends = () => t.rows().map((r) => [r.querySelector('.q-up').disabled, r.querySelector('.q-down').disabled]);
    expect(ends()).toEqual([[true, false], [false, false], [false, true]]);
    await t.click(t.rows()[2].querySelector('.q-up'));
    expect(t.shown().map((q) => q.id)).toEqual(['q_garnish', 'q_more', 'q_heard']);
    await t.click(t.rows()[0].querySelector('.q-down'));
    expect(t.shown().map((q) => q.id)).toEqual(['q_more', 'q_garnish', 'q_heard']);
    expect(ends()).toEqual([[true, false], [false, false], [false, true]]);
    await t.save();
    expect(t.lastBody().questions.map((q) => q.id)).toEqual(['q_more', 'q_garnish', 'q_heard']);
    expect(t.lastBody().questions[2]).toEqual(STORED[1]);                 // the choice kept its options through the move
  });

  test('the options box shows for a choice only, and only a choice sends options — one per line, trimmed, blanks dropped', async () => {
    const t = await boot();
    await t.openView(1);
    await t.add();
    const row = t.rows()[0];
    row.querySelector('.q-label').value = '  Which office?  ';
    expect(row.querySelector('.q-options-wrap').hidden).toBe(true);
    t.change(row.querySelector('.q-type'), 'choice');
    expect(row.querySelector('.q-options-wrap').hidden).toBe(false);
    row.querySelector('.q-options').value = ' Southfield \n\n Detroit\n';
    row.querySelector('.q-required').checked = true;
    await t.save();
    const sent = t.lastBody().questions;
    expect(sent).toEqual([{ id: expect.stringMatching(/^q_[a-z0-9]{6}$/), label: 'Which office?', type: 'choice', required: true, options: ['Southfield', 'Detroit'] }]);
    // back to text: the box hides and the options are not sent
    await t.openView(1);
    await t.add();
    const again = t.rows()[0];
    again.querySelector('.q-label').value = 'Employer';
    t.change(again.querySelector('.q-type'), 'choice');
    again.querySelector('.q-options').value = 'a\nb';
    t.change(again.querySelector('.q-type'), 'short_text');
    expect(again.querySelector('.q-options-wrap').hidden).toBe(true);
    await t.save();
    expect(Object.keys(t.lastBody().questions[0])).toEqual(['id', 'label', 'type', 'required']);
  });

  test('mistakes are said before the save, and nothing is sent', async () => {
    const cases = [
      [(r) => { r.querySelector('.q-label').value = '   '; }, 'Question 1: write the question.'],
      [(r, t) => { r.querySelector('.q-label').value = 'Which?'; t.change(r.querySelector('.q-type'), 'choice'); r.querySelector('.q-options').value = 'Only one'; }, 'Question 1: a choice needs 2 to 12 options, one per line.'],
      [(r, t) => { r.querySelector('.q-label').value = 'Which?'; t.change(r.querySelector('.q-type'), 'choice'); r.querySelector('.q-options').value = Array.from({ length: 13 }, (_, i) => 'o' + i).join('\n'); }, 'Question 1: a choice needs 2 to 12 options, one per line.'],
      [(r, t) => { r.querySelector('.q-label').value = 'Which?'; t.change(r.querySelector('.q-type'), 'choice'); r.querySelector('.q-options').value = 'a\n' + 'x'.repeat(81); }, 'Question 1: an option is longer than 80 characters.'],
      [(r, t) => { r.querySelector('.q-label').value = 'Which?'; t.change(r.querySelector('.q-type'), 'choice'); r.querySelector('.q-options').value = 'a\nb\na'; }, 'Question 1: an option is listed twice.'],
    ];
    for (const [make, words] of cases) {
      const t = await boot();
      await t.openView(1);
      await t.add();
      make(t.rows()[0], t);
      await t.save();
      expect([words, t.err(), t.writes()]).toEqual([words, words, []]);
    }
  });

  test('a stored wording and stored options are put in the controls as values: markup in them makes no element', async () => {
    const t = await boot();
    await t.openView(5);
    expect(t.shown()).toEqual([{ id: 'q_x', label: SCRIPT, type: 'choice', required: false, options: IMG + '\n' + SCRIPT, optionsHidden: false }]);
    expect(t.$('#f-questions').querySelectorAll('img, script').length).toBe(0);
    expect(t.rows()).toHaveLength(1);
    expect(t.w.__pwned).toBeUndefined();
    await t.save();
    expect(t.lastBody().questions).toEqual(VIEWS[4].questions);
  });

  test('opening another view replaces the rows; a new view starts with none', async () => {
    const t = await boot();
    await t.openView(2);
    await t.openView(1);
    expect(t.rows()).toEqual([]);
    await t.openView(2);
    expect(t.rows()).toHaveLength(3);
    await t.click(t.$('#new-btn'));
    expect(t.rows()).toEqual([]);
  });

  test('the markup: the card\'s hints carry the page\'s hint class, and it has no inline style and no inline handler', () => {
    const html = RAW('bookingviewsmanager.html');
    const a = html.indexOf('<h4>Questions (optional)</h4>');
    const card = html.slice(a, html.indexOf('<h4>Confirmation &amp; hook</h4>'));
    expect(a).toBeGreaterThan(0);
    expect(card).toContain('<div class="hint">Up to 5 questions');
    expect(card).toContain('<div class="hint" id="f-questions-hint"></div>');
    expect(card).toContain('<button type="button" class="btn small" id="f-questions-add">+ Add question</button>');
    expect(card).not.toMatch(/style=|\son[a-z]+=/);
    const fn = html.slice(html.indexOf('function questionRow(q)'), html.indexOf('function syncQuestionRows()'));
    expect(fn.length).toBeGreaterThan(500);
    expect(fn).not.toMatch(/innerHTML|insertAdjacentHTML|outerHTML|\.style\b|cssText/);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe('public/apptform2.html — the read-only "Intake answers" block', () => {
  const APPT = (intake) => ({
    appt_id: 5, appt_status: 'Scheduled', appt_client_id: 77, contact_name: 'Pat Visitor', contact_phone: '3135550100', contact_email: 'pat@example.test',
    appt_type: 'Consult', type_key: 'iss', appt_platform: 'telephone', appt_date: '2026-07-07T14:30:00.000Z', appt_length: 30, appt_with: 1, user_name: 'Sam',
    appt_case_id: '', appt_note: '', ...(intake === undefined ? {} : { appt_intake: intake }),
  });
  const SNAP = {
    v: 1, view_id: 7, view_slug: 'bk-consult',
    questions: [
      { id: 'q_garnish', label: 'Are your wages being garnished?', type: 'yes_no', required: true, answer: 'yes' },
      { id: 'q_heard', label: 'How did you hear about us?', type: 'choice', required: false, options: ['Search', 'A friend'], answer: 'A friend' },
      { id: 'q_more', label: 'Anything else?', type: 'long_text', required: false, answer: null },
      { id: 'q_no', label: 'Own a home?', type: 'yes_no', required: false, answer: 'no' },
      { id: 'q_txt', label: 'A word', type: 'short_text', required: false, answer: 'yes' },
    ],
  };

  async function boot(appt) {
    let current = appt;
    // the page's two own helper scripts are the shipped files, inlined; the CDN and theme scripts are dropped
    const own = (name) => '<script>' + fs.readFileSync(path.join(__dirname, '..', 'public', 'js', name), 'utf8') + '</script>';
    const html = RAW('apptform2.html')
      .replace('<script src="/js/ycPager.js"></script>', () => own('ycPager.js'))
      .replace('<script src="/js/yc-frame-fit.js"></script>', () => own('yc-frame-fit.js'))
      .replace(/<script[^>]*\bsrc=[^>]*><\/script>/g, '').replace(/<link [^>]*>/g, '');
    const dom = new JSDOM(html, {
      runScripts: 'dangerously', url: 'https://app.test/apptform2.html?apptID=5', pretendToBeVisual: true, virtualConsole: new VirtualConsole(),
      beforeParse(window) {
        window.Swal = { mixin: () => ({ fire: () => {} }), fire: async () => ({}) };
        window.apiSend = async (p) => { if (p === '/api/appts/5') return { data: JSON.parse(JSON.stringify(current)) }; throw new Error('unscripted: ' + p); };
        window.addFile = () => {};
      },
    });
    const w = dom.window;
    OPEN.push(w);
    await until(() => w.document.getElementById('apptView').style.display === 'block', 'the appointment rendered');
    await flush();
    const doc = w.document;
    // the whole render ran: a throw part-way leaves the form up without its actions, or swaps in the picker
    const state = [doc.getElementById('apptView').style.display, doc.getElementById('pickerView').style.display, doc.getElementById('statusBadge').textContent];
    if (state.join('|') !== 'block|none|Scheduled' || !doc.getElementById('actionBar').childNodes.length) throw new Error('the appointment did not render whole: ' + state.join('|'));
    return {
      w, doc,
      section: () => doc.getElementById('intakeSection'),
      items: () => [...doc.querySelectorAll('#intakeList .intake-item')].map((x) => [x.querySelector('.intake-q').textContent, x.querySelector('.intake-a').textContent]),
      reload: async (next) => { current = next; await w.loadAppt(); },
    };
  }

  test('every question as it was asked, with its answer: Yes / No in words, a blank as "(no answer)"', async () => {
    const t = await boot(APPT(SNAP));
    expect(t.section().style.display).toBe('block');
    expect(t.section().querySelector('.appt-section-title').textContent).toBe('Intake answers');
    expect(t.items()).toEqual([
      ['Are your wages being garnished?', 'Yes'],
      ['How did you hear about us?', 'A friend'],
      ['Anything else?', '(no answer)'],
      ['Own a home?', 'No'],
      ['A word', 'yes'],                                                  // a typed "yes" is not a Yes / No answer
    ]);
  });

  test('the number typed on the booking page, when the snapshot has one', async () => {
    const t = await boot(APPT({ ...SNAP, questions: [], typed_phone: '3135550199' }));
    expect(t.items()).toEqual([['Phone typed on the booking page', '(313) 555-0199 \u2014 differs from the number on file; the contact\u2019s number was not changed']]);
    expect(t.section().style.display).toBe('block');
  });

  test('nothing to show — no column, NULL, an empty snapshot, anything that is not one: the block stays hidden', async () => {
    for (const intake of [undefined, null, { v: 1, questions: [] }, {}, 'not json', 5, ['x'], { questions: 'x' }, { questions: [null, 'x'] }, { typed_phone: 3135550199 }]) {
      const t = await boot(APPT(intake));
      expect([JSON.stringify(intake), t.section().style.display, t.items()]).toEqual([JSON.stringify(intake), 'none', []]);
    }
  });

  test('a snapshot read as JSON text is the same block', async () => {
    const t = await boot(APPT(JSON.stringify(SNAP)));
    expect(t.items()).toHaveLength(5);
  });

  test('a visitor\'s words are text: markup in a label, an answer or the typed number makes no element and runs nothing', async () => {
    const t = await boot(APPT({
      v: 1,
      questions: [
        { id: 'a', label: IMG, type: 'short_text', answer: SCRIPT },
        { id: 'b', label: SCRIPT, type: 'long_text', answer: IMG + '\n' + SCRIPT },
        { id: 'c', label: 'ok', type: 'yes_no', answer: IMG },
        { id: 'd', label: 'ok', type: 'choice', answer: ['<b>list</b>'] },
        { id: 'e', label: { toString: null }, type: 'short_text', answer: { html: '<i>' } },
      ],
      typed_phone: IMG,
    }));
    expect(t.items()).toEqual([
      [IMG, SCRIPT],
      [SCRIPT, IMG + '\n' + SCRIPT],
      ['ok', IMG],
      ['ok', '(no answer)'],
      ['', '(no answer)'],                                              // a label that is not text is not shown: String() of it could throw
      ['Phone typed on the booking page', IMG + ' \u2014 differs from the number on file; the contact\u2019s number was not changed'],
    ]);
    expect(t.doc.getElementById('intakeList').querySelectorAll('img, script, b, i').length).toBe(0);
    expect(t.doc.querySelectorAll('#intakeList .intake-item *').length).toBe(12);   // two plain elements per item, nothing nested
    expect(t.w.__pwned).toBeUndefined();
  });

  test('a reload repaints it: answers that are gone are not left on screen', async () => {
    const t = await boot(APPT(SNAP));
    expect(t.items()).toHaveLength(5);
    await t.reload(APPT(null));
    expect([t.section().style.display, t.items()]).toEqual(['none', []]);
    await t.reload(APPT({ ...SNAP, questions: SNAP.questions.slice(0, 1) }));
    expect([t.section().style.display, t.items()]).toEqual(['block', [['Are your wages being garnished?', 'Yes']]]);
  });

  test('the markup: between the Case section and Notes, hidden until filled, and filled without innerHTML', () => {
    const html = RAW('apptform2.html');
    const at = html.indexOf('id="intakeSection"');
    expect(at).toBeGreaterThan(html.indexOf('id="caseSection"'));
    expect(at).toBeLessThan(html.indexOf('id="apptNotesFrame"'));
    expect(html).toContain('<div class="appt-section" id="intakeSection" style="display:none;">');
    const fn = html.slice(html.indexOf('function renderIntake()'), html.indexOf('function renderCase()'));
    expect(fn.length).toBeGreaterThan(500);
    expect(fn).not.toMatch(/innerHTML|insertAdjacentHTML|outerHTML|document\.write/);
  });
});
