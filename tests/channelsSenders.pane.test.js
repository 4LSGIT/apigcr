// tests/channelsSenders.pane.test.js
//
/**
 * public/mailboxAdmin.html (Channels), the Senders tab: the real page in jsdom
 * over a stand-in for the shell's apiSend, driven by pressing what is drawn.
 * Senders are shaped as routes/api.emailCredentials.js answers a superuser: the
 * list with `kind` / `mailboxes` / `held_*` (mailboxService.senderOwners), one
 * stored row without smtp_pass. No password here is real.
 *
 *   - the list is read without the password, in three groups, and leaves no sender out;
 *   - every read, good, empty or failed, is what is shown from then on;
 *   - a cancelled password prompt leaves everything as it was and says nothing;
 *   - what is sent is what public/connections.html sent before the senders moved
 *     (SENT below: recorded by driving that page, commit 7d5b325, with these steps);
 *   - a sender saved or deleted is also read again for the Mailboxes tab;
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

const API = '/api/email-credentials';
const LIST = `GET ${API}`;
const EVIL = '<img src=x onerror="window.pwned=1">';
const SMTP = { smtp_host: 'mail.firm.test', smtp_port: 465, smtp_user: 'login@firm.test', smtp_secure: 1, provider: 'smtp', credential_id: null, owner_user: null, bulk_ok: 0, events_driver: null };
const GMAIL = { smtp_host: '', smtp_port: 0, smtp_user: '', smtp_secure: 0, provider: 'gmail', credential_id: 9, owner_user: null, bulk_ok: 0, events_driver: null };
const sender = (id, email, from_name, base, over = {}) => ({ id, email, from_name, ...base, credential_name: base.provider === 'gmail' ? 'Google' : null, kind: 'open', mailboxes: [], ...over });
const ROWS = [
  sender(1, 'office@firm.test', 'The Office', SMTP, { kind: 'mailbox', mailboxes: [{ id: 11, address: 'office@firm.test', how: 'linked', same_address: true }] }),
  sender(2, 'it@firm.test', 'IT', GMAIL, { owner_user: 6 }),
  sender(3, 'news@firm.test', 'News', { ...SMTP, bulk_ok: 1, events_driver: 'ses' }, { kind: 'marketing' }),
  sender(4, 'bridge@firm.test', 'Bridge', { ...GMAIL, provider: 'pabbly', credential_id: null }),
];
/** GET /:id — every column but smtp_pass; whose it is is not said there. */
const stored = (r) => {
  const { credential_name, kind, mailboxes, held_at, held_reason, ...row } = r; // eslint-disable-line no-unused-vars
  return { ...row, signature_html: r.id === 1 ? '<b>Office</b>' : null, signature_text: null, driver_config: r.id === 3 ? { configuration_set: 'news-set' } : null };
};
const CREDS = [
  { id: 9, name: 'Google', type: 'oauth2', oauth_status: 'connected' }, { id: 10, name: 'Google two', type: 'oauth2', oauth_status: 'connected' },
  { id: 12, name: 'Lapsed', type: 'oauth2', oauth_status: 'refresh_failed' }, { id: 13, name: 'A key', type: 'api_key', oauth_status: null },
];
const USERS = [{ user: 6, username: 'IT', user_name: 'Fred' }, { user: 7, username: 'RENA', user_name: '' }];
const BOX = { id: 11, address: 'office@firm.test', domain: 'firm.test', display_name: null, color: null, imap_host: 'h', imap_port: 993, imap_user: 'u', has_secret: true, send_credential_id: 1, send_credential_email: 'office@firm.test', ingest_enabled: false, ingest_folders: {}, active: true, grant_count: 0, grant_everyone: false, access: { can_manage: true } };

const refusal = (status, message, body = {}) => Object.assign(new Error(message), { name: 'ApiError', status, body });
/** What the shell's apiSend throws when its password prompt is cancelled. */
const cancelled = () => refusal(401, 'Elevation required — confirm your password to use superuser tools.', { code: 'elevation_required' });

async function boot({ html = pub('mailboxAdmin.html'), libs = ['js/mailboxColor.js', 'js/channelAccess.js'], tab = '#tab-senders', host = '#sender-list', shell = {}, rows = ROWS } = {}) {
  const dom = new JSDOM('<!DOCTYPE html><html><head></head><body></body></html>', { url: 'https://app.example/pane.html', runScripts: 'dangerously', pretendToBeVisual: true });
  DOMS.push(dom);
  const { window } = dom; const doc = window.document;
  window.firmData = { currentUser: { user: 6, user_auth: 'authorized', roles: 'su', email: 'fred@firm.test' } };
  // S.on['METHOD url'](body): answers instead, or throws
  const S = { rows, creds: CREDS, users: USERS, boxes: [BOX], yes: true, on: {} };
  const calls = []; const errors = []; const asked = [];
  window.confirm = (q) => { asked.push(q); return S.yes; };
  Object.assign(window, shell);
  window.apiSend = async (url, method = 'GET', body = null) => {
    const m = method.toUpperCase();
    calls.push([m, url, body == null ? null : JSON.stringify(body)]);
    if (S.on[`${m} ${url}`]) return S.on[`${m} ${url}`](body);
    if (url === '/api/mailboxes') return fresh({ viewer: { su: true }, mailboxes: S.boxes });
    if (url === '/api/mail-provider') return { provider: null };
    if (url === '/api/users') return { users: [] };
    if (url === '/api/phone-lines/readable') return { viewer: { su: true }, lines: [], managed_lines: [] };
    if (url === '/api/admin/users') return fresh({ status: 'success', users: S.users });
    if (url === '/api/credentials' || url === '/api/credentials?system=1') return { credentials: fresh(S.creds) };
    if (url === API) return m === 'GET' ? fresh({ status: 'success', email_credentials: S.rows }) : { status: 'success', id: 20, alias_verification: null };
    const one = /^\/api\/email-credentials\/(\d+)(\/[a-z-]+)?$/.exec(url);
    if (one) {
      const row = S.rows.find((r) => r.id === Number(one[1]));
      if (m === 'GET' && !one[2]) return fresh({ status: 'success', email_credential: stored(row) });
      if (one[2] === '/reveal') return { status: 'success', revealed: { smtp_pass: 'made-up' } };
      if (one[2] === '/test') return { status: 'success', recipient: body.to };
      if (one[2] === '/verify-aliases') return { ok: true, row_email: row.email, matches: true, matched_entry: { sendAsEmail: row.email, verificationStatus: 'accepted' }, all_aliases: [] };
      return { status: 'success', alias_verification: null };
    }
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
    window, doc, E, S, calls, errors, asked,
    press: async (sel) => { E(sel).click(); await settle(window); },
    set: async (sel, v) => {
      const n = E(sel); n.value = v; expect(n.value).toBe(v);
      for (const ev of ['input', 'change']) n.dispatchEvent(new window.Event(ev, { bubbles: true }));
      await settle(window);
    },
    key: async (key) => { doc.dispatchEvent(new window.KeyboardEvent('keydown', { key })); await settle(window); },
    show: async () => { window.ycBecameVisible(); await settle(window); },
    text: (sel) => E(sel).textContent.replace(/\s+/g, ' ').trim(),
    row: (id, sel = '') => `${host} tr[data-id="${id}"] ${sel}`,
    ids: (kind) => [...doc.querySelectorAll(`#sender-list tbody[data-kind="${kind}"] tr[data-id]`)].map((r) => Number(r.dataset.id)),
    groups: () => [...doc.querySelectorAll('#sender-list h3')].map((h) => h.textContent),
    none: () => [...doc.querySelectorAll('#sender-list .empty-row')].map((r) => r.textContent.trim()),
    usedBy: (id) => t.text(t.row(id, 'td:nth-child(4)')),
    acts: (id) => [...doc.querySelectorAll(t.row(id, 'button'))].map((b) => b.textContent),
    open: (sel) => E(sel).classList.contains('open'),
    said: () => [t.text('#sender-error'), E('#toast').classList.contains('show') ? t.text('#toast') : ''],
    asks: (from = 0) => calls.slice(from).map(([m, u]) => `${m} ${u}`),
    // under a sender, but for reading it; and creating one
    sent: () => calls.filter(([m, u]) => (u.startsWith(API) && m !== 'GET') || /\/\d+\/[a-z-]+$/.test(u)),
    options: (sel) => [...E(sel).options].map((o) => [o.value, o.textContent, o.selected]),
  };
  if (tab) await t.press(tab);
  return t;
}
const EDIT = '[data-action="edit"]';
const TEST = '[data-action="test"]';
const VERIFY = '[data-action="verify"]';
const DELETE = '[data-action="delete"]';
const ED = '#sd-backdrop';

