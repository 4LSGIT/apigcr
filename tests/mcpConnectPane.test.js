// tests/mcpConnectPane.test.js
//
// public/mcpConnect.html — the MCP OAuth consent pane — in JSDOM with a FAKE
// parent (the Admin-pane pattern: `const P = window.parent` and `const TOP =
// window.top` pointed at test objects), a fake ycSubTab, and a scripted
// apiSend. Held here: the pane acts only inside the shell and only when the
// shell is the top window; it reads the request id once and clears it from
// the address; a stranger's text is never parsed as HTML; Approve is offered
// only when a level is ticked, the reset warning is acknowledged and the
// account is not refused; one answer per request; and the only navigation is
// to an https or loopback address the server returned.
//
// jsdom applies no CSS: what is shown or hidden is read from the `hidden`
// attribute the page sets. Layout is the mobile survey's.
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const HTML = fs.readFileSync(path.join(__dirname, '../public/mcpConnect.html'), 'utf8');
const SCRIPT = /<script>\n([\s\S]*?)<\/script>\s*<\/body>/.exec(HTML)[1];
const count = (s, sub) => s.split(sub).length - 1;
if (count(SCRIPT, 'const P = window.parent;') !== 1 || count(SCRIPT, 'const TOP = window.top;') !== 1 || count(SCRIPT, 'const ARM_MS = 1500;') !== 1) throw new Error('mcpConnect.html: the parent/top anchors moved');
const PATCHED = SCRIPT.replace('const P = window.parent;', 'const P = window.__parent;').replace('const TOP = window.top;', 'const TOP = window.__top;')
  .replace('const ARM_MS = 1500;', 'const ARM_MS = window.__armMs || 0;');   // the 1.5 s wait is fast-forwarded; its own test sets it

const REQ = 'Rq'.repeat(11);
const CB = 'https://ai.example.test/callback';
const BACK = `${CB}?code=ycoc_not_a_real_code&state=st-1`;
const settle = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const shown = (over = {}) => ({
  status: 'ok',
  request: { redirectUri: CB, clientHost: 'ai.example.test', clientId: 'https://ai.example.test/oauth/client.json', clientName: 'Example AI', loopbackOnly: false, secondsLeft: 540, appHost: 'app.example.test', ...(over.request || {}) },
  user: { username: 'staff.person', email: 'staff.person@outside.example.test', ...(over.user || {}) },
  levels: over.levels || [{ id: 'read', label: 'Look things up', text: 'Cases, contacts.' }],
  reset: { inside: false, refused: false, fix: null, ...(over.reset || {}) },
});

async function pane({ leaf = `req-${REQ}`, get = shown(), post = { status: 'ok', redirectUrl: BACK }, framed = false, noParent = false, armMs = 0 } = {}) {
  const dom = new JSDOM(HTML.replace('<script src="/themeSync.js"></script>', '').replace('<script src="/js/ycSubTab.js"></script>', ''), { runScripts: 'outside-only', url: 'https://app.example.test/mcpConnect.html', pretendToBeVisual: true });
  const w = dom.window;
  const calls = []; const went = []; const reports = []; let taken = 0;
  const parent = {
    apiSend: async (p, method = 'GET', body) => {
      calls.push({ p, method, body });
      const out = method === 'GET' ? get : post;
      if (out instanceof Error) throw out;
      return typeof out === 'function' ? out() : out;
    },
    location: { assign: (u) => went.push(u) },
  };
  w.__armMs = armMs;
  w.__parent = noParent ? w : parent;
  w.__top = framed ? { location: { assign: (u) => went.push('FOREIGN ' + u) } } : parent;
  w.ycSubTab = { leaf: { take: () => { taken++; return taken === 1 ? leaf : null; }, report: (r) => reports.push(r) } };
  w.eval(PATCHED);
  await settle();
  const E = (id) => w.document.getElementById(id);
  const click = async (id) => { E(id).click(); await settle(); };
  const tick = (el, on) => { el.checked = on; el.dispatchEvent(new w.Event('change', { bubbles: true })); };
  return { w, d: w.document, E, click, tick, calls, went, reports, taken: () => taken };
}

