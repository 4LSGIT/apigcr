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
 *     refusal's words are shown.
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

async function page({ get = answer(), send = { status: 'ok', changed: true, settings: SETTINGS }, framed = false, noParent = false } = {}) {
  const dom = new JSDOM(HTML.replace('<script src="/themeSync.js"></script>', ''), { runScripts: 'outside-only', url: 'https://app.example.test/mcpConnections.html', pretendToBeVisual: true });
  const w = dom.window; const d = w.document;
  const calls = [];
  const state = { get, send };
  const parent = {
    apiSend: async (p, method = 'GET', body) => {
      calls.push({ p, method, body });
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
  return { w, d, E, click, calls, state, buttons, boxes: () => [...d.querySelectorAll('#list .conn')] };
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
    expect(HTML).not.toMatch(/type="password"/);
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
