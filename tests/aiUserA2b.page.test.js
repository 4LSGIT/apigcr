// tests/aiUserA2b.page.test.js
//
// AI user A2b: public/users.html, the page booted in jsdom as the shell loads
// it (its parent is this window, holding apiSend and firmData), acted on
// through the rendered controls: a click is dispatched on the button, never
// the function called (an inline handler resolves a name against the element
// and the document before the window).
//
// WHAT IS HELD
//   - the list: an AI user's row says "AI user" and whether it is shown as
//     staff, in words; it offers Edit and Disable / Enable, and no password
//     and no View as; a person's row is as it was;
//   - the same for a viewer who gets the list from GET /api/impersonation/users
//     (role it): the page is fed what the REAL route answers;
//   - "+ Add AI user": the form, and the exact request (kind, user_name,
//     as_staff and nothing else);
//   - an AI user's Edit: only its name and the switch are offered, and the
//     request holds those two;
//   - after the switch is turned off with open tasks held, the count is said;
//   - a person's form cannot send user_type 2: the control does not offer it,
//     and a value forced into it is not sent;
//   - a hostile name is drawn as text everywhere it is shown;
//   - every inline handler names a page function no document or element
//     member shadows; the new form has no password field and no inline font
//     or colour.
// The routes: tests/aiUserA2b.routes.test.js. Fixture users are made up.
// Only `//` comments in this file.
//
// Run: npx jest --runTestsByPath tests/aiUserA2b.page.test.js
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');

const HTML = fs.readFileSync(path.join(__dirname, '..', 'public', 'users.html'), 'utf8');
const VIEWER = 6, PERSON = 7, OTHER_TYPE = 8, HIDDEN = 40, SHOWN = 41, OFF = 42;
const HOSTILE = '<img src=x onerror="window.__pwned=1">';

const row = (user, user_name, over = {}) => ({ user, username: 'u' + user, user_name, user_fname: 'Made', user_lname: 'Up', user_initials: 'MU',
  user_auth: 'authorized', roles: 'staff', user_type: 1, email: null, phone: null, default_phone: null, default_email: null, allow_sms: 0, does_appts: 0, ringcentral: 0,
  user_gcal_id: null, task_email_mode: null, has_password: true, has_hash: true, reset_pending: false, ai: false, as_staff: false, ...over });
const aiRow = (user, user_name, as_staff, over = {}) => row(user, user_name, { username: 'ai-' + user, user_type: 2, ai: true, as_staff, has_password: false, has_hash: false, user_lname: '', ...over });
const ROWS = () => [
  row(0, 'Automations', { user_type: 0, roles: 'automation' }), row(VIEWER, 'Made Up Viewer', { roles: 'it,admin,su' }), row(PERSON, 'Made Up Person'), row(OTHER_TYPE, 'Made Up Legacy', { user_type: 3 }),
  aiRow(HIDDEN, 'Hidden Helper', false), aiRow(SHOWN, 'Shown Helper', true), aiRow(OFF, 'Off Helper', true, { user_auth: 'disabled' }),
];

const DOMS = [];
afterEach(() => { while (DOMS.length) DOMS.pop().window.close(); });

