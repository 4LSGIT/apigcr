// tests/mailProviderView.pane.test.js
//
/**
 * Admin → Channels, "At the mail provider" (public/mailboxAdmin.html), booted in
 * jsdom against a mocked shell apiSend. Every action is dispatched on the
 * rendered control. The answers are the survey's fixtures, whose shape is checked
 * against the real service at the foot. Mutation-checked by exit code.
 */
'use strict';

process.env.CREDENTIALS_ENCRYPTION_KEY = process.env.CREDENTIALS_ENCRYPTION_KEY || 'b'.repeat(64);

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'public/mailboxAdmin.html'), 'utf8').replace(/<!--[\s\S]*?-->/g, '');
const FIX = path.join(ROOT, 'scripts/mobile-survey/fixtures/api');
const fixture = (f) => JSON.parse(fs.readFileSync(path.join(FIX, f), 'utf8'));
const OVERVIEW = () => fixture('mail-provider.json');
const VIEW = () => fixture('mail-provider/domains/example-firm.test.json');
const DOMAIN_URL = '/api/mail-provider/domains/example-firm.test';

const DOMS = [];
afterEach(() => { DOMS.splice(0).forEach((d) => d.window.close()); });

const box = (id) => ({
  id, address: `box${id}@firm.test`, display_name: 'Box', color: null, imap_host: 'h', imap_port: 993, imap_user: 'u', has_secret: true,
  alias_of: null, ingest_folders: {}, active: true, grant_count: 0, provider_login: { provider: 'MailHost', own_login: false }, access: {},
});

/** answers: url → a value, a function, or an Error to throw. */
async function boot({ su = true, ...given } = {}) {
  const answers = { '/api/mailboxes': () => ({ mailboxes: [box(1)], viewer: { su } }), '/api/users': { users: [] }, '/api/email-credentials': { email_credentials: [] }, '/api/mail-provider': OVERVIEW, [DOMAIN_URL]: VIEW, ...given };
  const dom = new JSDOM('<!DOCTYPE html><html><head></head><body></body></html>', { url: 'https://app.test/mailboxAdmin.html', runScripts: 'dangerously', pretendToBeVisual: true });
  DOMS.push(dom);
  const { window } = dom;
  const calls = []; const errors = [];
  window.addEventListener('error', (e) => errors.push(String(e.error || e.message)));
  window.addEventListener('unhandledrejection', (e) => errors.push(String(e.reason)));
  window.apiSend = async (url, method = 'GET') => {
    calls.push(`${method} ${url}`);
    if (!(url in answers)) throw new Error(`unexpected ${method} ${url}`);
    const a = answers[url];
    const v = await (typeof a === 'function' ? a() : a);
    if (v instanceof Error) throw v;
    return v;
  };
  window.document.body.innerHTML = /<body[^>]*>([\s\S]*)<\/body>/.exec(HTML)[1].replace(/<script[\s\S]*?<\/script>/g, '');
  const sc = window.document.createElement('script');
  sc.textContent = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/.exec(HTML)[1];
  window.document.body.appendChild(sc);
  const E = (id) => window.document.getElementById(id);
  const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
  await tick(50);
  const domains = () => [...E('mp-body').querySelectorAll('.mp-domain')];
  return {
    window, E, tick, calls, answers, errors, domains,
    button: (i = 0) => domains()[i].querySelector('.mp-head button'),
    view: (i = 0) => domains()[i].querySelector('.mp-view'),
    cells: (table) => [...table.querySelectorAll('tbody tr')].map((tr) => [...tr.children].map((td) => td.textContent)),
    listOk: () => E('mb-tbody').querySelectorAll('tr[data-id]').length === 1 && E('list-error').textContent === '' && E('status').textContent === '1 of 1 mailbox',
  };
}
const deferred = () => { let go; const p = new Promise((r) => { go = r; }); return { p, go }; };

