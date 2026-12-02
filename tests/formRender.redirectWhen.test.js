// external.postSubmit.redirectWhen (2026-12-02, the feedback-survey port).
//
// Jotform's "send happy clients to the Google review page" needed a CONDITIONAL
// redirect: X3.3's postSubmit.redirect always fires. redirectWhen is a
// showWhen-shaped condition (array = AND) the renderer evaluates over the
// submitted values; match → redirect, no match → the thank-you panel.
//
// Locks:
//   validateDefinition — allowed key; requires redirect; the SAME target pass
//     as showWhen (existing top-level field, no content/embed target,
//     includes → checkgroup); shape errors; redirectWhen:null = absent.
//   render.html (jsdom, real yc-forms.js, external mode) — match redirects,
//     no match shows the panel WITH message/edit (the non-matching branch),
//     AND semantics, the `in` operator, absent redirectWhen = X3.3 behavior
//     unchanged, and redirectWhen with no redirect never navigates.
//
// The route projection is locked in tests/extforms.x2.test.js beside the X3.3
// redirect projection; the builder editor in tests/formBuilder.redirectWhen.test.js.
//
//   npx jest tests/formRender.redirectWhen.test.js
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM, ResourceLoader } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const RENDER_HTML = fs.readFileSync(path.join(ROOT, 'public/forms/render.html'), 'utf8');
const YC_FORMS_JS = fs.readFileSync(path.join(ROOT, 'public/js/yc-forms.js'), 'utf8');
const svc = require(path.join(ROOT, 'services/formTemplateService.js'));

// ─────────────────────────────────────────────────────────────────────────────
// validateDefinition
// ─────────────────────────────────────────────────────────────────────────────

const baseDef = (postSubmit) => ({
  toggle: false,
  sections: [{ rows: [{ fields: [
    { name: 'rating', type: 'radio', options: ['1', '2', '3', '4', '5'] },
    { name: 'review', type: 'radio', options: ['YES', 'NO'] },
    { name: 'svc', type: 'checkgroup', options: ['A', 'B'] },
    { name: 'note', type: 'content', text: 'hi' },
  ] }] }],
  external: { badLink: 'degrade', postSubmit },
});