test('opened on its own, or with the shell framed by another page: it does nothing — no request read, no call', async () => {
  for (const o of [{ noParent: true }, { framed: true }]) {
    const p = await pane(o);
    expect(p.E('status').textContent).toBe('Open this page from inside YisraCase.');
    expect(p.E('ask').hidden).toBe(true);
    expect([p.calls.length, p.taken(), p.went.length]).toEqual([0, 0, 0]);
  }
});

test('no request (opened from its tile), or a rest that is not a request: it says how to start, and calls nothing', async () => {
  for (const leaf of [null, '', 'req-short', `req-${REQ}x`, `renew-12`, `req-${'!'.repeat(22)}`]) {
    const p = await pane({ leaf });
    expect([leaf, p.E('idle').hidden, p.E('ask').hidden, p.calls.length]).toEqual([leaf, false, true, 0]);
    expect(p.E('idle').textContent).toMatch(/start from that app/);
    expect(p.reports).toEqual(leaf ? [''] : []);
  }
});

test('a request: read ONCE, cleared from the address, fetched, and shown — the verified return address first', async () => {
  const p = await pane();
  expect(p.taken()).toBe(1);
  expect(p.reports).toEqual(['']);
  expect(p.calls).toEqual([{ p: `/api/mcp-oauth/request/${REQ}`, method: 'GET', body: undefined }]);
  expect([p.E('ask').hidden, p.E('idle').hidden]).toEqual([false, true]);
  expect(p.E('redirect').textContent).toBe(CB);
  expect(p.E('who').textContent).toBe('staff.person');
  expect(p.E('clientHost').textContent).toBe('ai.example.test  (https://ai.example.test/oauth/client.json)');
  expect(p.E('clientName').textContent).toBe('Example AI');
  expect(p.E('clientName').parentElement.textContent).toMatch(/unverified/);
  const order = (id) => HTML.indexOf(`id="${id}"`);
  expect(order('redirect') < order('clientHost') && order('clientHost') < order('clientName')).toBe(true);
  expect([p.E('loopWarn').hidden, p.E('resetWarn').hidden, p.E('resetStop').hidden]).toEqual([true, true, true]);
  // said before the buttons, on every ask: the AI account may be shared, and whoever uses it acts as this person
  expect(p.E('sharedNote').textContent).toBe('Anyone who uses this AI account will act as you: whatever it does in YisraCase is recorded under your name.');
  expect(order('levels') < order('sharedNote') && order('sharedNote') < order('btnApprove')).toBe(true);
  const boxes = [...p.d.querySelectorAll('#levels input')];
  expect(boxes.map((b) => [b.value, b.checked])).toEqual([['read', true]]);
  expect([p.E('btnApprove').disabled, p.E('btnDecline').disabled]).toEqual([false, false]);
});

test('a stranger\'s text is text: markup in the client name, id or return address makes no element', async () => {
  const evil = '<img src=x onerror="window.__pwned=1"><script>window.__pwned=1</script>';
  const p = await pane({ get: shown({ request: { clientName: evil, clientId: evil, clientHost: null, redirectUri: CB + evil }, user: { username: evil, email: evil }, reset: { inside: true }, levels: [{ id: 'read', label: evil, text: evil }] }) });
  expect(p.E('clientName').textContent).toBe(evil);
  expect(p.d.querySelectorAll('#ask img, #ask script').length).toBe(0);
  expect(p.w.__pwned).toBeUndefined();
  const src = SCRIPT.replace(/\/\/.*$/gm, '');
  expect(src).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
});