describe('whether it is there', () => {
  test('no provider: no section, no error, the list as before', async () => {
    const p = await boot({ '/api/mail-provider': { status: 'success', provider: null } });
    expect(p.E('mp-section').hidden).toBe(true);
    expect(p.E('mp-body').childNodes).toHaveLength(0);
    expect(p.listOk()).toBe(true);
    expect(p.errors).toEqual([]);
  });
  test('not a superuser: not even asked', async () => {
    const p = await boot({ su: false });
    expect(p.E('mp-section').hidden).toBe(true);
    expect(p.calls).toEqual(['GET /api/mailboxes']);
  });
  test('viewing as someone else: refused by the server, so no section', async () => {
    const p = await boot({ '/api/mail-provider': Object.assign(new Error('no'), { body: { code: 'not_as_someone_else' } }) });
    expect(p.E('mp-section').hidden).toBe(true);
    expect(p.listOk()).toBe(true);
  });
  test('the list is drawn before the provider answers, and does not wait for it', async () => {
    const d = deferred();
    const p = await boot({ '/api/mail-provider': () => d.p });
    expect(p.calls[p.calls.length - 1]).toBe('GET /api/mail-provider');
    expect(p.listOk()).toBe(true);
    expect(p.E('mp-section').hidden).toBe(true);
    d.go(OVERVIEW());
    await p.tick();
    expect(p.E('mp-section').hidden).toBe(false);
  });
  test('a failure: one line and "Try again" in the section, the list intact; trying again draws it', async () => {
    let bad = true;
    const p = await boot({ '/api/mail-provider': () => (bad ? new Error('<b>no answer</b>') : OVERVIEW()) });
    expect(p.E('mp-section').hidden).toBe(false);
    expect(p.E('mp-body').querySelector('.inline-error').textContent).toBe('Could not read from MailHost: <b>no answer</b>');
    expect(p.E('mp-body').querySelector('b')).toBeNull();
    expect(p.listOk()).toBe(true);
    const again = p.E('mp-body').querySelector('button');
    expect(again.textContent).toBe('Try again');
    bad = false;
    again.click();
    expect(again.disabled).toBe(true);
    await p.tick();
    expect(p.domains()).toHaveLength(3);
    expect(p.E('mp-body').querySelector('.inline-error')).toBeNull();
  });
  test('an answer that names a provider and has no domains: the failure line, nothing thrown', async () => {
    for (const domains of [undefined, null, {}, [null]]) {
      const p = await boot({ '/api/mail-provider': { status: 'success', provider: 'P', domains } });
      expect(p.E('mp-section').hidden).toBe(false);
      expect(p.E('mp-body').querySelector('.inline-error').textContent).toMatch(/^Could not read from P: ./);
      expect(p.listOk()).toBe(true);
      await p.window.eval('loadProvider()');   // resolves
    }
  });
  test('Refresh asks again; a quiet reload does not, and leaves what is shown', async () => {
    const p = await boot();
    const asked = () => p.calls.filter((c) => c === 'GET /api/mail-provider').length;
    p.button().click();
    await p.tick();
    p.window.ycBecameVisible();
    await p.tick();
    expect(asked()).toBe(1);
    expect(p.view().hidden).toBe(false);
    p.E('refresh-btn').click();
    await p.tick();
    expect(asked()).toBe(2);
    expect(p.view().hidden).toBe(true);
  });
  test('two loads at once: the later one draws, whichever answers last', async () => {
    const first = deferred(); const second = deferred(); let n = 0;
    const p = await boot({ '/api/mail-provider': () => [first, second][n++].p });
    p.E('refresh-btn').click();
    await p.tick();
    second.go(OVERVIEW());
    await p.tick();
    first.go({ status: 'success', provider: null });
    await p.tick();
    expect(p.E('mp-section').hidden).toBe(false);
    expect(p.domains()).toHaveLength(3);
  });
  test('two loads at once, the earlier one failing last: the later one stays', async () => {
    const first = deferred(); const second = deferred(); let n = 0;
    const p = await boot({ '/api/mail-provider': () => [first, second][n++].p });
    p.E('refresh-btn').click();
    await p.tick();
    second.go(OVERVIEW());
    await p.tick();
    first.go(new Error('too late'));
    await p.tick();
    expect(p.domains()).toHaveLength(3);
    expect(p.E('mp-body').querySelector('.inline-error')).toBeNull();
  });
});