// ── What is sent ──
// Each row: what is pressed, then every request made on a sender, bodies as the bytes that go out.
const SENT = {
  'add an SMTP sender, every field': [async (t) => {
    await t.press('#email-new');
    await t.set('#email-from-name', '  Front desk ');
    await t.set('#email-owner', '7');
    await t.set('#email-email', ' desk@firm.test ');
    await t.set('#email-smtp-host', ' mail.firm.test ');
    await t.set('#email-smtp-port', '465');
    await t.set('#email-smtp-user', ' desk ');
    await t.set('#email-pw-pass', ' made up ');
    await t.press('#email-smtp-secure');
    await t.press('#email-bulk-ok');
    await t.set('#email-events-driver', 'ses');
    await t.set('#email-config-set', ' set-a ');
    await t.set('#email-sig-html', ' <i>Hi</i>\n');
    await t.set('#email-sig-text', 'Hi');
    await t.press('#email-save');
  }, [
    ['POST', '/api/email-credentials', '{"from_name":"Front desk","email":"desk@firm.test","provider":"smtp","signature_html":" <i>Hi</i>\\n","signature_text":"Hi","owner_user":7,"smtp_host":"mail.firm.test","smtp_port":465,"smtp_user":"desk","smtp_secure":0,"bulk_ok":1,"events_driver":"ses","driver_config":{"configuration_set":"set-a"},"smtp_pass":" made up "}'],
  ]],
  'add an SMTP sender, only what it needs; the port emptied': [async (t) => {
    await t.press('#email-new');
    await t.set('#email-from-name', 'Desk');
    await t.set('#email-email', 'desk@firm.test');
    await t.set('#email-smtp-host', 'mail.firm.test');
    await t.set('#email-smtp-port', '');
    await t.set('#email-smtp-user', 'desk');
    await t.set('#email-pw-pass', 'made-up');
    await t.set('#email-sig-html', '  ');
    await t.press('#email-save');
  }, [
    ['POST', '/api/email-credentials', '{"from_name":"Desk","email":"desk@firm.test","provider":"smtp","signature_html":null,"signature_text":null,"owner_user":null,"smtp_host":"mail.firm.test","smtp_port":587,"smtp_user":"desk","smtp_secure":1,"bulk_ok":0,"events_driver":null,"driver_config":null,"smtp_pass":"made-up"}'],
  ]],
  'add: a driver and a set without Bulk are not sent': [async (t) => {
    await t.press('#email-new');
    await t.set('#email-from-name', 'Desk');
    await t.set('#email-email', 'desk@firm.test');
    await t.set('#email-smtp-host', 'mail.firm.test');
    await t.set('#email-smtp-user', 'desk');
    await t.set('#email-pw-pass', 'made-up');
    await t.set('#email-events-driver', 'ses');
    await t.set('#email-config-set', 'set-a');
    await t.press('#email-save');
  }, [
    ['POST', '/api/email-credentials', '{"from_name":"Desk","email":"desk@firm.test","provider":"smtp","signature_html":null,"signature_text":null,"owner_user":null,"smtp_host":"mail.firm.test","smtp_port":587,"smtp_user":"desk","smtp_secure":1,"bulk_ok":0,"events_driver":null,"driver_config":null,"smtp_pass":"made-up"}'],
  ]],
  'add a Gmail sender': [async (t) => {
    await t.press('#email-new');
    await t.set('#email-from-name', 'Rena');
    await t.set('#email-email', 'rena@firm.test');
    await t.set('#email-provider', 'gmail');
    await t.set('#email-credential-id', '10');
    await t.press('#email-save');
  }, [
    ['POST', '/api/email-credentials', '{"from_name":"Rena","email":"rena@firm.test","provider":"gmail","signature_html":null,"signature_text":null,"owner_user":null,"credential_id":10}'],
  ]],
  'add a Pabbly sender': [async (t) => {
    await t.press('#email-new');
    await t.set('#email-from-name', 'Bridge');
    await t.set('#email-email', 'b@firm.test');
    await t.set('#email-provider', 'pabbly');
    await t.press('#email-save');
  }, [
    ['POST', '/api/email-credentials', '{"from_name":"Bridge","email":"b@firm.test","provider":"pabbly","signature_html":null,"signature_text":null,"owner_user":null}'],
  ]],
  'add, the users not readable: nothing about an owner': [async (t) => {
    t.S.on['GET /api/admin/users'] = () => { throw refusal(500, 'down'); };
    await t.press('#email-new');
    await t.set('#email-from-name', 'Bridge');
    await t.set('#email-email', 'b@firm.test');
    await t.set('#email-provider', 'pabbly');
    await t.press('#email-save');
  }, [
    ['POST', '/api/email-credentials', '{"from_name":"Bridge","email":"b@firm.test","provider":"pabbly","signature_html":null,"signature_text":null}'],
  ]],
  'edit: nothing changed, of each kind': [async (t) => {
    for (const id of [1, 2, 3, 4]) { await t.press(t.row(id, EDIT)); await t.press('#email-save'); }
  }, []],
  'edit: only what changed': [async (t) => { await t.press(t.row(1, EDIT)); await t.set('#email-from-name', 'Office'); await t.press('#email-save'); }, [
    ['PUT', '/api/email-credentials/1', '{"from_name":"Office"}'],
  ]],
  'edit: everything': [async (t) => {
    await t.press(t.row(1, EDIT));
    await t.set('#email-from-name', 'New');
    await t.set('#email-owner', '6');
    await t.set('#email-email', 'new@firm.test');
    await t.set('#email-smtp-host', 'smtp.firm.test');
    await t.set('#email-smtp-port', '587');
    await t.set('#email-smtp-user', 'new');
    await t.set('#email-pw-pass', 'made-up-2');
    await t.press('#email-smtp-secure');
    await t.press('#email-bulk-ok');
    await t.set('#email-events-driver', 'ses');
    await t.set('#email-config-set', 'set-b');
    await t.set('#email-sig-html', '');
    await t.set('#email-sig-text', 'New');
    await t.press('#email-save');
  }, [
    ['PUT', '/api/email-credentials/1', '{"from_name":"New","email":"new@firm.test","signature_html":null,"signature_text":"New","owner_user":6,"smtp_host":"smtp.firm.test","smtp_port":587,"smtp_user":"new","smtp_secure":0,"bulk_ok":1,"events_driver":"ses","driver_config":{"configuration_set":"set-b"},"smtp_pass":"made-up-2"}'],
  ]],
  'edit: the owner taken away': [async (t) => { await t.press(t.row(2, EDIT)); await t.set('#email-owner', ''); await t.press('#email-save'); }, [
    ['PUT', '/api/email-credentials/2', '{"owner_user":null}'],
  ]],
  'edit: an owner who is no longer a user goes with any save': [async (t) => {
    t.S.users = [USERS[1]];
    await t.press(t.row(2, EDIT)); await t.press('#email-save');
  }, [
    ['PUT', '/api/email-credentials/2', '{"owner_user":null}'],
  ]],
  'edit, the users not readable: the owner is left alone': [async (t) => {
    t.S.on['GET /api/admin/users'] = () => { throw refusal(500, 'down'); };
    await t.press(t.row(2, EDIT)); await t.set('#email-from-name', 'I.T.'); await t.press('#email-save');
  }, [
    ['PUT', '/api/email-credentials/2', '{"from_name":"I.T."}'],
  ]],
  'edit: another credential': [async (t) => { await t.press(t.row(2, EDIT)); await t.set('#email-credential-id', '10'); await t.press('#email-save'); }, [
    ['PUT', '/api/email-credentials/2', '{"credential_id":10}'],
  ]],
  'edit: Bulk unticked': [async (t) => { await t.press(t.row(3, EDIT)); await t.press('#email-bulk-ok'); await t.press('#email-save'); }, [
    ['PUT', '/api/email-credentials/3', '{"bulk_ok":0,"events_driver":null,"driver_config":null}'],
  ]],
  'edit: smtp to gmail': [async (t) => { await t.press(t.row(1, EDIT)); await t.set('#email-provider', 'gmail'); await t.set('#email-credential-id', '9'); await t.press('#email-save'); }, [
    ['PUT', '/api/email-credentials/1', '{"provider":"gmail","credential_id":9}'],
  ]],
  'edit: smtp to pabbly': [async (t) => { await t.press(t.row(1, EDIT)); await t.set('#email-provider', 'pabbly'); await t.press('#email-save'); }, [
    ['PUT', '/api/email-credentials/1', '{"provider":"pabbly"}'],
  ]],
  'edit: gmail to smtp': [async (t) => {
    await t.press(t.row(2, EDIT));
    await t.set('#email-provider', 'smtp');
    await t.set('#email-smtp-host', 'mail.firm.test');
    await t.set('#email-smtp-user', 'it');
    await t.press('#email-save');
  }, [
    ['PUT', '/api/email-credentials/2', '{"provider":"smtp","smtp_host":"mail.firm.test","smtp_user":"it"}'],
  ]],
  'show the password, then save another change': [async (t) => {
    await t.press(t.row(1, EDIT)); await t.press('#email-pw-pass-show'); await t.set('#email-from-name', 'Office'); await t.press('#email-save');
  }, [
    ['GET', '/api/email-credentials/1/reveal', null],
    ['PUT', '/api/email-credentials/1', '{"from_name":"Office","smtp_pass":"made-up"}'],
  ]],
  'show it and hide it, then save another change': [async (t) => {
    await t.press(t.row(1, EDIT)); await t.press('#email-pw-pass-show'); await t.press('#email-pw-pass-show'); await t.set('#email-from-name', 'Office'); await t.press('#email-save');
  }, [
    ['GET', '/api/email-credentials/1/reveal', null],
    ['PUT', '/api/email-credentials/1', '{"from_name":"Office"}'],
  ]],
  'delete, from the list and from the editor': [async (t) => { await t.press(t.row(1, DELETE)); await t.press(t.row(2, EDIT)); await t.press('#email-delete'); }, [
    ['DELETE', '/api/email-credentials/1', null],
    ['DELETE', '/api/email-credentials/2', null],
  ]],
  'test, to me and to another; from the editor': [async (t) => {
    await t.press(t.row(1, TEST)); await t.press('#testEmailSend');
    await t.set('#testEmailTo', ' a@b.test '); await t.press('#testEmailSend');
    await t.press('#testEmailCancel');
    await t.press(t.row(2, EDIT)); await t.press('#email-test'); await t.press('#testEmailSend');
  }, [
    ['POST', '/api/email-credentials/1/test', '{"to":"fred@firm.test"}'],
    ['POST', '/api/email-credentials/1/test', '{"to":"a@b.test"}'],
    ['POST', '/api/email-credentials/2/test', '{"to":"fred@firm.test"}'],
  ]],
  'verify aliases, from the list and from the editor': [async (t) => {
    await t.press(t.row(2, VERIFY)); await t.press('#aliasResultClose');
    await t.press(t.row(2, EDIT)); await t.press('#email-verify');
  }, [
    ['GET', '/api/email-credentials/2/verify-aliases', null],
    ['GET', '/api/email-credentials/2/verify-aliases', null],
  ]],
};
test.each(Object.entries(SENT))('sent: %s', async (_name, [steps, sent]) => {
  const t = await boot();
  await steps(t);
  expect(t.sent()).toEqual(sent);
  expect(t.errors).toEqual([]);
});

