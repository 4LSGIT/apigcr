// tests/aiUserB1.panes.test.js
//
// AI user B1 — the two pages, in JSDOM with a fake parent and a scripted
// apiSend (the harness of tests/mcpConnectPane.test.js and
// tests/mcpConnectionsPane.test.js; ref/MCP_OAUTH_DESIGN.md §14.11).
//
// public/mcpConnect.html (the consent pane)
//   - "Who it acts as" is drawn only when the server sends actAs with an AI
//     user; without it the pane is the one it was, and with "Act as me" the
//     answer is the bytes it always sent — no actAs key;
//   - with an AI user chosen: the answer carries actAs, that user's number
//     as TEXT; the levels are the server's wording for an AI user; the two
//     notices about one's own password-reset address are put away, and a
//     superuser those notices stop for themselves may approve; the lines
//     that say "as you" say "as that AI user";
//   - an AI user's name is text: markup in it makes no element.
// public/mcpConnections.html (the connections page)
//   - a row with actsAs is marked "AI user", names the AI user, whether it
//     is shown as staff and who approved it; the approver's own list says it
//     does not act as them; it has no developer or write controls; it can be
//     ended; a row without actsAs is drawn as before.
//
// jsdom applies no CSS: what is shown is read from `hidden`. Layout is the
// mobile survey's. Every name is made up.
//
// Only `//` comments in this file.
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const settle = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const EVIL = '<img src=x onerror="window.__pwned=1"><b>Bold Bot</b>';

