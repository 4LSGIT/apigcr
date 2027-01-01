/**
 * The Booking Manager's Duplicate button: the new-view form, filled in from the
 * row it was pressed on. Driven on the rendered page (jsdom), by clicks.
 *   - the POST carries every field the PATCH of the same untouched view does,
 *     with the new slug — so a field the form gains later is covered too;
 *   - blank slug: refused, nothing sent; nothing is sent by pressing Duplicate;
 *   - the source is never written; its brand survives a failed brands read;
 *   - New View and Edit afterwards carry nothing over from the copy.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');

const HTML = fs.readFileSync(path.join(__dirname, '..', 'public', 'bookingviewsmanager.html'), 'utf8')
  .replace(/<script src=[^>]*><\/script>/g, '').replace(/<link [^>]*>/g, '');
const clone = (x) => JSON.parse(JSON.stringify(x));
const flush = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r)); };

// Every field away from its new-view default.
const FULL = {
  id: 1, slug: 'source', title: 'Source title', subtitle: 'Sub', accent_color: '#123456', logo_url: 'https://x.example/l.png',
  logo_link_url: 'https://x.example', share_image_url: 'https://x.example/s.png', active: 0, appt_type: 'Label', type_key: 'consult',
  platform: 'Zoom', appt_length: 45, granularity_min: 20, buffer_min: 5, min_notice_min: 60, horizon_days: 14, slots_per_day: 4,
  source_tag: 'tag', page_windows: [{ weekday: 1, start: '09:00', end: '12:00' }], provider_mode: 'any_auto', provider_ids: [1, 2],
  identity_mode: 'prefill', collect_note: 1, create_case_type: 'Bankruptcy',
  questions: [{ id: 'q1abcdef', label: 'Why?', type: 'short_text', required: true }],
  sms_consent_mode: 'required', sms_consent_text: 'I agree.', confirm_template: 'Hi', confirm_sms: 0, confirm_email: 1, hook_id: 9,
  thankyou_html: '<p>Ta</p>', redirect_url: 'https://x.example/ty', footer_html: '<p>Foot</p>', brand_id: 3, created_at: '2026-12-01T00:00:00Z',
};
const OTHER = { ...FULL, id: 2, slug: 'other', title: 'Other title', active: 1, brand_id: null, slots_per_day: null, questions: null };

let w;
afterEach(() => w.close());
async function boot({ brandsFail = false } = {}) {
  const sent = [];
  w = new JSDOM(HTML, { runScripts: 'dangerously', url: 'https://app.test/bookingviewsmanager.html', pretendToBeVisual: true, virtualConsole: new VirtualConsole(),
    beforeParse(win) {
      win.firmData = { settings: { case_types: { Bankruptcy: [] } }, publicUrl: 'https://firm.example' };
      win.Element.prototype.scrollIntoView = () => {};
      win.apiSend = async (p, method = 'GET', body) => {
        const url = String(p).split('?')[0];
        if (method !== 'GET') { sent.push([method, url, clone(body)]); return { status: 'success', id: 50 }; }
        if (url === '/api/booking-views') return { views: clone([FULL, OTHER]) };
        if (url === '/api/booking-views/providers') return { providers: [{ id: 1, name: 'Pat' }, { id: 2, name: 'Lee' }] };
        if (url === '/api/calendar-types') return { data: [{ type_key: 'consult', label: 'Consult' }] };
        if (url === '/api/hooks') return { hooks: [{ id: 9, name: 'H', slug: 'h', active: 1 }] };
        if (url === '/api/brands') { if (brandsFail) throw new Error('down'); return { brands: [{ id: 3, name: 'B', active: 0 }] }; }
        return {};
      };
    } }).window;
  await flush();
  const $ = (s) => w.document.querySelector(s);
  const click = async (s) => { $(s).dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true })); await flush(); };
  return { sent, $, click, duplicate: (id) => click(`tr[data-id="${id}"] button[data-action=duplicate]`), edit: (id) => click(`tr[data-id="${id}"] td`),
    save: () => click('#f-save'), err: () => ($('#modal-err').classList.contains('show') ? $('#modal-err').textContent : null) };
}

test('opens the new-view form filled in, slug blank, and sends nothing', async () => {
  const t = await boot();
  await t.duplicate(1);
  expect(t.$('#modal-backdrop').classList.contains('open')).toBe(true);
  expect(t.$('#modal-title').textContent).toBe('New Booking View — copy of source');
  expect([t.$('#f-slug').value, t.$('#f-title').value, t.$('#f-slots-per-day').value]).toEqual(['', 'Source title', '4']);
  expect(t.$('#f-addresses').textContent).toMatch(/^Save the view first\./);
  expect(w.document.activeElement.id).toBe('f-slug');
  expect(t.sent).toEqual([]);
  await t.save();
  expect([t.err(), t.sent]).toEqual(['Slug is required.', []]);
});

test.each([[1], [2]])('view %i: one POST with everything a save of the source itself carries, and the new slug', async (id) => {
  const t = await boot();
  await t.edit(id);
  await t.save();
  await t.duplicate(id);
  t.$('#f-slug').value = 'the-copy';
  await t.save();
  expect(t.err()).toBeNull();
  const [[m1, u1, patch], [m2, u2, post], ...rest] = t.sent;
  expect([m1, u1, m2, u2, rest]).toEqual(['PATCH', `/api/booking-views/${id}`, 'POST', '/api/booking-views', []]);
  expect(post).toEqual({ ...patch, slug: 'the-copy' });
  const { id: _i, created_at: _c, slug: _s, ...source } = id === 1 ? FULL : OTHER;
  expect(post).toMatchObject({ title: source.title, active: source.active, brand_id: source.brand_id, provider_ids: source.provider_ids,
    hook_id: 9, slots_per_day: source.slots_per_day, create_case_type: 'Bankruptcy', page_windows: source.page_windows });
  expect(Object.keys(source).filter((k) => !(k in post))).toEqual([]);
});

test('the brands could not be read: the copy still says its source\'s brand', async () => {
  const t = await boot({ brandsFail: true });
  await t.duplicate(1);
  t.$('#f-slug').value = 'the-copy';
  await t.save();
  expect(t.sent[0][2].brand_id).toBe(3);
  await t.click('#new-btn');   // and a plain new view after it does not
  Object.entries({ slug: 'n', title: 'N', 'appt-type': 'L' }).forEach(([k, v]) => { t.$('#f-' + k).value = v; });
  t.$('#f-type-key').value = 'consult';
  t.$('#f-providers input').checked = true;
  await t.save();
  expect(t.err()).toBeNull();
  expect(t.sent[1][2]).not.toHaveProperty('brand_id');
});

test('after a duplicate is closed: New View is blank and Edit saves the view itself', async () => {
  const t = await boot();
  await t.duplicate(1);
  w.closeEditor();
  await t.click('#new-btn');
  expect([t.$('#modal-title').textContent, t.$('#f-title').value, t.$('#f-slots-per-day').value]).toEqual(['New Booking View', '', '']);
  await t.edit(2);
  expect([t.$('#modal-title').textContent, t.$('#f-slug').value]).toEqual(['Edit Booking View — other', 'other']);
  await t.save();
  expect(t.sent.map((s) => s.slice(0, 2))).toEqual([['PATCH', '/api/booking-views/2']]);
});
