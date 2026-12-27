// tests/channelsPhone.pane.test.js
//
/**
 * public/mailboxAdmin.html (Channels), the Phone lines tab: the real page in
 * jsdom over a stand-in for the shell's apiSend, driven by pressing what is
 * drawn. Lines are shaped as mailboxService.listLinesFor answers, stored rows
 * and providers as GET /api/phone-lines/admin does (routes/api.phoneLines.js,
 * services/adapters/phone/). Access itself: tests/channelEveryone.pane.test.js,
 * tests/phoneSPH.pane.test.js; Do-not-transcribe: tests/commsNoTranscribe.pane.test.js.
 *
 *   - the page opens on Mailboxes; the lines are read, without the password,
 *     when their tab is opened, and nothing on /admin until a change is started;
 *   - every read, good, empty or failed, is what is shown from then on;
 *   - a cancelled password prompt leaves everything as it was and says nothing;
 *   - what is sent is what public/connections.html sent before the lines moved
 *     (SENT below: recorded by driving that page, commit c3cb3fa, the same way);
 *   - connections.html keeps a tab that opens this page.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const pub = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
const DOMS = [];
afterEach(() => { DOMS.splice(0).forEach((d) => d.window.close()); });
const settle = (w) => new Promise((r) => w.setTimeout(r, 40));
const fresh = (v) => JSON.parse(JSON.stringify(v));

const ADMIN = '/api/phone-lines/admin';
const EVIL = '<img src=x onerror="window.pwned=1">';
const LINES = [
  { id: 1, phone_number: '2485592400', display_name: 'Stuart', provider: 'ringcentral', active: true, mms_capable: true, can_read: true, can_send: true, can_manage: true, grant_count: 2, grant_everyone: true, unread: 4 },
  { id: 3, phone_number: '2489655355', display_name: null, provider: 'quo', active: false, mms_capable: false, can_read: true, can_send: true, can_manage: true, grant_count: 1, grant_everyone: false, unread: 0 },
];
const STORED = [
  { id: 1, phone_number: '2485592400', display_name: 'Stuart', provider: 'ringcentral', provider_id: null, credential_id: 11, active: 1, mms_capable: 1, credential_name: 'RC', credential_type: 'oauth2' },
  { id: 3, phone_number: '2489655355', display_name: null, provider: 'quo', provider_id: 'PN3', credential_id: 12, active: 0, mms_capable: 0, credential_name: 'Quo', credential_type: 'api_key' },
];
const PROVIDERS = {
  ringcentral: { displayName: 'RingCentral', capabilities: { sms: true, mms: true }, credentialRequirements: { type: 'oauth2', oauth_status: 'connected' }, formHints: { provider_id: { help: 'Extension ID.' } } },
  quo: { displayName: 'Quo', capabilities: { sms: true, mms: false }, credentialRequirements: { type: 'api_key' }, formHints: { provider_id: { help: 'OpenPhone number ID.' } } },
};
const CREDS = [
  { id: 11, name: 'RC', type: 'oauth2', oauth_status: 'connected' }, { id: 12, name: 'Quo', type: 'api_key', oauth_status: null },
  { id: 13, name: 'Lapsed', type: 'oauth2', oauth_status: 'failed' }, { id: 14, name: 'Other key', type: 'api_key', oauth_status: null },
];

const refusal = (status, message, body = {}) => Object.assign(new Error(message), { name: 'ApiError', status, body });
/** What the shell's apiSend throws when its password prompt is cancelled. */
const cancelled = () => refusal(401, 'Elevation required — confirm your password to use superuser tools.', { code: 'elevation_required' });

