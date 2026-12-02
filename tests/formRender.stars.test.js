/**
 * Radio display:"stars" (2026-12-02) — the feedback survey's 1–5 rating drawn
 * as a row of stars. Presentation only: the same radio inputs underneath.
 *
 * Same jsdom-integration harness as formRender.radioColumns.test.js (REAL
 * render.html + yc-forms.js, apiSend stubbed). jsdom computes no :has(), so
 * the fill/hover/focus rules are asserted as stylesheet text; Chrome's parse
 * of every rule was checked by hand (headless Chrome reports hover:none, so
 * the hover preview is pointer-only by design).
 *
 * Covers:
 *   validator — radio only; "stars" the only value; refused beside columns;
 *     ≤10 options; never in the field signature
 *   projection — `display` rides extFormService.projectDefinition (the
 *     presentation-key lesson, fifth time)
 *   render — .yc-radio-group.yc-stars[role=radiogroup], one label per option
 *     carrying the option text (title + visually-hidden span), a real radio
 *     with value + aria-label, an aria-hidden glyph; no grid class; choosing a
 *     star sets the value collect() returns; a plain radio is untouched
 *   builder — Display select writes/clears the key and drops columns; the
 *     columns knob hides under stars; changing type away strips it
 *
 *   npx jest tests/formRender.stars.test.js
 */
'use strict';

const fs   = require('fs');
const path = require('path');
const { JSDOM, ResourceLoader } = require('jsdom');

const ROOT        = path.join(__dirname, '..');
const RENDER_HTML = fs.readFileSync(path.join(ROOT, 'public/forms/render.html'), 'utf8');
const YC_FORMS_JS = fs.readFileSync(path.join(ROOT, 'public/js/yc-forms.js'), 'utf8');
const YC_CSS      = fs.readFileSync(path.join(ROOT, 'public/css/yc-forms.css'), 'utf8');
const BUILDER     = fs.readFileSync(path.join(ROOT, 'public/formBuilder.html'), 'utf8');
const svc         = require(path.join(ROOT, 'services/formTemplateService.js'));
const ext         = require(path.join(ROOT, 'services/extFormService.js'));

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const DOMS = [];
afterAll(() => DOMS.forEach(d => { try { d.window.close(); } catch (_) { /* noop */ } }));

const RATING = { name: 'rating', type: 'radio', display: 'stars', required: true,
  options: [{ value: '1', label: '1 — Terrible' }, '2', '3', '4', { value: '5', label: '5 — Outstanding' }] };
const defWith = (field, extra) => ({ toggle: false, sections: [{ rows: [{ fields: [field, ...(extra || [])] }] }] });