describe('the domains', () => {
  test('heading, state in words, catch-all only when there is one', async () => {
    const p = await boot();
    expect(p.E('mp-title').textContent).toBe('At the mail provider — Migadu');
    expect(p.domains().map((d) => [...d.querySelectorAll('.mp-what > *')].map((n) => n.textContent))).toEqual([
      ['example-firm.test', 'Active', 'Mail to any other address goes to billing@example-firm.test'],
      ['retired-example.test', 'Not active · cannot send'],
      ['a-very-long-domain-name-for-the-overflow-check.another-long-domain-name.test', 'Active', 'Mail to any other address goes to a-very-long-intake-address-for-overflow@another-long-domain-name.test, billing@example-firm.test'],
    ]);
  });
  test('Show asks and draws; Hide hides; Show again asks AGAIN and shows the new answer', async () => {
    const p = await boot();
    const asked = () => p.calls.filter((c) => c === `GET ${DOMAIN_URL}`).length;
    expect([p.button().textContent, p.button().getAttribute('aria-expanded'), p.view().hidden, asked()]).toEqual(['Show', 'false', true, 0]);
    p.button().click();
    await p.tick();
    expect([p.button().textContent, p.button().getAttribute('aria-expanded'), p.view().hidden, asked()]).toEqual(['Hide', 'true', false, 1]);
    p.button().click();
    expect([p.button().textContent, p.view().hidden, asked()]).toEqual(['Show', true, 1]);
    p.answers[DOMAIN_URL] = { ...VIEW(), mailboxes: [], aliases: [], missing: [] };
    p.button().click();
    await p.tick();
    expect(asked()).toBe(2);
    expect([...p.view().querySelectorAll('tbody')].map((b) => b.textContent)).toEqual(['No mailboxes.', 'No aliases.']);
    expect(p.view().textContent).not.toContain('not at the provider');
  });
  test('the tables, in words', async () => {
    const p = await boot();
    p.button().click();
    await p.tick();
    const [boxes, aliases] = p.view().querySelectorAll('table.list');
    expect(p.cells(boxes)).toEqual([
      ['billing@example-firm.test', 'Billing', 'ActiveExtra logins: 1',
        'bookkeeper-with-a-long-forwarding-address@an-outside-accounting-company.test (waiting for confirmation)owner@elsewhere.test (confirmed)',
        '#1 Billingsigns in with a login of its own'],
      ['a-very-long-mailbox-name-nobody-told-yisracase-about-yet@example-firm.test', 'A long display name for the wrapping check',
        'Not active · cannot send · cannot be read over IMAPExtra logins: 0', '—', 'Not in YisraCaseAdd to YisraCase'],
      ['switched-off@example-firm.test', '—', 'ActiveExtra logins: 0', '—', '#5 A long label on a mailbox that is not read herenot read here (reading is switched off)'],
    ]);
    expect(p.cells(aliases).map((r) => [r[0], r[2]])).toEqual([
      ['accounts@example-firm.test', '#4, as a send-as address'], ['a-long-alias-address-for-the-overflow-check@example-firm.test', 'Not in YisraCase'],
    ]);
    // On a phone the header row is gone: each cell carries its column's name.
    expect([...boxes.querySelectorAll('tbody tr:first-child td')].map((td) => td.dataset.col)).toEqual([...boxes.querySelectorAll('th')].map((th) => th.textContent));
    expect([...p.view().querySelectorAll('h4')].pop().textContent).toBe('In YisraCase, not at the provider');
    expect([...p.view().querySelectorAll('li')].map((li) => li.textContent)).toEqual(['a-box-yisracase-has-and-the-provider-does-not@example-firm.test (#7, not active here)']);
  });
  test('the DNS checks come first: all passing, what fails and what it said, not read', async () => {
    const first = async (checks) => {
      const p = await boot({ [DOMAIN_URL]: { ...VIEW(), checks } });
      p.button().click();
      await p.tick();
      const n = p.view().firstElementChild;
      expect(n.nextElementSibling.textContent).toBe('Mailboxes');
      return n;
    };
    expect((await first({ ok: true, failing: [] })).textContent).toBe('DNS checks: all passing');
    expect((await first(null)).textContent).toBe('DNS checks could not be read');
    const n = await first({ ok: false, failing: [{ check: 'spf', value: '<img src=x>' }, { check: 'dkim', value: 'missing' }] });
    expect([...n.children].map((c) => [c.className, c.textContent])).toEqual([
      ['inline-error', 'DNS checks failing: spf, dkim'], ['sub', 'spf: <img src=x>'], ['sub', 'dkim: missing'],
    ]);
    expect(n.querySelector('img')).toBeNull();
    const many = await first({ ok: false, failing: Array.from({ length: 12 }, (_, i) => ({ check: `c${i}`, value: 'x' })) });
    expect(many.firstChild.textContent).toBe('DNS checks failing: c0, c1, c2, c3, c4, c5, c6, c7, c8, c9 and 2 more');
    expect(many.querySelectorAll('.sub')).toHaveLength(10);
  });
  test('the other ways a row here can match, and every forward state', async () => {
    const v = VIEW();
    v.mailboxes = [false, null].map((own_login) => ({ ...v.mailboxes[0], yc: { id: 1, label: 'x', own_login, active: true, reads: true } }));
    v.mailboxes.push({ ...v.mailboxes[0], forwards: [], yc: { id: 2, label: 'y', own_login: true, active: false, reads: false } });
    v.mailboxes[0].forwards = ['blocked', 'off'].map((state) => ({ address: '', state }));
    v.aliases = [{ ...v.aliases[0], yc: { id: 4, alias_of: null } }];
    v.missing = [{ id: 7, address: 'a@b.test', alias: true, active: true }];
    const p = await boot({ [DOMAIN_URL]: v });
    p.button().click();
    await p.tick();
    const text = p.view().textContent;
    for (const s of ["#1 xsigns in with the mailbox's own login", '#1 xread at another mail host', '#2 ynot active here', '(no address sent) (blocked)', '(no address sent) (switched off)', '#4, as a mailbox', 'a@b.test (#7, a send-as address)']) expect(text).toContain(s);
  });
  test('hidden before the answer came: it does not open again', async () => {
    const d = deferred();
    const p = await boot({ [DOMAIN_URL]: () => d.p });
    p.button().click();
    await p.tick();
    expect(p.view().textContent).toBe('Loading…');
    p.button().click();
    d.go(VIEW());
    await p.tick();
    expect(p.view().hidden).toBe(true);
    expect(p.view().childNodes).toHaveLength(0);
  });
  test('a domain that fails: its line and "Try again" there; the others stand', async () => {
    const p = await boot({ [DOMAIN_URL]: new Error('timed out') });
    p.button().click();
    await p.tick();
    expect(p.view().querySelector('.inline-error').textContent).toBe('Could not read from Migadu: timed out');
    expect(p.domains()).toHaveLength(3);
    p.answers[DOMAIN_URL] = VIEW();
    p.view().querySelector('button').click();
    await p.tick();
    expect(p.view().querySelectorAll('table.list')).toHaveLength(2);
  });
  test('a domain with no name has no Show; none at all is said', async () => {
    const p = await boot({ '/api/mail-provider': { provider: 'P', domains: [{ name: '', active: false, canSend: false, canReceive: false, catchAll: [] }] } });
    expect(p.domains()[0].textContent).toBe('(no name sent)Not active · cannot send · cannot receive');
    const q = await boot({ '/api/mail-provider': { provider: 'P', domains: [{ name: '', active: true, canSend: true, canReceive: true, catchAll: null }] } });
    expect(q.domains()[0].textContent).toBe('(no name sent)ActiveP did not say where mail to any other address goes');
    expect(p.domains()[0].querySelector('button')).toBeNull();
    p.answers['/api/mail-provider'] = { provider: 'P', domains: [] };
    p.E('refresh-btn').click();
    await p.tick();
    expect(p.E('mp-body').textContent).toBe('No domains.');
  });
});