async function boot({ rows = ROWS(), roles = 'it,admin,su', answer, onList } = {}) {
  const sent = []; const alerts = []; const confirms = []; const errors = [];
  let lists = 0;
  const vc = new VirtualConsole();
  vc.on('jsdomError', (e) => errors.push(e.message));
  const dom = new JSDOM(HTML, {
    url: 'https://app.example.test/users.html', runScripts: 'dangerously', virtualConsole: vc,
    beforeParse(w) {
      w.firmData = { currentUser: { user: VIEWER, roles }, emailFrom: [], phoneLines: [] };
      w.apiSend = async (endpoint, method = 'GET', payload = null) => {
        if (method === 'GET') { lists++; if (onList) onList(endpoint); return { status: 'success', users: rows }; }
        sent.push([endpoint, method, payload]);
        if (answer) return answer(endpoint, method, payload);
        return { status: 'success', user: 99 };
      };
      w.alert = (m) => { alerts.push(m); };
      w.confirm = (m) => { confirms.push(m); return true; };
      w.HTMLElement.prototype.scrollIntoView = () => {};
    },
  });
  DOMS.push(dom);
  const w = dom.window;
  for (let i = 0; i < 100 && !lists; i++) await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 30));
  const $ = (s) => w.document.querySelector(s);
  const wait = (ms = 30) => new Promise((r) => setTimeout(r, ms));
  const click = (el) => { expect(el).toBeTruthy(); el.dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true })); };
  const tr = (id) => [...w.document.querySelectorAll('#usersTbody tr')].find((r) => r.cells[0] && r.cells[0].textContent.trim() === String(id));
  const buttons = (id) => [...tr(id).querySelectorAll('button')];
  const button = (id, text) => buttons(id).find((b) => b.textContent.trim() === text);
  const inPanel = (panel, text) => [...$(panel).querySelectorAll('button')].find((b) => b.textContent.trim() === text);
  const shown = (s) => $(s).style.display !== 'none';
  return { w, $, sent, alerts, confirms, errors, wait, click, tr, buttons, button, inPanel, shown, lists: () => lists };
}

