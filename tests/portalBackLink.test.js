// tests/portalBackLink.test.js
//
// The client portal's case page back link, for a client with ONE case.
//
// cases.html sends a single-case client straight into the case
// (location.replace). case.html's back link pointed at cases.html, so for
// that client "← Your cases" landed on the same case again, for ever (Fred,
// on the first brand portal, 2026-12-19; the firm's portal did the same).
// cases.html now records the only case's id per tab (sessionStorage
// 'portal_only_case') and case.html points the link at home for THAT id.
//
// Boots the real pages in jsdom against the real portal.js, transport stubbed
// (the harness of tests/portalCaseUi.timeline.test.js). jsdom does not
// navigate: a location.replace surfaces as a "Not implemented: navigation"
// jsdomError, which is how the redirect is observed.
//
// Run:
//   npx jest tests/portalBackLink.test.js

'use strict';

const fs   = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');

const ROOT     = path.join(__dirname, '..');
const read     = (f) => fs.readFileSync(path.join(ROOT, 'public/portal', f), 'utf8');
const PORTALJS = read('portal.js');
const KEY      = 'portal_only_case';

const DOMS = [];
afterEach(() => {
  DOMS.splice(0).forEach(d => { try { d.window.close(); } catch (_) { /* noop */ } });
});

const tick = (w, ms) => new Promise(r => w.setTimeout(r, ms));

/**
 * Boot one portal page.
 * @param {string} file     'cases.html' | 'case.html'
 * @param {string} query    '' or '?id=…'
 * @param {object} api      url → JSON body
 * @param {object} session  sessionStorage to start with
 * @param {boolean} noStorage  sessionStorage access throws
 */
async function boot(file, query, api, session = {}, noStorage = false) {
  const html = read(file);
  const navigations = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', (e) => {
    if (/Not implemented: navigation/.test(String(e && e.message))) navigations.push(1);
  });
  const dom = new JSDOM(html, {
    url: `https://app.4lsg.com/portal/${file}${query}`,
    runScripts: 'outside-only',
    virtualConsole,
  });
  DOMS.push(dom);
  const { window } = dom;
  window.localStorage.setItem('portal_token', 'test-token');
  Object.keys(session).forEach(k => window.sessionStorage.setItem(k, session[k]));
  if (noStorage) {
    Object.defineProperty(window, 'sessionStorage', {
      configurable: true,
      get() { throw new Error('storage refused'); },
    });
  }

  window.fetch = async (url) => {
    const body = api[String(url)];
    if (!body) return { ok: true, status: 200, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => body };
  };
  const errors = [];
  window.addEventListener('error', e => errors.push(String(e.error || e.message)));
  window.addEventListener('unhandledrejection', e => errors.push(String(e.reason)));

  const inline = [...html.replace(/<!--[\s\S]*?-->/g, '').matchAll(
    /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1]);
  expect(inline).toHaveLength(1);
  window.eval(PORTALJS);
  window.eval(inline[0]);
  await tick(window, 40);
  return { window, navigations, errors };
}

const caseRow  = (id) => ({ case_id: id, title: 'Mediation', docket: null });
const caseBody = (id) => ({ status: 'success', case: {
  case_id: id, title: 'Mediation', docket: null, meeting341: null, cards: [],
  next_steps: null, timeline: { done: [], current: null, upcoming: [] },
} });
const stored = (w) => w.sessionStorage.getItem(KEY);
const link   = (w) => w.document.getElementById('backlink');

describe('cases.html — says which case is the only one', () => {
  test('one case: its id is recorded and the page redirects', async () => {
    const { window, navigations, errors } = await boot('cases.html', '',
      { '/api/portal/cases': { status: 'success', cases: [caseRow('QT95JG7E')] } });
    expect(stored(window)).toBe('QT95JG7E');
    expect(navigations).toHaveLength(1);
    expect(window.document.querySelectorAll('#list a')).toHaveLength(0);
    expect(errors).toEqual([]);
  });

  test('several cases: the list renders and a stale record is cleared', async () => {
    const { window, navigations, errors } = await boot('cases.html', '',
      { '/api/portal/cases': { status: 'success', cases: [caseRow('AAAAAAA1'), caseRow('BBBBBBB2')] } },
      { [KEY]: 'AAAAAAA1' });
    expect(stored(window)).toBeNull();
    expect(navigations).toHaveLength(0);
    expect(window.document.querySelectorAll('#list a')).toHaveLength(2);
    expect(errors).toEqual([]);
  });

  test('no cases: a stale record is cleared', async () => {
    const { window } = await boot('cases.html', '',
      { '/api/portal/cases': { status: 'success', cases: [] } }, { [KEY]: 'AAAAAAA1' });
    expect(stored(window)).toBeNull();
  });

  test('storage refused: the single-case redirect still happens', async () => {
    const { navigations, errors } = await boot('cases.html', '',
      { '/api/portal/cases': { status: 'success', cases: [caseRow('QT95JG7E')] } }, {}, true);
    expect(navigations).toHaveLength(1);
    expect(errors).toEqual([]);
  });
});

describe('portal.js — the record ends with the session', () => {
  test('clearToken removes it, and the token, each on its own', async () => {
    const { window } = await boot('case.html', '?id=QT95JG7E',
      { '/api/portal/cases/QT95JG7E': caseBody('QT95JG7E') }, { [KEY]: 'QT95JG7E' });
    window.Portal.clearToken();
    expect(stored(window)).toBeNull();
    expect(window.localStorage.getItem('portal_token')).toBeNull();
  });

  test('storage refused: clearToken still clears the token', async () => {
    const { window } = await boot('case.html', '?id=QT95JG7E',
      { '/api/portal/cases/QT95JG7E': caseBody('QT95JG7E') }, {}, true);
    expect(() => window.Portal.clearToken()).not.toThrow();
    expect(window.localStorage.getItem('portal_token')).toBeNull();
  });
});

describe('case.html — the back link', () => {
  const api = (id) => ({ ['/api/portal/cases/' + id]: caseBody(id) });

  test('the only case: the link goes home', async () => {
    const { window, errors } = await boot('case.html', '?id=QT95JG7E', api('QT95JG7E'), { [KEY]: 'QT95JG7E' });
    expect(link(window).getAttribute('href')).toBe('home.html');
    expect(link(window).textContent).toBe('← Home');
    expect(errors).toEqual([]);
  });

  test('nothing recorded: the link goes to the list', async () => {
    const { window } = await boot('case.html', '?id=QT95JG7E', api('QT95JG7E'));
    expect(link(window).getAttribute('href')).toBe('cases.html');
    expect(link(window).textContent).toBe('← Your cases');
  });

  test('another case recorded: the link goes to the list', async () => {
    const { window } = await boot('case.html', '?id=QT95JG7E', api('QT95JG7E'), { [KEY]: 'AAAAAAA1' });
    expect(link(window).getAttribute('href')).toBe('cases.html');
  });

  test('storage refused: the link goes to the list and the case renders', async () => {
    const { window, errors } = await boot('case.html', '?id=QT95JG7E', api('QT95JG7E'), {}, true);
    expect(link(window).getAttribute('href')).toBe('cases.html');
    expect(window.document.getElementById('content').textContent).toContain('Mediation');
    expect(errors).toEqual([]);
  });
});
