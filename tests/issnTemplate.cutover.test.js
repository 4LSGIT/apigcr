// tests/issnTemplate.cutover.test.js
//
/**
 * ISS form cutover (2026-12-01): case.html's ISSN tab renders form template
 * `issn` through /forms/render.html instead of the hand-built
 * public/forms/issn.html. The published definition is recorded at
 * ref/migrations/2026-12-02_issn_template_v4.json; this boots render.html for
 * real in jsdom with that record (real yc-forms.js, _yc_hook_util.js and
 * vehicle_value.js through a ResourceLoader; apiSend stubbed).
 *
 * What must not regress in the template's per-form code:
 *   - the 2026-10-27 co-debtor rule (tests/issnCodebtor.test.js pins the same
 *     for issn.html): the holder lookup asks for active holders only; every
 *     create sends duplicate=duplicate; a held phone/email is sent blank and
 *     staff are told; a failed lookup creates nothing (fail closed);
 *   - the primary contact's middle name is sent even when blank;
 *   - the vehicle value wizard is wired onto vehicle rows from the shared
 *     hook file (the definition carries a loader, not the wizard).
 * And case.html must point at the template.
 *
 *   npx jest tests/issnTemplate.cutover.test.js
 */

'use strict';

const fs   = require('fs');
const path = require('path');
const { JSDOM, ResourceLoader } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const RENDER_HTML = read('public/forms/render.html');
const SERVED = {
  '/js/yc-forms.js': read('public/js/yc-forms.js'),
  '/forms/hooks/_yc_hook_util.js': read('public/forms/hooks/_yc_hook_util.js'),
  '/forms/hooks/vehicle_value.js': read('public/forms/hooks/vehicle_value.js'),
};
const DEF = JSON.parse(read('ref/migrations/2026-12-02_issn_template_v4.json'));
const svc = require(path.join(ROOT, 'services/formTemplateService.js'));