// ── The list ──
// as mailboxService.senderOwners answers: a box is there because it is linked, has the sender's address, or both
const boxOf = (id, address, how, same = how === 'same_address') => ({ id, address, how, same_address: same });

describe('the list', () => {
  test('opening the tab reads one list, asks for no password, and shows every sender in its group', async () => {
    const t = await boot({ tab: null });
    const from = t.calls.length;
    await t.press('#tab-senders');
    expect(t.asks(from)).toEqual([LIST]);
    expect(t.E('#sec-senders').hidden).toBe(false);
    expect(t.groups()).toEqual(['Mailbox senders (1)', 'Other senders (2)', 'Marketing senders (1)']);
    expect([t.ids('mailbox'), t.ids('open'), t.ids('marketing')]).toEqual([[1], [2, 4], [3]]);
    expect(t.none()).toEqual([]);
    expect(t.errors).toEqual([]);
  });

  test('a group with nobody in it says None', async () => {
    const t = await boot({ rows: [] });
    expect(t.groups()).toEqual(['Mailbox senders (0)', 'Other senders (0)', 'Marketing senders (0)']);
    expect(t.none()).toEqual(['None.', 'None.', 'None.']);
  });

  test('whose each one is, as the server said it', async () => {
    const t = await boot({ rows: [
      sender(1, 'a@firm.test', 'A', SMTP, { kind: 'mailbox', mailboxes: [boxOf(11, 'a@firm.test', 'linked', true)] }),
      sender(2, 'c@firm.test', 'C', SMTP, { kind: 'mailbox', mailboxes: [boxOf(13, 'c@firm.test', 'same_address')] }),
      sender(3, 'd@firm.test', 'D', SMTP),
      sender(4, 'e@firm.test', 'E', { ...SMTP, bulk_ok: 1 }, { kind: 'marketing' }),
      sender(5, 'f@firm.test', 'F', { ...SMTP, bulk_ok: 1 }, { kind: 'marketing', held_at: '2026-12-20T10:00:00.000Z', held_reason: 'complaints 0.4%' }),
      sender(6, 'g@firm.test', 'G', { ...SMTP, bulk_ok: 1 }, { kind: 'marketing', held_at: '2026-12-20T10:00:00.000Z', held_reason: null }),
      sender(7, 'h@firm.test', 'H', SMTP, { kind: 'mailbox', mailboxes: [boxOf(14, 'h@firm.test', 'same_address'), boxOf(15, 'i@firm.test', 'linked'), boxOf(16, 'j@firm.test', 'linked')] }),
      sender(8, 'k@firm.test', 'K', SMTP, { kind: 'mailbox', mailboxes: [boxOf(17, 'k@firm.test', 'linked', true), boxOf(18, 'l@firm.test', 'linked')] }),
      sender(9, 'relay@firm.test', 'R', SMTP, { kind: 'mailbox', mailboxes: [boxOf(19, 'm@firm.test', 'linked'), boxOf(20, 'n@firm.test', 'linked')] }),
      sender(10, 'o@firm.test', 'O', SMTP, { kind: 'mailbox', mailboxes: [boxOf(21, null, 'linked')] }),
    ] });
    expect(t.usedBy(1)).toBe('Mailbox: a@firm.test');
    expect(t.usedBy(2)).toBe('Mailbox: c@firm.testc@firm.test has the same address, but is not linked to this sender.');
    // whose Send counts (mailboxService.grantedSender): a mailbox with the address alone, when there is one
    expect(t.usedBy(7)).toBe('Mailboxes: h@firm.test, i@firm.test, j@firm.testh@firm.test has the same address, but is not linked to this sender.Staff need Send on h@firm.test. Send on i@firm.test, j@firm.test does not count.');
    expect(t.usedBy(8)).toBe('Mailboxes: k@firm.test, l@firm.testStaff need Send on k@firm.test. Send on l@firm.test does not count.');
    expect(t.usedBy(9)).toBe('Mailboxes: m@firm.test, n@firm.test');
    expect(t.usedBy(10)).toBe('Mailbox: mailbox #21');
    expect(t.text('#sender-list tbody[data-kind="mailbox"] .yc-hint')).toBe('Addresses that belong to a mailbox. Staff need Send on the mailbox with the same address or, when no mailbox has it, on a mailbox linked to the sender.');
    expect(t.usedBy(3)).toBe('open to all staff');
    expect(t.usedBy(4)).toBe('—');
    const at = new t.window.Date('2026-12-20T10:00:00.000Z').toLocaleString();
    expect(t.usedBy(5)).toBe(`held since ${at.replace(/\s+/g, ' ')}: complaints 0.4%No marketing email goes out through it until a superuser releases it.`);
    expect(t.usedBy(6)).toContain(': no reason recorded');
    // on a phone the same words are under the address
    for (const id of [1, 2, 3, 5, 7]) expect(t.text(t.row(id, 'td.name-cell'))).toContain(t.usedBy(id));
  });

  test('no sender says whose it is (the server tells only a superuser): one plain list, and nothing claimed', async () => {
    const t = await boot({ rows: ROWS.map((r) => ({ ...r, kind: undefined, mailboxes: undefined })) });
    expect(t.groups()).toEqual(['Senders (4)']);
    expect(t.ids('all')).toEqual([1, 2, 3, 4]);
    expect([t.none(), t.doc.querySelectorAll('#sender-list .yc-hint').length]).toEqual([[], 0]);
    expect([1, 2, 3, 4].map(t.usedBy)).toEqual(['—', '—', '—', '—']);
    expect(t.acts(3)).toEqual(['Edit', 'Delete']); // Bulk is its own column, told to everyone
  });

  test.each([['one this page does not know', { kind: 'shared' }], ['missing, the others\' not', { kind: undefined, mailboxes: undefined }]])('a sender whose kind is %s is listed under Other senders, with no claim about it', async (_n, over) => {
    const t = await boot({ rows: [sender(7, 'x@firm.test', 'X', SMTP, over), ROWS[0]] });
    expect(t.ids('open')).toEqual([7]);
    expect(t.groups()).toEqual(['Mailbox senders (1)', 'Other senders (1)', 'Marketing senders (0)']);
    expect(t.usedBy(7)).toBe('—');
  });

  test('how each one sends, and what can be pressed on it', async () => {
    const t = await boot({ rows: [...ROWS, sender(5, 'lost@firm.test', 'L', { ...GMAIL, credential_id: 99 }, { credential_name: null }), sender(6, 'bare@firm.test', 'B', { ...GMAIL, credential_id: null }, { credential_name: null })] });
    const via = (id) => [t.text(t.row(id, 'td:nth-child(2)')), t.text(t.row(id, 'td:nth-child(3)'))];
    expect([1, 2, 3, 4, 5, 6].map(via)).toEqual([['smtp', 'mail.firm.test'], ['gmail', 'Google'], ['smtp bulk', 'mail.firm.test'], ['pabbly', '—'], ['gmail', 'credential #99 (missing)'], ['gmail', 'no credential linked']]);
    expect([1, 2, 3, 4].map(t.acts)).toEqual([['Edit', 'Test', 'Delete'], ['Edit', 'Test', 'Verify aliases', 'Delete'], ['Edit', 'Delete'], ['Edit', 'Test', 'Delete']]);
  });

  test('every read, good, empty or failed, is what is shown from then on', async () => {
    const t = await boot();
    t.S.on[LIST] = () => { throw refusal(500, `down ${EVIL}`); };
    await t.press('#sender-refresh');
    expect(t.said()[0]).toBe(`Couldn't load the senders: down ${EVIL}`);
    expect(t.groups()).toEqual(['Mailbox senders', 'Other senders', 'Marketing senders']); // no count: nothing is known
    expect(t.none()).toEqual(['—', '—', '—']);
    t.window.eval('renderSenders()'); // drawn again without a read
    expect(t.doc.querySelectorAll('#sender-list tr[data-id]')).toHaveLength(0);
    delete t.S.on[LIST];
    t.S.rows = [];
    await t.show();
    expect(t.said()[0]).toBe('');
    expect(t.none()).toEqual(['None.', 'None.', 'None.']);
    t.S.rows = ROWS;
    await t.press('#sender-refresh');
    expect(t.ids('open')).toEqual([2, 4]);
    expect(t.errors).toEqual([]);
  });

  test('two reads answered out of order: the later one stays', async () => {
    const t = await boot();
    const waiting = [];
    t.S.on[LIST] = () => new Promise((r) => waiting.push(r));
    await t.press('#sender-refresh'); await t.press('#sender-refresh');
    expect(waiting).toHaveLength(2);
    waiting[1]({ email_credentials: [ROWS[1]] }); await settle(t.window);
    waiting[0]({ email_credentials: ROWS }); await settle(t.window);
    expect([t.ids('mailbox'), t.ids('open'), t.ids('marketing')]).toEqual([[], [2], []]);
    expect(t.window.eval('state.creds.map((c) => c.id)')).toEqual([2]);
  });

  test('a good read takes back what a failed read said, not what was said about a sender', async () => {
    const t = await boot();
    t.S.on[`DELETE ${API}/1`] = () => { throw refusal(500, 'no'); };
    await t.press(t.row(1, DELETE));
    await t.show();
    expect(t.said()[0]).toBe('Delete failed: no');
    await t.press('#sender-refresh');
    expect(t.said()[0]).toBe('');
  });
});