// ─────────────────────────────────────────────────────────────────────────────
describe('the consent pane', () => {
  const HTML = fs.readFileSync(path.join(__dirname, '../public/mcpConnect.html'), 'utf8');
  const SCRIPT = /<script>\n([\s\S]*?)<\/script>\s*<\/body>/.exec(HTML)[1];
  const PATCHED = SCRIPT.replace('const P = window.parent;', 'const P = window.__parent;').replace('const TOP = window.top;', 'const TOP = window.__top;').replace('const ARM_MS = 1500;', 'const ARM_MS = 0;');
  const REQ = 'Rq'.repeat(11);
  const CB = 'https://ai.example.test/callback';
  const BACK = `${CB}?code=ycoc_not_a_real_code&state=st-1`;
  const ACT_AS = { aiUsers: [{ id: 9, name: 'Helper Bot', asStaff: true }, { id: 10, name: 'Quiet Bot', asStaff: false }], levels: [{ id: 'read', label: 'Look things up', text: 'It sees what the AI user is allowed to see.' }] };
  const shown = (over = {}) => ({
    status: 'ok',
    request: { redirectUri: CB, clientHost: 'ai.example.test', clientId: 'https://ai.example.test/oauth/client.json', clientName: 'Example AI', loopbackOnly: false, secondsLeft: 540, appHost: 'app.example.test' },
    user: { username: 'root.person', email: 'root.person@outside.example.test' },
    levels: [{ id: 'read', label: 'Look things up', text: 'It sees what you can see.' }],
    reset: { inside: false, refused: false, fix: null },
    ...over,
  });

  async function pane(get) {
    const dom = new JSDOM(HTML.replace('<script src="/themeSync.js"></script>', '').replace('<script src="/js/ycSubTab.js"></script>', ''), { runScripts: 'outside-only', url: 'https://app.example.test/mcpConnect.html', pretendToBeVisual: true });
    const w = dom.window;
    const calls = []; const went = []; let taken = 0;
    const parent = {
      apiSend: async (p, method = 'GET', body) => { calls.push({ p, method, body: body === undefined ? undefined : JSON.parse(JSON.stringify(body)) }); return method === 'GET' ? get : { status: 'ok', redirectUrl: BACK }; },
      location: { assign: (u) => went.push(u) },
    };
    w.__parent = parent; w.__top = parent;
    w.ycSubTab = { leaf: { take: () => { taken++; return taken === 1 ? `req-${REQ}` : null; }, report: () => {} } };
    w.eval(PATCHED);
    await settle();
    const E = (id) => w.document.getElementById(id);
    const click = async (id) => { E(id).click(); await settle(); };
    const choose = async (id) => { E(id).checked = true; E(id).dispatchEvent(new w.Event('change', { bubbles: true })); await settle(); };
    const posts = () => calls.filter((c) => c.method === 'POST');
    return { w, d: w.document, E, click, choose, calls, posts, went };
  }

  test('the server sent no actAs: no choice is drawn, and approving sends what it always sent', async () => {
    const p = await pane(shown());
    expect([p.E('actAsBox').hidden, p.E('leadMe').hidden, p.E('leadAi').hidden, p.E('aiPick').hidden]).toEqual([true, false, true, true]);
    expect(p.E('sharedNote').textContent).toBe('Anyone who uses this AI account will act as you: whatever it does in YisraCase is recorded under your name.');
    expect(p.E('asWhom').textContent).toBe('as you');
    await p.click('btnApprove');
    expect(p.posts()).toEqual([{ p: '/api/mcp-oauth/consent', method: 'POST', body: { request: REQ, approve: true, levels: ['read'], resetRiskAck: false } }]);
    expect(p.went).toEqual([BACK]);
  });

  test('an actAs that offers nobody, or is not a list, draws no choice either', async () => {
    for (const actAs of [{ aiUsers: [], levels: ACT_AS.levels }, { aiUsers: 'x', levels: [] }, { aiUsers: [{ id: '9', name: 'text id' }], levels: [] }, { aiUsers: ACT_AS.aiUsers }, null]) {
      const p = await pane(shown({ actAs }));
      expect([JSON.stringify(actAs), p.E('actAsBox').hidden]).toEqual([JSON.stringify(actAs), true]);
      await p.click('btnApprove');
      expect('actAs' in p.posts()[0].body).toBe(false);
    }
  });

  test('offered: "Act as me" is the one ticked, the page reads as before, and approving sends the SAME body as without the offer', async () => {
    const plain = await pane(shown());
    await plain.click('btnApprove');
    const p = await pane(shown({ actAs: ACT_AS }));
    expect([p.E('actAsBox').hidden, p.E('actMe').checked, p.E('actAi').checked, p.E('aiPick').hidden, p.E('leadMe').hidden, p.E('leadAi').hidden]).toEqual([false, true, false, true, false, true]);
    expect([...p.E('aiUser').options].map((o) => [o.value, o.textContent])).toEqual([['9', 'Helper Bot — shown as staff'], ['10', 'Quiet Bot — not shown as staff']]);
    expect(p.d.querySelector('#levels').textContent).toContain('It sees what you can see.');
    await p.click('btnApprove');
    expect(p.posts()).toEqual(plain.posts());
    expect(JSON.stringify(p.posts()[0].body)).toBe(JSON.stringify(plain.posts()[0].body));
  });

  test('"Act as an AI user": the picker, the AI user\'s wording, and the answer carries that user\'s number as TEXT', async () => {
    const p = await pane(shown({ actAs: ACT_AS }));
    await p.choose('actAi');
    expect([p.E('aiPick').hidden, p.E('leadMe').hidden, p.E('leadAi').hidden]).toEqual([false, true, false]);
    expect([p.E('whoAi').textContent, p.E('aiName').textContent, p.E('asWhom').textContent]).toEqual(['root.person', 'Helper Bot', 'as that AI user']);
    expect(p.E('sharedNote').textContent).toBe("Anyone who uses this AI account will act as that AI user: whatever it does in YisraCase is recorded under the AI user's name, and you are recorded as the person who approved it.");
    expect(p.d.querySelector('#levels').textContent).toContain('It sees what the AI user is allowed to see.');
    expect(p.d.querySelector('#levels').textContent).not.toContain('It sees what you can see.');
    // the second AI user
    p.E('aiUser').value = '10';
    p.E('aiUser').dispatchEvent(new p.w.Event('change', { bubbles: true }));
    await settle();
    expect(p.E('aiName').textContent).toBe('Quiet Bot');
    await p.click('btnApprove');
    expect(p.posts()).toEqual([{ p: '/api/mcp-oauth/consent', method: 'POST', body: { request: REQ, approve: true, levels: ['read'], resetRiskAck: false, actAs: '10' } }]);
    expect(typeof p.posts()[0].body.actAs).toBe('string');
  });

  test('back to "Act as me": the page and the answer are as if the choice had never been made', async () => {
    const p = await pane(shown({ actAs: ACT_AS }));
    await p.choose('actAi');
    await p.choose('actMe');
    expect([p.E('aiPick').hidden, p.E('leadMe').hidden, p.E('leadAi').hidden, p.E('asWhom').textContent]).toEqual([true, false, true, 'as you']);
    expect(p.d.querySelector('#levels').textContent).toContain('It sees what you can see.');
    await p.click('btnApprove');
    expect(p.posts()[0].body).toEqual({ request: REQ, approve: true, levels: ['read'], resetRiskAck: false });
  });

  test('declining never sends actAs, whatever is chosen', async () => {
    const p = await pane(shown({ actAs: ACT_AS }));
    await p.choose('actAi');
    await p.click('btnDecline');
    expect(p.posts().map((c) => c.body)).toEqual([{ request: REQ, approve: false }]);
  });

  test('the notices about one\'s own reset address are for one\'s own connection: put away for an AI user, back for oneself', async () => {
    // a superuser the rule stops: no approving as themselves, approving as the AI user is open
    const stopped = await pane(shown({ actAs: ACT_AS, reset: { inside: true, refused: true, fix: 'Add a recovery address.' } }));
    expect([stopped.E('resetStop').hidden, stopped.E('resetStop').textContent, stopped.E('btnApprove').disabled]).toEqual([false, 'Add a recovery address.', true]);
    await stopped.choose('actAi');
    expect([stopped.E('resetStop').hidden, stopped.E('resetStop').textContent, stopped.E('resetWarn').hidden, stopped.E('btnApprove').disabled]).toEqual([true, '', true, false]);
    await stopped.choose('actMe');
    expect([stopped.E('resetStop').hidden, stopped.E('btnApprove').disabled]).toEqual([false, true]);
    // "this app also asked for developer tools … add them later": said to oneself only — an AI user's connection never holds them
    const dev = await pane(shown({ actAs: ACT_AS, devLater: true }));
    expect(dev.E('devLater').hidden).toBe(false);
    await dev.choose('actAi');
    expect(dev.E('devLater').hidden).toBe(true);
    await dev.choose('actMe');
    expect(dev.E('devLater').hidden).toBe(false);
    // the tick-box warning: needed as oneself, not asked as the AI user, and never sent as ticked for one
    const warned = await pane(shown({ actAs: ACT_AS, reset: { inside: true, refused: false, fix: null } }));
    expect([warned.E('resetWarn').hidden, warned.E('btnApprove').disabled]).toEqual([false, true]);
    await warned.choose('actAi');
    expect([warned.E('resetWarn').hidden, warned.E('btnApprove').disabled]).toEqual([true, false]);
    await warned.click('btnApprove');
    expect(warned.posts()[0].body).toEqual({ request: REQ, approve: true, levels: ['read'], resetRiskAck: false, actAs: '9' });
  });

  test('the write level for an AI user: the server\'s wording, the password asked "as that AI user", and a password typed for the other answer is not kept', async () => {
    const both = (text) => [{ id: 'read', label: 'Look things up', text }, { id: 'write', label: 'Change records', text: text + ' W', password: true }];
    const p = await pane(shown({ levels: both('mine'), actAs: { aiUsers: ACT_AS.aiUsers, levels: both('the AI user\'s') } }));
    const tick = async (value) => { const b = [...p.d.querySelectorAll('#levels input')].find((x) => x.value === value); b.checked = true; b.dispatchEvent(new p.w.Event('change', { bubbles: true })); await settle(); };
    await tick('write');
    const field = () => p.d.querySelector('#pwSlot .pwField');
    expect(p.d.querySelector('#pwSlot .pwAs').textContent).toBe('as you');
    field().value = 'typed-for-myself';
    await p.choose('actAi');
    expect(field()).toBeNull();                                        // redrawn levels: nothing ticked for write, no password kept
    await tick('write');
    expect(p.d.querySelector('#pwSlot .pwAs').textContent).toBe('as that AI user');
    expect(field().value).toBe('');
  });

  test('an AI user\'s name is text: markup in it makes no element, in the picker or in the sentence', async () => {
    const p = await pane(shown({ actAs: { aiUsers: [{ id: 9, name: EVIL, asStaff: true }], levels: [{ id: 'read', label: EVIL, text: EVIL }] } }));
    await p.choose('actAi');
    expect(p.E('aiName').textContent).toBe(EVIL);
    expect(p.E('aiUser').options[0].textContent).toBe(EVIL + ' — shown as staff');
    // no <b> came from the name: the bold ones are the page's own, as many as with a plain name
    const plain = await pane(shown({ actAs: ACT_AS }));
    await plain.choose('actAi');
    expect(p.d.querySelectorAll('#ask b').length).toBe(plain.d.querySelectorAll('#ask b').length - 1 + 1);
    expect([...p.d.querySelectorAll('#ask b')].some((b) => b.textContent === 'Bold Bot')).toBe(false);
    expect(p.d.querySelectorAll('img').length).toBe(0);
    expect(p.w.__pwned).toBeUndefined();
    expect(SCRIPT).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
  });

  test('the mobile survey\'s fixture offers the choice in the words the route sends, and draws what its aiuser step checks', async () => {
    // scripts/mobile-survey/survey.js, state panel:mcpConnectDiv:aiuser — the survey is not run by jest; its selectors and its fixture are, here.
    const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, '../scripts/mobile-survey/fixtures/api/mcp-oauth/request/SurveyRequestId0000001.json'), 'utf8'));
    const survey = fs.readFileSync(path.join(__dirname, '../scripts/mobile-survey/survey.js'), 'utf8');
    for (const sel of ["document.getElementById('actAi').click()", "document.querySelectorAll('#aiUser option').length === 2", "'panel:mcpConnectDiv:aiuser'", "!document.getElementById('actAsBox').hidden && document.getElementById('actMe').checked"]) expect([sel, survey.split(sel).length - 1]).toEqual([sel, 1]);
    const { AI_LEVEL_TEXT, AI_READ_FILING } = require('../routes/api.mcpOauthConsent')._test;
    // with filing on (AI user B2): the longer text is the one surveyed
    expect(fixture.actAs.levels).toEqual([{ id: 'read', label: AI_LEVEL_TEXT.read.label, text: AI_LEVEL_TEXT.read.text + AI_READ_FILING }, { id: 'write', ...AI_LEVEL_TEXT.write, password: true }]);
    expect(fixture.actAs.aiUsers.map((u) => [typeof u.id, u.name.length <= require('../lib/userKind').AI_NAME_MAX, typeof u.asStaff])).toEqual([['number', true, 'boolean'], ['number', true, 'boolean']]);
    expect(Math.max(...fixture.actAs.aiUsers.map((u) => u.name.length))).toBe(require('../lib/userKind').AI_NAME_MAX);   // the longest name the Users page allows
    const p = await pane(fixture);
    // the first state: the choice is there, unticked, and the page is the person's
    expect([p.E('actAsBox').hidden, p.E('actMe').checked, p.E('aiPick').hidden, p.E('resetWarn').hidden]).toEqual([false, true, true, false]);
    // the step: the radio's own click, then the write level
    p.E('actAi').click(); await settle();
    p.d.querySelector('#levels input[value="write"]').click(); await settle();
    expect([p.E('aiPick').hidden, p.d.querySelectorAll('#aiUser option').length, p.E('leadAi').hidden, p.E('leadMe').hidden, p.E('resetWarn').hidden, !!p.d.querySelector('#pwSlot .pwAsk .pwField')])
      .toEqual([false, 2, false, true, true, true]);
    expect(p.E('aiName').textContent).toBe(fixture.actAs.aiUsers[0].name);
    // AI user B2: once the AI user is chosen, the level's own line tells the approver what filed code will open for — as text
    const read = p.d.querySelector('#levels input[value="read"]').closest('label');
    expect(read.textContent.endsWith(AI_READ_FILING)).toBe(true);
    expect(read.textContent).toContain('opens in YisraCase for you, and for everyone on your own list of people who may open code your AI connections file');
    expect(read.querySelectorAll('span > *').length).toBe(1);   // the label's <b> and nothing made of the text
    // acting as oneself, the same line is the person's own and says none of it
    p.E('actMe').click(); await settle();
    expect(p.d.querySelector('#levels input[value="read"]').closest('label').textContent).not.toContain('An AI user cannot open it');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('the connections page', () => {
  const HTML = fs.readFileSync(path.join(__dirname, '../public/mcpConnections.html'), 'utf8');
  const SCRIPT = /<script>\n([\s\S]*?)<\/script>\s*<\/body>/.exec(HTML)[1];
  const PATCHED = SCRIPT.replace('const P = window.parent;', 'const P = window.__parent;').replace('const TOP = window.top;', 'const TOP = window.__top;');
  const conn = (over = {}) => ({
    id: 41, userId: 6, username: 'root.person', clientName: 'Example AI', clientId: 'https://ai.example.test/oauth/client.json', redirectUri: 'https://ai.example.test/callback', host: 'app.example.test',
    createdAt: '2026-12-20T10:00:00.000Z', lastUsedAt: null, endedAt: null, endedReason: null, live: true, lapsed: false, levels: [{ level: 'read', expiresAt: null }], dev: null, ...over,
  });
  const forBot = (over = {}) => conn({ id: 42, userId: 9, username: 'ai-1', actsAs: { ai: true, name: 'Helper Bot', asStaff: true, approvedBy: { id: 6, username: 'root.person', name: 'Root Person' }, ok: true }, ...over });
  const answer = (connections, over = {}) => ({ status: 'ok', me: { userId: 6, superuser: true, mayHoldDev: true }, everyone: false, connections, endedDays: 30, idleDays: 30, ...over });

  async function page(get) {
    const dom = new JSDOM(HTML.replace('<script src="/themeSync.js"></script>', ''), { runScripts: 'outside-only', url: 'https://app.example.test/mcpConnections.html', pretendToBeVisual: true });
    const w = dom.window; const d = w.document;
    const calls = [];
    const parent = { apiSend: async (p, method = 'GET', body) => {
      if (p === '/api/code-box/snippet-openers') throw new Error('Not found');
      calls.push({ p, method, body });
      return method === 'GET' ? get : { status: 'ok', already: false };
    } };
    w.__parent = parent; w.__top = parent;
    w.confirm = () => true;
    w.eval(PATCHED);
    await settle();
    const click = async (node) => { node.dispatchEvent(new w.MouseEvent('click', { bubbles: true })); await settle(); };
    const boxes = () => [...d.querySelectorAll('#list .conn')];
    const facts = (box) => [...box.querySelectorAll('.fact, .aiMark, p.muted')].map((n) => n.textContent.replace(/\s+/g, ' ').trim());
    return { w, d, calls, click, boxes, facts };
  }
  const textOf = (box) => box.textContent.replace(/\s+/g, ' ');

  test('one\'s own list: a connection one approved for an AI user is marked, names the AI user and its approver as "you", and says it does not act as you', async () => {
    const p = await page(answer([forBot(), conn()]));
    const [bot, own] = p.boxes();
    expect(bot.querySelector('.aiMark').textContent).toBe('AI user');
    expect(textOf(bot)).toContain('Acts as: the AI user “Helper Bot” (shown as staff)');
    expect(textOf(bot)).toMatch(/Approved by:\s*you/);
    expect(textOf(bot)).toContain("This connection does not act as you. What it does is recorded under the AI user's name, and it sees what that AI user may see.");
    // one's own connection: none of it
    expect(own.querySelector('.aiMark')).toBeNull();
    expect(textOf(own)).not.toMatch(/Acts as:|Approved by:|AI user/);
    // the page's closing sentence about such connections is there only because one is listed
    expect(p.d.getElementById('foot').textContent).toContain('A connection approved for an AI user ends when the person who approved it changes their password in YisraCase, or when they or the AI user are disabled. It does not work while the person who approved it is not a superuser.');
    const none = await page(answer([conn()]));
    expect(none.d.getElementById('foot').textContent).toBe('A connection that goes unused for 30 days stops working by itself. Ended ones are listed for 30 days. Changing your password ends all of yours.');
  });

  test('everyone\'s list: the approver by name; not shown as staff is said; a person\'s row says whose, as before', async () => {
    const p = await page(answer([forBot({ actsAs: { ai: true, name: 'Quiet Bot', asStaff: false, approvedBy: { id: 5, username: 'second.root', name: 'Second Root' }, ok: true } }), conn({ id: 43, userId: 7, username: 'staff.person' })], { everyone: true }));
    const [bot, person] = p.boxes();
    expect(textOf(bot)).toContain('the AI user “Quiet Bot” (not shown as staff)');
    expect(textOf(bot)).toMatch(/Approved by:\s*Second Root/);
    expect(textOf(bot)).not.toMatch(/does not act as you|Whose:/);
    expect(textOf(person)).toMatch(/Whose:\s*staff\.person/);
    expect(person.querySelector('.aiMark')).toBeNull();
  });

  test('it has no developer and no write controls, whoever looks; it can be ended, and ending posts its number', async () => {
    const p = await page(answer([forBot({ levels: [{ level: 'read', expiresAt: null }, { level: 'write', expiresAt: null }] }), conn({ levels: [{ level: 'read', expiresAt: null }, { level: 'write', expiresAt: null }] })]));
    const [bot, own] = p.boxes();
    const labels = (box) => [...box.querySelectorAll('button')].map((b) => b.textContent);
    expect(labels(bot)).toEqual(['End this connection', 'Keep it', 'Yes, end it']);   // ending, and its own two answers: nothing else
    expect(labels(own).length).toBeGreaterThan(3);                      // the control: one's own has the developer and write controls
    expect(bot.querySelector('input[type=password]')).toBeNull();
    await p.click(bot.querySelector('button.end'));
    expect(p.calls.filter((c) => c.method === 'POST')).toEqual([]);     // asked first
    await p.click([...bot.querySelectorAll('button')].find((b) => b.textContent === 'Yes, end it'));
    expect(p.calls.filter((c) => c.method === 'POST').map((c) => c.p)).toEqual(['/api/mcp-oauth/connections/42/revoke']);
  });

  test('a connection that does not work now says why: its approver is not an active superuser; a record YisraCase did not write; ended by its approver', async () => {
    const p = await page(answer([
      forBot({ id: 50, live: false, actsAs: { ai: true, name: 'Helper Bot', asStaff: true, approvedBy: { id: 5, username: 'second.root', name: 'Second Root' }, ok: false } }),
      forBot({ id: 51, live: false, actsAs: { ai: true, name: 'Helper Bot', asStaff: true, approvedBy: null, ok: false } }),
      forBot({ id: 52, live: false, userId: 7, username: 'staff.person', actsAs: { ai: false, name: null, asStaff: false, approvedBy: { id: 6, username: 'root.person', name: 'Root Person' }, ok: false } }),
      forBot({ id: 53, live: false, endedAt: '2026-12-21T09:00:00.000Z', endedReason: 'user' }),
      conn({ id: 54, live: false, endedAt: '2026-12-21T09:00:00.000Z', endedReason: 'user' }),
      forBot({ id: 55, live: false, endedAt: '2026-12-21T09:00:00.000Z', endedReason: 'user_disabled' }),
      forBot({ id: 56, live: false, endedAt: '2026-12-21T09:00:00.000Z', endedReason: 'password_change' }),
      forBot({ id: 57, live: false, endedAt: '2026-12-21T09:00:00.000Z', endedReason: 'idle' }),
      conn({ id: 58, live: false, endedAt: '2026-12-21T09:00:00.000Z', endedReason: 'user_disabled' }),
      conn({ id: 59, live: false, endedAt: '2026-12-21T09:00:00.000Z', endedReason: 'password_change' }),
    ], { everyone: true }));
    const [demoted, noApprover, person, ended, ownEnded, offBot, pwBot, idleBot, offOwn, pwOwn] = p.boxes().map(textOf);
    // whose account, whose password: said for an AI user's connection; a person's own reads as it always did
    expect(offBot).toContain('ended because the AI user, or the person who approved it, was disabled');
    expect(pwBot).toContain('ended because the person who approved it changed their password');
    expect(idleBot).toContain('ended after going unused');
    expect(offOwn).toContain('ended because the account was disabled');
    expect(offOwn).not.toContain('the AI user');
    expect(pwOwn).toContain('ended because the password changed');
    expect(demoted).toContain('Does not work now: the person who approved it is not an active superuser. It works again if they are one again; end it if they will not be.');
    expect(noApprover).toContain('Does not work: its record of who it acts as is not one YisraCase wrote. End it.');
    expect(noApprover).toMatch(/Approved by:\s*nobody on record/);
    expect(person).toContain('Does not work: its record of who it acts as is not one YisraCase wrote. End it.');
    expect(person).toMatch(/Acts as:\s*staff\.person/);
    expect(ended).toContain('ended by the person who approved it');
    expect(ownEnded).not.toContain('ended by the person who approved it');
  });

  test('an AI user\'s name and an approver\'s name are text: markup makes no element', async () => {
    const p = await page(answer([forBot({ actsAs: { ai: true, name: EVIL, asStaff: true, approvedBy: { id: 5, username: EVIL, name: EVIL }, ok: true } })], { everyone: true }));
    expect(textOf(p.boxes()[0])).toContain(EVIL.replace(/\s+/g, ' '));
    expect(p.d.querySelectorAll('#list img, #list b').length).toBe(0);
    expect(p.w.__pwned).toBeUndefined();
    expect(SCRIPT).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
  });

  test('the mobile survey\'s fixture holds two connections that act as an AI user, drawn as its list step counts them', async () => {
    const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, '../scripts/mobile-survey/fixtures/api/mcp-oauth/connections.json'), 'utf8'));
    const survey = fs.readFileSync(path.join(__dirname, '../scripts/mobile-survey/survey.js'), 'utf8');
    const sel = "document.querySelectorAll('#list .conn').length === 6 && document.querySelectorAll('#list .conn .aiMark').length === 2";
    expect(survey.split(sel).length - 1).toBe(1);
    const p = await page(fixture);
    expect([p.boxes().length, p.d.querySelectorAll('#list .conn .aiMark').length]).toEqual([6, 2]);
    const marked = p.boxes().filter((b) => b.querySelector('.aiMark')).map(textOf);
    // the one the viewer approved: the longest name, "you", and the line that it does not act as them
    expect(marked[0]).toContain('Acts as: the AI user “Front Desk Helper 20” (shown as staff)');
    expect(marked[0]).toMatch(/Approved by:\s*you/);
    expect(marked[0]).toContain('This connection does not act as you.');
    expect(marked[0]).not.toContain('Does not work');
    // the one whose approver is no longer an active superuser: its state line, and the approver's long name
    expect(marked[1]).toContain('Does not work now: the person who approved it is not an active superuser.');
    expect(marked[1]).toMatch(/Approved by:\s*A Second Superuser With A Rather Long Name/);
    expect(marked[1]).toContain('(not shown as staff)');
    // neither has developer or write controls: the survey's devask step still finds exactly one of each
    expect([p.d.querySelectorAll('#list .dev:not(.wr)').length, p.d.querySelectorAll('#list .dev.wr button').length]).toEqual([1, 1]);
  });
});
