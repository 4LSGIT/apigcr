// tests/newContactExistingCheck.test.js
//
/**
 * newContact's existing-contact check (public/scripts.js), booted for real in
 * jsdom with a stub shell + stub Swal (same boot as
 * tests/unifiedEventsU2b.pickers.test.js).
 *
 * The bug it replaces: the dialog POSTed /api/intake/contact without the
 * duplicate flag, so a single phone/email match took intake's find-and-UPDATE
 * path and overwrote the matched contact's name (a spouse on a shared phone
 * got renamed).
 *
 * Asserts:
 *   - before creating, the phone/email go through GET /api/contact-lookup;
 *     every create sends duplicate=duplicate (never the update path);
 *   - a match stops the submit and lists the contact; submitting again
 *     without choosing still writes nothing;
 *   - "Use" → no contact write at all; the case attaches to the matched id;
 *   - "Create a separate new contact" → intake with duplicate=duplicate;
 *   - editing the phone after choosing asks again;
 *   - a failed lookup fails closed;
 *   - prefill.checked (the orphan-adopt create-new): that value is not looked
 *     up again, any other phone/email still is, and the box offers no "Use";
 *   - contactOnly renders no case controls and never creates a case.
 *   - same-name hint (GET /api/contact-lookup/by-name): stops the submit ONCE
 *     per name and lists the namesakes with their cases; Add again creates;
 *     "Use" on one writes no contact and says the typed phone/email are not
 *     added; a failed name lookup never blocks; a contact already listed by
 *     phone/email isn't listed again; editing the name asks again; using an
 *     existing contact skips the name lookup.
 *
 * Run:  npx jest tests/newContactExistingCheck.test.js
 */

'use strict';

const fs   = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT    = path.join(__dirname, '..');
const SCRIPTS = fs.readFileSync(path.join(ROOT, 'public/scripts.js'), 'utf8');

const DOMS = [];
afterEach(() => DOMS.splice(0).forEach((d) => { try { d.window.close(); } catch (_) { /* noop */ } }));
const tick = (w, ms = 20) => new Promise((r) => w.setTimeout(r, ms));

const JOHN = { contact_id: 41, contact_name: 'John Doe', matched_by_phone: { source: 'child_active' }, matched_by_email: null };

function boot({ matches = [], lookupFails = false, caseFailsOnce = false, nameMatches = [], nameFails = false } = {}) {
  const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', { url: 'https://app.4lsg.com/index.html', runScripts: 'dangerously' });
  DOMS.push(dom);
  const { window } = dom;
  const calls = [];
  window.apiSend = async (url, method, body) => {
    calls.push({ url, method, body });
    if (url.startsWith('/api/calendar-types/options')) return { status: 'success', data: [] };
    if (url.startsWith('/api/contact-lookup/by-name')) {
      if (nameFails) throw new Error('name lookup down');
      return { status: 'success', matches: typeof nameMatches === 'function' ? nameMatches(body) : nameMatches };
    }
    if (url.startsWith('/api/contact-lookup')) {
      if (lookupFails) throw new Error('lookup down');
      return { status: 'success', matches, summary: {} };
    }
    if (url === '/api/intake/contact') return { id: 77, status: 'success', name: 'Jane Doe', action: 'created' };
    if (url === '/api/intake/case') {
      if (caseFailsOnce) { caseFailsOnce = false; throw new Error('case step failed'); }
      return { id: 'AB12', status: 'success', case_relate: 1 };
    }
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
    close: () => {},
    fire: (cfg) => {
      swal.last = cfg;
      window.document.body.innerHTML = `<div class="swal2-popup">${cfg.html || ''}</div>`;
      if (cfg.didOpen) cfg.didOpen();
      return new Promise(() => {});   // never resolves — the dialog stays open
    },
  };
  window.eval(SCRIPTS + '\n;window.E = E;');
  return { window, calls, swal };
}

const E = (w, id) => w.document.getElementById(id);
const posts = (calls, url) => calls.filter((c) => c.url === url && c.method === 'POST');
const lookups = (calls) => calls.filter((c) => c.url === '/api/contact-lookup');
const nameLookups = (calls) => calls.filter((c) => c.url === '/api/contact-lookup/by-name');