// ── The password prompt cancelled ──
describe('a cancelled password prompt changes nothing and says nothing', () => {
  const closed = (t) => [ED, '#testEmailDialog', '#aliasResultDialog'].map(t.open);
  test.each([
    ['Edit', `GET ${API}/2`, (t) => t.press(t.row(2, EDIT))],
    ['+ New sender', 'GET /api/admin/users', (t) => t.press('#email-new')],
    ['Delete', `DELETE ${API}/2`, (t) => t.press(t.row(2, DELETE))],
    ['Verify aliases', `GET ${API}/2/verify-aliases`, (t) => t.press(t.row(2, VERIFY))],
  ])('%s, in the list', async (_n, key, press) => {
    const t = await boot();
    const before = t.E('#sender-list').innerHTML;
    let asked = 0;
    t.S.on[key] = () => { asked += 1; throw cancelled(); };
    await press(t);
    expect([asked, t.said(), closed(t)]).toEqual([1, ['', ''], [false, false, false]]);
    expect(t.E('#sender-list').innerHTML).toBe(before);
    delete t.S.on[key]; // pressed again, and the password given
    await press(t);
    expect(t.calls.filter(([m, u]) => `${m} ${u}` === key)).toHaveLength(2);
    expect(t.errors).toEqual([]);
  });

  test('Test: the dialog stays, with what was typed', async () => {
    const t = await boot();
    t.S.on[`POST ${API}/1/test`] = () => { throw cancelled(); };
    await t.press(t.row(1, TEST));
    await t.set('#testEmailTo', 'a@b.test');
    await t.press('#testEmailSend');
    expect([t.open('#testEmailDialog'), t.E('#testEmailTo').value, t.text('#testEmailMsg'), t.text('#testEmailResult'), t.E('#testEmailSend').disabled]).toEqual([true, 'a@b.test', '', '', false]);
  });

  test.each([
    ['Save', `PUT ${API}/1`, '#email-save', 'Save'],
    ['Delete', `DELETE ${API}/1`, '#email-delete', 'Delete'],
    ['Show', `GET ${API}/1/reveal`, '#email-pw-pass-show', 'Show'],
  ])('%s, in the editor: it stays open with what was typed', async (_n, key, sel, words) => {
    const t = await boot();
    t.S.on[key] = () => { throw cancelled(); };
    await t.press(t.row(1, EDIT));
    await t.set('#email-from-name', 'Typed');
    const from = t.calls.length;
    await t.press(sel);
    expect(t.asks(from)).toEqual([key]);
    expect([t.open(ED), t.E('#email-from-name').value, t.text('#sd-msg'), t.said()]).toEqual([true, 'Typed', '', ['', '']]);
    expect([t.E(sel).disabled, t.E(sel).textContent.trim(), t.E('#email-pw-pass').type]).toEqual([false, words, 'password']);
  });
});

