/**
 * @jest-environment node
 *
 * tests/connectionsBasicCredential.test.js — public/connections.html, the
 * credential editor for type `basic`, booted in jsdom against a stub apiSend
 * (the tests/phoneSPH.pane.test.js harness) and driven through its rendered
 * controls. GET /api/credentials/:id masks BOTH username and password as null
 * and PUT merges the sent config over the stored one, so a blank Username box
 * must send no `username` key — an empty string would erase the stored one.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const CONN = fs.readFileSync(path.join(__dirname, '../public/connections.html'), 'utf8');
const KEEP = '(unchanged — leave empty to keep current)';

const DOMS = [];
afterEach(() => { DOMS.splice(0).forEach((d) => { try { d.window.close(); } catch (_) { /* noop */ } }); });
const tick = (w, ms = 40) => new Promise((r) => w.setTimeout(r, ms));

// What the server answers: secrets masked, everything else as stored.
const ROW = { id: 5, name: 'Court feed', type: 'basic', config: { username: null, password: null }, allowed_urls: ['https://old.example.test/*'], verbose: 0, oauth_status: null };

function inlineScripts(html) {
  const noComments = html.replace(/<!--[\s\S]*?-->/g, '');
  const bodyHtml = (noComments.match(/<body[^>]*>([\s\S]*)<\/body>/) || [])[1] || '';
  const inline = [...noComments.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  return { bodyHtml: bodyHtml.replace(/<script[\s\S]*?<\/script>/g, ''), inline };
}

async function boot() {
  const dom = new JSDOM('<!DOCTYPE html><html><head></head><body></body></html>', { url: 'https://app.example.test/connections.html', runScripts: 'dangerously', pretendToBeVisual: true });
  DOMS.push(dom);
  const { window } = dom;
  const doc = window.document;
  window.firmData = { currentUser: { roles: 'su' } }; // the page empties itself for anyone else
  const calls = [];
  window.apiSend = async (url, method = 'GET', payload = null) => {
    calls.push({ url, method, payload: payload == null ? null : JSON.parse(JSON.stringify(payload)) });
    if (method === 'GET' && url === '/api/credentials?system=1') return { credentials: [JSON.parse(JSON.stringify(ROW))] };
    if (method === 'GET' && url === '/api/credentials/5') return { credential: JSON.parse(JSON.stringify(ROW)) };
    if (method === 'PUT' && url === '/api/credentials/5') return { status: 'success' };
    if (method === 'POST' && url === '/api/credentials') return { status: 'success', id: 6 };
    if (method === 'GET' && url === '/api/email-credentials') return { email_credentials: [] };
    if (method === 'GET' && url === '/api/phone-lines/admin') return { phone_lines: [], providers: {} };
    throw new Error(`unexpected ${method} ${url}`);
  };
  const { bodyHtml, inline } = inlineScripts(CONN);
  doc.body.innerHTML = bodyHtml;
  expect(inline.length).toBe(1); // a second inline block means this harness is stale
  const errors = [];
  window.addEventListener('error', (e) => errors.push(String(e.error || e.message)));
  window.addEventListener('unhandledrejection', (e) => errors.push(String(e.reason)));
  const sc = doc.createElement('script');
  sc.textContent = inline[0];
  doc.body.appendChild(sc);
  await tick(window, 80);

  const E = (id) => doc.getElementById(id);
  const click = async (node) => { node.click(); await tick(window); };
  const type = (id, value) => { E(id).value = value; E(id).dispatchEvent(new window.Event('input', { bubbles: true })); };
  const writes = () => calls.filter((c) => c.method !== 'GET');
  return { window, doc, E, click, type, writes, errors };
}

async function openExisting() {
  const p = await boot();
  await p.click(p.doc.querySelector('tr[data-id="5"] button[data-action="edit"]'));
  expect(p.E('cred-basic-user').value).toBe(''); // masked by the server
  return p;
}

async function openNew() {
  const p = await boot();
  await p.click(p.E('cred-new'));
  p.E('cred-type').value = 'basic';
  p.E('cred-type').dispatchEvent(new p.window.Event('change', { bubbles: true }));
  return p;
}

describe('connections.html — editing a Basic credential', () => {
  test('Username left blank: only the changed field is sent, no username and no password', async () => {
    const p = await openExisting();
    p.type('cred-allowed', 'https://new.example.test/*');
    await p.click(p.E('cred-save'));
    expect(p.writes()).toEqual([{ url: '/api/credentials/5', method: 'PUT', payload: { allowed_urls: ['https://new.example.test/*'] } }]);
    expect(p.errors).toEqual([]);
  });

  test('a new password with Username blank: the config sent has no username key', async () => {
    const p = await openExisting();
    p.type('cred-pw-pass', 'fake-pass');
    await p.click(p.E('cred-save'));
    expect(p.writes()).toEqual([{ url: '/api/credentials/5', method: 'PUT', payload: { config: { password: 'fake-pass' } } }]);
  });

  test('a Username typed is sent exactly, without a password key', async () => {
    const p = await openExisting();
    p.type('cred-basic-user', 'new.user');
    await p.click(p.E('cred-save'));
    expect(p.writes()).toEqual([{ url: '/api/credentials/5', method: 'PUT', payload: { config: { username: 'new.user' } } }]);
  });

  test('the Username box says blank keeps the stored value, in the password box\'s words', async () => {
    const p = await openExisting();
    expect(p.E('cred-basic-user').getAttribute('placeholder')).toBe(KEEP);
    expect(p.E('cred-pw-pass').getAttribute('placeholder')).toBe(KEEP);
  });
});

describe('connections.html — a new Basic credential', () => {
  test('username is sent, typed or empty', async () => {
    for (const username of ['first.user', '']) {
      const p = await openNew();
      p.type('cred-name', 'Fresh');
      p.type('cred-basic-user', username);
      p.type('cred-pw-pass', 'fake-pass');
      await p.click(p.E('cred-save'));
      expect(p.writes()).toEqual([{ url: '/api/credentials', method: 'POST', payload: { name: 'Fresh', type: 'basic', allowed_urls: [], verbose: 0, system_only: false, config: { username, password: 'fake-pass' } } }]);
      expect(p.errors).toEqual([]);
    }
  });

  test('the Username box has no placeholder', async () => {
    const p = await openNew();
    expect(p.E('cred-basic-user').hasAttribute('placeholder')).toBe(false);
  });
});

// Automation credential security S2 (2026-12-25): the System only box shows what
// is stored and sends a change only when it changed.
describe('connections.html — the System only box', () => {
  afterEach(() => { delete ROW.system_only; });

  test.each([[1, true], [0, false], [undefined, false]])('stored %p renders ticked = %p, and an untouched save sends nothing about it', async (stored, ticked) => {
    if (stored !== undefined) ROW.system_only = stored;
    const p = await openExisting();
    expect(p.E('cred-system-only').checked).toBe(ticked);
    p.type('cred-allowed', 'https://new.example.test/*');
    await p.click(p.E('cred-save'));
    expect(p.writes()).toEqual([{ url: '/api/credentials/5', method: 'PUT', payload: { allowed_urls: ['https://new.example.test/*'] } }]);
    expect(p.errors).toEqual([]);
  });

  test('ticking sends true, unticking a stored 1 sends false — nothing else', async () => {
    let p = await openExisting();
    await p.click(p.E('cred-system-only'));
    await p.click(p.E('cred-save'));
    expect(p.writes()).toEqual([{ url: '/api/credentials/5', method: 'PUT', payload: { system_only: true } }]);

    ROW.system_only = 1;
    p = await openExisting();
    await p.click(p.E('cred-system-only'));
    await p.click(p.E('cred-save'));
    expect(p.writes()).toEqual([{ url: '/api/credentials/5', method: 'PUT', payload: { system_only: false } }]);
    expect(p.errors).toEqual([]);
  });

  test('a new credential with the box ticked is created system only', async () => {
    const p = await openNew();
    p.type('cred-name', 'Fresh');
    p.type('cred-pw-pass', 'fake-pass');
    await p.click(p.E('cred-system-only'));
    await p.click(p.E('cred-save'));
    expect(p.writes()).toHaveLength(1);
    expect(p.writes()[0].payload).toMatchObject({ name: 'Fresh', system_only: true });
  });
});