describe('validateDefinition: postSubmit.redirectWhen', () => {
  const ok = (ps) => expect(() => svc.validateDefinition(baseDef(ps))).not.toThrow();
  const bad = (ps, re) => expect(() => svc.validateDefinition(baseDef(ps))).toThrow(re);

  test('a single condition and an AND array are accepted beside a redirect (path or https)', () => {
    ok({ redirect: 'https://g.page/r/x/review', redirectWhen: { field: 'review', op: 'eq', value: 'YES' } });
    ok({ redirect: '/p/thanks', message: 'm', edit: true,
         redirectWhen: [{ field: 'review', op: 'eq', value: 'YES' }, { field: 'rating', op: 'in', value: ['4', '5'] }] });
    ok({ redirect: '/p/thanks', redirectWhen: { field: 'svc', op: 'includes', value: ['A'] } });
    ok({ redirect: '/p/thanks', redirectWhen: null });            // null = absent, like the other keys
  });

  test('requires redirect — it only decides WHEN the redirect fires', () => {
    bad({ message: 'x', redirectWhen: { field: 'review', op: 'eq', value: 'YES' } }, /redirectWhen requires redirect/);
  });

  test('the showWhen target pass: unknown field, content target, includes on a non-checkgroup', () => {
    bad({ redirect: '/p/t', redirectWhen: { field: 'nope', op: 'eq', value: 'x' } },
        /external\.postSubmit\.redirectWhen\.field "nope" does not reference an existing top-level field/);
    bad({ redirect: '/p/t', redirectWhen: { field: 'note', op: 'notEmpty' } }, /targets a content field/);
    bad({ redirect: '/p/t', redirectWhen: [{ field: 'review', op: 'eq', value: 'YES' }, { field: 'rating', op: 'includes', value: ['5'] }] },
        /op "includes" requires the target field "rating" to be a checkgroup/);
  });

  test('shape: bad op, non-object, empty array', () => {
    bad({ redirect: '/p/t', redirectWhen: { field: 'review', op: 'gt', value: '3' } }, /is not one of eq, neq, in, notEmpty, includes/);
    bad({ redirect: '/p/t', redirectWhen: 'review=YES' }, /conditions must be objects/);
    bad({ redirect: '/p/t', redirectWhen: [] }, /must not be an empty array/);
  });

  test('unknown postSubmit keys are still refused, and the message lists redirectWhen', () => {
    bad({ redirect: '/p/t', redirectIf: {} }, /allowed: message, edit, new, redirect, redirectBack, redirectWhen/);
  });

  test('never part of the field signature — adding it does not bump schema_version', () => {
    const a = baseDef({ redirect: '/p/t' });
    const b = baseDef({ redirect: '/p/t', redirectWhen: { field: 'review', op: 'eq', value: 'YES' } });
    expect(svc.fieldSignature(b)).toEqual(svc.fieldSignature(a));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// render.html — external mode, real yc-forms.js
// ─────────────────────────────────────────────────────────────────────────────

const EXT_DEF = {
  toggle: false,
  autosave: false,
  sections: [{ rows: [{ fields: [
    { name: 'rating', type: 'radio', options: ['1', '2', '3', '4', '5'] },
    { name: 'review', type: 'radio', options: ['YES', 'NO'] },
  ] }] }],
};

class TestLoader extends ResourceLoader {
  fetch(url) {
    const p = new URL(url).pathname;
    if (p === '/js/yc-forms.js') return Promise.resolve(Buffer.from(YC_FORMS_JS));
    return Promise.resolve(Buffer.from(''));
  }
}

const DOMS = [];
afterAll(() => DOMS.forEach((d) => { try { d.window.close(); } catch (_) { /* noop */ } }));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makePage(postSubmit) {
  const fetches = [];
  const dom = new JSDOM(RENDER_HTML, {
    url: 'https://app.test/forms/render.html?form_key=fb_test&case_id=abc12345&ext=1',
    runScripts: 'dangerously',
    resources: new TestLoader(),
    pretendToBeVisual: true,
    beforeParse(window) {
      if (!window.CSS) window.CSS = { escape: (v) => String(v).replace(/[^a-zA-Z0-9_ -￿-]/g, (ch) => '\\' + ch) };
      window.fetch = async (u, init) => {
        const method = (init && init.method) || 'GET';
        fetches.push({ url: u, method, body: init && init.body ? JSON.parse(init.body) : null });
        if (u.startsWith('/api/ext/forms/') && u.endsWith('/submit')) {
          return { ok: true, status: 200, json: async () => ({ status: 'success' }) };
        }
        if (u.startsWith('/api/ext/forms/')) {
          return { ok: true, status: 200, json: async () => ({
            status: 'success', title: 'Feedback', link_type: 'case', schema_version: 1,
            definition: EXT_DEF, load: null, linked: true, ...(postSubmit ? { postSubmit } : {}),
          }) };
        }
        throw new Error('unstubbed fetch: ' + method + ' ' + u);
      };
    },
  });
  DOMS.push(dom);
  return { dom, fetches, window: dom.window };
}

async function ready(page) {
  const w = page.window;
  for (let i = 0; i < 200; i++) {
    const ov = w.document.querySelector('.yc-loading-overlay');
    if (w.ycForm && ov && ov.style.display === 'none') return w;
    await sleep(20);
  }
  throw new Error('form never finished init');
}

function pick(w, name, value) {
  const r = w.document.querySelector(`input[name="${name}"][value="${value}"]`);
  r.checked = true;
  r.dispatchEvent(new w.Event('change', { bubbles: true }));
}

async function submitWith(postSubmit, answers) {
  const page = makePage(postSubmit);
  const w = await ready(page);
  const navs = [];
  w.ycrNavigate = (url) => navs.push(url);   // seam: looked up at call time
  Object.entries(answers).forEach(([k, v]) => pick(w, k, v));
  w.document.getElementById('saveBtn').click();
  await sleep(150);
  expect(page.fetches.some((f) => f.method === 'POST')).toBe(true);   // it really submitted
  return { w, navs, panel: w.document.querySelector('.ycr-post-submit') };
}

const GOOGLE = 'https://g.page/r/test/review';
const AND = [{ field: 'review', op: 'eq', value: 'YES' }, { field: 'rating', op: 'in', value: ['4', '5'] }];

describe('render.html: conditional redirect', () => {
  test('match (every AND condition holds) → navigates to the redirect, no panel', async () => {
    const { navs, panel } = await submitWith({ message: 'Thanks', redirect: GOOGLE, redirectWhen: AND },
      { rating: '5', review: 'YES' });
    expect(navs).toEqual([GOOGLE]);
    expect(panel).toBeNull();
  });

  test('no match → the thank-you panel WITH message/edit (the non-matching branch), no navigation', async () => {
    const { w, navs, panel } = await submitWith({ message: 'Thanks for the feedback', edit: true, redirect: GOOGLE, redirectWhen: AND },
      { rating: '5', review: 'NO' });
    expect(navs).toEqual([]);
    expect(panel).not.toBeNull();
    expect(panel.querySelector('.ycr-post-submit-msg').textContent).toBe('Thanks for the feedback');
    expect([...panel.querySelectorAll('button')].map((b) => b.textContent)).toEqual(['Edit response']);
    expect(w.document.getElementById('ycRenderForm').style.display).toBe('none');
  });

  test('AND: one failing condition (the rating guard) blocks the redirect even with review = YES', async () => {
    const { navs, panel } = await submitWith({ redirect: GOOGLE, redirectWhen: AND }, { rating: '2', review: 'YES' });
    expect(navs).toEqual([]);
    expect(panel).not.toBeNull();
  });

  test('a single (non-array) condition works', async () => {
    const r1 = await submitWith({ redirect: GOOGLE, redirectWhen: { field: 'rating', op: 'in', value: ['4', '5'] } }, { rating: '4' });
    expect(r1.navs).toEqual([GOOGLE]);
    const r2 = await submitWith({ redirect: GOOGLE, redirectWhen: { field: 'rating', op: 'in', value: ['4', '5'] } }, { rating: '3' });
    expect(r2.navs).toEqual([]);
  });

  test('absent redirectWhen → X3.3 unchanged: the redirect always fires and supersedes the panel', async () => {
    const { navs, panel } = await submitWith({ message: 'ignored', redirect: GOOGLE }, { rating: '1', review: 'NO' });
    expect(navs).toEqual([GOOGLE]);
    expect(panel).toBeNull();
  });

  test('redirectWhen without a redirect (impossible after validation) never navigates', async () => {
    const { navs, panel } = await submitWith({ message: 'x', redirectWhen: AND }, { rating: '5', review: 'YES' });
    expect(navs).toEqual([]);
    expect(panel).not.toBeNull();
  });
});