// ── The editor ──
describe('the editor', () => {
  /** t.S.on[key] waits; → what answers it (or fails it). */
  const hold = (t, key) => {
    const h = { n: 0 };
    t.S.on[key] = () => { h.n += 1; return new Promise((r, j) => { h.ok = r; h.no = j; }); };
    return h;
  };

  test('left for another tab while the sender is read: nothing opens over it', async () => {
    const t = await boot();
    const h = hold(t, `GET ${API}/1`);
    await t.press(t.row(1, EDIT));
    await t.press('#tab-mailboxes');
    h.ok({ email_credential: stored(ROWS[0]) }); await settle(t.window);
    expect(t.open(ED)).toBe(false);
    delete t.S.on[`GET ${API}/1`];
    await t.press('#tab-senders');
    await t.press(t.row(1, EDIT)); // and it can be opened again
    expect(t.open(ED)).toBe(true);
  });

  test('pressed twice: one is opened, one is saved, one is deleted, one test is sent', async () => {
    const t = await boot();
    const open = hold(t, `GET ${API}/1`);
    await t.press(t.row(1, EDIT)); await t.press(t.row(1, EDIT)); await t.press('#email-new');
    expect([open.n, t.calls.filter(([, u]) => u === '/api/admin/users').length]).toEqual([1, 0]);
    open.ok({ email_credential: stored(ROWS[0]) }); await settle(t.window);
    await t.set('#email-from-name', 'Office');
    const save = hold(t, `PUT ${API}/1`);
    await t.press('#email-save'); t.window.eval('saveSender(); saveSender()'); await settle(t.window);
    expect(save.n).toBe(1);
    save.ok({}); await settle(t.window);
    const del = hold(t, `DELETE ${API}/2`);
    await t.press(t.row(2, DELETE)); await t.press(t.row(2, DELETE));
    expect(del.n).toBe(1);
    del.ok({}); await settle(t.window);
    const send = hold(t, `POST ${API}/1/test`);
    await t.press(t.row(1, TEST)); await t.press('#testEmailSend'); t.window.eval('sendTestEmail()');
    expect(send.n).toBe(1);
  });

  test('while an answer is on its way the dialog cannot be closed; a refusal is said in it and nothing typed is lost', async () => {
    const t = await boot();
    await t.press(t.row(1, EDIT));
    await t.set('#email-from-name', 'Office');
    const h = hold(t, `PUT ${API}/1`);
    await t.press('#email-save');
    expect([...t.E('#sd-actions').children].every((b) => b.disabled)).toBe(true);
    await t.key('Escape'); t.E(ED).click(); t.window.eval('closeSender()'); await settle(t.window);
    expect(t.open(ED)).toBe(true);
    h.no(refusal(409, `taken ${EVIL}`)); await settle(t.window);
    expect([t.open(ED), t.text('#sd-msg'), t.E('#email-from-name').value, t.E('#email-save').disabled]).toEqual([true, `taken ${EVIL}`, 'Office', false]);
  });

  test('the test dialog cannot be closed while it sends; it says what came of it', async () => {
    const t = await boot();
    await t.press(t.row(1, TEST));
    expect([t.text('#testEmailFromLabel'), t.E('#testEmailTo').value]).toEqual(['office@firm.test', 'fred@firm.test']);
    const h = hold(t, `POST ${API}/1/test`);
    await t.press('#testEmailSend');
    await t.press('#testEmailCancel'); await t.key('Escape'); t.E('#testEmailDialog').click();
    expect(t.open('#testEmailDialog')).toBe(true);
    h.no(refusal(500, `no ${EVIL}`)); await settle(t.window);
    expect(t.text('#testEmailMsg')).toBe(`Send failed: no ${EVIL}`);
    t.S.on[`POST ${API}/1/test`] = () => ({ recipient: EVIL });
    await t.press('#testEmailSend');
    expect([t.text('#testEmailMsg'), t.text('#testEmailResult')]).toEqual(['', `Test email sent to ${EVIL} — check the inbox.`]);
    await t.press('#testEmailCancel');
    expect(t.open('#testEmailDialog')).toBe(false);
  });

  test('beside the dialog and Escape close it only when nothing was typed; Cancel always does', async () => {
    const t = await boot();
    await t.press(t.row(1, EDIT)); await t.key('Escape');
    expect(t.open(ED)).toBe(false);
    await t.press(t.row(1, EDIT)); await t.set('#email-from-name', 'Typed');
    await t.key('Escape'); t.E(ED).click();
    expect([t.open(ED), t.said()[1], t.E('#email-from-name').value]).toEqual([true, 'Not saved. Press Save, or Cancel to drop your changes.', 'Typed']);
    await t.press('#email-cancel');
    expect([t.open(ED), t.sent()]).toEqual([false, []]);
    await t.press(t.row(1, EDIT));
    expect(t.E('#email-from-name').value).toBe('The Office');
  });

  test('Escape closes the dialog on top, not the editor under it', async () => {
    const t = await boot();
    await t.press(t.row(2, EDIT)); await t.press('#email-test'); await t.key('Escape');
    expect([t.open('#testEmailDialog'), t.open(ED)]).toEqual([false, true]);
    await t.press('#email-verify'); await t.key('Escape');
    expect([t.open('#aliasResultDialog'), t.open(ED)]).toEqual([false, true]);
  });

  test.each([
    ['#email-from-name', 'From name is required.'], ['#email-email', 'Email address is required.'],
    ['#email-smtp-host', 'SMTP host is required.'], ['#email-smtp-user', 'SMTP user is required.'],
  ])('%s emptied: said, not sent, and the rest stays as typed', async (sel, words) => {
    const t = await boot();
    await t.press(t.row(1, EDIT)); await t.set('#email-sig-text', 'typed'); await t.set(sel, '');
    await t.press('#email-save');
    expect([t.text('#sd-msg'), t.E('#email-sig-text').value, t.sent()]).toEqual([words, 'typed', []]);
  });

  test('a new sender without a password, with a bad address, or with no credential is not sent', async () => {
    const t = await boot();
    await t.press('#email-new');
    await t.set('#email-from-name', 'D'); await t.set('#email-email', 'nope'); await t.press('#email-save');
    expect(t.text('#sd-msg')).toBe('Email address looks invalid.');
    await t.set('#email-email', 'd@firm.test'); await t.set('#email-smtp-host', 'h'); await t.set('#email-smtp-user', 'u'); await t.press('#email-save');
    expect(t.text('#sd-msg')).toBe('SMTP password is required for new senders.');
    await t.set('#email-provider', 'gmail'); await t.press('#email-save');
    expect([t.text('#sd-msg'), t.sent()]).toEqual(['Select a credential for gmail senders.', []]);
  });

  test('what is offered: a new sender has nothing to delete, test or verify; a marketing one cannot be tested', async () => {
    const t = await boot();
    const offered = () => ['#email-delete', '#email-test', '#email-verify'].map((s) => !t.E(s).hidden);
    const seen = [];
    for (const sel of ['#email-new', t.row(1, EDIT), t.row(2, EDIT), t.row(3, EDIT)]) { await t.press(sel); seen.push(offered()); await t.press('#email-cancel'); }
    expect(seen).toEqual([[false, false, false], [true, true, false], [true, true, true], [true, false, false]]);
  });

  test('a stored password is not shown; Show asks for it, and it is gone when the editor closes', async () => {
    const t = await boot();
    await t.press(t.row(1, EDIT));
    expect([t.E('#email-pw-pass').value, t.E('#email-pw-pass').type]).toEqual(['', 'password']);
    await t.press('#email-pw-pass-show');
    expect([t.E('#email-pw-pass').value, t.E('#email-pw-pass').type, t.E('#email-pw-pass-show').textContent]).toEqual(['made-up', 'text', 'Hide (30s)']);
    await t.press('#email-cancel');
    expect([t.E('#email-pw-pass').value, t.E('#email-pw-pass').type]).toEqual(['', 'password']);
    // nor is a typed one left behind
    await t.press(t.row(1, EDIT)); await t.set('#email-pw-pass', 'made-up-2'); await t.press('#email-cancel');
    expect(t.E('#email-pw-pass').value).toBe('');
    // answered after the editor was closed: it is put nowhere
    await t.press(t.row(1, EDIT));
    const h = hold(t, `GET ${API}/1/reveal`);
    await t.press('#email-pw-pass-show'); await t.press('#email-cancel'); await t.press(t.row(3, EDIT));
    h.ok({ revealed: { smtp_pass: 'made-up' } }); await settle(t.window);
    expect([t.text('#sd-title'), t.E('#email-pw-pass').value, t.E('#email-pw-pass').type]).toEqual(['Edit sender #3', '', 'password']);
  });

  describe('the shown password\'s 30 seconds', () => {
    /** The page's intervals, run by hand: tick(n) = n seconds. */
    const clock = (t) => {
      const on = new Map(); let last = 0;
      t.window.setInterval = (fn, ms) => { expect(ms).toBe(1000); last += 1; on.set(last, fn); return last; };
      t.window.clearInterval = (id) => on.delete(id);
      return { on, tick: (n) => { for (let i = 0; i < n; i += 1) for (const fn of [...on.values()]) fn(); } };
    };
    const box = (t) => [t.E('#email-pw-pass').value, t.E('#email-pw-pass').type, t.E('#email-pw-pass-show').textContent];
    const show = async () => {
      const t = await boot(); const c = clock(t);
      await t.press(t.row(1, EDIT)); await t.press('#email-pw-pass-show');
      return { t, c };
    };

    test('counted down, then it is hidden and gone, and can be shown again', async () => {
      const { t, c } = await show();
      c.tick(29);
      expect(box(t)).toEqual(['made-up', 'text', 'Hide (1s)']);
      c.tick(1);
      expect([box(t), c.on.size]).toEqual([['', 'password', 'Show'], 0]);
      await t.press('#email-pw-pass-show');
      expect(box(t)).toEqual(['made-up', 'text', 'Hide (30s)']);
    });

    test.each([
      ['Cancel', async (t) => t.press('#email-cancel')],
      ['Save', async (t) => { await t.set('#email-from-name', 'Office'); await t.press('#email-save'); }],
      ['Delete', async (t) => t.press('#email-delete')],
    ])('closed by %s: the count stops, and what is typed in the next editor stays', async (_n, close) => {
      const { t, c } = await show();
      await close(t);
      expect([t.open(ED), c.on.size]).toEqual([false, 0]);
      await t.press(t.row(3, EDIT)); await t.set('#email-pw-pass', 'made-up-2');
      c.tick(31);
      expect(box(t)).toEqual(['made-up-2', 'password', 'Show']);
    });
  });

  test('its own error stays while the list behind it is read and drawn again', async () => {
    const t = await boot();
    await t.press('#email-new'); await t.press('#email-save');
    await t.press('#sender-refresh'); t.window.eval('renderSenders()');
    expect([t.text('#sd-msg'), t.E('#sd-msg').classList.contains('show')]).toEqual(['From name is required.', true]);
    t.S.on[LIST] = () => { throw refusal(500, 'down'); };
    await t.press('#sender-refresh');
    expect(t.text('#sd-msg')).toBe('From name is required.');
  });

  test('a test needs an address to go to', async () => {
    const t = await boot();
    t.window.firmData.currentUser.email = '';
    await t.press(t.row(1, TEST));
    expect(t.E('#testEmailSend').disabled).toBe(true);
    await t.set('#testEmailTo', 'a@b.test');
    expect(t.E('#testEmailSend').disabled).toBe(false);
    await t.set('#testEmailTo', '  ');
    expect(t.E('#testEmailSend').disabled).toBe(true);
    t.window.eval('sendTestEmail()');
    expect(t.sent()).toEqual([]);
  });

  describe('the credential of a Google sender', () => {
    const picker = async (over, creds, fail) => {
      const t = await boot({ rows: [sender(2, 'it@firm.test', 'IT', GMAIL, over)] });
      if (creds) t.S.creds = creds;
      if (fail) t.S.on['GET /api/credentials'] = () => { throw refusal(500, 'down'); };
      await t.press(t.row(2, EDIT));
      return t;
    };
    test('the connected ones are offered, the stored one chosen', async () => {
      const t = await picker({});
      expect(t.options('#email-credential-id')).toEqual([['9', 'Google (#9)', true], ['10', 'Google two (#10)', false]]);
    });
    test.each([
      ['no longer connected', { credential_id: 12, credential_name: 'Lapsed' }, null, false, 'Lapsed (#12) — not connected'],
      ['not in the list', { credential_id: 77, credential_name: 'Hidden' }, null, false, 'Hidden (#77) — not in the list'],
      ['the only one there is', { credential_id: 77, credential_name: null }, [], false, 'Credential (#77) — not in the list'],
      ['the list not read', { credential_id: 77, credential_name: 'Hidden' }, null, true, 'Hidden (#77)'],
    ])('stored, %s: it stays, chosen, and a save of something else leaves it alone', async (_n, over, creds, fail, words) => {
      const t = await picker(over, creds, fail);
      const id = String(over.credential_id);
      expect(t.options('#email-credential-id').find(([v]) => v === id)).toEqual([id, words, true]);
      if (fail) expect(t.text('#sd-msg')).toBe('Could not load credentials: down');
      await t.set('#email-from-name', 'I.T.'); await t.press('#email-save');
      expect(t.sent()).toEqual([['PUT', `${API}/2`, '{"from_name":"I.T."}']]);
    });
    test('a new sender has to choose; one connected meanwhile is offered on coming back, and the choice is kept', async () => {
      const t = await boot();
      await t.press('#email-new'); await t.set('#email-provider', 'gmail');
      expect(t.options('#email-credential-id')[0]).toEqual(['', '— select credential —', true]);
      await t.set('#email-credential-id', '10');
      t.S.creds = [...CREDS, { id: 14, name: 'Third', type: 'oauth2', oauth_status: 'connected' }];
      await t.show();
      expect(t.options('#email-credential-id').map(([v, , on]) => [v, on])).toEqual([['9', false], ['10', true], ['14', false]]);
    });
    test('none connected: said, with where to make one', async () => {
      const t = await boot(); t.S.creds = [];
      await t.press('#email-new'); await t.set('#email-provider', 'gmail');
      expect(t.text('#email-credential-host')).toBe('No connected oauth2 credentials found. Create one in Connections → API Credentials and complete the Authorize flow before linking it here.');
    });
  });

  test('the signature is shown in a frame that may run nothing and is no part of the page', async () => {
    const t = await boot();
    await t.press(t.row(1, EDIT));
    const frame = t.E('#email-sig-preview');
    expect([frame.tagName, frame.getAttribute('sandbox')]).toEqual(['IFRAME', '']);
    expect(frame.srcdoc).toContain('<b>Office</b>');
    await t.set('#email-sig-html', `<p>x</p>${EVIL}`);
    expect(frame.srcdoc).toContain(EVIL);
    expect(t.doc.querySelector('img')).toBe(null);
    await t.set('#email-sig-html', ' ');
    expect(frame.srcdoc).toContain('No signature set.');
  });

  test('a signature the server refuses: its sentence, as text, with the form still open', async () => {
    const t = await boot();
    const said = 'Signature (HTML) not saved. <img src=x onerror=x> is not allowed.';
    t.S.on['PUT /api/email-credentials/1'] = () => { throw refusal(400, said, { code: 'signature_rejected' }); };
    await t.press(t.row(1, EDIT));
    await t.set('#email-sig-html', EVIL);
    await t.press('#email-save');
    expect([t.E('#sd-msg').textContent, t.E('#sd-msg').children.length, t.open('#sd-backdrop')]).toEqual([said, 0, true]);
    expect(t.E('#email-sig-html').value).toBe(EVIL);
  });
  test('a stored signature that is not allowed: its text is there to fix and it says so; another change does not send it', async () => {
    const t = await boot();
    t.S.on['GET /api/email-credentials/1'] = () => ({ status: 'success', email_credential: { ...stored(ROWS[0]), signature_html: '', signature_blocked: true, signature_html_raw: EVIL } });
    await t.press(t.row(1, EDIT));
    expect(t.E('#email-sig-html').value).toBe(EVIL);
    expect(t.text('#sd-msg')).toContain('holds HTML that is not allowed');
    expect(t.doc.querySelector('img')).toBe(null);
    await t.set('#email-from-name', 'Office two');
    await t.press('#email-save');
    expect(t.calls.filter(([m]) => m === 'PUT')).toEqual([['PUT', '/api/email-credentials/1', '{"from_name":"Office two"}']]);
  });
});