test('markup in anything the provider sent is text', async () => {
  const X = '<img src=x onerror="window.pwned=1"><b>x</b>';
  const p = await boot({
    '/api/mail-provider': { provider: X, domains: [{ name: X, active: true, canSend: true, canReceive: true, catchAll: [X] }] },
    [`/api/mail-provider/domains/${encodeURIComponent(X)}`]: {
      domain: X,
      checks: { ok: false, failing: [{ check: X, value: X }] },
      mailboxes: [{ address: X, local: X, name: X, active: true, maySend: true, mayReceive: true, mayReadImap: true, forwards: [{ address: X, state: X }], logins: [], yc: { id: 1, label: X, own_login: true, active: true, reads: true } }],
      aliases: [{ address: X, local: X, destinations: [X], yc: null }],
      missing: [{ id: 2, address: X, alias: false, active: true }],
    },
  });
  p.button().click();
  await p.tick();
  const section = p.E('mp-section');
  expect(section.querySelectorAll('img, b')).toHaveLength(0);
  expect(section.textContent.split(X).length - 1).toBe(14);   // provider, domain, catch-all; the DNS check twice and what it said; address, name, forward + state, label; alias, destination; missing
  expect(p.window.pwned).toBeUndefined();
});

test('showing the panel writes nothing; no inline style on it', async () => {
  const p = await boot();
  p.button().click();
  await p.tick();
  expect(p.calls.every((c) => c.startsWith('GET '))).toBe(true);
  expect(p.E('mp-section').outerHTML).not.toMatch(/style=/);
  expect([...p.E('mp-section').querySelectorAll('button')].map((b) => b.textContent)).toEqual(['Create a mailbox', 'Hide', 'Add to YisraCase', 'Create a mailbox', 'Show', 'Show']);
});