// The list as an IT viewer gets it: GET /api/impersonation/users, the REAL route (routes/api.impersonation.js)
// over these rows, so the page is fed that route's own shape and not one written here.
async function impersonationList(rows) {
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'ai-user-a2b-page-test-secret';
  const express = require('express');
  const jwt = require('jsonwebtoken');
  const app = express();
  const db = { query: async (sql) => (/FROM users\s+ORDER BY user ASC/.test(String(sql)) ? [rows.map((r) => ({ ...r }))] : [{ affectedRows: 1 }]) };
  app.use((req, _res, next) => { req.db = db; next(); });
  app.use(require('../routes/api.impersonation'));
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  try {
    const token = jwt.sign({ sub: VIEWER, username: 'it', user_type: 1, user_auth: 'authorized', roles: ['it'], aud: 'staff', ver: parseInt(process.env.JWT_VERSION || 1) }, process.env.JWT_SECRET, { expiresIn: '5m' });
    const r = await fetch(`http://127.0.0.1:${server.address().port}/api/impersonation/users`, { headers: { authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(10000) });
    return { status: r.status, body: await r.json() };
  } finally { await new Promise((resolve) => server.close(resolve)); }
}

describe('the list an IT viewer gets (GET /api/impersonation/users)', () => {
  // the columns that route selects, as the database holds them
  const stored = (user, user_name, user_type, ai_as_staff, roles = 'staff') => ({ user, username: 'u' + user, user_name, user_initials: 'MU', user_auth: 'authorized', roles, user_type, ai_as_staff, email: null, phone: null, does_appts: 0, allow_sms: 0, ringcentral: 0 });

  test('an AI user is marked "AI user", says whether it is shown as staff, and is offered no View as; a person is', async () => {
    const list = await impersonationList([stored(VIEWER, 'Made Up Viewer', 1, 0, 'it,staff'), stored(PERSON, 'Made Up Person', 1, 0), stored(HIDDEN, 'Hidden Helper', 2, 0), stored(SHOWN, 'Shown Helper', 2, 1)]);
    expect(list.status).toBe(200);
    expect(list.body.users.map((u) => [u.user, u.ai, u.as_staff, 'ai_as_staff' in u])).toEqual([[VIEWER, false, false, false], [PERSON, false, false, false], [HIDDEN, true, false, false], [SHOWN, true, true, false]]);
    const asked = [];
    const t = await boot({ rows: list.body.users, roles: 'it,staff', onList: (endpoint) => asked.push(endpoint) });
    expect(asked).toEqual(['/api/impersonation/users']);
    expect(t.errors).toEqual([]);
    const cells = (id) => [...t.tr(id).cells].map((c) => c.textContent.replace(/\s+/g, ' ').trim());
    expect([cells(HIDDEN)[1], cells(HIDDEN)[7], t.buttons(HIDDEN).map((b) => b.textContent.trim())]).toEqual(['Hidden Helper AI user', 'not shown as staff', []]);
    expect([cells(SHOWN)[1], cells(SHOWN)[7], t.buttons(SHOWN).map((b) => b.textContent.trim())]).toEqual(['Shown Helper AI user', 'shown as staff', []]);
    expect(t.tr(HIDDEN).cells[1].querySelector('.badge.other').textContent).toBe('AI user');
    expect([cells(PERSON)[1], t.buttons(PERSON).map((b) => b.textContent.trim())]).toEqual(['Made Up Person', ['View as']]);
    expect([t.shown('#addAiBtn'), t.shown('#addUserBtn'), t.shown('#aiPanel')]).toEqual([false, false, false]);
  });
});

describe('the list', () => {
  test('an AI user\'s row says what it is in words, and offers Edit and Disable / Enable only', async () => {
    const t = await boot();
    expect(t.errors).toEqual([]);
    const cells = (id) => [...t.tr(id).cells].map((c) => c.textContent.replace(/\s+/g, ' ').trim());
    expect(cells(HIDDEN)).toEqual([String(HIDDEN), 'Hidden Helper AI user', 'ai-' + HIDDEN, 'MU', 'authorizedstaff', '—', '—', 'not shown as staff', '—', 'Edit Disable']);
    expect(cells(SHOWN)).toEqual([String(SHOWN), 'Shown Helper AI user', 'ai-' + SHOWN, 'MU', 'authorizedstaff', '—', '—', 'shown as staff', '—', 'Edit Disable']);
    expect(cells(OFF).slice(7)).toEqual(['shown as staff', '—', 'Edit Enable']);
    expect(t.tr(HIDDEN).cells[1].querySelector('.badge').textContent).toBe('AI user');
    expect(t.button(HIDDEN, 'Edit').getAttribute('onclick')).toBe(`openAiForm(${HIDDEN})`);
    // a person's row is as it was
    expect(cells(PERSON)).toEqual([String(PERSON), 'Made Up Person', 'u' + PERSON, 'MU', 'authorizedstaff', '—', '—', '—', 'set', 'Edit Set PW Disable View as']);
    expect(t.tr(PERSON).querySelector('.badge.other')).toBeNull();
    expect(t.button(PERSON, 'Edit').getAttribute('onclick')).toBe(`openForm(${PERSON})`);
  });

  test('both add buttons are a superuser\'s; another viewer gets neither, and no AI form', async () => {
    const su = await boot();
    expect([su.shown('#addUserBtn'), su.shown('#addAiBtn'), su.$('#addAiBtn').textContent]).toEqual([true, true, '+ Add AI user']);
    const other = await boot({ roles: 'staff' });
    expect([other.shown('#addUserBtn'), other.shown('#addAiBtn'), other.shown('#aiPanel')]).toEqual([false, false, false]);
    expect(other.buttons(HIDDEN).map((b) => b.textContent.trim())).toEqual([]);      // not a view-as target either
  });
});

describe('+ Add AI user', () => {
  test('the form: a name and one checkbox; the request is kind, user_name and as_staff, and nothing else', async () => {
    const t = await boot();
    t.click(t.$('#addAiBtn'));
    expect([t.shown('#aiPanel'), t.shown('#formPanel'), t.$('#aiTitle').textContent]).toEqual([true, false, 'Add AI user']);
    expect([...t.$('#aiPanel').querySelectorAll('input, select, textarea')].map((e) => [e.id, e.type])).toEqual([['ai_user_name', 'text'], ['ai_as_staff', 'checkbox']]);
    expect([t.$('#ai_user_name').value, t.$('#ai_as_staff').checked, t.$('#ai_user_name').maxLength]).toEqual(['', false, 20]);
    t.$('#ai_user_name').value = '  Intake Helper ';
    t.click(t.$('#ai_as_staff'));
    const before = t.lists();
    t.click(t.inPanel('#aiPanel', 'Save'));
    await t.wait();
    expect(t.sent).toStrictEqual([['/api/admin/users', 'POST', { kind: 'ai', user_name: 'Intake Helper', as_staff: true }]]);
    expect(t.alerts).toEqual(['AI user created (id 99).']);
    expect([t.shown('#aiPanel'), t.lists()]).toEqual([false, before + 1]);
  });

  test('left unticked: as_staff false, and the notice says it cannot be given tasks yet', async () => {
    const t = await boot();
    t.click(t.$('#addAiBtn'));
    t.$('#ai_user_name').value = 'Filing Desk';
    t.click(t.inPanel('#aiPanel', 'Save'));
    await t.wait();
    expect(t.sent).toStrictEqual([['/api/admin/users', 'POST', { kind: 'ai', user_name: 'Filing Desk', as_staff: false }]]);
    expect(t.alerts).toEqual(['AI user created (id 99). It is not shown as staff, so it cannot be given tasks yet.']);
  });

  test('no name: nothing is sent and the form says so; the server\'s refusal is shown as text and the form stays', async () => {
    const t = await boot({ answer: () => { throw new Error('The name "<b>x</b>" is already an active user\'s'); } });
    t.click(t.$('#addAiBtn'));
    t.$('#ai_user_name').value = '   ';
    t.click(t.inPanel('#aiPanel', 'Save'));
    await t.wait();
    expect([t.sent, t.$('#aiErr').textContent]).toEqual([[], 'A name is required.']);
    t.$('#ai_user_name').value = '<b>x</b>';
    t.click(t.inPanel('#aiPanel', 'Save'));
    await t.wait();
    expect(t.sent).toHaveLength(1);
    expect([t.$('#aiErr').textContent, t.$('#aiErr').children.length, t.shown('#aiPanel')]).toEqual(['The name "<b>x</b>" is already an active user\'s', 0, true]);
    expect(t.alerts).toEqual([]);
  });

  test('Cancel closes it and sends nothing; opening it closes a person\'s form, and the other way round', async () => {
    const t = await boot();
    t.click(t.$('#addUserBtn'));
    expect([t.shown('#formPanel'), t.shown('#aiPanel')]).toEqual([true, false]);
    t.click(t.$('#addAiBtn'));
    expect([t.shown('#formPanel'), t.shown('#aiPanel')]).toEqual([false, true]);
    t.click(t.button(PERSON, 'Edit'));
    expect([t.shown('#formPanel'), t.shown('#aiPanel')]).toEqual([true, false]);
    t.click(t.button(SHOWN, 'Edit'));
    t.click(t.inPanel('#aiPanel', 'Cancel'));
    expect([t.shown('#formPanel'), t.shown('#aiPanel'), t.sent]).toEqual([false, false, []]);
  });
});

describe('an AI user\'s Edit', () => {
  test('offers its name and the switch only, as stored; the request holds those two', async () => {
    const t = await boot();
    t.click(t.button(SHOWN, 'Edit'));
    expect([t.shown('#aiPanel'), t.shown('#formPanel'), t.$('#aiTitle').textContent]).toEqual([true, false, `Edit AI user #${SHOWN} — Shown Helper`]);
    expect([...t.$('#aiPanel').querySelectorAll('input, select, textarea')].map((e) => e.id)).toEqual(['ai_user_name', 'ai_as_staff']);
    expect([t.$('#ai_user_name').value, t.$('#ai_as_staff').checked]).toEqual(['Shown Helper', true]);
    t.$('#ai_user_name').value = 'Shown Helper Two';
    t.click(t.inPanel('#aiPanel', 'Save'));
    await t.wait();
    expect(t.sent).toStrictEqual([[`/api/admin/users/${SHOWN}`, 'PATCH', { user_name: 'Shown Helper Two', ai_as_staff: true }]]);
    expect(t.alerts).toEqual([]);
    // the next one opened shows its own values
    t.click(t.button(HIDDEN, 'Edit'));
    expect([t.$('#ai_user_name').value, t.$('#ai_as_staff').checked, t.$('#aiTitle').textContent]).toEqual(['Hidden Helper', false, `Edit AI user #${HIDDEN} — Hidden Helper`]);
  });

  test('the add form opened after an edit holds nothing of the row that was open', async () => {
    const t = await boot();
    t.click(t.button(SHOWN, 'Edit'));
    expect(t.$('#ai_as_staff').checked).toBe(true);
    t.click(t.$('#addAiBtn'));
    expect([t.$('#ai_user_name').value, t.$('#ai_as_staff').checked, t.$('#aiTitle').textContent]).toEqual(['', false, 'Add AI user']);
    t.$('#ai_user_name').value = 'New Helper';
    t.click(t.inPanel('#aiPanel', 'Save'));
    await t.wait();
    expect(t.sent).toStrictEqual([['/api/admin/users', 'POST', { kind: 'ai', user_name: 'New Helper', as_staff: false }]]);
  });

  test.each([
    [3, 'Shown Helper is no longer shown as staff. It still holds 3 open tasks: they stay with it until someone moves them.'],
    [1, 'Shown Helper is no longer shown as staff. It still holds 1 open task: it stays with it until someone moves it.'],
  ])('the switch turned off with %j open tasks held: the count is said', async (n, message) => {
    const t = await boot({ answer: () => ({ status: 'success', user: SHOWN, updated: ['user_name', 'ai_as_staff'], open_tasks: n }) });
    t.click(t.button(SHOWN, 'Edit'));
    t.click(t.$('#ai_as_staff'));
    t.click(t.inPanel('#aiPanel', 'Save'));
    await t.wait();
    expect(t.sent).toStrictEqual([[`/api/admin/users/${SHOWN}`, 'PATCH', { user_name: 'Shown Helper', ai_as_staff: false }]]);
    expect(t.alerts).toEqual([message]);
    expect(t.shown('#aiPanel')).toBe(false);
  });

  test.each([[{ open_tasks: 0 }], [{}], [{ open_tasks: '0' }], [{ open_tasks: null }]])('no open task (%j): nothing is said', async (extra) => {
    const t = await boot({ answer: () => ({ status: 'success', user: SHOWN, ...extra }) });
    t.click(t.button(SHOWN, 'Edit'));
    t.click(t.$('#ai_as_staff'));
    t.click(t.inPanel('#aiPanel', 'Save'));
    await t.wait();
    expect([t.alerts, t.shown('#aiPanel')]).toEqual([[], false]);
  });

  test('a person\'s Edit button on the old form, pointed at an AI user, opens the AI form: the person form never holds one', async () => {
    const t = await boot();
    t.w.openForm(HIDDEN);
    expect([t.shown('#aiPanel'), t.shown('#formPanel'), t.$('#ai_user_name').value]).toEqual([true, false, 'Hidden Helper']);
    // and the AI form opens for an AI user only
    t.click(t.inPanel('#aiPanel', 'Cancel'));
    t.w.openAiForm(PERSON);
    expect(t.shown('#aiPanel')).toBe(false);
  });

  test('Disable and Enable: the question is an AI user\'s own, and the request is the usual one', async () => {
    const t = await boot();
    t.click(t.button(SHOWN, 'Disable'));
    await t.wait();
    t.click(t.button(OFF, 'Enable'));
    await t.wait();
    expect(t.confirms).toEqual(['Disable Shown Helper?\n\nA disabled AI user is treated like a disabled person. Tasks it holds stay with it.', 'Re-enable Off Helper?']);
    expect(t.sent).toEqual([[`/api/admin/users/${SHOWN}/disable`, 'POST', null], [`/api/admin/users/${OFF}/enable`, 'POST', null]]);
    // a person's questions are as they were
    t.click(t.button(PERSON, 'Disable'));
    await t.wait();
    expect(t.confirms[2]).toBe('Disable Made Up Person?\n\nThis clears their passwords and blocks new logins immediately. A session they already have open can persist up to 24 hours.');
  });
});

describe('a person\'s form cannot send user_type 2', () => {
  const save = (t) => t.inPanel('#formPanel', 'Save');
  const fill = (t) => { for (const [id, v] of [['username', 'NEW'], ['user_fname', 'N'], ['user_lname', 'U'], ['user_initials', 'NU']]) t.$('#f_' + id).value = v; };

  test('"User type" offers a person and the automations kind, and nothing else', async () => {
    const t = await boot();
    t.click(t.$('#addUserBtn'));
    const sel = t.$('#f_user_type');
    expect(sel.tagName).toBe('SELECT');
    expect([...sel.options].map((o) => [o.value, o.textContent])).toEqual([['1', 'Person'], ['0', 'Automations (not a person)']]);
    expect(sel.value).toBe('1');
    fill(t);
    t.click(save(t));
    await t.wait();
    expect(t.sent).toHaveLength(1);
    expect([t.sent[0][0], t.sent[0][1], t.sent[0][2].user_type, 'kind' in t.sent[0][2]]).toEqual(['/api/admin/users', 'POST', 1, false]);
  });

  test('an edit that leaves the type alone does not send it; changed to the automations kind it is sent as 0', async () => {
    const t = await boot();
    t.click(t.button(PERSON, 'Edit'));
    expect(t.$('#f_user_type').value).toBe('1');
    t.click(save(t));
    await t.wait();
    expect(Object.keys(t.sent[0][2])).not.toContain('user_type');
    t.click(t.button(PERSON, 'Edit'));
    t.$('#f_user_type').value = '0';
    t.click(save(t));
    await t.wait();
    expect(t.sent[1][2].user_type).toBe(0);
  });

  test('a row that holds another number keeps it as its own option, and the next row opened does not', async () => {
    const t = await boot();
    t.click(t.button(OTHER_TYPE, 'Edit'));
    const sel = t.$('#f_user_type');
    expect([...sel.options].map((o) => [o.value, o.textContent])).toEqual([['1', 'Person'], ['0', 'Automations (not a person)'], ['3', 'Person (type 3)']]);
    expect(sel.value).toBe('3');
    t.click(save(t));
    await t.wait();
    expect(Object.keys(t.sent[0][2])).not.toContain('user_type');
    t.click(t.button(PERSON, 'Edit'));
    expect([...sel.options].map((o) => o.value)).toEqual(['1', '0']);
  });

  test('2 forced into the control is not sent, on a new user or on an edit: the form says why and stays', async () => {
    const t = await boot();
    const force = () => { const o = t.w.document.createElement('option'); o.value = '2'; o.textContent = 'forced'; t.$('#f_user_type').appendChild(o); t.$('#f_user_type').value = '2'; };
    t.click(t.$('#addUserBtn'));
    fill(t);
    force();
    t.click(save(t));
    await t.wait();
    t.click(t.button(PERSON, 'Edit'));
    force();
    t.click(save(t));
    await t.wait();
    expect(t.sent).toEqual([]);
    expect([t.$('#formErr').textContent, t.shown('#formPanel')]).toEqual(['An AI user is added and edited with its own form.', true]);
  });
});

describe('a hostile name is drawn as text', () => {
  test('in the list, the form title, the name box and the questions, for an AI user and for a person', async () => {
    const rows = [row(VIEWER, 'Made Up Viewer', { roles: 'it,admin,su' }), row(PERSON, HOSTILE), aiRow(HIDDEN, HOSTILE, true), aiRow(OFF, '"><script>window.__pwned=1</script>', false, { user_auth: 'disabled' })];
    const t = await boot({ rows, answer: () => ({ status: 'success', open_tasks: 2 }) });
    expect(t.errors).toEqual([]);
    expect(t.tr(HIDDEN).cells[1].textContent.replace(/\s+/g, ' ').trim()).toBe(HOSTILE + ' AI user');
    expect(t.tr(PERSON).cells[1].textContent).toBe(HOSTILE);
    expect(t.tr(OFF).cells[1].textContent).toContain('"><script>window.__pwned=1</script>');
    expect(t.w.document.querySelectorAll('#usersTbody img, #usersTbody script').length).toBe(0);
    t.click(t.button(HIDDEN, 'Edit'));
    expect([t.$('#aiTitle').textContent, t.$('#aiTitle').children.length, t.$('#ai_user_name').value]).toEqual([`Edit AI user #${HIDDEN} — ${HOSTILE}`, 0, HOSTILE]);
    t.click(t.$('#ai_as_staff'));
    t.click(t.inPanel('#aiPanel', 'Save'));
    await t.wait();
    expect(t.alerts[0].startsWith(HOSTILE + ' is no longer shown as staff. It still holds 2 open tasks')).toBe(true);
    t.click(t.button(OFF, 'Enable'));
    await t.wait();
    expect(t.confirms).toEqual(['Re-enable "><script>window.__pwned=1</script>?']);
    expect(t.w.document.querySelectorAll('img').length).toBe(0);
    expect(t.w.__pwned).toBeUndefined();
  });
});

describe('the page\'s own rules for new markup', () => {
  test('every inline handler names a page function that no document or element member shadows', async () => {
    const t = await boot();
    t.click(t.$('#addAiBtn'));
    const names = new Set();
    for (const el of t.w.document.querySelectorAll('[onclick]')) names.add(/^([A-Za-z_$][\w$]*)\(/.exec(el.getAttribute('onclick'))[1]);
    for (const n of ['openAiForm', 'saveAiForm', 'closeAiForm']) expect([...names]).toContain(n);
    const probe = t.w.document.createElement('button');
    const form = t.w.document.createElement('form');
    for (const n of names) expect([n, typeof t.w[n], n in t.w.document, n in probe, n in form]).toEqual([n, 'function', false, false, false]);
  });

  test('the AI form: no password field, labels and hints by the page\'s classes, no inline font or colour', () => {
    const dom = new JSDOM(HTML);
    DOMS.push(dom);
    const panel = dom.window.document.getElementById('aiPanel');
    expect(dom.window.document.querySelectorAll('input[type="password"]').length).toBe(0);
    expect(panel.querySelectorAll('input').length).toBe(2);
    for (const el of [panel, ...panel.querySelectorAll('*')]) expect(el.getAttribute('style') || '').not.toMatch(/font|color|background/i);
    expect(panel.querySelector('label[for="ai_user_name"]').closest('.form-grid')).not.toBeNull();     // the page's own label rule
    expect([...panel.querySelectorAll('.muted')].map((e) => e.textContent.replace(/\s+/g, ' ').trim())).toEqual([
      'An AI user is a name that can hold tasks when it is shown as staff. Nothing signs in as it: it has no password, email or phone.',
      'Plain English letters and digits for now, so that the name cannot be mistaken for a colleague\'s. It cannot be a name an active user goes by.',
      'Offered wherever staff are picked, so it can be given tasks.',
    ]);
    expect(panel.querySelector('.check-row label').textContent.trim()).toBe('Show as staff');
    expect(dom.window.document.getElementById('addAiBtn').className).toBe('ghost');
  });
});