// ── Delete, and what the other tab knows ──
describe('saved and deleted', () => {
  // mailboxService.deleteSender's words
  const SENTENCE = 'office@firm.test is the sender of the mailbox office@firm.test, so it was not deleted. Choose another sender for that mailbox, or switch its sending off, first.';

  test('409: the server\'s sentence as it is, from the list and in the editor; nothing is gone', async () => {
    const t = await boot();
    t.S.on[`DELETE ${API}/1`] = () => { throw refusal(409, SENTENCE); };
    await t.press(t.row(1, DELETE));
    expect([t.said(), t.ids('mailbox')]).toEqual([[SENTENCE, ''], [1]]);
    expect(t.doc.activeElement).toBe(t.E('#sender-error'));
    await t.press(t.row(1, EDIT)); await t.press('#email-delete');
    expect([t.open(ED), t.text('#sd-msg'), t.said()[1]]).toEqual([true, SENTENCE, '']);
  });

  test('Delete asks first; "no" sends nothing', async () => {
    const t = await boot();
    t.S.yes = false;
    await t.press(t.row(1, DELETE)); await t.press(t.row(1, EDIT)); await t.press('#email-delete');
    expect(t.asked).toEqual(Array(2).fill('Delete email sender "office@firm.test"?\n\nThis cannot be undone.'));
    expect([t.sent(), t.open(ED)]).toEqual([[], true]);
  });

  test.each([
    ['saved', async (t) => { await t.press(t.row(1, EDIT)); await t.set('#email-email', 'new@firm.test'); }, '#email-save', 'Saved.'],
    ['deleted in the editor', (t) => t.press(t.row(1, EDIT)), '#email-delete', 'Deleted.'],
    ['deleted in the list', async () => {}, `#sender-list tr[data-id="1"] ${DELETE}`, 'Deleted.'],
  ])('%s: the senders and the mailboxes are both read again, and the mailbox editor offers what is there now', async (_n, before, sel, words) => {
    const t = await boot();
    await before(t);
    t.S.rows = [sender(8, 'eight@firm.test', 'Eight', SMTP), ROWS[2]];
    t.S.boxes = [{ ...BOX, display_name: 'Renamed' }];
    const from = t.calls.length;
    await t.press(sel);
    expect(t.asks(from).slice(1).sort()).toEqual([LIST, 'GET /api/mailboxes']);
    expect([t.said(), t.open(ED), t.ids('open'), t.ids('mailbox')]).toEqual([['', words], false, [8], []]);
    await t.press('#tab-mailboxes');
    expect(t.text('#mb-tbody')).toContain('Renamed');
    await t.press('#new-btn');
    const offered = t.options('#mb-cred').map(([v]) => v);
    expect(offered).toContain('8');
    expect(offered).not.toContain('1');
    expect(offered).not.toContain('3'); // a marketing sender is never a mailbox's
  });

  test('saved, but the read after it failed: the mailbox editor reads the senders again rather than offer the old ones', async () => {
    const t = await boot();
    await t.press('#tab-mailboxes'); await t.press('#new-btn'); await t.press('#mb-cancel'); // its senders are known
    await t.press('#tab-senders');
    await t.press(t.row(1, EDIT)); await t.set('#email-from-name', 'Office');
    t.S.on[LIST] = () => { throw refusal(500, 'down'); };
    await t.press('#email-save');
    expect(t.said()).toEqual(["Couldn't load the senders: down", 'Saved.']);
    delete t.S.on[LIST]; t.S.rows = [sender(8, 'eight@firm.test', 'Eight', SMTP)];
    await t.press('#tab-mailboxes'); await t.press('#new-btn');
    expect(t.options('#mb-cred').map(([v]) => v)).toContain('8');
  });

  test('a save that found the address is not one Google allows says so; a plain yes says nothing', async () => {
    const t = await boot();
    const save = async (alias_verification) => {
      t.S.on[`PUT ${API}/2`] = () => ({ alias_verification });
      await t.press(t.row(2, EDIT)); await t.set('#email-from-name', `n${t.calls.length}`); await t.press('#email-save');
      const seen = t.open('#aliasResultDialog') && [t.text('#aliasResultTitle'), t.text('#aliasResultBody')];
      if (seen) await t.press('#aliasResultClose');
      return seen;
    };
    expect(await save({ ok: true, matches: true })).toBe(false);
    expect(await save(null)).toBe(false);
    const no = await save({ ok: true, matches: false, row_email: 'it@firm.test', all_aliases: [{ sendAsEmail: 'root@firm.test', isPrimary: true, verificationStatus: 'accepted' }] });
    expect(no[0]).toBe('⚠ Alias not verified');
    expect(no[1]).toContain('silently arrive from root@firm.test');
    const bad = await save({ ok: false, error: 'scope missing' });
    expect(bad[0]).toBe('⚠ Alias verification failed');
    expect(bad[1]).toContain('scope missing');
  });
});