test('the answers used here (the survey\'s fixtures) have the shape the real service gives', async () => {
  const { overview, domainView } = require('../services/mailProviderViewService');
  const { INVENTED, ok } = require('./helpers/mailProviderDiagnostics');
  const CAPTURE = { ...require('./fixtures/mailProviderPanel.capture.json'), ...ok, 'domains/firm4.test/diagnostics': INVENTED.failing };
  const rows = [
    { id: 1, address: 'box14@firm4.test', display_name: 'x', alias_of: null, imap_host: 'imap.migadu.com', imap_user: 'x' },
    { id: 2, address: 'box6@firm4.test', display_name: null, alias_of: 1, imap_host: 'imap.migadu.com', imap_user: 'x' },
    { id: 3, address: 'gone@firm4.test', display_name: null, alias_of: null, imap_host: 'imap.migadu.com', imap_user: 'x' },
  ];
  const db = { query: async (sql) => {
    if (/app_settings/.test(sql)) return [[{ value: '7' }]];
    if (/FROM credentials/.test(sql)) return [[{ id: 7, type: 'basic', config: JSON.stringify({ username: 'u', password: 'k' }), allowed_urls: '["https://api.migadu.com/*"]' }]];
    return [rows];
  } };
  const was = global.fetch;
  global.fetch = async (url) => ({ ok: true, status: 200, text: async () => JSON.stringify(CAPTURE[url.split('/v1/')[1]].body) });
  let all; let one;
  try { all = await overview(db); one = await domainView(db, 'firm4.test'); } finally { global.fetch = was; }
  const keys = (o) => Object.keys(o).sort();
  const { status, ...fixAll } = OVERVIEW();
  const { status: s2, ...fixOne } = VIEW();
  expect([status, s2]).toEqual(['success', 'success']);
  expect(keys(fixAll)).toEqual(keys(all));
  for (const d of fixAll.domains) expect(keys(d)).toEqual(keys(all.domains[0]));
  expect(keys(fixOne)).toEqual(keys(one));
  expect(keys(fixOne.checks)).toEqual(keys(one.checks));
  for (const f of fixOne.checks.failing) expect(keys(f)).toEqual(keys(one.checks.failing[0]));
  const real = one.mailboxes.find((m) => m.yc);
  for (const m of fixOne.mailboxes) expect(keys(m)).toEqual(keys(real));
  const known = fixOne.mailboxes.filter((m) => m.yc);
  expect(known.length).toBeGreaterThan(1);
  for (const m of known) expect(keys(m.yc)).toEqual(keys(real.yc));
  expect(keys(fixOne.mailboxes[0].forwards[0])).toEqual(keys(real.forwards[0]));
  expect(keys(fixOne.mailboxes[0].logins[0])).toEqual(keys(real.logins[0]));
  const alias = one.aliases.find((a) => a.yc);
  for (const a of fixOne.aliases) expect(keys(a)).toEqual(keys(alias));
  expect(keys(fixOne.aliases[0].yc)).toEqual(keys(alias.yc));
  expect(keys(fixOne.missing[0])).toEqual(keys(one.missing[0]));
});
