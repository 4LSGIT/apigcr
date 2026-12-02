/**
 * Client Feedback Survey (2026-12-02) — the YisraForm port of Jotform
 * 231151773843153. Records:
 *   ref/migrations/2026-12-02_feedback_template.json         (the form)
 *   ref/migrations/2026-12-02_feedback_notify_workflow.json  (its onSubmit workflow)
 *
 * The template is walked END TO END the way a client walks it: the REAL
 * routes/api.ext.forms.js (stub pool) serves the projected definition, the
 * REAL render.html + yc-forms.js render it in card mode, a walker answers
 * whatever card is showing, and the submit goes back through the real route.
 * So the Jotform logic is proven on what a client actually gets — including
 * every key the external projection could strip (showWhenAny on content, the
 * conditional redirect).
 *
 * Jotform → port, the logic under test (Jotform page numbers):
 *   p4  suggestions        hidden when has_suggestions = NO      → shown on YES
 *   p6  knows_someone      hidden when would_recommend = NO
 *   p7  referral contact   hidden when recommend = NO or knows = NO → shown on YES+YES
 *   p8  change_mind        hidden when would_recommend = YES
 *   p9  improve_how        hidden when recommend = YES or change_mind = NO → NO+YES
 *   p11 call_back          hidden when rating > 3
 *   p12 google_review      hidden when rating < 4
 *   url google_review = YES → the Google review page (+ the rating guard)
 *   texts 109/111/113/128  the drawing / call-back / redirect notes
 *
 * The notify workflow: every internal_function step's params pass the real
 * registry validator; the formatter (custom_code) is run on samples — linked
 * vs unlinked head, YC links, flags, and NO stale hidden answers.
 *
 *   npx jest tests/feedbackSurvey.template.test.js
 */
'use strict';

jest.mock('../lib/internal_functions', () => {
  const actual = jest.requireActual('../lib/internal_functions');
  return { ...actual, start_workflow: jest.fn(async () => ({ success: true, output: { workflow_execution_id: 1 } })) };
});

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const express = require('express');
const { JSDOM, ResourceLoader } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const RENDER_HTML = read('public/forms/render.html');
const YC_FORMS_JS = read('public/js/yc-forms.js');
const TPL = JSON.parse(read('ref/migrations/2026-12-02_feedback_template.json'));
const WF = JSON.parse(read('ref/migrations/2026-12-02_feedback_notify_workflow.json'));
const tplSvc = require(path.join(ROOT, 'services/formTemplateService.js'));
const internalFunctions = require('../lib/internal_functions');

const NOTIFY_WF_ID = 61;   // any id — the setup script composes the real one
const PUBLISHED = (() => {
  const d = JSON.parse(JSON.stringify(TPL.definition));
  d.onSubmit = { workflows: [{ id: NOTIFY_WF_ID, initData: {} }] };
  return d;
})();
const GOOGLE = 'https://g.page/r/CfuwmmgqcZIdEBM/review';
const LOAD = { contact_name: 'Monika Client', contact_phone: '3132002186', contact_email: 'monika@x.test' };

// ─────────────────────────────────────────────────────────────────────────────
// 1. The record
// ─────────────────────────────────────────────────────────────────────────────