// ── Text ──
test('whatever the server says is text: in the rows, the editor, the messages and the alias results', async () => {
  const id = (n, kind, base, over = {}) => sender(n, `${EVIL}@x.test`, EVIL, base, { kind, ...over });
  const t = await boot({ rows: [
    id(1, 'mailbox', { ...SMTP, smtp_host: EVIL, smtp_user: EVIL }, { mailboxes: [boxOf(11, EVIL, 'linked'), boxOf(12, `${EVIL}@x.test`, 'same_address')] }),
    id(2, 'open', GMAIL, { credential_name: EVIL, credential_id: 77 }),
    id(3, 'open', { ...GMAIL, credential_id: EVIL }, { credential_name: null }),
    id(4, 'marketing', { ...SMTP, bulk_ok: 1, provider: EVIL }, { held_at: '2026-12-20T10:00:00.000Z', held_reason: EVIL }),
  ] });
  const clean = () => { expect(t.doc.querySelectorAll('img')).toHaveLength(0); expect(t.window.pwned).toBeUndefined(); };
  clean();
  expect(t.text('#sender-list').split(EVIL).length).toBeGreaterThan(12);
  t.S.users = [{ user: 6, username: EVIL, user_name: EVIL }];
  t.S.creds = [{ id: 9, name: EVIL, type: 'oauth2', oauth_status: 'connected' }];
  await t.press(t.row(2, EDIT));
  expect([t.E('#email-from-name').value, t.options('#email-credential-id').length]).toEqual([EVIL, 2]);
  // the parser drops an <img> inside a <select>, so the words themselves have to be there
  const owner = t.E('#email-owner option[value="6"]');
  expect([owner.textContent, owner.children.length, t.E('#email-owner').children.length]).toEqual([`${EVIL} (${EVIL})`, 0, 2]);
  clean();
  t.S.on[`GET ${API}/2/verify-aliases`] = () => { throw refusal(500, EVIL); };
  await t.press('#email-verify'); expect(t.text('#aliasResultBody')).toContain(EVIL); clean();
  await t.press('#aliasResultClose');
  t.S.on[`GET ${API}/2/verify-aliases`] = () => ({ ok: true, matches: false, row_email: EVIL, all_aliases: [{ sendAsEmail: EVIL, isPrimary: true, verificationStatus: EVIL }] });
  await t.press('#email-verify'); expect(t.text('#aliasResultBody').split(EVIL)).toHaveLength(5); clean();
  await t.press('#aliasResultClose');
  t.S.on[`GET ${API}/2/verify-aliases`] = () => ({ ok: true, matches: true, row_email: EVIL, matched_entry: { displayName: EVIL, verificationStatus: EVIL } });
  await t.press('#email-verify'); expect(t.text('#aliasResultBody').split(EVIL)).toHaveLength(4); clean();
  await t.press('#aliasResultClose'); await t.press('#email-cancel');
  t.S.on[`GET ${API}/1`] = () => { throw refusal(500, EVIL); };
  await t.press(t.row(1, EDIT));
  expect(t.said()[0]).toBe(`Couldn't open the sender: ${EVIL}`); clean();
});