class Loader extends ResourceLoader {
  fetch(url) {
    const p = new URL(url).pathname;
    if (SERVED[p]) return Promise.resolve(Buffer.from(SERVED[p]));
    if (p.startsWith('/forms/hooks/')) return Promise.reject(new Error('404 ' + p));
    return Promise.resolve(Buffer.from(''));
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const DOMS = [];
afterEach(() => DOMS.splice(0).forEach((d) => { try { d.window.close(); } catch (_) { /* noop */ } }));

const DEBTOR = { relate_type: 'Primary', contact_id: 41, contact_name: 'John Doe', contact_fname: 'John', contact_mname: 'Q', contact_lname: 'Doe' };

async function boot({ matches = [], lookupFails = false, submitted = null } = {}) {
  const calls = []; const toasts = [];
  const apiSend = async (url, method, body) => {
    calls.push({ url, method, body });
    if (url.startsWith('/api/form-templates/render/')) return { status: 'success', title: 'ISSN', link_type: 'case', schema_version: 3, definition: DEF };
    if (url.startsWith('/api/cases/') && method === 'GET') return { case: { case_id: 'CASE0001', case_number: '26-40001' }, clients: [DEBTOR] };
    if (url.startsWith('/api/forms/latest')) return { submitted, draft: null };
    if (url === '/resolve') return { status: 'success', text: (body && body.text) || '', unresolved: [] };
    if (url.startsWith('/api/contact-lookup')) {
      if (lookupFails) throw new Error('lookup down');
      return { status: 'success', matches, summary: {} };
    }
    if (url === '/api/intake/contact') return { id: 77, contact_id: 77, status: 'success', action: 'created' };
    return { status: 'success' };
  };
  const dom = new JSDOM(RENDER_HTML, {
    url: 'https://app.4lsg.com/forms/render.html?form_key=issn&case_id=CASE0001',
    runScripts: 'dangerously', resources: new Loader(), pretendToBeVisual: true,
    beforeParse(window) {
      if (!window.CSS) window.CSS = { escape: (v) => String(v).replace(/[^a-zA-Z0-9_ -￿-]/g, (ch) => '\\' + ch) };
      window.apiSend = apiSend;
      window.Swal = { fire: (o) => { toasts.push(o); return Promise.resolve({}); } };
    },
  });
  DOMS.push(dom);
  const w = dom.window;
  for (let i = 0; i < 400; i++) {
    const fatal = w.document.querySelector('.ycr-fatal');
    if (fatal) throw new Error('fatal: ' + fatal.textContent);
    const ov = w.document.querySelector('.yc-loading-overlay');
    if (w.ycForm && ov && ov.style.display === 'none') break;
    await sleep(10);
  }
  if (!w.ycForm) throw new Error('never initialized');
  await sleep(80);
  return { w, calls, toasts };
}

function fillCodebtor(w, { phone = '(313) 555-0100', email = 'jane@example.com' } = {}) {
  const q = (n) => w.document.querySelector(`[name="${n}"]`);
  w.document.querySelector('[name="is_codebtor"][value="Yes"]').checked = true;
  q('cd_fname').value = 'Jane';
  q('cd_lname').value = 'Doe';
  q('cd_phone').value = phone;
  q('cd_email').value = email;
  q('cd_ssn').value = '123-45-6789';
}
const intakePosts = (calls) => calls.filter((c) => c.url === '/api/intake/contact');
const lookups     = (calls) => calls.filter((c) => c.url.startsWith('/api/contact-lookup'));

describe('ISSN template record', () => {
  test('validates, carries code, and the code holds a loader rather than the wizard', () => {
    expect(() => svc.validateDefinition(DEF)).not.toThrow();
    expect(DEF.code.length).toBeLessThan(16000);
    expect(DEF.code).toContain("loadHook('vehicle_value.js', 'ycVehicleValue')");
    // The form, not the shared file, names its fields / site / default state.
    expect(DEF.code).toContain('VV.wire(form, veh, VEHICLE_VALUE)');
    expect(DEF.code).toMatch(/defaultState: 'MI'/);
    expect(DEF.code).not.toContain('vpic.nhtsa');
    expect(DEF.hooks == null).toBe(true);
  });

  test('case.html renders the template, not the hand-built page', () => {
    const CASE = read('public/case.html');
    expect(CASE).not.toMatch(/\.src\s*=\s*`\/?forms\/issn\.html/);   // a comment may still name the old page
    expect(CASE.match(/\/forms\/render\.html\?form_key=issn&case_id=/g)).toHaveLength(2);
  });
});

describe('ISSN template: co-debtor create (same rule as issn.html)', () => {
  test('a phone the debtor holds is left off; always duplicate=duplicate; staff told', async () => {
    const { w, calls, toasts } = await boot({
      matches: [{ contact_id: 41, contact_name: 'John Doe', matched_by_phone: { source: 'child_active' }, matched_by_email: null }],
    });
    fillCodebtor(w);
    await w.ycHooks.onSave(w.ycForm, {});

    expect(lookups(calls).map((c) => [c.method, c.body])).toEqual([['GET', {
      include_ended: 'false', include_legacy_secondary: 'false', phone: '3135550100', email: 'jane@example.com',
    }]]);
    expect(intakePosts(calls).map((c) => c.body)).toEqual([expect.objectContaining({
      firstName: 'Jane', lastName: 'Doe', phone: '', email: 'jane@example.com', duplicate: 'duplicate', contact_ssn: '123456789',
    })]);
    expect(calls.find((c) => c.url === '/api/cases/CASE0001/contacts').body).toEqual({ contact_id: 77, relate_type: 'Secondary' });
    expect(toasts.map((t) => t.text)).toEqual(['Left off the shared phone (John Doe has it).']);
    expect(w.document.querySelector('[name="cd_contact_id"]').value).toBe('77');
    expect(w.document.querySelector('[name="cd_id"]').value).toBe('77');
  });

  test('nothing held → both kept, still duplicate=duplicate, no toast', async () => {
    const { w, calls, toasts } = await boot();
    fillCodebtor(w);
    await w.ycHooks.onSave(w.ycForm, {});
    expect(intakePosts(calls)[0].body).toMatchObject({ phone: '3135550100', email: 'jane@example.com', duplicate: 'duplicate' });
    expect(toasts).toEqual([]);
  });

  test('an ended or legacy match is not a holder', async () => {
    const { w, calls } = await boot({
      matches: [{ contact_id: 41, contact_name: 'John Doe', matched_by_phone: { source: 'legacy_primary' }, matched_by_email: { source: 'child_ended' } }],
    });
    fillCodebtor(w);
    await w.ycHooks.onSave(w.ycForm, {});
    expect(intakePosts(calls)[0].body).toMatchObject({ phone: '3135550100', email: 'jane@example.com' });
  });

  test('a failed lookup creates nothing and says so', async () => {
    const { w, calls, toasts } = await boot({ lookupFails: true });
    jest.spyOn(w.console, 'warn').mockImplementation(() => {});
    fillCodebtor(w);
    await w.ycHooks.onSave(w.ycForm, {});
    expect(intakePosts(calls)).toHaveLength(0);
    expect(calls.filter((c) => c.url.startsWith('/api/cases/') && c.method === 'POST')).toHaveLength(0);
    expect(toasts.map((t) => t.title)).toEqual(['Co-debtor not created']);
  });

  test('the primary contact PATCH carries a blank middle name (it can be cleared)', async () => {
    const { w, calls } = await boot();
    w.document.querySelector('[name="client_mname"]').value = '';
    await w.ycHooks.onSave(w.ycForm, {});
    const patch = calls.find((c) => c.url === '/api/contacts/41' && c.method === 'PATCH');
    expect(patch.body).toMatchObject({ contact_fname: 'John', contact_lname: 'Doe', contact_mname: '' });
  });
});

describe('ISSN template: vehicle value wizard', () => {
  test('the shared hook file is loaded and wires one Look up button per vehicle row', async () => {
    const { w } = await boot({ submitted: { id: 1, version: 1, schema_version: 2, updated_at: '2026-11-01T10:00:00.000Z',
      data: { vehicles: [{ ownership: 'Own', make_model: '2019 BMW X3', mileage: '152000' }] } } });
    for (let i = 0; i < 100 && !w.ycVehicleValue; i++) await sleep(10);
    await sleep(30);
    expect(typeof w.ycVehicleValue.wire).toBe('function');
    const rows = w.document.querySelectorAll('#ycRep_vehicles .yc-repeater-item');
    expect(rows).toHaveLength(1);
    expect(rows[0].querySelectorAll('.vv-btn')).toHaveLength(1);
    expect(rows[0].querySelector('[name="vehicle_year"]')).not.toBeNull();
    expect(rows[0].querySelector('[name="value_basis"]')).not.toBeNull();
    w.document.querySelector('.yc-repeater-add[data-repeater="vehicles"]').click();
    await sleep(30);
    expect(w.document.querySelectorAll('#ycRep_vehicles .vv-btn')).toHaveLength(2);
    expect(w.ycForm.isDirty()).toBe(true);    // the added row, not the buttons
  });

  test('wiring the wizard leaves a freshly loaded form clean', async () => {
    const { w } = await boot({ submitted: { id: 1, version: 1, schema_version: 2, updated_at: '2026-11-01T10:00:00.000Z',
      data: { vehicles: [{ ownership: 'Own', make_model: '2019 BMW X3' }] } } });
    for (let i = 0; i < 100 && !w.ycVehicleValue; i++) await sleep(10);
    await sleep(30);
    expect(w.ycForm.isDirty()).toBe(false);
  });
});