test('no inline handlers anywhere on the page (a handler name can be shadowed by a document member)', () => {
  expect(HTML).not.toMatch(/\son[a-z]+\s*=\s*["']/i);
});

test('Approve sleeps for a moment after the page is drawn, and again when it comes back into view; Decline never does', async () => {
  const p = await pane({ armMs: 150 });
  expect([p.E('btnApprove').disabled, p.E('btnDecline').disabled]).toEqual([true, false]);
  p.E('btnApprove').disabled = false; await p.click('btnApprove');          // a click that gets through anyway sends nothing
  expect(p.calls).toHaveLength(1);
  await new Promise((r) => setTimeout(r, 260));
  expect(p.E('btnApprove').disabled).toBe(false);                            // woke by itself
  p.d.dispatchEvent(new p.w.Event('visibilitychange'));
  expect(p.E('btnApprove').disabled).toBe(true);
  await new Promise((r) => setTimeout(r, 260));
  await p.click('btnApprove');
  expect(p.went).toEqual([BACK]);
  expect(SCRIPT).toContain('const ARM_MS = 1500;');
});

test('an app that lives on this computer gets the extra warning', async () => {
  const p = await pane({ get: shown({ request: { loopbackOnly: true, redirectUri: 'http://localhost:4455/callback' } }) });
  expect(p.E('loopWarn').hidden).toBe(false);
  expect(p.E('loopWarn').textContent).toMatch(/Any program on this computer could claim to be it/);
});

test('approve: one POST with the request, the ticked levels and no acknowledgement; then the TOP window goes to the returned address', async () => {
  const p = await pane();
  await p.click('btnApprove');
  expect(p.calls[1]).toEqual({ p: '/api/mcp-oauth/consent', method: 'POST', body: { request: REQ, approve: true, levels: ['read'], resetRiskAck: false } });
  expect(p.went).toEqual([BACK]);
  expect(p.E('ask').hidden).toBe(true);
  await p.click('btnApprove'); await p.click('btnDecline');                 // answered: single use
  expect(p.calls).toHaveLength(2);
});

test('a double click sends one answer', async () => {
  let release; const gate = new Promise((r) => { release = r; });
  const p = await pane({ post: () => gate.then(() => ({ status: 'ok', redirectUrl: BACK })) });
  p.E('btnApprove').click(); p.E('btnApprove').click(); p.E('btnDecline').click();
  await settle();
  expect([p.E('btnApprove').disabled, p.E('btnDecline').disabled]).toEqual([true, true]);
  // the guard is not only the disabled attribute: a button forced back on still sends nothing
  p.E('btnApprove').disabled = false; p.E('btnDecline').disabled = false;
  p.E('btnApprove').click(); p.E('btnDecline').click();
  release(); await settle();
  p.E('btnApprove').disabled = false; p.E('btnApprove').click(); await settle();   // nor after the answer
  expect(p.calls.filter((c) => c.method === 'POST')).toHaveLength(1);
  expect(p.went).toEqual([BACK]);
});

test('decline: { request, approve:false } and nothing else; the browser goes back', async () => {
  const back = `${CB}?error=access_denied&state=st-1`;
  const p = await pane({ post: { status: 'ok', redirectUrl: back } });
  await p.click('btnDecline');
  expect(p.calls[1]).toEqual({ p: '/api/mcp-oauth/consent', method: 'POST', body: { request: REQ, approve: false } });
  expect(p.went).toEqual([back]);
});

test('no level ticked: Approve is off; Decline stays', async () => {
  const p = await pane({ get: shown({ levels: [{ id: 'read', label: 'Look', text: '' }, { id: 'write', label: 'Change', text: '' }] }) });
  const [read, write] = [...p.d.querySelectorAll('#levels input')];
  expect([read.checked, write.checked]).toEqual([true, false]);            // only the first starts ticked
  p.tick(read, false);
  expect([p.E('btnApprove').disabled, p.E('btnDecline').disabled]).toEqual([true, false]);
  p.tick(write, true);
  expect(p.E('btnApprove').disabled).toBe(false);
  await p.click('btnApprove');
  expect(p.calls[1].body.levels).toEqual(['write']);
});

test('a reset address YisraCase reads: the warning names it; Approve waits for the tick; the tick is sent as true', async () => {
  const p = await pane({ get: shown({ reset: { inside: true }, user: { email: 'staff.person@firm.example.test' } }) });
  expect(p.E('resetWarn').hidden).toBe(false);
  expect(p.E('resetEmail').textContent).toBe('staff.person@firm.example.test');
  // the address the reset is really mailed to wins over the staff address
  const q = await pane({ get: shown({ reset: { inside: true, to: 'recovery@firm.example.test' }, user: { email: 'staff.person@firm.example.test' } }) });
  expect(q.E('resetEmail').textContent).toBe('recovery@firm.example.test');
  expect([p.E('resetAck').checked, p.E('btnApprove').disabled]).toEqual([false, true]);
  await p.click('btnApprove');
  expect(p.calls).toHaveLength(1);                                          // a disabled button sends nothing
  p.tick(p.E('resetAck'), true);
  expect(p.E('btnApprove').disabled).toBe(false);
  await p.click('btnApprove');
  expect(p.calls[1].body).toEqual({ request: REQ, approve: true, levels: ['read'], resetRiskAck: true });
});

test('an account that is refused: the reason and the fix are shown, Approve is off for good, Decline works', async () => {
  const p = await pane({ get: shown({ reset: { inside: true, refused: true, fix: 'Change it under Admin → Users.' } }) });
  expect([p.E('resetStop').hidden, p.E('resetWarn').hidden]).toEqual([false, true]);
  expect(p.E('resetStop').textContent).toBe('Change it under Admin → Users.');
  expect(p.E('btnApprove').disabled).toBe(true);
  await p.click('btnApprove');
  expect(p.calls).toHaveLength(1);
  await p.click('btnDecline');
  expect(p.calls[1].body).toEqual({ request: REQ, approve: false });
});

test.each([
  ['javascript:alert(1)'], ['data:text/html,x'], ['http://evil.example.test/cb'], ['//evil.example.test/cb'], ['https://user@evil.example.test/'],
  ['http://localhost.evil.example.test/cb'], ['http://127.0.0.1.evil.example.test/cb'], ['https://ai.example.test\\evil.example.test/cb'], [undefined], [42], [''],
])('the browser is never sent to %p', async (redirectUrl) => {
  const p = await pane({ post: { status: 'ok', redirectUrl } });
  await p.click('btnApprove');
  expect(p.went).toEqual([]);
  expect(p.E('status').className).toBe('status err');
});

test.each([
  ['https://ai.example.test/callback?code=x'], ['http://localhost:4455/callback?code=x'], ['http://127.0.0.1:9/callback?code=x'], ['http://localhost/callback?code=x'],
])('it IS sent to %p', async (redirectUrl) => {
  const p = await pane({ post: { status: 'ok', redirectUrl } });
  await p.click('btnApprove');
  expect(p.went).toEqual([redirectUrl]);
});

test('the server refuses the answer: its message is shown, nothing navigates, and the person can try again', async () => {
  const p = await pane({ post: new Error('Tick the box about your password reset email to go on.') });
  await p.click('btnApprove');
  expect(p.E('status').textContent).toBe('Not connected: Tick the box about your password reset email to go on.');
  expect(p.E('status').className).toBe('status err');
  expect([p.went.length, p.E('btnApprove').disabled, p.E('ask').hidden]).toEqual([0, false, false]);
  await p.click('btnDecline');
  expect(p.calls).toHaveLength(3);
});

test('a request that is gone: the server\'s words, and no buttons', async () => {
  const p = await pane({ get: new Error('This sign-in request has expired or was already answered. Start again from your AI app.') });
  expect(p.E('status').textContent).toMatch(/Start again from your AI app/);
  expect([p.E('ask').hidden, p.E('idle').hidden]).toEqual([true, false]);
  await p.click('btnApprove');
  expect(p.calls).toHaveLength(1);
});

test('the boot is the script\'s last statement (init runs synchronously when the shell is ready)', () => {
  expect(SCRIPT.trim().endsWith('})();')).toBe(true);
  expect(SCRIPT.lastIndexOf('(function waitForParent()')).toBeGreaterThan(SCRIPT.lastIndexOf('async function init()'));
});

// ── P1c-3b: an app that asked for developer tools ────────────────────────────
describe('developer tools are never ticked here', () => {
  const LINE = 'This app also asked for developer tools. They are not turned on here: after connecting, add them on the “AI connections” page.';

  test('the server says the app asked and this person may hold them: one line under the levels, naming the page as the shell names it — and still no tick box for it', async () => {
    const p = await pane({ get: { ...shown(), devLater: true } });
    expect([p.E('devLater').hidden, p.E('devLater').textContent, p.E('devLater').className]).toEqual([false, LINE, 'muted']);
    const order = (id) => HTML.indexOf(`id="${id}"`);
    expect(order('levels') < order('devLater') && order('devLater') < order('sharedNote')).toBe(true);
    expect([...p.d.querySelectorAll('#levels input')].map((b) => b.value)).toEqual(['read']);
    expect(p.d.querySelectorAll('input[value="dev"]').length).toBe(0);
    // the name is the shell's own for that page (public/js/featureRegistry.js)
    const registry = fs.readFileSync(path.join(__dirname, '../public/js/featureRegistry.js'), 'utf8');
    expect(/mcpConnections: \{\s*label: 'AI connections'/.test(registry)).toBe(true);
    // approving sends what was ticked — read — whatever the app asked for
    await p.click('btnApprove');
    expect(p.calls[1]).toEqual({ p: '/api/mcp-oauth/consent', method: 'POST', body: { request: REQ, approve: true, levels: ['read'], resetRiskAck: false } });
    expect(p.went).toEqual([BACK]);
  });

  test('anyone else is shown nothing of it: the word absent, false, or anything but true', async () => {
    for (const devLater of [undefined, false, null, 0, 1, 'true', 'yes', {}, []]) {
      const p = await pane({ get: { ...shown(), ...(devLater === undefined ? {} : { devLater }) } });
      expect([devLater, p.E('devLater').hidden]).toEqual([devLater, true]);
      expect(p.E('ask').hidden).toBe(false);
    }
  });

  test('the levels the pane draws are the server\'s list alone: the page spells no level of its own', () => {
    expect(SCRIPT).not.toMatch(/['"]dev['"]/);
    expect(HTML.match(/developer tools/gi)).toHaveLength(1);
  });
});

// P3 — the `write` level: a tick box the server offers (only while the firm has it switched on — the route's
// test is tests/mcpWriteConsent.test.js) and marks as taking the password.
describe('a level that takes the password (changing records)', () => {
  const TYPED = 'typed-into-the-form';
  const WRITE = { id: 'write', label: 'Change records', text: 'Change records inside YisraCase. Needs your password.', password: true };
  const both = (over = {}) => shown({ levels: [{ id: 'read', label: 'Look things up', text: 'Cases, contacts.' }, WRITE], ...over });
  const box = (p, v) => p.d.querySelector(`#levels input[value="${v}"]`);
  const fields = (p) => [...p.d.querySelectorAll('input[type="password"]')];
  const type = (p, text) => { const f = fields(p)[0]; f.value = text; f.dispatchEvent(new p.w.Event('input', { bubbles: true })); };

  test('offered by the server: drawn as text, NOT ticked, and no password field is in the document until it is', async () => {
    const p = await pane({ get: both() });
    expect([...p.d.querySelectorAll('#levels input')].map((b) => [b.value, b.checked])).toEqual([['read', true], ['write', false]]);
    expect(box(p, 'write').closest('label').textContent).toBe('Change records' + WRITE.text);
    expect(p.d.querySelectorAll('input[type="password"], #pwSlot form, #ask form').length).toBe(0);
    expect(p.E('btnApprove').disabled).toBe(false);
    // approving without it sends read alone, and no password
    await p.click('btnApprove');
    expect(p.calls[1].body).toEqual({ request: REQ, approve: true, levels: ['read'], resetRiskAck: false });
  });

  test('not offered (the firm has it off): there is no box for it and nothing of a password', async () => {
    const p = await pane();
    expect([...p.d.querySelectorAll('#levels input')].map((b) => b.value)).toEqual(['read']);
    expect(p.d.querySelectorAll('input[type="password"], form').length).toBe(0);
    expect(SCRIPT).not.toMatch(/['"]write['"]/);              // the page spells no level of its own
  });

  test('ticked: one contained password form appears — its own username input, new-password — and Approve waits for the password', async () => {
    const p = await pane({ get: both({ user: { username: 'staff.person' } }) });
    p.tick(box(p, 'write'), true);
    p.tick(box(p, 'write'), true);                             // a second change makes no second form
    expect(fields(p)).toHaveLength(1);
    const form = fields(p)[0].closest('form');
    expect(form.className).toBe('pwAsk');
    expect(form.parentElement.id).toBe('pwSlot');
    const user = form.querySelector('input[autocomplete="username"]');
    expect([user.type, user.hidden, user.value, fields(p)[0].getAttribute('autocomplete'), fields(p)[0].value]).toEqual(['text', true, 'staff.person', 'new-password', '']);
    expect(form.textContent).toMatch(/Your YisraCase password/);
    expect(p.E('btnApprove').disabled).toBe(true);
    expect(p.E('btnDecline').disabled).toBe(false);
    type(p, TYPED);
    expect(p.E('btnApprove').disabled).toBe(false);
    type(p, '');
    expect(p.E('btnApprove').disabled).toBe(true);
    // unticked: the form and what was typed are gone, and Approve is as it was
    type(p, TYPED);
    p.tick(box(p, 'write'), false);
    expect(p.d.querySelectorAll('input[type="password"], form').length).toBe(0);
    expect(p.E('btnApprove').disabled).toBe(false);
    p.tick(box(p, 'write'), true);
    expect(fields(p)[0].value).toBe('');                       // a fresh form, empty
  });

  test('approving sends both levels and the password as typed, once, and the field is emptied as the request is made', async () => {
    let seenField = null;
    const p = await pane({ get: both() });
    p.tick(box(p, 'write'), true);
    type(p, TYPED);
    const real = p.w.__parent.apiSend;
    p.w.__parent.apiSend = async (...a) => { seenField = fields(p)[0].value; return real(...a); };
    await p.click('btnApprove');
    expect(p.calls[1]).toEqual({ p: '/api/mcp-oauth/consent', method: 'POST', body: { request: REQ, approve: true, levels: ['read', 'write'], resetRiskAck: false, password: TYPED } });
    expect(seenField).toBe('');
    expect(p.went).toEqual([BACK]);
    expect(p.calls).toHaveLength(2);
  });

  test('Enter in the password field answers like the Approve button; with the field empty it sends nothing', async () => {
    const p = await pane({ get: both() });
    p.tick(box(p, 'write'), true);
    const form = fields(p)[0].closest('form');
    const submit = async () => { const ev = new p.w.Event('submit', { bubbles: true, cancelable: true }); form.dispatchEvent(ev); await settle(); return ev.defaultPrevented; };
    expect(await submit()).toBe(true);                         // the page never navigates on the form
    expect(p.calls).toHaveLength(1);
    type(p, TYPED);
    expect(await submit()).toBe(true);
    expect(p.calls[1].body).toEqual({ request: REQ, approve: true, levels: ['read', 'write'], resetRiskAck: false, password: TYPED });
  });

  test('a refusal (the wrong password) is said in words, the pane stays, and the field is empty for another try', async () => {
    const e = new Error('That is not your current password.');
    const p = await pane({ get: both(), post: e });
    p.tick(box(p, 'write'), true);
    type(p, TYPED);
    await p.click('btnApprove');
    expect(p.E('status').textContent).toBe('Not connected: That is not your current password.');
    expect([p.E('ask').hidden, fields(p).length, fields(p)[0].value, p.E('btnApprove').disabled, p.went.length]).toEqual([false, 1, '', true, 0]);
    expect(p.d.body.textContent).not.toContain(TYPED);
  });

  test('declining sends no password and no levels, whatever was typed', async () => {
    const p = await pane({ get: both() });
    p.tick(box(p, 'write'), true);
    type(p, TYPED);
    await p.click('btnDecline');
    expect(p.calls[1].body).toEqual({ request: REQ, approve: false });
  });

  test('only the server\'s own `true` marks a level: any other word draws an ordinary box, and stored text is text', async () => {
    const evil = '<img src=x onerror="window.__pwned=1">';
    for (const password of [undefined, false, 1, 'true', 'yes', {}]) {
      const p = await pane({ get: both({ levels: [{ id: 'read', label: 'Look things up', text: 'x' }, { id: 'write', label: evil, text: evil, ...(password === undefined ? {} : { password }) }] }) });
      p.tick(box(p, 'write'), true);
      expect([String(password), fields(p).length, p.d.querySelectorAll('#levels img').length, p.w.__pwned]).toEqual([String(password), 0, 0, undefined]);
    }
  });

  test('the source: the password question is a template outside the document, a real form with its own username input', () => {
    const tpl = /<template id="pwAskTpl">([\s\S]*?)<\/template>/.exec(HTML)[1];
    expect(tpl).toMatch(/<form class="pwAsk" novalidate>\s*<input type="text" class="pwUser" autocomplete="username" hidden>/);
    expect((HTML.match(/type="password"/g) || []).length).toBe(1);
    expect(tpl).toMatch(/type="password" class="pwField" autocomplete="new-password" maxlength="1024"/);
    expect(HTML).not.toMatch(/<form[^>]*style=|pwAsk[^>]*style=/);
  });
});