async function open(opts, prefill) {
  const t = boot(opts);
  t.window.newContact(prefill);
  await tick(t.window);
  E(t.window, 'NCName').value = 'Jane Doe';
  E(t.window, 'NCPhone').value = '(555) 555-1212';
  E(t.window, 'NCType').value = 'Bankruptcy';
  E(t.window, 'NCType').dispatchEvent(new t.window.Event('change'));
  return t;
}
const click = (w, sel) => w.document.querySelector(`#NCMatch ${sel}`).click();

describe('newContact existing-contact check', () => {
  test('nothing on file → lookup by phone, create with duplicate=duplicate', async () => {
    const { calls, swal } = await open();
    const out = await swal.last.preDeny();
    expect(out).not.toBe(false);
    expect(lookups(calls).map((c) => c.body)).toEqual([{ phone: '5555551212' }]);
    expect(posts(calls, '/api/intake/contact')[0].body).toMatchObject({ name: 'Jane Doe', phone: '5555551212', duplicate: 'duplicate' });
    expect(posts(calls, '/api/intake/case')[0].body).toMatchObject({ contact_id: 77, case_type: 'Bankruptcy' });
  });

  test('a match stops the submit, lists the contact, and writes nothing until a choice', async () => {
    const { window, calls, swal } = await open({ matches: [JOHN] });
    expect(await swal.last.preDeny()).toBe(false);
    expect(swal.validation).toMatch(/already on file/);
    const box = E(window, 'NCMatch');
    expect(box.style.display).toBe('');
    expect(box.textContent).toMatch(/John Doe/);
    expect(box.textContent).toMatch(/#41 · same phone/);
    expect(await swal.last.preConfirm()).toBe(false);          // again, no choice
    expect(posts(calls, '/api/intake/contact')).toHaveLength(0);
    expect(posts(calls, '/api/intake/case')).toHaveLength(0);
  });

  test('Use → no contact write; the case attaches to the matched contact', async () => {
    const { window, calls, swal } = await open({ matches: [JOHN] });
    await swal.last.preDeny();
    click(window, 'button[data-nc="use"][data-id="41"]');
    expect(E(window, 'NCMatch').textContent).toMatch(/Using John Doe as-is/);
    const out = await swal.last.preDeny();
    expect(posts(calls, '/api/intake/contact')).toHaveLength(0);
    expect(posts(calls, '/api/intake/case')[0].body).toMatchObject({ contact_id: 41 });
    expect(out.contactData).toMatchObject({ id: 41, name: 'John Doe', action: 'existing' });
  });

  test('Use on the client path hands back the existing contact to open', async () => {
    const { window, calls, swal } = await open({ matches: [JOHN] });
    E(window, 'NCType').value = '';
    await swal.last.preConfirm();
    click(window, 'button[data-nc="use"]');
    const out = await swal.last.preConfirm();
    expect(out).toMatchObject({ type: 'client', data: { id: 41, name: 'John Doe', status: 'success' } });
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);
  });

  test('Create separately → intake with duplicate=duplicate', async () => {
    const { window, calls, swal } = await open({ matches: [JOHN] });
    await swal.last.preDeny();
    click(window, 'button[data-nc="separate"]');
    await swal.last.preDeny();
    expect(posts(calls, '/api/intake/contact')[0].body).toMatchObject({ duplicate: 'duplicate' });
    expect(posts(calls, '/api/intake/case')[0].body).toMatchObject({ contact_id: 77 });
  });

  test('editing the phone after choosing asks again', async () => {
    const { window, calls, swal } = await open({ matches: [JOHN] });
    await swal.last.preDeny();
    click(window, 'button[data-nc="use"]');
    E(window, 'NCPhone').value = '(555) 555-0000';
    expect(await swal.last.preDeny()).toBe(false);
    expect(lookups(calls).map((c) => c.body)).toEqual([{ phone: '5555551212' }, { phone: '5555550000' }]);
    expect(E(window, 'NCMatch').textContent).not.toMatch(/Using/);
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);
  });

  test('a failed lookup fails closed', async () => {
    const { calls, swal } = await open({ lookupFails: true });
    expect(await swal.last.preDeny()).toBe(false);
    expect(swal.validation).toMatch(/Couldn't check/);
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);
  });

  test('contactOnly: no case rows, no Add & Open Case, never a case', async () => {
    const { window, calls, swal } = boot();
    window.newContact({ contactOnly: true, case_type: 'Bankruptcy' });
    await tick(window);
    expect(E(window, 'NCType')).toBeNull();
    expect(E(window, 'NCSubtypeRow')).toBeNull();
    expect(E(window, 'NCApptOn')).toBeNull();
    expect(swal.last.showDenyButton).toBe(false);
    E(window, 'NCName').value = 'Jane Doe';
    E(window, 'NCPhone').value = '(555) 555-1212';
    const out = await swal.last.preConfirm();
    expect(out).toMatchObject({ type: 'client', data: { id: 77 } });
    expect(posts(calls, '/api/intake/case')).toHaveLength(0);
  });

  test('without contactOnly the case controls are there', async () => {
    const { window, swal } = boot();
    window.newContact();
    await tick(window);
    expect(E(window, 'NCType')).not.toBeNull();
    expect(E(window, 'NCApptOn')).not.toBeNull();
    expect(swal.last.showDenyButton).toBe(true);
  });

  test('an edit between the lookup and the choice drops the list and looks again', async () => {
    const { window, calls, swal } = await open({ matches: [JOHN] });
    await swal.last.preDeny();                                // looked up 555-555-1212
    E(window, 'NCPhone').value = '(555) 555-0000';            // edited BEFORE choosing
    click(window, 'button[data-nc="separate"]');
    expect(swal.validation).toMatch(/changed/);
    expect(E(window, 'NCMatch').style.display).toBe('none');
    expect(await swal.last.preDeny()).toBe(false);            // re-checks the new value
    expect(lookups(calls).map((c) => c.body)).toEqual([{ phone: '5555551212' }, { phone: '5555550000' }]);
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);
  });

  test('a retry after a failed case step reuses the contact it created', async () => {
    const { calls, swal } = await open({ caseFailsOnce: true });
    expect(await swal.last.preDeny()).toBe(false);            // contact made, case threw
    expect(swal.validation).toMatch(/case step failed/);
    expect(await swal.last.preDeny()).not.toBe(false);        // retry
    expect(posts(calls, '/api/intake/contact')).toHaveLength(1);
    expect(posts(calls, '/api/intake/case').map((c) => c.body.contact_id)).toEqual([77, 77]);
  });

  test('a former/legacy match says "had", and only a live one warns it moves', async () => {
    const FORMER = { contact_id: 52, contact_name: 'Old Owner', matched_by_phone: { source: 'child_ended' }, matched_by_email: null };
    let { window, swal } = await open({ matches: [FORMER] });
    await swal.last.preDeny();
    expect(E(window, 'NCMatch').textContent).toMatch(/#52 · had this phone/);
    expect(E(window, 'NCMatch').textContent).not.toMatch(/takes over/);

    ({ window, swal } = await open({ matches: [FORMER, JOHN] }));
    await swal.last.preDeny();
    expect(E(window, 'NCMatch').textContent).toMatch(/#41 · same phone/);
    expect(E(window, 'NCMatch').textContent).toMatch(/takes over/);
  });

  test('a checked value is not looked up again', async () => {
    const { calls, swal } = await open({ matches: [JOHN] }, { checked: { phone: '555-555-1212' } });
    expect(await swal.last.preDeny()).not.toBe(false);
    expect(lookups(calls)).toHaveLength(0);
    expect(posts(calls, '/api/intake/contact')[0].body).toMatchObject({ phone: '5555551212', duplicate: 'duplicate' });
  });

  test('checked: a phone/email added in the dialog is still checked, and there is no "Use"', async () => {
    const MAIL = { contact_id: 41, contact_name: 'John Doe', matched_by_phone: null, matched_by_email: { source: 'child_active' } };
    const { window, calls, swal } = await open({}, { checked: { email: 'Ann@New.test' } });
    E(window, 'NCEmail').value = ' ann@new.TEST ';           // the checked value, any case
    expect(await swal.last.preDeny()).not.toBe(false);
    expect(lookups(calls).map((c) => c.body)).toEqual([{ phone: '5555551212' }]);   // only the phone

    const t = await open({ matches: [MAIL] }, { checked: { phone: '5555550000' } });
    E(t.window, 'NCEmail').value = 'john@doe.test';            // added here; the phone isn't the checked one either
    expect(await t.swal.last.preDeny()).toBe(false);
    expect(lookups(t.calls).map((c) => c.body)).toEqual([{ phone: '5555551212', email: 'john@doe.test' }]);
    const box = E(t.window, 'NCMatch');
    expect(box.textContent).toMatch(/#41 · same email/);
    expect(box.textContent).toMatch(/takes over/);
    expect(box.querySelector('button[data-nc="use"]')).toBeNull();
    expect(posts(t.calls, '/api/intake/contact')).toHaveLength(0);
    click(t.window, 'button[data-nc="separate"]');
    expect(await t.swal.last.preDeny()).not.toBe(false);
    expect(posts(t.calls, '/api/intake/contact')[0].body).toMatchObject({ email: 'john@doe.test', duplicate: 'duplicate' });
  });

  // ── Same-name hint ──
  const LEAD = { contact_id: 2835, contact_name: 'Jane Doe', contact_type: 'person', contact_phone: null,
    contact_email: 'jd1965@example.test', case_count: 0, latest_case: null };
  const CLIENT = { contact_id: 4356, contact_name: 'Jane Doe', contact_type: 'Client', contact_phone: '8105550000',
    contact_email: null, case_count: 1,
    latest_case: { case_id: 'YNFT', case_type: 'Bankruptcy', case_subtype: 'Chapter 13', case_status: 'Lead', case_open_date: '2026-12-10' } };

  test('same name on file: stops once, lists the namesakes, Add again creates', async () => {
    const { window, calls, swal } = await open({ nameMatches: [CLIENT, LEAD] });
    expect(await swal.last.preDeny()).toBe(false);
    expect(swal.validation).toMatch(/with this name is already on file/);
    expect(nameLookups(calls).map((c) => c.body)).toEqual([{ name: 'Jane Doe' }]);
    const box = E(window, 'NCMatch');
    expect(box.style.display).toBe('');
    expect(box.textContent).toMatch(/Same name on file/);
    expect(box.textContent).toMatch(/name only — may be someone else/);
    expect(box.textContent).not.toMatch(/Already on file/);
    expect(box.textContent).toMatch(/#4356 · 1 case · latest Chapter 13, Lead, opened 2026-12-10 · \(810\) 555-0000/);
    expect(box.textContent).toMatch(/#2835 · no cases · jd1965@example\.test/);
    expect(posts(calls, '/api/intake/contact')).toHaveLength(0);
    // Add again: no second stop, no second name lookup — the new contact is made
    expect(await swal.last.preDeny()).not.toBe(false);
    expect(nameLookups(calls)).toHaveLength(1);
    expect(posts(calls, '/api/intake/contact')[0].body).toMatchObject({ name: 'Jane Doe', duplicate: 'duplicate' });
    expect(posts(calls, '/api/intake/case')[0].body).toMatchObject({ contact_id: 77 });
  });

  test('Use on a namesake → no contact write, case on them, and the box says the typed values are not added', async () => {
    const { window, calls, swal } = await open({ nameMatches: [CLIENT, LEAD] });
    await swal.last.preDeny();
    click(window, 'button[data-nc="use"][data-src="name"][data-id="4356"]');
    expect(E(window, 'NCMatch').textContent).toMatch(/Using Jane Doe as-is .*phone\/email typed here are not added/);
    const out = await swal.last.preDeny();
    expect(posts(calls, '/api/intake/contact')).toHaveLength(0);
    expect(posts(calls, '/api/intake/case')[0].body).toMatchObject({ contact_id: 4356 });
    expect(out.contactData).toMatchObject({ id: 4356, action: 'existing' });
  });

  test('a failed name lookup never blocks the add', async () => {
    const { calls, swal } = await open({ nameFails: true });
    expect(await swal.last.preDeny()).not.toBe(false);
    expect(nameLookups(calls)).toHaveLength(1);
    expect(posts(calls, '/api/intake/contact')).toHaveLength(1);
  });

  test('no namesakes → one click creates, as before', async () => {
    const { calls, swal } = await open();
    expect(await swal.last.preDeny()).not.toBe(false);
    expect(nameLookups(calls)).toHaveLength(1);
    expect(posts(calls, '/api/intake/contact')).toHaveLength(1);
  });

  test('a contact already listed by phone/email is not listed again by name', async () => {
    const SAME = { ...LEAD, contact_id: 41, contact_name: 'John Doe' };
    const { window, calls, swal } = await open({ matches: [JOHN], nameMatches: [SAME] });
    await swal.last.preDeny();                                   // phone match stop
    click(window, 'button[data-nc="separate"]');
    expect(await swal.last.preDeny()).not.toBe(false);           // #41 filtered → no name stop
    expect(nameLookups(calls)).toHaveLength(1);
    expect(posts(calls, '/api/intake/contact')).toHaveLength(1);
  });

  test('phone match AND a different namesake: both listed after Create separately', async () => {
    const { window, calls, swal } = await open({ matches: [JOHN], nameMatches: [LEAD] });
    await swal.last.preDeny();
    click(window, 'button[data-nc="separate"]');
    expect(await swal.last.preDeny()).toBe(false);               // the namesake's one stop
    const box = E(window, 'NCMatch');
    expect(box.textContent).toMatch(/Already on file:.*John Doe/s);
    expect(box.textContent).toMatch(/Same name on file:.*#2835/s);
    expect(await swal.last.preDeny()).not.toBe(false);
    expect(posts(calls, '/api/intake/contact')).toHaveLength(1);
  });

  test('using a phone/email match skips the name lookup', async () => {
    const { window, calls, swal } = await open({ matches: [JOHN], nameMatches: [LEAD] });
    await swal.last.preDeny();
    click(window, 'button[data-nc="use"][data-id="41"]');
    expect(await swal.last.preDeny()).not.toBe(false);
    expect(nameLookups(calls)).toHaveLength(0);
    expect(posts(calls, '/api/intake/case')[0].body).toMatchObject({ contact_id: 41 });
  });

  test('editing the name after the hint asks again; a namesake Use is dropped with it', async () => {
    const { window, calls, swal } = await open({ nameMatches: (b) => (b.name === 'Jane Doe' ? [LEAD] : []) });
    await swal.last.preDeny();
    click(window, 'button[data-nc="use"][data-src="name"][data-id="2835"]');
    E(window, 'NCName').value = 'Jane Q Doe';
    expect(await swal.last.preDeny()).not.toBe(false);           // re-checked: no namesake for the new name → created
    expect(nameLookups(calls).map((c) => c.body)).toEqual([{ name: 'Jane Doe' }, { name: 'Jane Q Doe' }]);
    expect(posts(calls, '/api/intake/contact')[0].body).toMatchObject({ name: 'Jane Q Doe' });
  });

  test('a namesake Use dropped by a phone edit shows the namesakes again (never a silent new contact)', async () => {
    const { window, calls, swal } = await open({ nameMatches: [LEAD] });
    await swal.last.preDeny();
    click(window, 'button[data-nc="use"][data-src="name"][data-id="2835"]');
    E(window, 'NCPhone').value = '(555) 555-0000';
    expect(await swal.last.preDeny()).toBe(false);
    expect(swal.validation).toMatch(/with this name is already on file/);
    expect(nameLookups(calls)).toHaveLength(2);
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);
  });

  test('a namesake Use clicked after the name was edited is refused', async () => {
    const { window, calls, swal } = await open({ nameMatches: [LEAD] });
    await swal.last.preDeny();
    E(window, 'NCName').value = 'Janet Doe';
    click(window, 'button[data-nc="use"][data-src="name"][data-id="2835"]');
    expect(swal.validation).toMatch(/name changed/);
    expect(E(window, 'NCMatch').style.display).toBe('none');
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);
  });

  test('a phone edited after the name hint is still checked at the next submit', async () => {
    const t = await open({ nameMatches: [LEAD] });
    await t.swal.last.preDeny();                                  // phone looked up, namesake stop
    E(t.window, 'NCPhone').value = '(555) 555-0000';
    t.window.document.querySelector('#NCMatch button[data-nc="separate"]').click();
    await t.swal.last.preDeny();
    expect(lookups(t.calls).map((c) => c.body)).toEqual([{ phone: '5555551212' }, { phone: '5555550000' }]);
  });
});
