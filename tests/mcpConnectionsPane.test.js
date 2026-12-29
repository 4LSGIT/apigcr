// tests/mcpConnectionsPane.test.js
//
/**
 * public/mcpConnections.html — the connections page — in jsdom, driven
 * through its rendered controls (a function called directly proves nothing
 * about a listener). The parent shell is a stand-in whose apiSend records
 * every call.
 *
 * WHAT IS LOCKED
 *   - it acts only when the shell is the top window; framed by a stranger, or
 *     opened alone, it calls nothing;
 *   - a stranger's text (the app's name, addresses) is written as text, never
 *     as markup — and the source uses no HTML sink and no inline handler;
 *   - ending takes two clicks; "Keep it" backs out; the second click posts to
 *     that connection's own route and the list is read again;
 *   - an ended connection has no End button; its reason is said in words;
 *   - staff see no settings and no "everyone" box; a superuser sees both;
 *   - the settings: each button sends exactly one setting — the switch as
 *     text, a list as the trimmed non-empty lines, "built-in" as null — and a
 *     refusal's words are shown;
 *   - the developer tools (P1c-3b): drawn only on the server's word
 *     (me.mayHoldDev === true) and only on one's own working connection —
 *     for anyone else the page holds no control of them at all; each state
 *     of the level (never on, on, ran out, removed) and its controls; what
 *     they open is shown, in the design's words, before anything is sent;
 *     the tick posts the connection's NUMBER to consent-dev and repaints
 *     from the answer; every refusal that route can answer has its sentence;
 *     the password is typed in the panel's own contained form, each time,
 *     goes into that one request and is emptied at once (the shell's real
 *     apiSend, lifted from public/index.html, shows its own password dialog
 *     plays no part); removing asks nothing and repaints from the answer;
 *   - who else may open the code one's AI connections file (snippet box S4):
 *     the card appears only on the server's can_name, names are text, Save
 *     sends the ticked people's numbers, and a failed read of it leaves the
 *     rest of the page working.
 *
 * Every name and address is made up (example.test).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const HTML = fs.readFileSync(path.join(__dirname, '../public/mcpConnections.html'), 'utf8');
const SCRIPT = /<script>\n([\s\S]*?)<\/script>\s*<\/body>/.exec(HTML)[1];
const PATCHED = SCRIPT.replace('const P = window.parent;', 'const P = window.__parent;').replace('const TOP = window.top;', 'const TOP = window.__top;');

const EVIL = '<img src=x onerror="window.__pwned=1"><b>Bold AI</b>';
const conn = (over = {}) => ({
  id: 41, userId: 7, username: 'staff.person', clientName: EVIL, clientId: 'https://ai.example.test/oauth/client.json',
  redirectUri: 'https://ai.example.test/callback?x=<script>window.__pwned=2</script>', host: 'app.example.test',
  createdAt: '2026-12-20T10:00:00.000Z', lastUsedAt: null, endedAt: null, endedReason: null, live: true, levels: [{ level: 'read', expiresAt: null }], ...over,
});
const SETTINGS = {
  mode: 'su', modes: ['0', 'su'], maxEntries: 50, defaultRedirectUris: ['https://claude.ai/api/mcp/auth_callback'], defaultClientHosts: ['claude.ai'],
  redirectUris: { inForce: ['https://ai.example.test/callback', 'http://localhost/callback'], defaults: false, unreadable: false },
  clientHosts: { inForce: ['claude.ai'], defaults: true, unreadable: false },
};
const answer = (over = {}) => ({ status: 'ok', me: { userId: 7, superuser: false }, everyone: false, connections: [conn(), conn({ id: 40, endedAt: '2026-12-21T09:00:00.000Z', endedReason: 'password_change', live: false })], endedDays: 30, idleDays: 30, ...over });
const asRoot = (over = {}) => answer({ me: { userId: 6, superuser: true }, settings: JSON.parse(JSON.stringify(SETTINGS)), ...over });

const settle = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); };

// `naming` (snippet box S4): what GET /api/code-box/snippet-openers answers — by default a refusal, so every test
// above the last describe is also the proof that, with that request failing, the page is what it was. `named`:
// what PUT answers. Calls to that route are kept in `namingCalls`, apart from `calls`.
async function page({ get = answer(), send = { status: 'ok', changed: true, settings: SETTINGS }, framed = false, noParent = false, apiSend = null, naming = new Error('Not found'), named = null } = {}) {
  const dom = new JSDOM(HTML.replace('<script src="/themeSync.js"></script>', ''), { runScripts: 'outside-only', url: 'https://app.example.test/mcpConnections.html', pretendToBeVisual: true });
  const w = dom.window; const d = w.document;
  const calls = [];
  const namingCalls = [];
  const state = { get, send, naming, named };
  const parent = {
    apiSend: async (p, method = 'GET', body) => {
      if (p === '/api/code-box/snippet-openers') {
        namingCalls.push({ p, method, body });
        const out = method === 'GET' ? state.naming : state.named;
        if (out instanceof Error) throw out;
        return typeof out === 'function' ? out(body) : out;
      }
      calls.push({ p, method, body });
      if (apiSend && method !== 'GET') return apiSend(p, method, body);
      const out = method === 'GET' ? state.get : state.send;
      if (out instanceof Error) throw out;
      return typeof out === 'function' ? out(p) : out;
    },
  };
  w.__parent = noParent ? w : parent;
  w.__top = framed ? { other: true } : (noParent ? w : parent);
  w.eval(PATCHED);
  await settle();
  const E = (id) => d.getElementById(id);
  const click = async (node) => { node.dispatchEvent(new w.MouseEvent('click', { bubbles: true })); await settle(); };
  const buttons = (box) => [...box.querySelectorAll('button')].filter((b) => !b.hidden).map((b) => b.textContent);
  return { w, d, E, click, calls, namingCalls, state, buttons, boxes: () => [...d.querySelectorAll('#list .conn')] };
}

describe('where it may run', () => {
  test('framed by another site, or opened on its own: it says so and calls nothing', async () => {
    for (const how of [{ framed: true }, { noParent: true }]) {
      const p = await page(how);
      expect(p.E('status').textContent).toBe('Open this page from inside YisraCase.');
      expect(p.calls).toEqual([]);
      expect(p.boxes()).toEqual([]);
    }
  });

  test('the source: no HTML sink, no inline handler, the boot lines the test relies on once each', () => {
    expect(SCRIPT).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function/);
    expect(HTML).not.toMatch(/\son[a-z]+\s*=/i);
    expect(SCRIPT.split('const P = window.parent;').length).toBe(2);
    expect(SCRIPT.split('const TOP = window.top;').length).toBe(2);
    expect(HTML).toContain("if (!P || P === window || P !== TOP) { say('status', 'Open this page from inside YisraCase.', true); return; }");
    expect((HTML.match(/type="password"/g) || []).length).toBe(1);               // the developer tools' form, in its template — and no other
  });
});

describe('the list', () => {
  test('one call for one\'s own; a stranger\'s text stays text', async () => {
    const p = await page();
    expect(p.calls).toEqual([{ p: '/api/mcp-oauth/connections', method: 'GET', body: undefined }]);
    const [live, ended] = p.boxes();
    expect(live.querySelector('.state').textContent).toBe('Connected');
    expect(live.querySelector('.addr').textContent).toBe('https://ai.example.test/callback?x=<script>window.__pwned=2</script>');
    expect(live.textContent).toContain('ai.example.test — calls itself “' + EVIL + '” (unverified)');
    expect(live.textContent).toContain('May: Look things up');
    expect(live.textContent).toContain('Last used: not yet');
    expect(p.d.querySelectorAll('#list img, #list b, #list script').length).toBe(0);
    expect(p.w.__pwned).toBeUndefined();
    expect(ended.querySelector('.state').textContent).toMatch(/^Ended .* — ended because the password changed$/);
    expect(ended.querySelectorAll('button').length).toBe(0);
    expect(live.textContent).not.toContain('Whose:');
    expect([p.E('none').hidden, p.E('everyoneRow').hidden, p.E('settings').hidden]).toEqual([true, true, true]);
    expect(p.E('foot').textContent).toContain('unused for 30 days');
  });

  test('nothing connected; a connection that no longer works; an unknown reason; a failed read', async () => {
    const none = await page({ get: answer({ connections: [] }) });
    expect([none.E('none').hidden, none.E('none').textContent]).toEqual([false, 'No AI app is connected.']);
    const dead = await page({ get: answer({ connections: [conn({ live: false }), conn({ id: 39, endedAt: '2026-12-21T09:00:00.000Z', endedReason: 'something_new', live: false, clientName: null, clientId: 'nonsense' })] }) });
    expect(dead.boxes()[0].querySelector('.state').textContent).toMatch(/^No longer works/);
    expect(dead.buttons(dead.boxes()[0])).toEqual(['End this connection']);        // still endable: it is not marked ended
    const lapsed = await page({ get: answer({ connections: [conn({ live: false, lapsed: true })], capped: true }) });
    expect(lapsed.boxes()[0].querySelector('.state').textContent).toBe('No longer works: it was never finished, or went unused for too long. Connect again from the app.');
    expect([lapsed.boxes()[0].className, lapsed.boxes()[0].querySelector('.state').className]).toEqual(['conn ended', 'state off']);
    expect(lapsed.buttons(lapsed.boxes()[0])).toEqual(['End this connection']);
    expect(lapsed.E('foot').textContent).toMatch(/Only the newest 1 are shown\.$/);
    expect(dead.E('foot').textContent).not.toContain('Only the newest');
    expect(dead.boxes()[1].querySelector('.state').textContent).toMatch(/ — ended$/);
    expect(dead.boxes()[1].textContent).toContain('unknown — calls itself “no name given” (unverified)');
    const bad = await page({ get: new Error('Your account may not manage AI connections.') });
    expect([bad.E('status').textContent, bad.E('status').className]).toEqual(['Your account may not manage AI connections.', 'status err']);
    const odd = await page({ get: { status: 'success' } });
    expect(odd.E('status').className).toBe('status err');
  });

  test('ending takes two clicks; Keep it backs out; the second click posts to that connection and reads the list again', async () => {
    const p = await page();
    const box = () => p.boxes()[0];
    expect(p.buttons(box())).toEqual(['End this connection']);
    await p.click(box().querySelector('button'));
    // "Keep it" is FIRST — where the first button was — so the second click of a double click keeps.
    expect(p.buttons(box())).toEqual(['Keep it', 'Yes, end it']);
    expect([...box().querySelectorAll('button')].map((b) => b.textContent)).toEqual(['End this connection', 'Keep it', 'Yes, end it']);
    expect(p.calls).toHaveLength(1);
    await p.click([...box().querySelectorAll('button')].find((b) => b.textContent === 'Keep it'));
    expect(p.buttons(box())).toEqual(['End this connection']);
    expect(p.calls).toHaveLength(1);

    await p.click(box().querySelector('button'));
    p.state.get = answer({ connections: [conn({ endedAt: '2026-12-24T09:00:00.000Z', endedReason: 'user', live: false })] });
    await p.click([...box().querySelectorAll('button')].find((b) => b.textContent === 'Yes, end it'));
    expect(p.calls.slice(1)).toEqual([
      { p: '/api/mcp-oauth/connections/41/revoke', method: 'POST', body: {} },
      { p: '/api/mcp-oauth/connections', method: 'GET', body: undefined },
    ]);
    expect(p.boxes()[0].querySelector('.state').textContent).toMatch(/ended by its owner$/);
    expect(p.E('status').textContent).toBe('Ended. That app can no longer use YisraCase.');
  });

  test('a refused ending says why and leaves the button usable', async () => {
    const p = await page({ send: new Error('No such connection.') });
    await p.click(p.boxes()[0].querySelector('button'));
    const sure = [...p.boxes()[0].querySelectorAll('button')].find((b) => b.textContent === 'Yes, end it');
    await p.click(sure);
    expect([p.E('status').textContent, p.E('status').className, sure.disabled]).toEqual(['No such connection.', 'status err', false]);
    expect(p.calls.filter((c) => c.method === 'GET')).toHaveLength(1);
  });
});

describe('a superuser', () => {
  test('sees the "everyone" box and the settings; ticking it asks for everyone\'s and shows whose each is', async () => {
    const p = await page({ get: asRoot() });
    expect([p.E('everyoneRow').hidden, p.E('settings').hidden]).toEqual([false, false]);
    expect(p.E('modeNow').textContent).toBe('Now: superusers only.');
    expect([p.E('modeSu').disabled, p.E('modeOff').disabled]).toEqual([true, false]);
    expect(p.E('redirects').value).toBe('https://ai.example.test/callback\nhttp://localhost/callback');
    expect(p.E('hosts').value).toBe('claude.ai');
    expect([p.E('redirectsNote').textContent, p.E('hostsNote').textContent]).toEqual(['', 'This is the built-in list (Claude). Saving a list of your own replaces it.']);

    p.state.get = asRoot({ everyone: true });
    p.E('everyone').checked = true;
    p.E('everyone').dispatchEvent(new p.w.Event('change', { bubbles: true }));
    await settle();
    expect(p.calls[1]).toEqual({ p: '/api/mcp-oauth/connections?all=1', method: 'GET', body: undefined });
    expect(p.boxes()[0].textContent).toContain('Whose: staff.person');
  });

  test('each settings button sends exactly one setting', async () => {
    const p = await page({ get: asRoot() });
    const sent = () => p.calls.filter((c) => c.method === 'PUT').map((c) => [c.p, c.body]);
    await p.click(p.E('modeOff'));
    p.E('redirects').value = '  https://one.example.test/cb  \n\n\thttp://localhost/callback\n   \n';
    await p.click(p.E('redirectsSave'));
    await p.click(p.E('redirectsDefault'));
    p.E('hosts').value = '';
    await p.click(p.E('hostsSave'));
    await p.click(p.E('hostsDefault'));
    expect(sent()).toEqual([
      ['/api/mcp-oauth/settings', { setting: 'mode', value: '0' }],
      ['/api/mcp-oauth/settings', { setting: 'redirectUris', value: ['https://one.example.test/cb', 'http://localhost/callback'] }],
      ['/api/mcp-oauth/settings', { setting: 'redirectUris', value: null }],
      ['/api/mcp-oauth/settings', { setting: 'clientHosts', value: [] }],
      ['/api/mcp-oauth/settings', { setting: 'clientHosts', value: null }],
    ]);
  });

  test('the answer redraws the settings; a refusal shows the server\'s words and keeps what was typed', async () => {
    const off = JSON.parse(JSON.stringify(SETTINGS)); off.mode = 'off'; off.redirectUris = { inForce: [], defaults: false, unreadable: true };
    const p = await page({ get: asRoot(), send: { status: 'ok', changed: true, settings: off } });
    await p.click(p.E('modeOff'));
    expect(p.E('modeNow').textContent).toBe('Now: off. Nobody can connect an AI app.');
    expect([p.E('modeSu').disabled, p.E('modeOff').disabled]).toEqual([false, true]);
    expect(p.E('redirectsNote').textContent).toMatch(/cannot be read, so NOTHING is approved/);
    expect(p.E('setStatus').textContent).toBe('Saved: the connector is off.');

    p.state.send = new Error('entry 1: not an https address');
    p.E('hosts').value = 'typed.example.test';
    await p.click(p.E('hostsSave'));
    expect([p.E('setStatus').textContent, p.E('setStatus').className, p.E('hosts').value]).toEqual(['entry 1: not an https address', 'status err', 'typed.example.test']);
    p.state.send = { status: 'ok', changed: false, settings: off };
    await p.click(p.E('hostsDefault'));
    expect(p.E('setStatus').textContent).toBe('Nothing to change.');

    // 'Now: all staff' is said only of the mode the page cannot set (the console can).
    const on = await page({ get: asRoot({ settings: { ...JSON.parse(JSON.stringify(SETTINGS)), mode: 'on' } }) });
    expect([on.E('modeNow').textContent, on.E('modeSu').disabled, on.E('modeOff').disabled]).toEqual(['Now: all staff.', false, false]);
  });

  test('text typed in one list and not saved survives saving the other, the switch, and a reload of the list', async () => {
    const p = await page({ get: asRoot() });
    p.E('hosts').value = 'typing.example.test';
    p.E('redirects').value = 'https://new.example.test/cb';
    await p.click(p.E('redirectsSave'));                        // the answer's list replaces the saved box only
    expect([p.E('redirects').value, p.E('hosts').value]).toEqual(['https://ai.example.test/callback\nhttp://localhost/callback', 'typing.example.test']);
    p.E('redirects').value = 'https://half.example.test/';
    await p.click(p.E('hostsSave'));
    expect([p.E('redirects').value, p.E('hosts').value]).toEqual(['https://half.example.test/', 'claude.ai']);
    p.E('hosts').value = 'again.example.test';
    await p.click(p.E('modeOff'));
    expect([p.E('redirects').value, p.E('hosts').value]).toEqual(['https://half.example.test/', 'again.example.test']);
    p.E('everyone').checked = true;
    p.E('everyone').dispatchEvent(new p.w.Event('change', { bubbles: true }));
    await settle();
    expect([p.E('redirects').value, p.E('hosts').value]).toEqual(['https://half.example.test/', 'again.example.test']);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('developer tools (P1c-3b)', () => {
  const DESIGN = fs.readFileSync(path.join(__dirname, '../ref/MCP_OAUTH_DESIGN.md'), 'utf8');
  const OFFER = 'Developer tools: read-only SQL over the whole database — audit logs, AI call records and everyone\'s Casey chats included — and the scratch notes, which it can also write.';
  const TERMS = 'It can read the system settings, and read, write and delete scratch notes in any namespace. It lasts 30 days from when you confirm it with your password; you can renew it or remove it here at any time.';
  const ENDS = '2027-01-24T15:00:00.000Z';
  const holder = (connections, over = {}) => answer({ me: { userId: 7, superuser: true, mayHoldDev: true }, devDays: 30, connections, ...over });
  const dev = (state, expiresAt = ENDS) => ({ state, expiresAt });
  const liveConn = (over = {}) => conn({ levels: [{ level: 'read', expiresAt: null }, { level: 'dev', expiresAt: ENDS }], dev: dev('live'), ...over });
  const devBox = (p, i = 0) => p.boxes()[i].querySelector('.dev');
  const devState = (p, i = 0) => devBox(p, i).querySelector('.state').textContent;
  const btn = (p, text, i = 0) => [...p.boxes()[i].querySelectorAll('button')].find((b) => b.textContent === text && !b.hidden && !(b.closest('[hidden]')));
  const shown = (p, i = 0) => [...p.boxes()[i].querySelectorAll('button')].filter((b) => !b.hidden && !b.closest('[hidden]')).map((b) => b.textContent);
  const apiError = (status, code, message) => Object.assign(new Error(message || `HTTP ${status}`), { name: 'ApiError', status, body: code ? { status: 'error', code, message } : { status: 'error', message } });
  const gets = (p) => p.calls.filter((c) => c.method === 'GET').length;
  const TYPED = 'a-typed-word';                                  // what the person types; no account's password
  const field = (p, i = 0) => devBox(p, i).querySelector('.devPw');
  /** Type into the panel's password field, then click its submit button — the rendered controls. */
  const yesWith = async (p, label, typed = TYPED, i = 0) => { field(p, i).value = typed; await p.click(btn(p, label, i)); };

  test('the mobile survey\'s fixture draws what its devask step clicks: one developer block, Renew first, the question with "Yes, renew" and "Not now"', async () => {
    // scripts/mobile-survey/survey.js, state panel:mcpConnectionsDiv:devask — the survey is not run by jest; its selectors are, here.
    const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, '../scripts/mobile-survey/fixtures/api/mcp-oauth/connections.json'), 'utf8'));
    const survey = fs.readFileSync(path.join(__dirname, '../scripts/mobile-survey/survey.js'), 'utf8');
    for (const sel of ["document.querySelector('#list .dev:not(.wr) .row button').click()", "document.querySelector('#list .dev:not(.wr) .devAsk')", "b.textContent === 'Yes, renew'", "b.textContent === 'Not now'", "'panel:mcpConnectionsDiv:devask'"]) expect([sel, survey.split(sel).length - 1]).toEqual([sel, 1]);
    const p = await page({ get: fixture });
    expect(p.boxes()).toHaveLength(6);   // four of people's, two that act as an AI user (AI user B1: tests/aiUserB1.panes.test.js)
    expect(p.d.querySelectorAll('#list .dev:not(.wr)')).toHaveLength(1);
    expect(p.d.querySelectorAll('#list .dev.wr button')).toHaveLength(1);   // the write box of the same connection (P3), measured in the list state
    const first = p.d.querySelector('#list .dev:not(.wr) .row button');
    expect(first.textContent).toBe('Renew for 30 days');
    expect(p.d.querySelectorAll('#list .dev:not(.wr) .row button').length).toBeGreaterThanOrEqual(2);   // the step's own check before its click
    expect(p.d.querySelector('#list .dev:not(.wr) .devAsk')).toBeNull();                               // not in the document until asked for
    await p.click(first);
    const ask = p.d.querySelector('#list .dev:not(.wr) .devAsk');
    expect(ask.hidden).toBe(false);
    expect([...ask.querySelectorAll('button')].map((b) => b.textContent)).toEqual(['Yes, renew', 'Not now']);
    await p.click([...ask.querySelectorAll('button')].find((b) => b.textContent === 'Not now'));
    expect(p.d.querySelector('#list .dev:not(.wr) .devAsk')).toBeNull();
    // and the step after it still finds its End button
    expect(p.d.querySelector('#list .conn button.end')).not.toBeNull();
    expect(p.calls.filter((c) => c.method !== 'GET')).toEqual([]);
  });

  test('the wording shown before the tick is the design\'s consent text for the level, word for word', () => {
    expect(SCRIPT).toContain(`const DEV_OFFER = '${OFFER.replace("'", "\\'")}';`);
    expect(SCRIPT).toContain(`const DEV_TERMS = '${TERMS}';`);
    const row = DESIGN.split('\n').find((l) => l.startsWith('| `dev` |'));
    expect(row).toContain(`"${OFFER} ${TERMS}"`);
    // and it says, plainly, the four things a person must know before saying yes
    const said = `${OFFER} ${TERMS}`;
    for (const part of ['the whole database', 'audit logs', 'AI call records', 'everyone\'s Casey chats', 'read, write and delete scratch notes in any namespace', '30 days', 'remove it here at any time']) expect([part, said.includes(part)]).toEqual([part, true]);
  });

  test('a person who may not hold the level sees no control of it at all — whatever the rows, the role on the page, or a near-miss of the server\'s word', async () => {
    const rows = [conn(), liveConn({ id: 39 }), conn({ id: 38, dev: dev('lapsed') }), conn({ id: 37, dev: dev('removed') })];
    for (const me of [
      { userId: 7, superuser: false }, { userId: 7, superuser: true }, { userId: 7, superuser: true, mayHoldDev: false },
      { userId: 7, superuser: true, mayHoldDev: 'true' }, { userId: 7, superuser: true, mayHoldDev: 1 }, { userId: 7, superuser: true, mayHoldDev: {} },
    ]) {
      const p = await page({ get: answer({ me, devDays: 30, connections: rows, ...(me.superuser ? { settings: JSON.parse(JSON.stringify(SETTINGS)) } : {}) }) });
      expect(p.boxes()).toHaveLength(4);
      expect([me, p.d.querySelectorAll('.dev, .devAsk').length]).toEqual([me, 0]);
      const texts = [...p.d.querySelectorAll('#list button')].map((b) => b.textContent);
      expect(texts).toEqual(['End this connection', 'Keep it', 'Yes, end it', 'End this connection', 'Keep it', 'Yes, end it', 'End this connection', 'Keep it', 'Yes, end it', 'End this connection', 'Keep it', 'Yes, end it']);
      expect(p.E('list').textContent).not.toMatch(/Add developer tools|Renew for|Remove developer tools|scratch notes/);
      expect(p.calls).toHaveLength(1);
    }
  });

  test('each state of the level on one\'s own working connection: never on, removed, on, ran out, ran out with no date', async () => {
    const p = await page({ get: holder([conn(), conn({ id: 40, dev: dev('removed') }), liveConn({ id: 39 }), conn({ id: 38, dev: dev('lapsed', '2026-12-01T10:00:00.000Z') }), conn({ id: 37, dev: dev('lapsed', null) }), conn({ id: 36, dev: dev('something_new') })]) });
    const when = (v) => new Date(v).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
    expect([0, 1, 2, 3, 4, 5].map((i) => [devState(p, i), devBox(p, i).querySelector('.state').className, shown(p, i)])).toEqual([
      ['Developer tools: off', 'state off', ['Add developer tools', 'End this connection']],
      ['Developer tools: off', 'state off', ['Add developer tools', 'End this connection']],
      [`Developer tools: on until ${when(ENDS)}`, 'state', ['Renew for 30 days', 'Remove developer tools', 'End this connection']],
      [`Developer tools: ran out ${when('2026-12-01T10:00:00.000Z')}`, 'state off', ['Renew for 30 days', 'End this connection']],
      ['Developer tools: no longer on', 'state off', ['Renew for 30 days', 'End this connection']],
      ['Developer tools: off', 'state off', ['Add developer tools', 'End this connection']],
    ]);
    expect(p.boxes()[2].textContent).toContain(`May: Look things up, Developer tools (until ${when(ENDS)})`);
    expect(p.boxes()[3].textContent).toContain('May: Look things up');
    expect(p.boxes()[3].textContent).not.toContain('May: Look things up, Developer');
    expect(p.calls).toHaveLength(1);                             // drawing asks nothing
    // drawing the list puts NO password field, no form and no username input in the document — for any state of the level
    expect(p.d.querySelectorAll('.dev')).toHaveLength(6);
    expect(p.d.querySelectorAll('input[type="password"], form, input[autocomplete="username"], .devAsk').length).toBe(0);
  });

  test('the password form is in the document only while the person has it open: none after the list draws; exactly one after Add / Renew — new-password, its own username filled then; none after Not now, and none of an old one after success', async () => {
    const p = await page({ get: holder([conn({ username: 'root.person' }), liveConn({ id: 40, username: 'root.person' })]), send: () => ({ status: 'ok', grant: 41, level: 'dev', expiresAt: ENDS, renewed: false }) });
    const fields = () => [...p.d.querySelectorAll('input[type="password"]')];
    expect(fields()).toEqual([]);
    const opener = btn(p, 'Add developer tools');
    await p.click(opener);
    await p.click(opener);                                       // a second click (the button is hidden by then) makes no second form
    expect(fields()).toHaveLength(1);
    const form = fields()[0].closest('form.devAsk');
    expect([form.hidden, form.parentNode === devBox(p), fields()[0].getAttribute('autocomplete'), fields()[0].value]).toEqual([false, true, 'new-password', '']);
    const user = form.querySelector('input[autocomplete="username"]');
    expect([user.hidden, user.value, p.d.querySelectorAll('input[autocomplete="username"]').length]).toEqual([true, 'root.person', 1]);
    await p.click(btn(p, 'Not now'));
    expect([fields().length, form.isConnected, p.d.querySelectorAll('form, input[autocomplete="username"]').length]).toEqual([0, false, 0]);
    // the other connection's Renew: its own one form, and only that one
    await p.click(btn(p, 'Renew for 30 days', 1));
    expect([fields().length, fields()[0].closest('.dev') === devBox(p, 1)]).toEqual([1, true]);
    await p.click(btn(p, 'Not now', 1));
    // opened again and sent: after success the document holds none, and the form that was used is out of it
    await p.click(btn(p, 'Add developer tools'));
    const used = fields()[0];
    expect(used).not.toBe(form.querySelector('.devPw'));          // a fresh clone each time
    await yesWith(p, 'Yes, turn them on');
    expect(devState(p)).toMatch(/^Developer tools: on until /);
    expect([fields().length, used.isConnected, used.value]).toEqual([0, false, '']);
  });

  test('a refusal that reads the list again (the page was out of date) takes the form out with it; one that leaves the panel open keeps exactly that one', async () => {
    const stale = await page({ get: holder([conn()]), send: () => { throw apiError(409, 'connection_lapsed', 'x'); } });
    await stale.click(btn(stale, 'Add developer tools'));
    await yesWith(stale, 'Yes, turn them on');
    expect([gets(stale), stale.d.querySelectorAll('input[type="password"], form').length]).toEqual([2, 0]);
    const wrong = await page({ get: holder([conn()]), send: () => { throw apiError(403, 'bad_password', 'x'); } });
    await wrong.click(btn(wrong, 'Add developer tools'));
    await yesWith(wrong, 'Yes, turn them on');
    expect([gets(wrong), wrong.d.querySelectorAll('input[type="password"]').length, wrong.d.querySelectorAll('form').length]).toEqual([1, 1, 1]);
  });

  test('no control on a connection that is not one\'s own, has ended, or no longer works', async () => {
    const p = await page({ get: holder([
      liveConn({ id: 50, userId: 9, username: 'other.root' }),
      liveConn({ id: 49, endedAt: '2026-12-21T09:00:00.000Z', endedReason: 'user', live: false }),
      liveConn({ id: 48, live: false }),
      liveConn({ id: 47, live: false, lapsed: true }),
      liveConn({ id: 46 }),
    ], { everyone: true }) });
    expect(p.boxes().map((b) => b.querySelectorAll('.dev').length)).toEqual([0, 0, 0, 0, 1]);
    expect(p.boxes()[0].textContent).toContain('Whose: other.root');
  });

  test('adding: what it opens is shown first and nothing is sent; "Not now" backs out; yes posts the connection\'s NUMBER and the page repaints from the answer', async () => {
    const p = await page({ get: holder([conn(), conn({ id: 40 })]), send: (path) => (path === '/api/mcp-oauth/consent-dev' ? { status: 'ok', grant: 41, level: 'dev', expiresAt: ENDS, renewed: false } : null) });
    const ask = () => devBox(p).querySelector('.devAsk');
    expect(ask()).toBeNull();
    await p.click(btn(p, 'Add developer tools'));
    expect(ask().hidden).toBe(false);
    expect([...ask().querySelectorAll('p')].map((n) => n.textContent)).toEqual([OFFER, TERMS, 'Your password is asked for each time. You and IT are emailed each time it is turned on or renewed.']);
    expect(ask().querySelector('label.pwLabel').textContent.trim()).toBe('Your YisraCase password');
    expect(ask().querySelector('label.pwLabel').contains(field(p))).toBe(true);
    expect(shown(p)).toEqual(['Yes, turn them on', 'Not now', 'End this connection']);
    expect(p.calls).toHaveLength(1);

    await p.click(btn(p, 'Not now'));
    expect([ask(), shown(p)]).toEqual([null, ['Add developer tools', 'End this connection']]);
    expect(p.calls).toHaveLength(1);

    await p.click(btn(p, 'Add developer tools'));
    await yesWith(p, 'Yes, turn them on');
    expect(p.calls.slice(1)).toEqual([{ p: '/api/mcp-oauth/consent-dev', method: 'POST', body: { grant: 41, password: TYPED } }]);   // a number, the password as typed, and no second read of the list
    expect(typeof p.calls[1].body.grant).toBe('number');
    const when = new Date(ENDS).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
    expect([devState(p), shown(p)]).toEqual([`Developer tools: on until ${when}`, ['Renew for 30 days', 'Remove developer tools', 'End this connection']]);
    expect(p.boxes()[0].textContent).toContain(`May: Look things up, Developer tools (until ${when})`);
    expect([p.E('status').textContent, p.E('status').className]).toEqual([`Developer tools are on for this connection until ${when}.`, 'status']);
    expect([devState(p, 1), shown(p, 1)]).toEqual(['Developer tools: off', ['Add developer tools', 'End this connection']]);   // the other connection is untouched
  });

  test('renewing a live level, and one that ran out: the same question, its own words on the button, the new date from the answer', async () => {
    const LATER = '2027-02-20T15:00:00.000Z';
    const when = (v) => new Date(v).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
    for (const start of [liveConn(), conn({ dev: dev('lapsed', '2026-12-01T10:00:00.000Z') })]) {
      const p = await page({ get: holder([start]), send: () => ({ status: 'ok', grant: 41, level: 'dev', expiresAt: LATER, renewed: true }) });
      await p.click(btn(p, 'Renew for 30 days'));
      expect(shown(p)).toEqual(['Yes, renew', 'Not now', 'End this connection']);
      expect(devBox(p).querySelector('.devAsk').textContent).toContain(OFFER);
      await yesWith(p, 'Yes, renew');
      expect(p.calls.slice(1)).toEqual([{ p: '/api/mcp-oauth/consent-dev', method: 'POST', body: { grant: 41, password: TYPED } }]);
      expect(devState(p)).toBe(`Developer tools: on until ${when(LATER)}`);
      expect((p.boxes()[0].textContent.match(/Developer tools \(until/g) || []).length).toBe(1);     // listed once, with the new date
      expect(p.boxes()[0].textContent).toContain(`Developer tools (until ${when(LATER)})`);
    }
  });

  // Every refusal POST /api/mcp-oauth/consent-dev can answer, from its source: consentGate's, the handler's, the service's.
  const REFUSALS = [
    [400, 'password_required', 'Enter your password to turn developer tools on.', false],
    [403, 'bad_password', 'That is not your current password. Developer tools were not turned on.', false],
    [403, 'dev_not_allowed', 'Your account may not use developer tools.', true],
    [403, 'reset_address', 'Developer tools cannot be turned on while your forgotten-password link is emailed to an address YisraCase itself reads. Add a recovery address under My Settings → Password recovery, then try again.', false],
    [404, 'not_found', 'This connection was not found among yours.', true],
    [409, 'connection_ended', 'This connection has ended. Connect the AI app again, then add developer tools.', true],
    [409, 'connection_lapsed', 'This connection no longer works. Connect the AI app again, then add developer tools.', true],
    [409, 'wrong_host', 'This connection was made on another YisraCase address. Open YisraCase there to add developer tools.', false],
    [403, 'sign_in_again', 'Your password has changed since you signed in. Sign out of YisraCase, sign in again, then try again.', false],
    [403, 'not_authorized', 'Your account may not connect an AI app.', false],
    [403, 'not_open_yet', 'Connecting an AI app is not open to your account yet.', false],
    [403, 'login_required', 'Sign in to YisraCase as yourself to add developer tools.', false],
    [403, 'not_as_someone_else', 'Developer tools cannot be added while you are viewing as someone else. Sign in as yourself.', false],
    [429, 'slow_down', 'Too many tries. Wait 15 minutes, then try again.', false],                             // the password's budget (lib/ownPassword.js)
    [429, 'slow_down', 'Too many tries. Wait a minute.', false, 'Too many tries. Wait a minute.'],              // the consent routes' own limit, told apart by its sentence
    [400, 'bad_request', 'Developer tools are not offered right now.', false],
    [404, null, 'The AI connector is turned off, so developer tools cannot be added.', false],                  // the consent routes while the switch is off
    [500, null, 'the server\'s own words', false],
    [403, 'a_code_from_the_future', 'the server\'s own words', false],
    [403, 'constructor', 'the server\'s own words', false],                                                      // a code is looked up as a key of the page's own table only
  ];
  test.each(REFUSALS)('refused %i %s → "%s"', async (status, code, sentence, reread, said = 'the server\'s own words') => {
    const p = await page({ get: holder([conn()]), send: () => { throw apiError(status, code, said); } });
    await p.click(btn(p, 'Add developer tools'));
    const yes = btn(p, 'Yes, turn them on');
    const typedInto = field(p);
    await yesWith(p, 'Yes, turn them on');
    expect(p.calls.filter((c) => c.method === 'POST')).toHaveLength(1);
    expect(typedInto.value).toBe('');                            // emptied, whatever the answer
    expect([p.E('status').textContent, p.E('status').className]).toEqual([sentence, 'status err']);
    expect(gets(p)).toBe(reread ? 2 : 1);                        // what the page showed was out of date: it reads the list again
    if (!reread) expect([yes.disabled, devState(p)]).toEqual([false, 'Developer tools: off']);
    expect(p.d.querySelectorAll('.dev .state:not(.off)').length).toBe(0);     // nothing reads as on
  });

  test('every code the route\'s source can answer has a sentence on the page', () => {
    const route = fs.readFileSync(path.join(__dirname, '../routes/api.mcpOauthConsent.js'), 'utf8');
    const from = route.indexOf('async function consentGate(');
    const gate = route.slice(from, route.indexOf('\n}\n', from));
    const handler = route.slice(route.indexOf("router.post('/api/mcp-oauth/consent-dev'"));
    const codes = [...new Set([...(gate + handler).matchAll(/fail\(res, \d+, '([a-z_]+)'/g)].map((m) => m[1]))].sort();
    expect(handler).not.toMatch(/code: '/);                      // no answer of the handler is written any other way
    expect(codes).toEqual(['bad_password', 'bad_request', 'connection_ended', 'connection_lapsed', 'dev_not_allowed', 'login_required', 'not_as_someone_else', 'not_authorized', 'not_found', 'not_open_yet', 'password_required', 'reset_address', 'sign_in_again', 'slow_down', 'wrong_host']);
    expect([...new Set(REFUSALS.map((r) => r[1]).filter((c) => codes.includes(c)))].sort()).toEqual(codes);
    const table = /const DEV_REFUSED = \{([\s\S]*?)\n {2}\};/.exec(SCRIPT)[1];
    expect([...table.matchAll(/^ {4}([a-z_]+): '/gm)].map((m) => m[1]).sort()).toEqual(codes);
  });

  test('an answer that is not the one asked for is not believed: nothing reads as on', async () => {
    for (const out of [null, { status: 'ok' }, { status: 'ok', grant: 40, level: 'dev', expiresAt: ENDS }, { status: 'ok', grant: 41, level: 'read', expiresAt: ENDS }, { status: 'error', grant: 41, level: 'dev' }, { status: 'ok', grant: '41', level: 'dev', expiresAt: ENDS }]) {
      const p = await page({ get: holder([conn()]), send: () => out });
      await p.click(btn(p, 'Add developer tools'));
      await yesWith(p, 'Yes, turn them on');
      expect([out, p.E('status').textContent, p.E('status').className, devState(p)]).toEqual([out, 'It could not be turned on.', 'status err', 'Developer tools: off']);
    }
  });

  describe('the password is typed in the panel\'s own form, each time', () => {
    const OK = { status: 'ok', grant: 41, level: 'dev', expiresAt: ENDS, renewed: false };

    test('the form\'s submit event sends it (Enter in the field): one POST with the connection\'s number and the password as typed; the page shows the level on', async () => {
      const p = await page({ get: holder([conn()]), send: () => OK });
      await p.click(btn(p, 'Add developer tools'));
      const form = devBox(p).querySelector('form.devAsk');
      const typedInto = field(p);
      typedInto.value = TYPED;
      const ev = new p.w.Event('submit', { bubbles: true, cancelable: true });
      form.dispatchEvent(ev);
      await settle();
      expect(ev.defaultPrevented).toBe(true);                    // the page never navigates
      expect(p.calls.slice(1)).toEqual([{ p: '/api/mcp-oauth/consent-dev', method: 'POST', body: { grant: 41, password: TYPED } }]);
      expect(typedInto.value).toBe('');
      expect(devState(p)).toMatch(/^Developer tools: on until /);
      expect(p.d.querySelectorAll('input[type="password"]').length).toBe(0);     // and the form is out of the document
    });

    test('nothing typed: nothing is sent, and the page says to enter it', async () => {
      const p = await page({ get: holder([conn()]), send: () => OK });
      await p.click(btn(p, 'Add developer tools'));
      await yesWith(p, 'Yes, turn them on', '');
      expect(p.calls).toHaveLength(1);
      expect([p.E('status').textContent, p.E('status').className, devState(p)]).toEqual(['Enter your password to turn developer tools on.', 'status err', 'Developer tools: off']);
    });

    test('the field is emptied the moment the request is made — before any answer — and again when the panel closes or opens', async () => {
      let answer; const waiting = new Promise((r) => { answer = r; });
      let atSend = null;
      const p = await page({ get: holder([conn()]), apiSend: async () => { await settle(); atSend = field(p).value; return waiting; } });
      await p.click(btn(p, 'Add developer tools'));
      await yesWith(p, 'Yes, turn them on');
      expect([field(p).value, atSend]).toEqual(['', '']);       // empty while the server has not answered
      answer(OK); await settle();
      // closing and opening
      const q = await page({ get: holder([conn()]), send: () => OK });
      await q.click(btn(q, 'Add developer tools'));
      const first = field(q);
      first.value = TYPED;
      await q.click(btn(q, 'Not now'));
      expect([first.value, first.isConnected, field(q)]).toEqual(['', false, null]);   // emptied, then out of the document
      await q.click(btn(q, 'Add developer tools'));
      expect([field(q).value, field(q) === first]).toEqual(['', false]);
      expect(q.calls).toHaveLength(1);
    });

    test('a wrong password: said so, the field emptied, the button usable, nothing reads as on — and the next try sends only what is typed then', async () => {
      let n = 0;
      const p = await page({ get: holder([conn()]), apiSend: async () => { n += 1; if (n === 1) throw apiError(403, 'bad_password', 'That is not your current password.'); return OK; } });
      await p.click(btn(p, 'Add developer tools'));
      await yesWith(p, 'Yes, turn them on', 'a-first-try');
      expect([p.E('status').textContent, field(p).value, btn(p, 'Yes, turn them on').disabled, devState(p)]).toEqual(['That is not your current password. Developer tools were not turned on.', '', false, 'Developer tools: off']);
      await yesWith(p, 'Yes, turn them on', 'a-second-try');
      expect(p.calls.filter((c) => c.method === 'POST').map((c) => c.body)).toEqual([{ grant: 41, password: 'a-first-try' }, { grant: 41, password: 'a-second-try' }]);
      expect(devState(p)).toMatch(/^Developer tools: on until /);
    });

    // The shell's real apiSend (public/index.html), lifted: the page no longer leans on its password dialog for this.
    const vm = require('vm');
    const SHELL = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
    const head = 'async function apiSend(';
    function lifted() {
      const i = SHELL.indexOf(head); expect(SHELL.split(head).length).toBe(2);
      const indent = SHELL.slice(SHELL.lastIndexOf('\n', i) + 1, i);
      return SHELL.slice(i, SHELL.indexOf(`\n${indent}}\n`, i) + indent.length + 2);
    }
    const res = (status, body) => ({ status, ok: status < 400, statusText: '', headers: { get: () => null }, json: async () => body, text: async () => JSON.stringify(body), clone() { return this; } });
    function shell(answerOf) {
      const sent = []; const asked = [];
      const ctx = vm.createContext({
        console, URLSearchParams, setTimeout, Date, JSON, Error,
        window: { AUTH_STATE: { jwt: 'made-up-session' } }, isJwtExpired: () => false, activeViewAs: () => null, loginBlocking: async () => { throw new Error('a re-login was asked for'); },
        getSuElevToken: () => null,
        elevateBlocking: async () => { asked.push(1); return null; },
        fetch: async (url, o) => { sent.push({ url, method: o.method, body: o.body, elev: o.headers['X-SU-Elevation'] || null }); return answerOf(JSON.parse(o.body)); },
      });
      vm.runInContext(lifted(), ctx);
      return { apiSend: (...a) => ctx.apiSend(...a), sent, asked };
    }

    test('through the shell\'s real apiSend: ONE request carrying the password, the shell\'s own password dialog never opened — right or wrong', async () => {
      for (const [typed, status, body, state] of [
        [TYPED, 200, OK, /^Developer tools: on until /],
        ['a-wrong-word', 403, { status: 'error', code: 'bad_password', message: 'That is not your current password.' }, /^Developer tools: off$/],
        [TYPED, 429, { status: 'error', code: 'slow_down', message: 'Too many tries. Wait 15 minutes.' }, /^Developer tools: off$/],
      ]) {
        const s = shell(() => res(status, body));
        const p = await page({ get: holder([conn()]), apiSend: s.apiSend });
        await p.click(btn(p, 'Add developer tools'));
        const typedInto = field(p);
        await yesWith(p, 'Yes, turn them on', typed);
        for (let i = 0; i < 5; i++) await settle();
        expect(s.sent).toEqual([{ url: '/api/mcp-oauth/consent-dev', method: 'POST', body: JSON.stringify({ grant: 41, password: typed }), elev: null }]);
        expect(s.asked).toEqual([]);
        expect(devState(p)).toMatch(state);
        expect(typedInto.value).toBe('');
      }
    });

    test('the source: one password field, in a real form with its own hidden username input; the value goes into the one call and is kept nowhere', () => {
      const tpl = /<template id="devAskTpl">([\s\S]*?)<\/template>/.exec(HTML)[1];
      expect(tpl).toMatch(/^\s*<form class="devAsk" hidden novalidate>[\s\S]*<\/form>\s*$/);
      expect((tpl.match(/<input\b/g) || []).length).toBe(2);
      expect(tpl).toContain('<input type="text" class="devUser" autocomplete="username" hidden>');
      expect(tpl).toContain('<input type="password" class="devPw" autocomplete="new-password" maxlength="1024">');   // the browser is asked not to fill it
      expect(HTML).not.toMatch(/current-password/);
      expect(tpl.indexOf('autocomplete="username"')).toBeLessThan(tpl.indexOf('type="password"'));
      expect(tpl).toContain('<button type="submit" class="go devYes"></button>');
      expect(HTML.replace(tpl, '')).not.toMatch(/type=["']?password|<form\b/);
      expect(HTML).not.toMatch(/Swal\.|prompt\(/);
      expect((SCRIPT.match(/consent-dev/g) || []).length).toBe(2);                 // the comment of its table, and the one call
      expect(SCRIPT).toContain("const asked = P.apiSend('/api/mcp-oauth/consent-dev', 'POST', { grant: id, password: field.value });\n      field.value = '';\n      const r = await asked;");
      expect((SCRIPT.match(/field\.value/g) || []).length).toBe(3);                // the empty check, the call, the emptying — read into nothing else
      expect((SCRIPT.match(/pw\.value/g) || []).length).toBe(1);                   // emptied on "Not now", as the form leaves the document
      expect(SCRIPT).toContain("ask.querySelector('.devNo').addEventListener('click', () => { pw.value = ''; ask.remove(); row.hidden = false; });");
      expect((SCRIPT.match(/devAskTpl/g) || []).length).toBe(2);                   // cloned in ONE place — inside the Add / Renew click (and named in its comment)
      expect(SCRIPT).toMatch(/open\.addEventListener\('click', \(\) => \{\n {6}if \(box\.querySelector\('\.devAsk'\)\) return;\n {6}const ask = E\('devAskTpl'\)\.content\.firstElementChild\.cloneNode\(true\);/);
      expect(SCRIPT).toContain("ask.addEventListener('submit', (ev) => { ev.preventDefault(); addDevTools(c.id, yes, pw); });");
      expect(SCRIPT).not.toMatch(/fetch\(|XMLHttpRequest|X-SU-Elevation|elevat|sessionStorage|localStorage/);
    });
  });

  test('removing: one click, no question, no password — posts to that connection\'s own route and repaints from the answer', async () => {
    const p = await page({ get: holder([liveConn(), liveConn({ id: 40 })]), send: (path) => ({ status: 'ok', id: Number(/connections\/(\d+)\//.exec(path)[1]), level: 'dev', already: false }) });
    await p.click(btn(p, 'Remove developer tools'));
    expect(p.calls.slice(1)).toEqual([{ p: '/api/mcp-oauth/connections/41/levels/dev/remove', method: 'POST', body: {} }]);   // and no second read of the list
    expect([devState(p), shown(p)]).toEqual(['Developer tools: off', ['Add developer tools', 'End this connection']]);
    expect(p.boxes()[0].textContent).toContain('May: Look things up');
    expect(p.boxes()[0].textContent).not.toContain('Developer tools (until');
    expect([p.E('status').textContent, p.E('status').className]).toEqual(['Developer tools are off for this connection. The rest of it still works.', 'status']);
    expect(p.boxes()[0].querySelector('.state').textContent).toBe('Connected');                // the connection itself goes on
    expect(devState(p, 1)).toMatch(/^Developer tools: on until /);                             // the other one is untouched
  });

  test('removing refused: not on any more → said, and the list is read again; anything else → the server\'s words, the button usable; a wrong answer is not believed', async () => {
    const gone = await page({ get: holder([liveConn()]), send: () => { throw apiError(404, 'not_found', 'No such connection or level.'); } });
    await gone.click(btn(gone, 'Remove developer tools'));
    expect([gone.E('status').textContent, gone.E('status').className, gets(gone)]).toEqual(['Developer tools were not on for this connection.', 'status err', 2]);

    const slow = await page({ get: holder([liveConn()]), send: () => { throw apiError(429, 'slow_down', 'Too many tries. Wait a minute.'); } });
    const b = btn(slow, 'Remove developer tools');
    await slow.click(b);
    expect([slow.E('status').textContent, slow.E('status').className, gets(slow), b.disabled, devState(slow).slice(0, 25)]).toEqual(['Too many tries. Wait a minute.', 'status err', 1, false, 'Developer tools: on until']);

    for (const out of [null, { status: 'ok', id: 40, level: 'dev' }, { status: 'ok', id: 41, level: 'read' }]) {
      const odd = await page({ get: holder([liveConn()]), send: () => out });
      await odd.click(btn(odd, 'Remove developer tools'));
      expect([out, odd.E('status').textContent, devState(odd).slice(0, 25)]).toEqual([out, 'They could not be removed.', 'Developer tools: on until']);
    }
  });

  test('labels and hints by class, handlers by listener: no inline font or colour, no handler a document member could shadow', () => {
    const added = SCRIPT.slice(SCRIPT.indexOf('function drawDevTools('), SCRIPT.indexOf('function draw() {'));
    expect(added).not.toMatch(/\.style\b|style=|color:|font-/);
    expect(HTML).not.toMatch(/\son[a-z]+\s*=/i);
    const { JSDOM: J } = require('jsdom');
    const doc = new J('<!DOCTYPE html><form></form>').window.document;
    for (const name of ['drawDevTools', 'addDevTools', 'removeDevTools']) {
      expect(SCRIPT).toContain(`function ${name}(`);
      expect([name, name in doc, name in doc.createElement('button'), name in doc.querySelector('form')]).toEqual([name, false, false, false]);
    }
  });
});

// ── who else may open the code one's AI connections file (snippet box S4; ref/MCP_OAUTH_DESIGN.md §13.6) ──
describe('the people one names to open filed code', () => {
  const EVIL_NAME = '<img src=x onerror="window.__pwned=3"><i>Nat</i> Named';
  const NAMING = (over = {}) => ({ status: 'success', can_name: true, max: 20, openers: [{ user: 8, user_name: 'Sam Super' }],
    staff: [{ user: 10, user_name: 'Abe Other' }, { user: 7, user_name: EVIL_NAME }, { user: 8, user_name: 'Sam Super' }], ...over });
  const ticks = (p) => [...p.d.querySelectorAll('#openersList input[type=checkbox]')];
  const state = (p) => ticks(p).map((t) => [t.value, t.checked, t.parentNode.querySelector('span').textContent]);

  test('the card is drawn only when the server says can_name — exactly true; else it stays hidden and holds no tick-box', async () => {
    const p = await page({ get: asRoot(), naming: NAMING() });
    expect(p.namingCalls).toEqual([{ p: '/api/code-box/snippet-openers', method: 'GET', body: undefined }]);
    expect(p.E('openers').hidden).toBe(false);
    expect(p.E('openers').querySelector('h1').textContent).toBe('Who else may open code your AI connections file');
    expect(p.E('openers').querySelector('p.muted').textContent).toBe('The people you tick can open a link to code that one of your AI connections filed, read it, and run it as themselves. The same list covers code filed by a connection you approved for an AI user: an AI user opens no link, so that code opens for you and for the people you tick. They cannot discard it. Casey\'s read does not stop them: they get the same warning and tick-box you do, so name only people you would trust to run anything your connections file.');
    expect(p.E('openersNote').textContent).toBe('At most 20 people. Saving needs your password (asked again after 15 minutes) and is recorded.');
    for (const naming of [NAMING({ can_name: false }), NAMING({ can_name: 1 }), NAMING({ can_name: 'true' }), { status: 'success', can_name: false, max: 20, openers: [] },
      NAMING({ status: 'ok' }), NAMING({ staff: undefined }), NAMING({ openers: 'x' }), null, 'x']) {
      const q = await page({ get: asRoot(), naming });
      expect([JSON.stringify(naming), q.E('openers').hidden, ticks(q).length]).toEqual([JSON.stringify(naming), true, 0]);
      await q.click(q.E('openersSave'));                 // a hidden Save pressed by hand: nothing is sent
      expect(q.namingCalls.filter((c) => c.method !== 'GET')).toEqual([]);
    }
  });

  test('a tick-box per staff member, ticked for the people already named; every name is TEXT', async () => {
    const p = await page({ naming: NAMING() });
    expect(state(p)).toEqual([['10', false, 'Abe Other'], ['7', false, EVIL_NAME], ['8', true, 'Sam Super']]);
    expect(p.d.querySelectorAll('#openers img, #openers i').length).toBe(0);
    expect(p.w.__pwned).toBeUndefined();
    expect(ticks(p).every((t) => t.parentNode.tagName === 'LABEL' && t.parentNode.className === 'pick')).toBe(true);   // the pane's own label class
    expect([p.E('openersNone').hidden, p.E('openersSave').hidden]).toEqual([true, false]);
    // a member with no name is still a row; nobody to name: said, and no Save
    const odd = await page({ naming: NAMING({ staff: [{ user: 12, user_name: '' }], openers: [] }) });
    expect(state(odd)).toEqual([['12', false, 'user 12']]);
    const none = await page({ naming: NAMING({ staff: [], openers: [] }) });
    expect([none.E('openers').hidden, none.E('openersNone').hidden, none.E('openersNone').textContent, none.E('openersSave').hidden]).toEqual([false, false, 'There is nobody else to name.', true]);
  });

  test('Save sends the ticked people\'s ids as NUMBERS in one PUT, repaints from the answer and says so', async () => {
    const p = await page({ naming: NAMING(), named: (body) => ({ status: 'success', openers: body.users.map((u) => ({ user: u, user_name: 'x' })) }) });
    await p.click(ticks(p)[0]);                           // tick 10
    ticks(p)[0].checked = true;
    ticks(p)[2].checked = false;                          // untick 8
    await p.click(p.E('openersSave'));
    expect(p.namingCalls.filter((c) => c.method !== 'GET')).toEqual([{ p: '/api/code-box/snippet-openers', method: 'PUT', body: { users: [10] } }]);
    expect(p.namingCalls[1].body.users.every((u) => typeof u === 'number')).toBe(true);
    expect(state(p).map((r) => [r[0], r[1]])).toEqual([['10', true], ['7', false], ['8', false]]);
    expect([p.E('openersStatus').textContent, p.E('openersStatus').className, p.E('openersSave').disabled]).toEqual(['Saved. The people ticked can now open code your AI connections file.', 'status', false]);
    // nobody ticked: an empty list is sent, and the words say what that means
    for (const t of ticks(p)) t.checked = false;
    await p.click(p.E('openersSave'));
    expect(p.namingCalls[2]).toEqual({ p: '/api/code-box/snippet-openers', method: 'PUT', body: { users: [] } });
    expect(p.E('openersStatus').textContent).toBe('Saved. Nobody else can open code your AI connections file.');
    expect(p.calls.every((c) => c.p.startsWith('/api/mcp-oauth/'))).toBe(true);    // the other card's routes saw none of it
  });

  test('a refusal shows the server\'s own words and leaves the ticks as the person set them; an answer that is not a list is not believed', async () => {
    const p = await page({ naming: NAMING(), named: Object.assign(new Error('Everyone named must be an active staff member'), { status: 400 }) });
    ticks(p)[1].checked = true;
    await p.click(p.E('openersSave'));
    expect([p.E('openersStatus').textContent, p.E('openersStatus').className, p.E('openersSave').disabled]).toEqual(['Everyone named must be an active staff member', 'status err', false]);
    expect(state(p).map((r) => r[1])).toEqual([false, true, true]);
    p.state.named = { status: 'success' };
    await p.click(p.E('openersSave'));
    expect([p.E('openersStatus').textContent, p.E('openersStatus').className]).toEqual(['It could not be saved.', 'status err']);
    // more ticked than the server allows: said here, and nothing is sent
    const few = await page({ naming: NAMING({ max: 1 }) });
    for (const t of ticks(few)) t.checked = true;
    await few.click(few.E('openersSave'));
    expect([few.E('openersStatus').textContent, few.namingCalls.length]).toEqual(['At most 1 people can be named.', 1]);
  });

  test('the read of it fails, or never answers: the card stays hidden and the rest of the page works as it did', async () => {
    for (const naming of [new Error('Not found'), Object.assign(new Error('HTTP 500'), { status: 500 }), () => new Promise(() => {}), () => { throw new Error('boom'); }]) {
      const p = await page({ get: asRoot(), naming });
      expect([p.E('openers').hidden, p.E('status').textContent, p.E('status').className]).toEqual([true, '', 'status']);
      expect(p.boxes()).toHaveLength(2);
      expect(p.E('settings').hidden).toBe(false);
      await p.click(p.E('modeOff'));                      // a setting still saves
      expect(p.calls[p.calls.length - 1]).toEqual({ p: '/api/mcp-oauth/settings', method: 'PUT', body: { setting: 'mode', value: '0' } });
      const end = p.boxes()[0].querySelector('button.end');
      await p.click(end);                                 // and a connection can still be ended
      expect(p.buttons(p.boxes()[0])).toEqual(['Keep it', 'Yes, end it']);
    }
  });

  test('the source: its own request, made once at start and not awaited by the list; no handler named after a document member; no second password field', () => {
    expect(SCRIPT.split("P.apiSend('/api/code-box/snippet-openers', 'GET')").length).toBe(2);
    expect(SCRIPT).toMatch(/load\(false\);\n\s+loadOpeners\(\);\n/);
    expect(SCRIPT).toContain("E('openersSave').addEventListener('click', saveOpeners);");
    for (const name of ['drawOpeners', 'loadOpeners', 'saveOpeners']) expect([name, name in new JSDOM('').window.document]).toEqual([name, false]);
    const card = HTML.slice(HTML.indexOf('<div class="card" id="openers" hidden>'), HTML.indexOf('<div class="card" id="settings" hidden>'));
    expect(card.length).toBeGreaterThan(300);
    expect(card).not.toMatch(/style=|type="password"|<input/);          // labels and hints by class; the tick-boxes are made by the script
  });
});

// P3 — the `write` level on the Connections page: shown, and removable by its holder.
describe('changing records (the write level)', () => {
  const W = [{ level: 'read', expiresAt: null }, { level: 'write', expiresAt: null }];
  const wconn = (over = {}) => conn({ levels: W.map((l) => ({ ...l })), ...over });
  const wrBox = (p, i = 0) => p.boxes()[i].querySelector('.wr');
  const btn = (p, text, i = 0) => [...p.boxes()[i].querySelectorAll('button')].find((b) => b.textContent === text && !b.hidden && !b.closest('[hidden]'));
  const shownButtons = (p, i = 0) => [...p.boxes()[i].querySelectorAll('button')].filter((b) => !b.hidden && !b.closest('[hidden]')).map((b) => b.textContent);
  const ON = 'Changing records: on. This app can change records inside YisraCase as you, without asking each time — no sending, no deleting, no settings.';
  const OFF = 'Changing records: ticked, but switched off for the firm — this app changes nothing now.';

  test('the level is named in the facts of every connection that holds it, one\'s own or not', async () => {
    const p = await page({ get: asRoot({ everyone: true, writeEnabled: true, connections: [wconn({ userId: 7 }), conn()] }) });
    expect(p.boxes()[0].textContent).toContain('May: Look things up, Change records');
    expect(p.boxes()[1].textContent).not.toContain('Change records');
    expect(p.d.querySelectorAll('.wr').length).toBe(0);          // someone else's: said, with no control
    expect(shownButtons(p)).toEqual(['End this connection']);
  });

  test('one\'s own working connection that holds it: what it means now by the firm\'s switch, and one button; none on a connection without it, an ended one or a lapsed one', async () => {
    for (const [writeEnabled, words, cls] of [[true, ON, 'state'], [false, OFF, 'state off'], [undefined, OFF, 'state off'], ['1', OFF, 'state off'], [1, OFF, 'state off']]) {
      const p = await page({ get: answer({ ...(writeEnabled === undefined ? {} : { writeEnabled }), connections: [wconn(), conn({ id: 40 }), wconn({ id: 39, endedAt: '2026-12-21T09:00:00.000Z', live: false }), wconn({ id: 38, lapsed: true }), wconn({ id: 37, live: false })] }) });
      expect([String(writeEnabled), wrBox(p).querySelector('.state').textContent, wrBox(p).querySelector('.state').className]).toEqual([String(writeEnabled), words, cls]);
      expect(shownButtons(p)).toEqual(['Stop it changing records', 'End this connection']);
      expect([1, 2, 3, 4].map((i) => !!wrBox(p, i))).toEqual([false, false, false, false]);
      expect(p.d.querySelectorAll('.wr')).toHaveLength(1);
      expect(p.d.querySelectorAll('input[type="password"], form').length).toBe(0);   // nothing here asks for a password
      expect(p.calls).toHaveLength(1);                           // drawing asks nothing
    }
  });

  test('with developer tools on the same connection: both boxes, the developer one first', async () => {
    const p = await page({ get: answer({ me: { userId: 7, superuser: true, mayHoldDev: true }, devDays: 30, writeEnabled: true, connections: [wconn()] }) });
    const boxes = [...p.boxes()[0].querySelectorAll('.dev')];
    expect(boxes.map((b) => b.classList.contains('wr'))).toEqual([false, true]);
    expect(shownButtons(p)).toEqual(['Add developer tools', 'Stop it changing records', 'End this connection']);
  });

  test('removing: one click, no question, no password — posts to that connection\'s own route and repaints from the answer', async () => {
    const p = await page({ get: answer({ writeEnabled: true, connections: [wconn(), wconn({ id: 40 })] }), send: (path) => ({ status: 'ok', id: Number(/connections\/(\d+)\//.exec(path)[1]), level: 'write', already: false }) });
    await p.click(btn(p, 'Stop it changing records'));
    expect(p.calls.slice(1)).toEqual([{ p: '/api/mcp-oauth/connections/41/levels/write/remove', method: 'POST', body: {} }]);   // and no second read of the list
    expect([!!wrBox(p), shownButtons(p)]).toEqual([false, ['End this connection']]);
    expect(p.boxes()[0].textContent).toContain('May: Look things up');
    expect(p.boxes()[0].textContent).not.toContain('Change records');
    expect([p.E('status').textContent, p.E('status').className]).toEqual(['This app can no longer change records. The rest of the connection still works. To allow it again, connect the app again.', 'status']);
    expect([!!wrBox(p, 1), shownButtons(p, 1)]).toEqual([true, ['Stop it changing records', 'End this connection']]);   // the other connection is untouched
    expect(p.d.querySelectorAll('input[type="password"], form').length).toBe(0);
  });

  test.each([
    ['another connection\'s id', { status: 'ok', id: 40, level: 'write' }],
    ['another level', { status: 'ok', id: 41, level: 'dev' }],
    ['no ok', { status: 'error', id: 41, level: 'write' }],
    ['nothing', null],
  ])('an answer that is not this removal (%s) changes nothing on the page and says so', async (_n, send) => {
    const p = await page({ get: answer({ writeEnabled: true, connections: [wconn()] }), send });
    await p.click(btn(p, 'Stop it changing records'));
    expect([!!wrBox(p), p.E('status').textContent, p.E('status').className]).toEqual([true, 'It could not be removed.', 'status err']);
    expect(btn(p, 'Stop it changing records').disabled).toBe(false);
    expect(p.boxes()[0].textContent).toContain('Change records');
  });

  test('a 404 (it was already off): the list is read again and the page says so; any other failure keeps the button for another try', async () => {
    const gone = Object.assign(new Error('No such connection or level.'), { status: 404 });
    const p = await page({ get: answer({ writeEnabled: true, connections: [wconn()] }), send: gone });
    p.state.get = answer({ connections: [conn()] });             // what the server has now
    await p.click(btn(p, 'Stop it changing records'));
    expect(p.calls.map((c) => c.method)).toEqual(['GET', 'POST', 'GET']);
    expect([!!wrBox(p), p.E('status').textContent]).toEqual([false, 'Changing records was not on for this connection.']);
    const q = await page({ get: answer({ writeEnabled: true, connections: [wconn()] }), send: Object.assign(new Error('Too many tries. Wait a minute.'), { status: 429 }) });
    await q.click(btn(q, 'Stop it changing records'));
    expect(q.calls.map((c) => c.method)).toEqual(['GET', 'POST']);
    expect([!!wrBox(q), q.E('status').textContent, btn(q, 'Stop it changing records').disabled]).toEqual([true, 'Too many tries. Wait a minute.', false]);
  });

  test('a second click while the first is on its way sends one request', async () => {
    let release;
    const p = await page({ get: answer({ writeEnabled: true, connections: [wconn()] }), apiSend: () => new Promise((r) => { release = () => r({ status: 'ok', id: 41, level: 'write', already: false }); }) });
    const b = btn(p, 'Stop it changing records');
    await p.click(b); await p.click(b);
    expect(p.calls.filter((c) => c.method === 'POST')).toHaveLength(1);
    expect(b.disabled).toBe(true);
    release(); await settle();
    expect(!!wrBox(p)).toBe(false);
  });

  test('the page has no control that adds the level or switches it on for the firm', () => {
    expect(SCRIPT).not.toMatch(/mcp_write_enabled|levels\/write\/add|consent-write/);
    expect(SCRIPT.match(/levels\/write\/remove/g)).toHaveLength(1);
  });
});