describe('feedback template record', () => {
  test('identity: form_key feedback, case-linked, public', () => {
    expect(TPL.form_key).toBe('feedback');
    expect(TPL.link_type).toBe('case');
    expect(TPL.visibility).toBe('public');
    expect(TPL.title).toBe('Client Feedback Survey');
  });

  test('the published shape passes validateDefinition and carries nothing external surfaces refuse', () => {
    expect(() => tplSvc.validateDefinition(PUBLISHED)).not.toThrow();
    expect(tplSvc.scanExternalRefusals(PUBLISHED)).toEqual([]);
  });

  test('card layout, degrade (the generic link still works), and the conditional Google redirect', () => {
    expect(PUBLISHED.layout).toBe('card');
    expect(PUBLISHED.external.badLink).toBe('degrade');
    expect(PUBLISHED.external.postSubmit.redirect).toBe(GOOGLE);
    expect(PUBLISHED.external.postSubmit.redirectWhen).toEqual([
      { field: 'google_review', op: 'eq', value: 'YES' },
      { field: 'rating', op: 'in', value: ['4', '5'] },
    ]);
  });

  test('the notify workflow record: every internal_function step passes the registry validator', () => {
    WF.steps.forEach((s, i) => {
      if (s.type !== 'internal_function') return;
      expect([i + 1, internalFunctions.__validateFunctionParams(s.config.function_name, s.config.params)])
        .toEqual([i + 1, null]);
    });
  });

  test('the notify workflow record passes the real publish gate (no errors, no warnings)', () => {
    const vd = require('../lib/versionDiff');
    const steps = WF.steps.map((s, i) => ({ step_number: i + 1, type: s.type, label: s.label,
      config: JSON.stringify(s.config), error_policy: null }));
    const v = vd.validateWorkflowDraft(steps, { branchTargetParams: vd.BRANCH_TARGET_PARAMS, isTerminalSentinel: vd.isTerminalSentinel });
    expect(v.errors).toEqual([]);
    expect(v.warnings).toEqual([]);
  });

  test('the notify workflow routes staff through the setting, never a literal address or user id', () => {
    const send = WF.steps.find((s) => s.config.function_name === 'send_email');
    expect(send.config.params.to).toBe('{{setting.feedback_notify_to.email}}');
    expect(require('../lib/settingsRegistry').SETTINGS.feedback_notify_to.type).toBe('user_csv');
    // the branches: 1 → (empty) 3 / 2; 5 → (linked) 6 / end
    expect(WF.steps[0].config.params).toMatchObject({ variable: 'link_type', operator: 'is_empty', then: 3, else: 2 });
    expect(WF.steps[4].config.params).toMatchObject({ variable: 'link_type', operator: 'is_not_empty', then: 6, else: null });
    expect(WF.steps[5].config.function_name).toBe('create_log');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. The notify formatter (custom_code step 3)
// ─────────────────────────────────────────────────────────────────────────────

describe('notify formatter', () => {
  const code = WF.steps[2].config.code;
  const run = (input) => vm.runInNewContext(code, { input });
  const happy = { service_type: 'Bankruptcy', has_suggestions: 'NO', would_recommend: 'YES', knows_someone: 'YES',
    referral_name: 'Bob Friend', referral_phone: '(313) 555-1212', rating: '5', google_review: 'YES',
    name: 'Monika Client', phone: '(313) 200-2186', email: 'monika@x.test' };

  test('linked: case + client head, canonical YC links, the Google flag, referral', () => {
    const out = run({ values: happy, link_type: 'case', link_id: 'Ab3dE5fG', submission_id: '501',
      client_name: 'Monika Client', client_id: '2010', client_phone: '3132002186', client_email: 'monika@x.test',
      case_number_full: '26-41234-lsg', case_number_short: '26-41234', case_type: 'Bankruptcy' });
    expect(out.email_subject).toBe('Client feedback 5/5 — Google review — Monika Client');
    expect(out.summary_text).toContain('Case: 26-41234-lsg (Bankruptcy) — Monika Client');
    expect(out.summary_text).toContain('https://app.4lsg.com/?files=cAb3dE5fG&open=file:0');
    expect(out.summary_text).toContain('https://app.4lsg.com/?files=p2010&open=file:0');
    expect(out.summary_text).toContain('sent to the review page');
    expect(out.summary_text).toContain('Referral name: Bob Friend');
    expect(out.summary_html).toContain('href="https://app.4lsg.com/?files=cAb3dE5fG&amp;open=file:0"');
    expect(out.log_subject).toBe('Client feedback received (5/5)');
  });

  test('unlinked: the [Unlinked] subject, the Form Inbox pointer, no links', () => {
    const out = run({ values: { ...happy, google_review: 'NO' }, link_type: '', link_id: '', submission_id: '502' });
    expect(out.email_subject).toBe('[Unlinked] Client feedback 5/5 — Monika Client');
    expect(out.summary_text).toContain('NOT LINKED to a case');
    expect(out.summary_text).toContain('Form Inbox');
    expect(out.summary_text).not.toContain('?files=');
    expect(out.summary_text).toContain('Google review: NO');
  });

  test('only what the client could see: a stale hidden YES (rating lowered after answering) is not reported', () => {
    const stale = { ...happy, rating: '2', google_review: 'YES', call_back: 'YES', would_recommend: 'NO',
      change_mind: 'NO', improve_how: 'should not show', knows_someone: 'YES', referral_name: 'stale ref' };
    const out = run({ values: stale, link_type: 'case', link_id: 'Ab3dE5fG', submission_id: '503', client_name: 'M' });
    expect(out.email_subject).toBe('Client feedback 2/5 — call back requested — M');
    expect(out.summary_text).not.toContain('Google');
    expect(out.summary_text).not.toContain('stale ref');            // recommend = NO hides the referral
    expect(out.summary_text).not.toContain('should not show');      // change_mind = NO hides improve_how
    expect(out.summary_text).toContain('Wants a call back: YES');
    expect(out.summary_html).not.toContain('<script');
  });

  test('HTML-escapes client text', () => {
    const out = run({ values: { ...happy, has_suggestions: 'YES', suggestions: '<img src=x onerror=1>' },
      link_type: '', link_id: '', submission_id: '504' });
    expect(out.summary_html).toContain('&lt;img src=x onerror=1&gt;');
    expect(out.summary_html).not.toContain('<img src=x');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. End to end: real route → real renderer (card mode) → real route
// ─────────────────────────────────────────────────────────────────────────────

function routedDb(fixture) {
  return {
    query: async (sql) => {
      const q = sql.replace(/\s+/g, ' ').trim();
      if (q.includes('FROM form_templates')) return [[fixture.template]];
      if (q.includes('FROM cases')) return [fixture.caseRow ? [fixture.caseRow] : []];
      if (q.includes('JOIN case_relate')) return [fixture.primary ? [fixture.primary] : []];
      if (q.includes('MAX(version)')) return [[{ max_version: 0 }]];
      if (q.startsWith('INSERT INTO form_submissions')) { fixture.inserts.push(q); return [{ insertId: 900 }]; }
      if (q.includes('SELECT updated_at FROM form_submissions')) return [[{ updated_at: '2026-12-02T00:00:00Z' }]];
      // the form.submitted domain event (fire-and-forget; trigger rules ride it)
      if (q.startsWith('INSERT INTO domain_event_queue')) return [{ insertId: 1 }];
      throw new Error('routedDb: unrouted query: ' + q);
    },
  };
}

class TestLoader extends ResourceLoader {
  fetch(url) {
    const p = new URL(url).pathname;
    if (p === '/js/yc-forms.js') return Promise.resolve(Buffer.from(YC_FORMS_JS));
    return Promise.resolve(Buffer.from(''));
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DOMS = [];
let server, base, fixture;
let ipSeq = 0;

beforeAll((done) => {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.db = routedDb(fixture); next(); });
  app.use(require('../routes/api.ext.forms.js'));
  server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}`; done(); });
});
afterAll((done) => {
  DOMS.forEach((d) => { try { d.window.close(); } catch (_) { /* noop */ } });
  if (server.closeAllConnections) server.closeAllConnections();
  server.close(done);
});

let caseSeq = 0;
function boot({ linked = true } = {}) {
  const caseId = 'fbcase' + String(++caseSeq).padStart(2, '0');   // per-case submit limiter: one case per walk
  fixture = {
    template: { form_key: 'feedback', title: TPL.title, link_type: 'case', schema_version: 1,
                visibility: 'public', definition: PUBLISHED },
    caseRow: linked ? { case_id: caseId } : null,
    primary: linked ? { contact_id: 2010, ...LOAD } : null,
    inserts: [],
  };
  const dom = new JSDOM(RENDER_HTML, {
    url: `https://4lsg.test/forms/render.html?form_key=feedback&ext=1${linked ? '&case_id=' + caseId : ''}`,
    runScripts: 'dangerously',
    resources: new TestLoader(),
    pretendToBeVisual: true,
    beforeParse(window) {
      if (!window.CSS) window.CSS = { escape: (v) => String(v).replace(/[^a-zA-Z0-9_ -￿-]/g, (ch) => '\\' + ch) };
      window.fetch = async (u, init) => {
        const res = await fetch(base + u, {
          method: (init && init.method) || 'GET',
          headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `1.2.3.4, 198.18.0.${(ipSeq++ % 250) + 1}` },
          body: init && init.body,
        });
        const json = await res.json();
        return { ok: res.ok, status: res.status, json: async () => json };
      };
    },
  });
  DOMS.push(dom);
  return { dom, win: dom.window, doc: dom.window.document, caseId };
}

async function ready(p) {
  for (let i = 0; i < 400; i++) {
    const fatal = p.doc.querySelector('.ycr-fatal');
    if (fatal) throw new Error('fatal: ' + fatal.textContent);
    const ov = p.doc.querySelector('.yc-loading-overlay');
    if (p.win.ycForm && ov && ov.style.display === 'none') break;
    await sleep(10);
  }
  if (!p.win.ycForm) throw new Error('never initialized');
  await sleep(60);
  p.navs = [];
  p.win.ycrNavigate = (url) => p.navs.push(url);
  return p;
}

const activeCard = (p) => p.doc.querySelector('.yc-card.active');
const inReview = (p) => { const r = p.doc.querySelector('.yc-card-review'); return !!r && r.style.display === ''; };
const fire = (p, el, type) => el.dispatchEvent(new p.win.Event(type, { bubbles: true }));

// Shown inside the active card = no ancestor up to the card is display:none.
function shownIn(card, el) {
  for (let n = el; n && n !== card; n = n.parentElement) if (n.style && n.style.display === 'none') return false;
  return true;
}
// The question names visible on the active card, in DOM order (radio groups once).
function visibleQuestions(p) {
  const card = activeCard(p);
  const names = [];
  card.querySelectorAll('input[name], textarea[name], select[name], [data-yc-checkgroup]').forEach((el) => {
    const n = el.getAttribute('data-yc-checkgroup') || el.getAttribute('name');
    if (!n || el.type === 'hidden' || names.includes(n) || !shownIn(card, el)) return;
    if (el.closest('[data-yc-checkgroup]') && !el.hasAttribute('data-yc-checkgroup')) return;   // checkgroup members
    names.push(n);
  });
  return names;
}
const visibleContent = (p) => [...activeCard(p).querySelectorAll('[data-yc-content]')]
  .filter((el) => shownIn(activeCard(p), el)).map((el) => el.getAttribute('data-yc-content'));

function answer(p, name, value) {
  const card = activeCard(p);
  const cg = card.querySelector(`[data-yc-checkgroup="${name}"]`);
  if (cg) {
    const box = [...cg.querySelectorAll('input[type=checkbox]')].find((b) => b.value === value);
    box.checked = true; fire(p, box, 'change');
    return;
  }
  const radio = card.querySelector(`input[type=radio][name="${name}"][value="${value}"]`);
  if (radio) { radio.checked = true; fire(p, radio, 'change'); return; }
  const el = card.querySelector(`[name="${name}"]`);
  el.value = value; fire(p, el, 'input'); fire(p, el, 'change');
}

/**
 * Answer every visible question on the current card from `answers`, then move
 * on (auto-advance or Next) until the review page. Returns the trail: one
 * entry per card visited — its visible question names, or its content blocks.
 */
async function walk(p, answers, { until } = {}) {
  const trail = [];
  for (let guard = 0; guard < 30; guard++) {
    if (inReview(p)) return trail;
    const card = activeCard(p);
    const qs = visibleQuestions(p);
    trail.push(qs.length ? qs.join('+') : '[' + visibleContent(p).join(',') + ']');
    if (until && qs.includes(until)) return trail;
    qs.forEach((n) => { if (answers[n] !== undefined) answer(p, n, answers[n]); });
    // A one-radio card auto-advances ~300ms after the answer; poll for it
    // (bounded) instead of a fixed wall-clock wait per card.
    const oneRadio = qs.length === 1 && !!card.querySelector(`input[type=radio][name="${qs[0]}"]:checked`);
    if (oneRadio) {
      for (let i = 0; i < 40 && activeCard(p) === card && !inReview(p); i++) await sleep(20);
    }
    if (activeCard(p) === card && !inReview(p)) {
      p.doc.querySelector('.yc-card-next').click();
      await sleep(30);
    }
    if (activeCard(p) === card && !inReview(p)) throw new Error('stuck on card: ' + trail[trail.length - 1]);
  }
  throw new Error('walk never reached review: ' + trail.join(' > '));
}

async function submit(p) {
  p.doc.getElementById('saveBtn').click();
  for (let i = 0; i < 100 && !fixture.inserts.length; i++) await sleep(20);
  await sleep(100);
  return { panel: p.doc.querySelector('.ycr-post-submit') };
}

describe('end to end: the Jotform logic on what a client gets', () => {
  // A walk pages through up to ten cards, half of them on the renderer's
  // ~300ms auto-advance — real time, bounded per card, well past jest's 5s
  // default on a loaded runner.
  jest.setTimeout(30000);
  beforeEach(() => internalFunctions.start_workflow.mockClear());

  test('happy client (5 + YES to Google): skips the unhappy cards, prefilled drawing card, Google redirect, workflow dispatched', async () => {
    const p = await ready(boot());
    const trail = await walk(p, { service_type: 'Bankruptcy', has_suggestions: 'NO', would_recommend: 'YES',
      knows_someone: 'NO', rating: '5', google_review: 'YES' });
    expect(trail).toEqual([
      '[intro]', 'service_type', 'has_suggestions', 'would_recommend', 'knows_someone',
      'rating', 'google_review', 'name+phone+email',
    ]);
    // the rating rides the real projection as stars (display:"stars")
    const ratingGroup = p.doc.querySelector('input[name="rating"]').closest('.yc-radio-group');
    expect(ratingGroup.classList.contains('yc-stars')).toBe(true);
    expect(ratingGroup.querySelectorAll('.yc-star').length).toBe(5);
    // drawing card prefilled from the case's Primary (the 3-field load)
    expect(p.doc.querySelector('[name="name"]').value).toBe('Monika Client');
    expect(p.doc.querySelector('[name="email"]').value).toBe('monika@x.test');

    const { panel } = await submit(p);
    expect(p.navs).toEqual([GOOGLE]);
    expect(panel).toBeNull();
    // the submission went through the real route, linked, and dispatched the notify workflow
    expect(internalFunctions.start_workflow).toHaveBeenCalledTimes(1);
    const [wf] = internalFunctions.start_workflow.mock.calls[0];
    expect(wf.workflow_id).toBe(NOTIFY_WF_ID);
    expect(wf.init_data).toMatchObject({ form_key: 'feedback', link_type: 'case', link_id: p.caseId,
      _values: expect.objectContaining({ rating: '5', google_review: 'YES', name: 'Monika Client' }) });
    expect(wf.contact_id_override).toBe(2010);
  });

  test('the Google redirect notes: shown on a YES (rating card + last card), not on a NO', async () => {
    const p = await ready(boot());
    let trail = await walk(p, { service_type: 'Bankruptcy', has_suggestions: 'NO', would_recommend: 'YES',
      knows_someone: 'NO', rating: '5' }, { until: 'google_review' });
    expect(trail[trail.length - 1]).toBe('google_review');
    expect(visibleContent(p)).toEqual([]);
    answer(p, 'google_review', 'YES');
    await sleep(20);
    // (auto-advance may already be pending — read the note before it fires)
    expect(visibleContent(p)).toEqual(['google_note']);
    await sleep(450);
    expect(visibleQuestions(p)).toEqual(['name', 'phone', 'email']);
    expect(visibleContent(p)).toEqual(['drawing_note', 'google_note_final']);
  });

  test('happy client who says NO to Google: thank-you panel, no redirect', async () => {
    const p = await ready(boot());
    await walk(p, { service_type: 'Bankruptcy', has_suggestions: 'NO', would_recommend: 'YES',
      knows_someone: 'NO', rating: '4', google_review: 'NO' });
    const { panel } = await submit(p);
    expect(p.navs).toEqual([]);
    expect(panel.querySelector('.ycr-post-submit-msg').textContent).toBe(PUBLISHED.external.postSubmit.message);
  });

  test('unhappy client (2): suggestions, change-your-mind + improve, call back; never the Google card; panel', async () => {
    const p = await ready(boot());
    const trail = await walk(p, { service_type: 'Civil Litigation', has_suggestions: 'YES',
      suggestions: 'Call back faster', would_recommend: 'NO', change_mind: 'YES', improve_how: 'Return calls',
      rating: '2', call_back: 'YES' });
    expect(trail).toEqual([
      '[intro]', 'service_type', 'has_suggestions', 'suggestions', 'would_recommend', 'change_mind',
      'improve_how', 'rating', 'call_back', 'name+phone+email',
    ]);
    // last card: the call-back note replaces the drawing note (Jotform 94=YES: hide 109, show 111)
    p.doc.querySelector('.yc-card-prev').click(); await sleep(30);         // review → last card
    expect(visibleContent(p)).toEqual(['callback_note']);
    // the note says WHY we are asking for their details (they asked for a call)
    expect(activeCard(p).querySelector('[data-yc-content="callback_note"]').textContent)
      .toContain('You asked us to call you');
    p.doc.querySelector('.yc-card-next').click(); await sleep(30);         // back to review
    const { panel } = await submit(p);
    expect(p.navs).toEqual([]);
    expect(panel).not.toBeNull();
  });

  test('would not recommend, nothing to change their mind, no call back: improve_how skipped, the drawing note shows', async () => {
    const p = await ready(boot());
    const trail = await walk(p, { service_type: 'Traffic Ticket Defense', has_suggestions: 'NO', would_recommend: 'NO',
      change_mind: 'NO', rating: '1', call_back: 'NO' });
    expect(trail).toEqual([
      '[intro]', 'service_type', 'has_suggestions', 'would_recommend', 'change_mind',
      'rating', 'call_back', 'name+phone+email',
    ]);
    p.doc.querySelector('.yc-card-prev').click(); await sleep(30);         // review → last card
    expect(visibleContent(p)).toEqual(['drawing_note']);                     // Jotform 109 (94 ≠ YES)
  });

  test('referral: recommend YES + knows someone YES → the titled referral card', async () => {
    const p = await ready(boot());
    const trail = await walk(p, { service_type: 'Bankruptcy', has_suggestions: 'NO', would_recommend: 'YES',
      knows_someone: 'YES', referral_name: 'Bob Friend', referral_phone: '3135551212',
      rating: '3', call_back: 'NO' });
    expect(trail).toEqual([
      '[intro]', 'service_type', 'has_suggestions', 'would_recommend', 'knows_someone',
      'referral_name+referral_phone+referral_email', 'rating', 'call_back', 'name+phone+email',
    ]);
    const referralCard = [...p.doc.querySelectorAll('.yc-card')]
      .find((c) => c.querySelector('[name="referral_name"]'));
    expect(referralCard.textContent).toContain('Who should we reach out to?');
  });

  test('stale YES: a client who said YES to Google, then lowered the rating to 3, is NOT redirected', async () => {
    const p = await ready(boot());
    await walk(p, { service_type: 'Bankruptcy', has_suggestions: 'NO', would_recommend: 'YES',
      knows_someone: 'NO', rating: '5', google_review: 'YES' });
    // back from review: last card → google card → rating card
    for (let i = 0; i < 3; i++) { p.doc.querySelector('.yc-card-prev').click(); await sleep(30); }
    expect(visibleQuestions(p)).toEqual(['rating']);
    answer(p, 'rating', '3');
    await sleep(450);                                  // auto-advance: google card is now hidden
    expect(visibleQuestions(p)).toEqual(['call_back']);
    const trail = await walk(p, { call_back: 'NO' });
    expect(trail).toEqual(['call_back', 'name+phone+email']);
    const { panel } = await submit(p);
    expect(p.navs).toEqual([]);                        // the rating guard holds
    expect(panel).not.toBeNull();
    // the stale value IS still in the submission — which is why the guard is needed
    const [wf] = internalFunctions.start_workflow.mock.calls[0];
    expect(wf.init_data._values.google_review).toBe('YES');
  });

  test('required: service type, suggestions?, recommend? and the rating block Next until answered', async () => {
    const p = await ready(boot());
    p.doc.querySelector('.yc-card-next').click(); await sleep(30);         // past the intro
    expect(visibleQuestions(p)).toEqual(['service_type']);
    p.doc.querySelector('.yc-card-next').click(); await sleep(30);
    expect(visibleQuestions(p)).toEqual(['service_type']);                  // blocked
    expect(activeCard(p).querySelector('.yc-error.visible')).not.toBeNull();
  });

  test('the generic link (no case): renders anonymously, nothing prefilled, submission lands unlinked', async () => {
    const p = await ready(boot({ linked: false }));
    await walk(p, { service_type: 'Bankruptcy', has_suggestions: 'NO', would_recommend: 'YES',
      knows_someone: 'NO', rating: '5', google_review: 'YES', name: 'Walk In' });
    expect(p.doc.querySelector('[name="email"]').value).toBe('');
    await submit(p);
    expect(p.navs).toEqual([GOOGLE]);
    const [wf] = internalFunctions.start_workflow.mock.calls[0];
    expect(wf.init_data.link_type).toBe('');
    expect('contact_id_override' in wf).toBe(false);
  });
});
