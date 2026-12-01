/**
 * tests/leadChannelDialogs.test.js — the lead-channel select on the entry
 * dialogs (public/scripts.js: ycLeadChannel, newContact, NewCaseForm), in
 * jsdom over the REAL scripts.js (tests/newContactExistingCheck.test.js is
 * the harness).
 *
 *   - a configured channel field → the row appears with the field's label
 *     and options (escaped), first choice "Not set"
 *   - no field configured, or the lookup failing → the row stays hidden and
 *     nothing is posted
 *   - a chosen channel is posted AFTER the case exists, with its id; no
 *     choice → no post; a client-only add (no case) → no post
 *   - a failed channel save never fails the dialog
 *
 *   npx jest tests/leadChannelDialogs.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const SCRIPTS = fs.readFileSync(path.join(__dirname, '..', 'public/scripts.js'), 'utf8');
const DOMS = [];
afterEach(() => DOMS.splice(0).forEach((d) => { try { d.window.close(); } catch (_) { /* noop */ } }));
const tick = (w, ms = 20) => new Promise((r) => w.setTimeout(r, ms));

const FIELD = { key: 'cf_intake_channel', label: 'Intake <channel>', options: [{ value: 'phone', label: 'Phone call' }, { value: 'walk_in', label: 'Walk-in & <b>' }] };

function boot({ field = FIELD, fieldFails = false, saveFails = false } = {}) {
  const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', { url: 'https://app.4lsg.com/index.html', runScripts: 'dangerously' });
  DOMS.push(dom);
  const { window } = dom;
  const calls = [];
  window.apiSend = async (url, method, body) => {
    calls.push({ url, method, body });
    if (url.startsWith('/api/calendar-types/options')) return { status: 'success', data: [] };
    if (url.startsWith('/api/contact-lookup')) return { status: 'success', matches: [], summary: {} };
    if (url === '/api/leads/channel-field') { if (fieldFails) throw new Error('down'); return { status: 'success', field }; }
    if (url === '/api/leads/channel') { if (saveFails) throw new Error('refused'); return { status: 'success', stamped: true, channel: body.value }; }
    if (url === '/api/intake/contact') return { id: 77, status: 'success', name: 'Jane Doe', action: 'created' };
    if (url === '/api/intake/case') return { id: 'AB12', status: 'success' };
    return { status: 'success' };
  };
  window.firmData = {
    users: [{ user: 1, user_name: 'Stuart', does_appts: 1 }],
    settings: { case_types: { Bankruptcy: ['Chapter 7'] } },
    currentUser: { user: 1 },
  };
  const swal = {};
  window.Swal = {
    mixin: () => ({ fire: () => {} }),
    isLoading: () => false,
    showValidationMessage: (m) => { swal.validation = m; },
    resetValidationMessage: () => { swal.validation = null; },
    getConfirmButton: () => null,
    close: () => {},
    fire: (cfg) => {
      swal.last = cfg;
      window.document.body.innerHTML = `<div class="swal2-popup">${cfg.html || ''}</div>`;
      if (cfg.didOpen) cfg.didOpen();
      return new Promise(() => {});
    },
  };
  window.console.warn = () => {};   // the helper warns on a failed save
  window.eval(SCRIPTS + '\n;window.E = E;');
  return { window, calls, swal };
}
const E = (w, id) => w.document.getElementById(id);
const order = (calls) => calls.filter((c) => c.method === 'POST').map((c) => c.url);
const channelPosts = (calls) => calls.filter((c) => c.url === '/api/leads/channel');

async function client(opts, { type = 'Bankruptcy', channel } = {}) {
  const t = boot(opts);
  t.window.newContact();
  await tick(t.window);
  E(t.window, 'NCName').value = 'Jane Doe';
  E(t.window, 'NCPhone').value = '(555) 555-1212';
  E(t.window, 'NCType').value = type;
  E(t.window, 'NCType').dispatchEvent(new t.window.Event('change'));
  if (channel != null) E(t.window, 'NCChannel').value = channel;
  return t;
}