// ─────────────────────────────────────────────────────────────────────────────
describe('validator', () => {
  const ok = (f) => expect(() => svc.validateDefinition(defWith(f))).not.toThrow();
  const bad = (f, re) => expect(() => svc.validateDefinition(defWith(f))).toThrow(re);

  test('stars on a radio is accepted; null/absent = the default list', () => {
    ok(RATING);
    ok({ ...RATING, display: null });
  });
  test('radio only, "stars" only, never beside columns, at most 10 options', () => {
    bad({ name: 's', type: 'select', display: 'stars', options: ['1', '2'] }, /display is only allowed on type "radio"/);
    bad({ ...RATING, display: 'hearts' }, /display "hearts" is not supported — the only display is "stars"/);
    bad({ ...RATING, columns: 1 }, /display "stars" draws a single row — remove columns/);
    bad({ ...RATING, options: ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11'] }, /at most 10 options/);
  });
  test('presentation only — not in the field signature', () => {
    const plain = { ...RATING }; delete plain.display;
    expect(svc.fieldSignature(defWith(RATING))).toEqual(svc.fieldSignature(defWith(plain)));
  });
});

describe('external projection', () => {
  test('display survives projectDefinition', () => {
    const p = ext.projectDefinition(defWith(RATING));
    expect(p.sections[0].rows[0].fields[0].display).toBe('stars');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
class TestLoader extends ResourceLoader {
  fetch(url) {
    const p = new URL(url).pathname;
    if (p === '/js/yc-forms.js') return Promise.resolve(Buffer.from(YC_FORMS_JS));
    return Promise.resolve(Buffer.from(''));
  }
}

async function boot(definition) {
  const apiSend = async (u) => {
    if (u.startsWith('/api/form-templates/render/')) {
      return { status: 'success', title: 'Stars', link_type: 'case', schema_version: 1, definition };
    }
    if (u.startsWith('/api/forms/latest')) return { submitted: null, draft: null };
    if (u.startsWith('/api/forms/draft')) return {};
    throw new Error('unstubbed apiSend: ' + u);
  };
  const dom = new JSDOM(RENDER_HTML, {
    url: 'https://app.test/forms/render.html?form_key=stars_test&case_id=CASETEST1',
    runScripts: 'dangerously',
    resources: new TestLoader(),
    pretendToBeVisual: true,
    beforeParse(window) {
      if (!window.CSS) window.CSS = { escape: (v) => String(v).replace(/[^a-zA-Z0-9_ -￿-]/g, (ch) => '\\' + ch) };
      window.apiSend = apiSend;
    },
  });
  DOMS.push(dom);
  const w = dom.window;
  for (let i = 0; i < 200; i++) {
    const fatal = w.document.querySelector('.ycr-fatal');
    if (fatal) throw new Error('render fatal: ' + fatal.textContent);
    const ov = w.document.querySelector('.yc-loading-overlay');
    if (w.ycForm && ov && ov.style.display === 'none') return w;
    await sleep(20);
  }
  throw new Error('form never finished init');
}

describe('render', () => {
  test('one star per option, real radios underneath, option text kept for screen readers and the title', async () => {
    const w = await boot({ ...defWith(RATING, [{ name: 'plain', type: 'radio', options: ['A', 'B'] }]), autosave: false });
    const d = w.document;
    const g = d.querySelector('input[name="rating"]').closest('.yc-radio-group');
    expect(g.className).toBe('yc-radio-group yc-stars');                 // no yc-radio-grid
    expect(g.getAttribute('role')).toBe('radiogroup');
    const labels = [...g.querySelectorAll(':scope > label')];
    expect(labels.map((l) => l.getAttribute('title'))).toEqual(['1 — Terrible', '2', '3', '4', '5 — Outstanding']);
    labels.forEach((l, i) => {
      const input = l.querySelector('input[type=radio]');
      expect(input.name).toBe('rating');
      expect(input.value).toBe(String(i + 1));
      expect(input.getAttribute('aria-label')).toBe(l.getAttribute('title'));
      const star = l.querySelector('.yc-star');
      expect(star.textContent).toBe('★');
      expect(star.getAttribute('aria-hidden')).toBe('true');
      expect(l.querySelector('.yc-star-text').textContent).toBe(l.getAttribute('title'));
    });

    // choosing a star is choosing the radio
    labels[3].querySelector('input').click();
    expect(w.ycForm.collect().rating).toBe('4');

    // a radio without display is byte-for-byte the old list
    const plain = d.querySelector('input[name="plain"]').closest('.yc-radio-group');
    expect(plain.className).toBe('yc-radio-group');
    expect(plain.querySelector('.yc-star')).toBeNull();
    expect(plain.querySelector('label').textContent).toBe(' A');
  });

  test('stylesheet: visually-hidden focusable input, :has() fill up to the checked star, pointer-only hover, focus ring, one row on phones', () => {
    expect(YC_CSS).toMatch(/\.yc-radio-group\.yc-stars input\[type="radio"\] \{[^}]*position: absolute;[^}]*opacity: 0;/);
    expect(YC_CSS).toContain('.yc-stars label:has(input:checked) .yc-star,\n.yc-stars label:has(~ label input:checked) .yc-star {');
    expect(YC_CSS).toMatch(/@media \(hover: hover\) \{\s*\.yc-stars:hover label \.yc-star/);
    expect(YC_CSS).toContain('.yc-stars label:has(input:focus-visible) {');
    // two classes beat the mobile `.yc-radio-group { flex-direction: column }`
    expect(YC_CSS).toMatch(/\.yc-radio-group\.yc-stars \{[^}]*flex-direction: row;/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('builder', () => {
  function bootBuilder(draft) {
    const ROW = { id: 1, form_key: 'stars_b', title: 'Stars builder', link_type: 'case', schema_version: 1,
                  published_at: null, definition: null, draft_definition: draft };
    const dom = new JSDOM(BUILDER, {
      url: 'https://app.4lsg.com/formBuilder.html?id=1',
      runScripts: 'dangerously',
      beforeParse(window) {
        window.apiSend = async (url, method, body) => {
          if (method === 'GET' && url === '/api/form-templates/1') return { status: 'success', template: JSON.parse(JSON.stringify(ROW)) };
          if (method === 'PUT' && url === '/api/form-templates/1') return { status: 'success', template: { ...ROW, draft_definition: body.draft_definition } };
          throw new Error('unexpected apiSend ' + method + ' ' + url);
        };
      },
    });
    DOMS.push(dom);
    return dom.window;
  }
  async function ready(win) {
    for (let i = 0; i < 100; i++) { if (win.FB && win.FB.model) return win; await sleep(20); }
    throw new Error('builder never initialized');
  }
  const prop = (doc, label) => [...doc.querySelectorAll('#inspector .prop')]
    .find((pr) => pr.querySelector('label') && pr.querySelector('label').textContent === label);
  const choose = (win, sel, v) => { sel.value = v; sel.dispatchEvent(new win.Event('change', { bubbles: true })); };

  test('Display select: stars writes the key and drops columns (knob hidden); default clears it', async () => {
    const win = await ready(bootBuilder(defWith({ name: 'rating', type: 'radio', columns: 1, options: ['1', '2', '3'] })));
    const f = () => win.FB.model.sections[0].rows[0].fields[0];
    win.select({ t: 'field', si: 0, ri: 0, fi: 0 });
    expect(prop(win.document, 'Columns')).toBeDefined();
    choose(win, prop(win.document, 'Display').querySelector('select'), 'stars');
    expect(f().display).toBe('stars');
    expect('columns' in f()).toBe(false);
    expect(prop(win.document, 'Columns')).toBeUndefined();               // redrawn without the knob
    expect(() => svc.validateDefinition(win.FB.model)).not.toThrow();
    choose(win, prop(win.document, 'Display').querySelector('select'), '');
    expect('display' in f()).toBe(false);
    expect(prop(win.document, 'Columns')).toBeDefined();
  });

  test('changing the type away from radio strips display', async () => {
    const win = await ready(bootBuilder(defWith({ ...RATING })));
    const fld = win.FB.model.sections[0].rows[0].fields[0];
    win.FB.ops.changeType(fld, 'select');
    expect('display' in fld).toBe(false);
    expect(() => svc.validateDefinition(win.FB.model)).not.toThrow();
  });
});