async function boot({ html = pub('mailboxAdmin.html'), libs = ['js/mailboxColor.js', 'js/channelAccess.js'], tab = '#tab-phones', shell = {} } = {}) {
  const dom = new JSDOM('<!DOCTYPE html><html><head></head><body></body></html>', { url: 'https://app.example/pane.html', runScripts: 'dangerously', pretendToBeVisual: true });
  DOMS.push(dom);
  const { window } = dom; const doc = window.document;
  window.firmData = { currentUser: { user: 6, user_auth: 'authorized', roles: 'su' } };
  // S.on['METHOD url'](body): answers instead, or throws
  const S = { lines: LINES, managed: [], stored: STORED, creds: CREDS, on: {} };
  const calls = []; const errors = [];
  Object.assign(window, shell);
  window.apiSend = async (url, method = 'GET', body = null) => {
    const m = method.toUpperCase();
    calls.push([m, url, body == null ? null : JSON.stringify(body)]);
    if (S.on[`${m} ${url}`]) return S.on[`${m} ${url}`](body);
    if (url === '/api/mailboxes') return { viewer: { su: true }, mailboxes: [] };
    if (url === '/api/mail-provider') return { provider: null };
    if (url === '/api/users') return { users: [] };
    if (url === '/api/email-credentials') return { email_credentials: [] };
    if (url === '/api/phone-lines/readable') return fresh({ viewer: { su: true }, lines: S.lines, unread_total: 4, managed_lines: S.managed });
    if (url === '/api/credentials' || url === '/api/credentials?system=1') return { credentials: fresh(S.creds) };
    if (url === ADMIN && m === 'GET') return fresh({ status: 'success', phone_lines: S.stored, providers: PROVIDERS });
    if (url.startsWith(ADMIN)) return { status: 'success' };
    throw new Error(`not modelled: ${m} ${url}`);
  };
  window.addEventListener('error', (e) => errors.push(String(e.error || e.message)));
  window.addEventListener('unhandledrejection', (e) => errors.push(String(e.reason)));
  const D = window.HTMLDialogElement.prototype;
  if (!D.showModal) D.showModal = function () { this.setAttribute('open', ''); };
  if (!D.close) D.close = function () { this.removeAttribute('open'); };
  const page = html.replace(/<!--[\s\S]*?-->/g, '');
  doc.body.innerHTML = /<body[^>]*>([\s\S]*)<\/body>/.exec(page)[1].replace(/<script[\s\S]*?<\/script>/g, '');
  const inline = [...page.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map((x) => x[1]);
  expect(inline).toHaveLength(1);
  for (const src of [...libs.map(pub), inline[0]]) { const s = doc.createElement('script'); s.textContent = src; doc.body.appendChild(s); }
  await settle(window);
  const E = (sel) => { const n = doc.querySelector(sel); if (!n) throw new Error(`not there: ${sel}`); return n; };
  const t = {
    window, doc, E, S, calls, errors,
    press: async (sel) => { E(sel).click(); await settle(window); },
    set: async (sel, v) => { const n = E(sel); n.value = v; expect(n.value).toBe(v); n.dispatchEvent(new window.Event('change', { bubbles: true })); await settle(window); },
    text: (sel) => E(sel).textContent.replace(/\s+/g, ' ').trim(),
    list: () => t.text('#phone-list'),
    row: (id, sel = '') => `#phone-list tr[data-id="${id}"] ${sel}`,
    open: (sel) => E(sel).classList.contains('open'),
    asked: (from = 0) => calls.slice(from).map(([m, u]) => `${m} ${u}`),
    writes: () => calls.filter(([m]) => m !== 'GET'),
  };
  if (tab) await t.press(tab);
  return t;
}
const EDIT = 'button[data-action="edit"]';
const TEST = 'button[data-action="test"]';

describe('the two tabs', () => {
  test('the page opens on Mailboxes and reads no line; each tab shows its own section', async () => {
    const t = await boot({ tab: null });
    const shown = () => ['mailboxes', 'phones'].map((s) => [!t.E(`#sec-${s}`).hidden, t.E(`#tab-${s}`).classList.contains('active'), t.E(`#tab-${s}`).getAttribute('aria-selected')]);
    const on = [true, true, 'true']; const off = [false, false, 'false'];
    expect(shown()).toEqual([on, off]);
    expect(t.asked().filter((c) => /phone/.test(c))).toEqual([]);
    await t.press('#tab-phones');
    expect(shown()).toEqual([off, on]);
    await t.press('#tab-mailboxes');
    expect(shown()).toEqual([on, off]);
    expect(t.errors).toEqual([]);
  });
});

describe('the list', () => {
  test('is drawn from what the person may manage, with no request that asks for the password', async () => {
    const t = await boot();
    expect(t.asked().filter((c) => /phone|credentials$/.test(c) && !/email/.test(c))).toEqual(['GET /api/phone-lines/readable']);
    const cells = (id) => [...t.E(t.row(id)).cells].slice(0, 3).map((c) => c.textContent.replace(/\s+/g, ' ').trim());
    expect(cells(1)).toEqual(['(248) 559-2400Stuartringcentral · 2 grants + everyone', 'ringcentral', '2 + everyone']);
    expect(cells(3)).toEqual(['(248) 965-5355quo · 1 grant', 'quo', '1']);
    const ticks = (id) => ['active', 'mms'].map((k) => t.E(t.row(id, `[data-toggle="${k}"]`)).checked);
    expect([ticks(1), ticks(3)]).toEqual([[true, true], [false, false]]);
    expect([...t.doc.querySelectorAll(t.row(1, 'button'))].map((b) => b.textContent)).toEqual(['Access', 'Edit', 'Test SMS']);
  });

  test('a line only read is not in it, one managed without reading is; names are text', async () => {
    const t = await boot();
    t.S.lines = [LINES[0], { ...LINES[1], can_manage: false, grant_count: undefined, grant_everyone: undefined }];
    t.S.managed = [{ ...LINES[1], id: 2, display_name: EVIL, can_read: false }];
    await t.press('#phone-refresh');
    expect([...t.doc.querySelectorAll('#phone-list tr')].map((r) => r.dataset.id)).toEqual(['1', '2']);
    expect(t.list()).toContain(EVIL);
    expect([t.doc.querySelector('#phone-list img'), t.window.pwned]).toEqual([null, undefined]);
  });

  test('every read is what is shown: failed after good, the old lines are gone and stay gone; empty after failed; good again', async () => {
    const t = await boot();
    const readable = 'GET /api/phone-lines/readable';
    expect(t.list()).toMatch(/Stuart/);
    t.S.on[readable] = () => { throw refusal(500, 'down'); };
    await t.press('#phone-refresh');
    expect([t.list(), t.text('#phone-error')]).toEqual(['—', "Couldn't load phone lines: down"]);
    await t.press('#tab-mailboxes');
    await t.press('#tab-phones');
    expect([t.list(), t.text('#phone-error')]).toEqual(['—', "Couldn't load phone lines: down"]);
    await t.press('#phone-new'); // draws the list again, over what is cached
    expect(t.list()).toBe('—');
    await t.press('#pl-cancel');
    delete t.S.on[readable]; t.S.lines = [];
    await t.press('#phone-refresh');
    expect([t.list(), t.text('#phone-error')]).toEqual(['No phone lines yet — click "+ Add Line" to add one.', '']);
    t.S.lines = LINES;
    await t.press('#tab-phones');
    expect(t.list()).toMatch(/Stuart/);
    t.S.on[readable] = () => ({ status: 'success' });
    await t.press('#phone-refresh');
    expect([t.list(), t.text('#phone-error')]).toEqual(['—', "Couldn't load phone lines: the answer had no list of lines"]);
    delete t.S.on[readable];
    t.window.ycBecameVisible(); await settle(t.window); // a good read takes back what a failed one said, pressed or not
    expect([/Stuart/.test(t.list()), t.text('#phone-error')]).toEqual([true, '']);
  });

  test('two reads answered out of order: the later one stands', async () => {
    const t = await boot();
    const waiting = [];
    t.S.on['GET /api/phone-lines/readable'] = () => new Promise((go) => { waiting.push(go); });
    t.E('#phone-refresh').click(); t.E('#phone-refresh').click();
    waiting[1]({ viewer: { su: true }, lines: [LINES[0]], managed_lines: [] }); await settle(t.window);
    waiting[0]({ viewer: { su: true }, lines: [LINES[1]], managed_lines: [] }); await settle(t.window);
    expect([...t.doc.querySelectorAll('#phone-list tr')].map((r) => r.dataset.id)).toEqual(['1']);
  });

  test('the pane shown again: the lines are read only while their tab is up', async () => {
    const t = await boot({ tab: null });
    const reads = () => t.asked().filter((c) => c === 'GET /api/phone-lines/readable').length;
    t.window.ycBecameVisible(); await settle(t.window);
    expect(reads()).toBe(0);
    await t.press('#tab-phones');
    t.window.ycBecameVisible(); await settle(t.window);
    expect(reads()).toBe(2);
  });

  test('MMS cannot be turned on for a provider without it, once that is known; a stale tick can be turned off', async () => {
    const t = await boot();
    const mms = (id) => t.E(t.row(id, '[data-toggle="mms"]'));
    expect([mms(1).disabled, mms(3).disabled]).toEqual([false, false]);
    t.S.lines = [...LINES, { ...LINES[1], id: 5, mms_capable: true }];
    await t.press('#phone-refresh');
    await t.press(t.row(1, EDIT)); // what the providers can do comes with the stored rows
    expect([1, 3, 5].map((id) => mms(id).disabled)).toEqual([false, true, false]);
  });
});

// ── What is sent ──
// Each row: what is pressed, then every request but the reads, bodies as the bytes that go out.
const SENT = {
  'add a RingCentral line, all fields': [async (t) => {
    await t.press('#phone-new');
    await t.set('#phone-number', ' +1 (313) 555-0142 '.slice(0, 18));
    await t.set('#phone-display-name', '  Front desk ');
    await t.set('#phone-provider-id', ' 101 ');
    await t.set('#phone-credential-id', '11');
    await t.press('#pl-save');
  }, [['POST', ADMIN, '{"phone_number":"3135550142","provider":"ringcentral","display_name":"Front desk","provider_id":"101","credential_id":11,"mms_capable":1,"active":1}']]],
  'add a Quo line, only what it needs, not active': [async (t) => {
    await t.press('#phone-new');
    await t.set('#phone-number', '3135550143');
    await t.set('#phone-provider', 'quo');
    await t.set('#phone-credential-id', '14');
    await t.press('#phone-active');
    await t.press('#pl-save');
  }, [['POST', ADMIN, '{"phone_number":"3135550143","provider":"quo","display_name":null,"provider_id":null,"credential_id":14,"mms_capable":0,"active":0}']]],
  'edit: only what changed': [async (t) => {
    await t.press(t.row(3, EDIT));
    await t.set('#phone-display-name', 'Rena');
    await t.press('#pl-save');
  }, [['PUT', `${ADMIN}/3`, '{"display_name":"Rena"}']]],
  'edit: everything': [async (t) => {
    await t.press(t.row(1, EDIT));
    await t.set('#phone-number', '313.555.0144');
    await t.set('#phone-provider', 'quo');
    await t.set('#phone-display-name', '');
    await t.set('#phone-provider-id', 'PN9');
    await t.set('#phone-credential-id', '12');
    await t.press('#phone-active');
    await t.press('#pl-save');
  }, [['PUT', `${ADMIN}/1`, '{"phone_number":"3135550144","provider":"quo","display_name":null,"provider_id":"PN9","credential_id":12,"mms_capable":0,"active":0}']]],
  'edit: nothing changed': [async (t) => { await t.press(t.row(1, EDIT)); await t.press('#pl-save'); }, []],
  'edit: a stored MMS tick the provider cannot have goes': [async (t) => {
    t.S.stored = [{ ...STORED[1], mms_capable: 1 }];
    await t.press('#phone-refresh');
    await t.press(t.row(3, EDIT));
    await t.press('#pl-save');
  }, [['PUT', `${ADMIN}/3`, '{"mms_capable":0}']]],
  'active off, active on': [async (t) => { await t.press(t.row(1, '[data-toggle="active"]')); await t.press(t.row(3, '[data-toggle="active"]')); },
    [['PATCH', `${ADMIN}/1/active`, '{"active":0}'], ['PATCH', `${ADMIN}/3/active`, '{"active":1}']]],
  'MMS off': [async (t) => { await t.press(t.row(1, '[data-toggle="mms"]')); }, [['PATCH', `${ADMIN}/1/mms-capable`, '{"mms_capable":0}']]],
  'test SMS, its own words': [async (t) => { await t.press(t.row(1, TEST)); await t.set('#sms-to', ' 3135550142 '); await t.press('#sms-send'); },
    [['POST', `${ADMIN}/1/test-sms`, '{"to":"3135550142","message":"Test from YisraCase admin connections page."}']]],
  'test SMS, mine': [async (t) => { await t.press(t.row(3, TEST)); await t.set('#sms-to', '+13135550142'); await t.set('#sms-text', ' hi\nthere '); await t.press('#sms-send'); },
    [['POST', `${ADMIN}/3/test-sms`, '{"to":"+13135550142","message":"hi\\nthere"}']]],
};
test.each(Object.entries(SENT))('sent: %s', async (_name, [steps, sent]) => {
  const t = await boot();
  await steps(t);
  expect(t.writes()).toEqual(sent);
  expect(t.errors).toEqual([]);
});

describe('the editor', () => {
  test('reads the stored rows first; saved, it closes and the lines are read again', async () => {
    const t = await boot();
    const from = t.calls.length;
    await t.press(t.row(3, EDIT));
    expect(t.asked(from)).toEqual([`GET ${ADMIN}`, 'GET /api/credentials']);
    expect([t.open('#pl-backdrop'), t.text('#pl-title'), t.E('#phone-number').value, t.E('#phone-provider').value, t.E('#phone-provider-id').value, t.E('#phone-active').checked])
      .toEqual([true, 'Edit phone line #3', '2489655355', 'quo', 'PN3', false]);
    expect([...t.E('#phone-credential-id').options].map((o) => [o.value, o.textContent, o.selected])).toEqual([['12', 'Quo (#12)', true], ['14', 'Other key (#14)', false]]);
    expect([t.E('#phone-mms-capable').disabled, t.text('#phone-provider-id-helper')]).toEqual([true, 'OpenPhone number ID.']);
    await t.set('#phone-display-name', 'Rena');
    t.S.lines = [LINES[0], { ...LINES[1], display_name: 'Rena' }];
    await t.press('#pl-save');
    expect([t.open('#pl-backdrop'), t.text('#toast'), t.asked(from).slice(2)]).toEqual([false, 'Saved.', [`PUT ${ADMIN}/3`, 'GET /api/phone-lines/readable']]);
    expect(t.list()).toMatch(/Rena/);
  });

  test('a refusal stays in the editor, with what was typed; a second press while one is on its way sends nothing, and nothing closes it', async () => {
    const t = await boot();
    await t.press('#phone-new');
    await t.press('#pl-save');
    expect(t.text('#pl-msg')).toBe('Phone number must be 10 digits.');
    await t.set('#phone-number', '3135550142');
    await t.press('#pl-save');
    expect([t.text('#pl-msg'), t.writes()]).toEqual(['Select a credential for this line.', []]);
    await t.set('#phone-credential-id', '11');
    let answer;
    t.S.on[`POST ${ADMIN}`] = () => new Promise((_, no) => { answer = no; });
    await t.press('#pl-save');
    t.E('#pl-save').disabled = false;
    await t.press('#pl-save');
    await t.press('#pl-cancel');
    expect([t.writes().length, t.open('#pl-backdrop')]).toEqual([1, true]);
    answer(refusal(409, 'Phone number 3135550142 is already registered on another line.')); await settle(t.window);
    expect([t.text('#pl-msg'), t.E('#phone-number').value, t.E('#pl-save').textContent, t.E('#pl-save').disabled])
      .toEqual(['Phone number 3135550142 is already registered on another line.', '3135550142', 'Save', false]);
    t.doc.dispatchEvent(new t.window.KeyboardEvent('keydown', { key: 'Escape' }));
    expect(t.open('#pl-backdrop')).toBe(false);
  });

  test('a stored credential that is not listed is not dropped in silence: Save refuses until one is picked', async () => {
    const t = await boot();
    t.S.creds = CREDS.filter((c) => c.id !== 12);
    await t.press(t.row(3, EDIT));
    expect([...t.E('#phone-credential-id').options].map((o) => o.value)).toEqual(['', '14']);
    await t.press('#pl-save');
    expect([t.text('#pl-msg'), t.writes()]).toEqual(['Select a credential for this line.', []]);
  });

  test('the credentials: not readable is said; none that fits says where to make one; one made meanwhile is offered on return, what was typed and picked kept', async () => {
    const t = await boot();
    t.S.on['GET /api/credentials'] = () => { throw refusal(500, 'down'); };
    await t.press('#phone-new');
    expect(t.text('#pl-msg')).toBe('Could not load credentials: down');
    await t.press('#pl-cancel');
    delete t.S.on['GET /api/credentials']; t.S.creds = [];
    await t.press('#phone-new');
    expect(t.text('#phone-credential-host')).toBe('No credentials match the requirements for RingCentral. Create one in Connections → API Credentials.');
    await t.set('#phone-number', '3135550142');
    t.S.creds = CREDS;
    t.window.ycBecameVisible(); await settle(t.window);
    await t.set('#phone-credential-id', '11');
    t.S.creds = [...CREDS, { id: 15, name: 'RC two', type: 'oauth2', oauth_status: 'connected' }];
    t.window.ycBecameVisible(); await settle(t.window);
    expect([...t.E('#phone-credential-id').options].map((o) => [o.value, o.selected])).toEqual([['11', true], ['15', false]]);
    expect(t.E('#phone-number').value).toBe('3135550142');
  });

  test('the credentials could not be read, then could on return: the stored one is picked, and it is no longer said', async () => {
    const t = await boot();
    t.S.on['GET /api/credentials'] = () => { throw refusal(500, 'down'); };
    await t.press(t.row(3, EDIT));
    expect([t.text('#pl-msg'), t.doc.querySelector('#phone-credential-id')]).toEqual(['Could not load credentials: down', null]);
    delete t.S.on['GET /api/credentials'];
    t.window.ycBecameVisible(); await settle(t.window);
    expect([t.E('#phone-credential-id').value, t.text('#pl-msg'), t.open('#pl-msg')]).toEqual(['12', '', false]);
    await t.press('#pl-save');
    expect([t.open('#pl-backdrop'), t.writes()]).toEqual([false, []]);
  });

  test('the other tab was opened before the lines were answered: the editor does not open over it', async () => {
    const t = await boot();
    let go;
    t.S.on[`GET ${ADMIN}`] = () => new Promise((r) => { go = r; });
    await t.press(t.row(1, EDIT));
    await t.press('#tab-mailboxes');
    go(fresh({ phone_lines: STORED, providers: PROVIDERS })); await settle(t.window);
    expect(t.open('#pl-backdrop')).toBe(false);
    await t.press('#tab-phones');
    expect(t.open('#pl-backdrop')).toBe(false);
    delete t.S.on[`GET ${ADMIN}`];
    await t.press(t.row(3, EDIT));
    expect([t.open('#pl-backdrop'), t.text('#pl-title')]).toEqual([true, 'Edit phone line #3']);
  });

  test("a credential's name is text", async () => {
    const t = await boot();
    t.S.creds = [{ ...CREDS[0], name: EVIL }];
    await t.press(t.row(1, EDIT));
    expect([t.E('#phone-credential-id').selectedOptions[0].textContent, t.doc.querySelectorAll('#pl-backdrop img').length]).toEqual([`${EVIL} (#11)`, 0]);
    // <option> keeps no tags, so markup in one would only lose its words; closing the select would not.
    t.S.creds = [{ ...CREDS[0], name: `</option></select>${EVIL}` }];
    await t.press('#pl-cancel'); await t.press(t.row(1, EDIT));
    expect([t.E('#phone-credential-id').selectedOptions[0].textContent, t.doc.querySelectorAll('#pl-backdrop img').length]).toEqual([`</option></select>${EVIL} (#11)`, 0]);
  });

  test('a line gone meanwhile, and a read that failed, are said over the list', async () => {
    const t = await boot();
    t.S.stored = [STORED[0]];
    await t.press(t.row(3, EDIT));
    expect([t.open('#pl-backdrop'), t.text('#phone-error')]).toEqual([false, 'Phone line not found in current list — refresh and try again.']);
    t.S.on[`GET ${ADMIN}`] = () => { throw refusal(500, 'Failed to load phone lines'); };
    await t.press(t.row(1, EDIT));
    expect([t.open('#pl-backdrop'), t.text('#phone-error')]).toEqual([false, "Couldn't open the line: Failed to load phone lines"]);
  });
});

describe('the password prompt, cancelled', () => {
  test('opening the editor: the list as it was, nothing said, and it can be tried again', async () => {
    const t = await boot();
    const before = t.E('#phone-list').innerHTML;
    t.S.on[`GET ${ADMIN}`] = () => { throw cancelled(); };
    for (const sel of [t.row(1, EDIT), '#phone-new']) {
      await t.press(sel);
      expect([t.open('#pl-backdrop'), t.E('#phone-list').innerHTML === before, t.text('#phone-error'), t.text('#toast')]).toEqual([false, true, '', '']);
    }
    delete t.S.on[`GET ${ADMIN}`];
    await t.press(t.row(1, EDIT));
    expect(t.open('#pl-backdrop')).toBe(true);
  });

  test('two presses, one prompt', async () => {
    const t = await boot();
    let go;
    t.S.on[`GET ${ADMIN}`] = () => new Promise((r) => { go = r; });
    await t.press(t.row(1, EDIT)); await t.press(t.row(3, EDIT));
    expect(t.asked().filter((c) => c === `GET ${ADMIN}`)).toHaveLength(1);
    go({ phone_lines: STORED, providers: PROVIDERS }); await settle(t.window);
    expect(t.text('#pl-title')).toBe('Edit phone line #1');
  });

  test('a tick goes back, saving and sending keep their dialog; nothing is said', async () => {
    const t = await boot();
    for (const [k, p] of [['active', 'active'], ['mms', 'mms-capable']]) {
      t.S.on[`PATCH ${ADMIN}/1/${p}`] = () => { throw cancelled(); };
      await t.press(t.row(1, `[data-toggle="${k}"]`));
      expect([t.E(t.row(1, `[data-toggle="${k}"]`)).checked, t.E(t.row(1, `[data-toggle="${k}"]`)).disabled, t.text('#phone-error'), t.text('#toast')]).toEqual([true, false, '', '']);
    }
    await t.press(t.row(1, EDIT));
    await t.set('#phone-display-name', 'New name');
    t.S.on[`PUT ${ADMIN}/1`] = () => { throw cancelled(); };
    await t.press('#pl-save');
    expect([t.open('#pl-backdrop'), t.open('#pl-msg'), t.text('#pl-msg'), t.E('#phone-display-name').value, t.E('#pl-save').disabled]).toEqual([true, false, '', 'New name', false]);
    await t.press('#pl-cancel');
    await t.press(t.row(1, TEST));
    await t.set('#sms-to', '3135550142');
    t.S.on[`POST ${ADMIN}/1/test-sms`] = () => { throw cancelled(); };
    await t.press('#sms-send');
    expect([t.open('#sms-backdrop'), t.text('#sms-msg'), t.text('#sms-done'), t.E('#sms-send').disabled]).toEqual([true, '', '', false]);
  });
});

test('a refused tick goes back and says why; one that went through is said, and the lines are read again', async () => {
  const t = await boot();
  t.S.on[`PATCH ${ADMIN}/3/mms-capable`] = () => { throw refusal(400, "Provider 'quo' does not support MMS"); };
  await t.press(t.row(3, '[data-toggle="mms"]'));
  expect([t.E(t.row(3, '[data-toggle="mms"]')).checked, t.text('#phone-error')]).toEqual([false, "Toggle failed: Provider 'quo' does not support MMS"]);
  const from = t.calls.length;
  t.S.lines = [{ ...LINES[0], active: false }, LINES[1]];
  await t.press(t.row(1, '[data-toggle="active"]'));
  expect([t.E(t.row(1, '[data-toggle="active"]')).checked, t.text('#toast'), t.text('#phone-error'), t.asked(from)])
    .toEqual([false, 'Line #1 deactivated.', '', [`PATCH ${ADMIN}/1/active`, 'GET /api/phone-lines/readable']]);
});

test('a refused tick stays said when a read sent before it is answered well; Refresh takes it away; what the server said is text', async () => {
  const t = await boot();
  let go;
  t.S.on['GET /api/phone-lines/readable'] = () => new Promise((r) => { go = () => r(fresh({ viewer: { su: true }, lines: LINES, managed_lines: [] })); });
  await t.press(t.row(1, '[data-toggle="active"]')); // went through; its re-read is on its way
  t.S.on[`PATCH ${ADMIN}/3/active`] = () => { throw refusal(500, EVIL); };
  await t.press(t.row(3, '[data-toggle="active"]'));
  go(); await settle(t.window);
  expect([t.text('#phone-error'), t.doc.querySelectorAll('#phone-error img').length]).toEqual([`Toggle failed: ${EVIL}`, 0]);
  delete t.S.on['GET /api/phone-lines/readable'];
  await t.press('#phone-refresh');
  expect(t.text('#phone-error')).toBe('');
});

test('Access knows a superuser: unticking their own Manage asks nothing, and Remove says nothing of losing it', async () => {
  const t = await boot();
  const mine = { id: 51, user: 6, user_name: 'Fred', everyone: false, can_read: true, can_send: true, can_manage: true };
  const rena = { id: 52, user: 7, user_name: 'Rena', everyone: false, can_read: true, can_send: true, can_manage: true };
  t.S.on['GET /api/phone-lines/1/grants'] = () => ({ grants: fresh([mine, rena]) });
  const sent = [];
  t.S.on['PATCH /api/phone-lines/1/grants/51'] = (body) => { sent.push(fresh(body)); return { status: 'success' }; };
  const asked = [];
  t.window.confirm = (q) => { asked.push(q); return false; };
  await t.press(t.row(1, '[data-action="access"]'));
  await t.press('#phone-access-host tr[data-grant="51"] [data-acc-flag="can_manage"]');
  expect([asked, sent]).toEqual([[], [{ can_manage: false }]]);
  await t.press('#phone-access-host tr[data-grant="51"] [data-acc-act="remove"]');
  expect(asked).toHaveLength(1);
  expect(asked[0]).toMatch(/access to the Stuart line\?$/);
  expect(asked[0]).not.toMatch(/lose Manage/);
});

test('test SMS: asks for both, says it went or why not; the next one starts clean', async () => {
  const t = await boot();
  await t.press(t.row(1, TEST));
  expect([t.open('#sms-backdrop'), t.text('#sms-from'), t.E('#sms-text').value]).toEqual([true, '2485592400', 'Test from YisraCase admin connections page.']);
  await t.press('#sms-send');
  expect(t.text('#sms-msg')).toBe('Recipient required.');
  await t.set('#sms-to', '3135550142'); await t.set('#sms-text', ' ');
  await t.press('#sms-send');
  expect([t.text('#sms-msg'), t.writes()]).toEqual(['Message required.', []]);
  await t.set('#sms-text', 'hi');
  t.S.on[`POST ${ADMIN}/1/test-sms`] = () => { throw refusal(502, 'provider said no'); };
  await t.press('#sms-send');
  expect(t.text('#sms-msg')).toBe('Send failed: provider said no');
  delete t.S.on[`POST ${ADMIN}/1/test-sms`];
  await t.press('#sms-send');
  expect([t.text('#sms-msg'), t.text('#sms-done')]).toEqual(['', 'Test SMS sent from 2485592400 to 3135550142.']);
  await t.press('#sms-cancel');
  expect(t.open('#sms-backdrop')).toBe(false);
  await t.press(t.row(3, TEST));
  expect([t.E('#sms-to').value, t.text('#sms-done'), t.text('#sms-from')]).toEqual(['', '', '2489655355']);
});

test('test SMS: a second press while one is on its way sends no second text, and nothing closes it', async () => {
  const t = await boot();
  await t.press(t.row(1, TEST));
  await t.set('#sms-to', '3135550142');
  let answer;
  t.S.on[`POST ${ADMIN}/1/test-sms`] = () => new Promise((yes) => { answer = yes; });
  await t.press('#sms-send');
  t.E('#sms-send').disabled = false;
  await t.press('#sms-send');
  await t.press('#sms-cancel');
  expect([t.writes().length, t.open('#sms-backdrop')]).toEqual([1, true]);
  answer({}); await settle(t.window);
  expect([t.text('#sms-done'), t.E('#sms-send').textContent]).toEqual(['Test SMS sent from 2485592400 to 3135550142.', 'Send Test']);
});

describe('connections.html', () => {
  const CONN = pub('connections.html');
  const bootConn = (shell) => boot({ html: CONN, libs: [], tab: '.tab[data-tab="phone"]', shell });

  test('Phone Lines says where they went and opens it, by the shell\'s own opener; no line is read here', async () => {
    const opened = [];
    const t = await bootConn({ ycLauncher: { exec: (id) => { opened.push(id); return true; } } });
    expect(t.E('#panel-phone').classList.contains('active')).toBe(true);
    expect(t.text('#panel-phone')).toBe('Phone lines are now on the Channels page. Open Channels');
    await t.press('#phone-open-channels');
    expect([opened, t.doc.querySelector('.toast')]).toEqual([['adminMailboxes'], null]);
    await t.press('#refresh-btn');
    expect(t.asked().filter((c) => /phone-lines|users/.test(c))).toEqual([]);
    expect(t.errors).toEqual([]);
  });

  test.each([['refused by the launcher', { ycLauncher: { exec: () => false } }], ['no launcher', {}]])('%s: says where to go instead', async (_n, shell) => {
    const t = await bootConn(shell);
    await t.press('#phone-open-channels');
    expect(t.text('.toast')).toBe('The Channels page could not be opened from here — open Admin → Channels.');
  });

  test('what it opens is this page\'s item', () => {
    const w = {};
    new Function('window', pub('js/featureRegistry.js'))(w); // eslint-disable-line no-new-func
    const item = w.FEATURE_REGISTRY.adminMailboxes;
    expect([item.label, item.target, item.gate]).toEqual(['Channels (SU)', 'mailboxesDiv', 'su']);
    expect(pub('index.html')).toMatch(/<div id="mailboxesDiv"[^>]*>\s*<iframe data-src="\/mailboxAdmin\.html"/);
  });

  test('nothing of the lines is left behind', () => {
    expect(CONN).not.toMatch(/phone-lines|loadPhone|state\.phone|phoneLineDialog|phoneTestSms|ycNoTranscribe|channelAccess|credentialMatchesRequirements/);
  });
});