describe('New Client', () => {
  test('a configured field shows the row with its label and options, escaped', async () => {
    const { window } = await client();
    expect(E(window, 'NCChannelRow').style.display).toBe('');
    expect(E(window, 'NCChannelRow').querySelector('label').textContent).toBe('Intake <channel>');
    expect([...E(window, 'NCChannel').options].map((o) => [o.value, o.textContent])).toEqual(
      [['', 'Not set'], ['phone', 'Phone call'], ['walk_in', 'Walk-in & <b>']]);
    expect(E(window, 'NCChannel').querySelector('b')).toBeNull();
  });

  test('the chosen channel is posted after the case exists, with its id', async () => {
    const { calls, swal } = await client({}, { channel: 'phone' });
    expect(await swal.last.preDeny()).not.toBe(false);
    expect(order(calls)).toEqual(['/api/intake/contact', '/api/intake/case', '/api/leads/channel']);
    expect(channelPosts(calls)[0].body).toEqual({ case_id: 'AB12', value: 'phone' });
  });

  test('no choice, or a client added without a case → nothing posted', async () => {
    const a = await client();
    await a.swal.last.preDeny();
    expect(channelPosts(a.calls)).toEqual([]);
    const b = await client({}, { type: '', channel: 'phone' });
    expect(await b.swal.last.preConfirm()).not.toBe(false);
    expect(order(b.calls)).toEqual(['/api/intake/contact']);
  });

  test('no field configured, or the lookup failing → the row stays hidden', async () => {
    for (const opts of [{ field: null }, { fieldFails: true }]) {
      const { window, calls, swal } = await client(opts);
      expect(E(window, 'NCChannelRow').style.display).toBe('none');
      await swal.last.preDeny();
      expect(channelPosts(calls)).toEqual([]);
    }
  });

  test('a failed channel save never fails the dialog', async () => {
    const { calls, swal } = await client({ saveFails: true }, { channel: 'phone' });
    const out = await swal.last.preDeny();
    expect(out).toMatchObject({ type: 'case', caseData: { id: 'AB12' } });
    expect(swal.validation == null).toBe(true);
    expect(channelPosts(calls)).toHaveLength(1);
  });

  test('a contact-only dialog has no channel row at all', async () => {
    const t = boot();
    t.window.newContact({ contactOnly: true });
    await tick(t.window);
    expect(E(t.window, 'NCChannelRow')).toBeNull();
  });
});

describe('New Case', () => {
  async function newCase(opts, channel) {
    const t = boot(opts);
    t.window.NewCaseForm({ primary_contact_id: 5, primary_contact_name: 'Ann Lee' });
    await tick(t.window);
    E(t.window, 'ncf-type').value = 'Bankruptcy';
    E(t.window, 'ncf-type').dispatchEvent(new t.window.Event('change'));
    if (channel != null) E(t.window, 'ncf-channel').value = channel;
    return t;
  }

  test('row shown from the field; the choice is posted after the case is created', async () => {
    const { window, calls, swal } = await newCase({}, 'walk_in');
    expect(E(window, 'ncf-channel-wrap').style.display).toBe('');
    expect(E(window, 'ncf-channel-wrap').querySelector('label').textContent).toBe('Intake <channel>');
    expect(await swal.last.preConfirm()).toEqual({ data: { id: 'AB12', status: 'success' } });
    expect(order(calls)).toEqual(['/api/intake/case', '/api/leads/channel']);
    expect(channelPosts(calls)[0].body).toEqual({ case_id: 'AB12', value: 'walk_in' });
  });

  test('hidden without a field; no choice → no post; a failed save still returns the case', async () => {
    const none = await newCase({ field: null });
    expect(E(none.window, 'ncf-channel-wrap').style.display).toBe('none');
    await none.swal.last.preConfirm();
    expect(channelPosts(none.calls)).toEqual([]);

    const unset = await newCase();
    await unset.swal.last.preConfirm();
    expect(channelPosts(unset.calls)).toEqual([]);

    const bad = await newCase({ saveFails: true }, 'phone');
    expect(await bad.swal.last.preConfirm()).toEqual({ data: { id: 'AB12', status: 'success' } });
  });
});