test('Verify aliases: one question at a time, and its dialog waits for the answer', async () => {
  const t = await boot();
  let answer; let n = 0;
  t.S.on[`GET ${API}/2/verify-aliases`] = () => { n += 1; return new Promise((r) => { answer = r; }); };
  await t.press(t.row(2, VERIFY)); await t.press(t.row(2, VERIFY)); await t.key('Escape');
  expect([n, t.open('#aliasResultDialog'), t.E('#aliasResultClose').disabled]).toEqual([1, true, true]);
  answer({ ok: true, matches: true, row_email: 'it@firm.test', matched_entry: { verificationStatus: 'accepted' } }); await settle(t.window);
  expect([t.text('#aliasResultTitle'), t.E('#aliasResultClose').disabled]).toEqual(['✓ Alias verified', false]);
  await t.press('#aliasResultClose');
  expect(t.open('#aliasResultDialog')).toBe(false);
});

// ── connections.html ──
describe('the Email Senders tab of connections.html', () => {
  const old = (shell) => boot({ html: pub('connections.html'), libs: [], tab: '.tab[data-tab="email"]', host: '#panel-email', shell });

  test('says where the senders went and opens that page; it reads no sender', async () => {
    const went = [];
    const t = await old({ ycLauncher: { exec: (id) => { went.push(id); return true; } } });
    expect(t.text('#panel-email')).toBe('Email senders are now on the Channels page. Open Channels');
    await t.press('#email-open-channels');
    expect(went).toEqual(['adminMailboxes']);
    expect(t.calls.filter(([, u]) => u.startsWith(API))).toEqual([]);
    expect(t.errors).toEqual([]);
  });

  test.each([['has no such page', { ycLauncher: { exec: () => false } }], ['cannot open one', {}]])('a shell that %s: said', async (_n, shell) => {
    const t = await old(shell);
    await t.press('#email-open-channels');
    expect(t.text('#toast-host')).toBe('The Channels page could not be opened from here — open Admin → Channels.');
  });

  test('nothing of the senders is left in it', () => {
    const src = pub('connections.html');
    for (const gone of ['email-credentials', 'state.email', 'loadEmails', 'renderEmail', 'testEmail', 'aliasResult', 'signature', 'smtp_', 'bulk_ok']) expect([gone, src.includes(gone)]).toEqual([gone, false]);
  });
});
