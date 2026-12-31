/**
 * @jest-environment node
 *
 * tests/systemAlertsSendToOperator.page.test.js — tenancy E1 on the System
 * Alerts page (public/systemAlerts.html): the "Send to operator" control.
 *
 * The page is booted as it runs: in an IFRAME of a jsdom window standing for
 * the shell (the page refuses to run as a top window), with the real
 * /js/ycPager.js and the page's own inline script, against a stub of the
 * shell's apiSend. Every test acts on the RENDERED control — a real click
 * event on the button the page drew, so the inline onclick resolves its
 * handler as a browser does (CLAUDE.md: a page function can be shadowed by a
 * document member, and a direct call cannot show it).
 *
 *   - the button is drawn only when the list says the firm's database has the
 *     columns (operator_send === true) and the alert was not sent;
 *   - the question says in plain words that the alert's text leaves the firm
 *     for the platform operator; answered no, nothing is sent;
 *   - answered yes: ONE POST to the alert's own route, the list is read again,
 *     the row stays open and shows "Sent to operator <date>" where the button
 *     was; a held send says when it will be delivered;
 *   - a send the server could not record (recorded: false) is not "sent ✓":
 *     the page says not to send again and draws no button for that row;
 *   - the server's refusals: is_operator hides the control on every row,
 *     no_columns hides it, already_sent re-reads and shows the stamp, any
 *     other failure leaves the button and shows the server's sentence as TEXT;
 *   - (tenancy E2) a row the firm's SWEEP sent — the date with no person, the
 *     firm setting alert_auto_send_to_operator — reads "Sent to operator
 *     automatically <date>" and offers no button; a row a person sent does
 *     not say "automatically".
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const PAGE = fs.readFileSync(path.join(ROOT, 'public/systemAlerts.html'), 'utf8');
const PAGER = fs.readFileSync(path.join(ROOT, 'public/js/ycPager.js'), 'utf8');

const DOMS = [];
afterEach(() => { for (const d of DOMS.splice(0)) { try { d.window.close(); } catch (_) { } } });
const tick = (w, ms = 30) => new Promise((r) => w.setTimeout(r, ms));
const fresh = (v) => JSON.parse(JSON.stringify(v));
const EVIL = '<img src=x onerror="window.top.__pwned=1">';
const BTN = 'button[data-act="send-operator"]';
const SENT_AT = '2026-12-31T14:05:00.000Z';
// The person the route stamps beside the date (sent_to_operator_by): a row with the date and NO person was sent by the
// firm's sweep and reads otherwise (the last describe of this file).
const BY = 6;
// the page's own date form (month/day hour:minute, local), computed here from the Date
const shown = (iso) => { const d = new Date(iso); const p = (n) => String(n).padStart(2, '0'); return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`; };

function parts(html) {
  const noComments = html.replace(/<!--[\s\S]*?-->/g, '');
  const body = (noComments.match(/<body[^>]*>([\s\S]*)<\/body>/) || [])[1] || '';
  const inline = [...noComments.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  return { bodyHtml: body.replace(/<script[\s\S]*?<\/script>/g, ''), inline };
}

const ROW = (id, over = {}) => ({
  id, source: 'app', kind: 'route_500', group_key: `route_500:${id}`, severity: 'error', title: `A request failed (${id})`,
  message: 'TypeError: x is not a function', context: { route: 'GET /api/x' }, ref_table: null, ref_id: null,
  created_at: '2026-12-30T14:05:06.000Z', digested_at: null, acked_at: null, acked_by: null, resolved_at: null,
  sent_to_operator_at: null, sent_to_operator_by: null, ...over,
});
const COUNTS = { open_critical: 0, open_error: 2, open_warning: 0, acked: 0, resolved_7d: 0, undigested: 0 };
const apiError = (status, body) => Object.assign(new Error(body.error), { status, body });

// world.rows is what the server holds; world.send(id) is what the POST answers (default: stamps the row).
async function boot(world) {
  const dom = new JSDOM('<!DOCTYPE html><html><head></head><body><iframe id="pane"></iframe></body></html>', { url: 'https://app.4lsg.com/', runScripts: 'dangerously', pretendToBeVisual: true });
  DOMS.push(dom);
  const shell = dom.window;
  shell.firmData = { currentUser: { roles: 'staff,su' } };
  const calls = [];
  shell.apiSend = async (u, method = 'GET', payload = null) => {
    calls.push({ url: u, method, payload });
    if (method === 'GET' && u.startsWith('/admin/system-alerts?')) {
      return fresh({ rows: world.rows, total: world.rows.length, counts: COUNTS, sources: ['app'], ...(world.operator_send === undefined ? {} : { operator_send: world.operator_send }) });
    }
    const m = /^\/admin\/system-alerts\/([^/]+)\/send-to-operator$/.exec(u);
    if (m && method === 'POST') return world.send(Number(m[1]));
    throw new Error(`unscripted call: ${method} ${u}`);
  };
  const window = shell.document.getElementById('pane').contentWindow;
  expect(window.parent).toBe(shell);
  const asked = [];
  window.confirm = (text) => { asked.push(String(text)); return world.answer; };
  const errors = [];
  window.addEventListener('error', (e) => errors.push(String(e.error || e.message)));
  window.addEventListener('unhandledrejection', (e) => errors.push(String(e.reason)));
  const { bodyHtml, inline } = parts(PAGE);
  expect(inline.length).toBe(1);
  window.document.body.innerHTML = bodyHtml;
  for (const src of [PAGER, inline[0]]) {
    const sc = window.document.createElement('script');
    sc.textContent = src;
    window.document.body.appendChild(sc);
  }
  await tick(window, 60);
  const doc = window.document;
  const click = async (el) => { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true })); await tick(window); };
  const open = (id) => click(doc.querySelector(`tr.row[data-id="${id}"]`));
  const posts = () => calls.filter((c) => c.method === 'POST');
  const lists = () => calls.filter((c) => c.method === 'GET').length;
  return { window, doc, calls, asked, errors, click, open, posts, lists, status: () => doc.getElementById('statusBar') };
}

function world(over = {}) {
  const w = {
    rows: [ROW(7), ROW(8)], operator_send: true, answer: true,
    send: async (id) => { Object.assign(w.rows.find((r) => r.id === id), { sent_to_operator_at: SENT_AT, sent_to_operator_by: BY }); return { ok: true, sent_to_operator_at: SENT_AT }; },
    ...over,
  };
  return w;
}

describe('System Alerts page — Send to operator', () => {
  test('an unsent alert on a firm whose database has the columns: its open row offers ONE "Send to operator" button, beside the row\'s other actions', async () => {
    const p = await boot(world());
    expect(p.errors).toEqual([]);
    expect(p.doc.querySelectorAll(BTN)).toHaveLength(0);          // nothing is open yet
    await p.open(7);
    const btns = p.doc.querySelectorAll(BTN);
    expect(btns).toHaveLength(1);
    expect(btns[0].textContent).toBe('Send to operator');
    expect(btns[0].closest('.row-actions').textContent.replace(/\s+/g, ' ').trim()).toBe('Ack Resolve Send to operator');
    expect(p.doc.querySelector('.sent-op')).toBeNull();
    expect(p.asked).toEqual([]);
    expect(p.posts()).toEqual([]);
  });

  test('pressing it asks first, in plain words: the alert\'s text leaves the firm for the platform operator. Answered no, nothing is sent and nothing changes', async () => {
    const p = await boot(world({ answer: false }));
    await p.open(7);
    const before = p.lists();
    await p.click(p.doc.querySelector(BTN));
    expect(p.asked).toEqual([
      'Send alert #7 to the platform operator (YisraCase support)?\n\n' +
      'The alert\'s text — its title, message and technical details — will leave this firm and be emailed to the platform operator. ' +
      'It may quote names or other details from your records. It can be sent once.',
    ]);
    expect(p.posts()).toEqual([]);
    expect(p.lists()).toBe(before);
    expect(p.doc.querySelectorAll(BTN)).toHaveLength(1);
    expect(p.errors).toEqual([]);
  });

  test('answered yes: one POST to that alert\'s own route with no body; the list is read again, the row stays open and reads "Sent to operator <date>" where the button was', async () => {
    const p = await boot(world());
    await p.open(7);
    const before = p.lists();
    await p.click(p.doc.querySelector(BTN));
    expect(p.asked).toHaveLength(1);
    expect(p.posts()).toEqual([{ url: '/admin/system-alerts/7/send-to-operator', method: 'POST', payload: null }]);
    expect(p.lists()).toBe(before + 1);
    expect(p.doc.querySelectorAll(BTN)).toHaveLength(0);
    const sent = p.doc.querySelectorAll('tr.detail .sent-op');
    expect(sent).toHaveLength(1);
    expect(sent[0].textContent).toBe(`Sent to operator ${shown(SENT_AT)}`);
    expect(sent[0].getAttribute('title')).toBe(SENT_AT);
    expect(sent[0].closest('.row-actions').textContent.replace(/\s+/g, ' ').trim()).toBe(`Ack Resolve Sent to operator ${shown(SENT_AT)}`);
    expect(p.doc.querySelector('tr.detail').previousElementSibling.dataset.id).toBe('7');
    expect(p.status().textContent).toBe('✓ Alert #7 was sent to the operator');
    expect(p.status().querySelector('.ok')).not.toBeNull();
    // the other alert is still unsent, and still offered
    await p.open(8);
    expect(p.doc.querySelectorAll(BTN)).toHaveLength(1);
    expect(p.doc.querySelector('.sent-op')).toBeNull();
    expect(p.errors).toEqual([]);
  });

  test('a send the operator\'s mail gate HELD: the page says it will be delivered when the operator\'s office reopens', async () => {
    const w = world();
    w.send = async (id) => { Object.assign(w.rows.find((r) => r.id === id), { sent_to_operator_at: SENT_AT, sent_to_operator_by: BY }); return { ok: true, sent_to_operator_at: SENT_AT, held: true }; };
    const p = await boot(w);
    await p.open(7);
    await p.click(p.doc.querySelector(BTN));
    expect(p.status().textContent).toBe('✓ Alert #7 was sent to the operator — it will be delivered when the operator\'s office reopens');
    expect(p.doc.querySelector('.sent-op').textContent).toBe(`Sent to operator ${shown(SENT_AT)}`);
  });

  test('the mail went and the server could not record it (recorded: false): the page says so and says not to send again, and that row offers no button again in this page — also after the list is read again', async () => {
    const w = world();
    w.send = async () => ({ ok: true, sent_to_operator_at: null, recorded: false });     // the row stays unsent in the list
    const p = await boot(w);
    await p.open(7);
    await p.click(p.doc.querySelector(BTN));
    expect(p.posts()).toHaveLength(1);
    expect(p.status().textContent).toBe('Alert #7 was emailed to the operator, but that could not be recorded here. Do not send it again.');
    expect(p.status().querySelector('.err')).not.toBeNull();
    expect(p.status().querySelector('.ok')).toBeNull();
    expect(p.doc.querySelector('tr.detail').previousElementSibling.dataset.id).toBe('7');
    expect(p.doc.querySelectorAll(BTN)).toHaveLength(0);
    expect(p.doc.querySelector('tr.detail .sent-op').textContent).toBe('Sent to operator — not recorded');
    await p.click(p.doc.getElementById('btnRefresh'));
    expect(p.doc.querySelector('tr.detail').previousElementSibling.dataset.id).toBe('7');
    expect(p.doc.querySelectorAll(BTN)).toHaveLength(0);
    expect(p.doc.querySelector('tr.detail .sent-op').textContent).toBe('Sent to operator — not recorded');
    // the other alert is still offered
    await p.open(8);
    expect(p.doc.querySelectorAll(BTN)).toHaveLength(1);
    expect(p.doc.querySelector('.sent-op')).toBeNull();
    expect(p.posts()).toHaveLength(1);
    expect(p.errors).toEqual([]);
  });

  test.each([
    ['says the firm\'s database lacks the columns (operator_send false)', false],
    ['says nothing about it (an older server)', undefined],
    ['says something that is not true (a string)', 'true'],
  ])('a list that %s: no button on an unsent alert — and an alert already sent still shows its stamp', async (_n, flag) => {
    const p = await boot(world({ operator_send: flag, rows: [ROW(7), ROW(8, { sent_to_operator_at: SENT_AT, sent_to_operator_by: BY })] }));
    await p.open(7);
    expect(p.doc.querySelectorAll(BTN)).toHaveLength(0);
    expect(p.doc.querySelector('.row-actions').textContent.replace(/\s+/g, ' ').trim()).toBe('Ack Resolve');
    await p.open(8);
    expect(p.doc.querySelectorAll(BTN)).toHaveLength(0);
    expect(p.doc.querySelector('.sent-op').textContent).toBe(`Sent to operator ${shown(SENT_AT)}`);
    expect(p.errors).toEqual([]);
  });

  test('the server answers that this firm IS the operator: its sentence is shown, and the control is gone from every row — also after the list is read again', async () => {
    const SENTENCE = 'This firm is the platform operator: its alerts already reach it. Nothing was sent.';
    const p = await boot(world({ send: async () => { throw apiError(400, { error: SENTENCE, code: 'is_operator' }); } }));
    await p.open(7);
    await p.click(p.doc.querySelector(BTN));
    expect(p.posts()).toHaveLength(1);
    expect(p.status().textContent).toBe(`✗ ${SENTENCE}`);
    expect(p.status().querySelector('.err')).not.toBeNull();
    expect(p.doc.querySelector('tr.detail')).not.toBeNull();       // the row is still open, without the button
    expect(p.doc.querySelectorAll(BTN)).toHaveLength(0);
    await p.open(8);
    expect(p.doc.querySelectorAll(BTN)).toHaveLength(0);
    await p.click(p.doc.getElementById('btnRefresh'));
    await p.open(7);
    expect(p.doc.querySelector('tr.detail')).not.toBeNull();
    expect(p.doc.querySelectorAll(BTN)).toHaveLength(0);
    expect(p.posts()).toHaveLength(1);
  });

  test('the server answers that the database has no such columns: the control is gone, the sentence shown', async () => {
    const p = await boot(world({ send: async () => { throw apiError(503, { error: 'Not updated yet. Nothing was sent.', code: 'no_columns' }); } }));
    await p.open(7);
    await p.click(p.doc.querySelector(BTN));
    expect(p.status().textContent).toBe('✗ Not updated yet. Nothing was sent.');
    expect(p.doc.querySelector('tr.detail')).not.toBeNull();
    expect(p.doc.querySelectorAll(BTN)).toHaveLength(0);
  });

  test('the server answers that it was already sent (another person, another tab): the list is read again and the row shows the stamp', async () => {
    const w = world();
    w.send = async (id) => { Object.assign(w.rows.find((r) => r.id === id), { sent_to_operator_at: SENT_AT, sent_to_operator_by: BY }); throw apiError(409, { error: 'This alert was already sent to the operator.', code: 'already_sent' }); };
    const p = await boot(w);
    await p.open(7);
    const before = p.lists();
    await p.click(p.doc.querySelector(BTN));
    expect(p.lists()).toBe(before + 1);
    expect(p.doc.querySelectorAll(BTN)).toHaveLength(0);
    expect(p.doc.querySelector('tr.detail .sent-op').textContent).toBe(`Sent to operator ${shown(SENT_AT)}`);
    expect(p.status().textContent).toBe('✗ This alert was already sent to the operator.');
  });

  test('any other failure (the mail was refused, the budget is spent): the button stays for another try, the list is not read again, and the server\'s words are shown as TEXT', async () => {
    const p = await boot(world({ send: async () => { throw apiError(502, { error: `The alert could not be sent ${EVIL}`, code: 'failed' }); } }));
    await p.open(7);
    const before = p.lists();
    await p.click(p.doc.querySelector(BTN));
    expect(p.lists()).toBe(before);
    expect(p.doc.querySelectorAll(BTN)).toHaveLength(1);
    expect(p.status().textContent).toBe(`✗ The alert could not be sent ${EVIL}`);
    expect(p.status().querySelector('img')).toBeNull();
    expect(p.window.top.__pwned).toBeUndefined();
    // a second press asks again and sends again
    await p.click(p.doc.querySelector(BTN));
    expect(p.asked).toHaveLength(2);
    expect(p.posts()).toHaveLength(2);
    expect(p.errors).toEqual([]);
  });

  test('a failure that carries no words at all still tells the person nothing was confirmed', async () => {
    const p = await boot(world({ send: async () => { throw Object.assign(new Error(''), { status: 500 }); } }));
    await p.open(7);
    await p.click(p.doc.querySelector(BTN));
    expect(p.status().textContent).toBe('✗ The alert could not be sent to the operator.');
    expect(p.doc.querySelectorAll(BTN)).toHaveLength(1);
  });

  test('a stamp is drawn as text: a value that is not a date cannot bring markup into the row', async () => {
    const p = await boot(world({ rows: [ROW(7, { sent_to_operator_at: `">${EVIL}`, sent_to_operator_by: BY })] }));
    await p.open(7);
    const sent = p.doc.querySelector('.sent-op');
    expect(sent.getAttribute('title')).toBe(`">${EVIL}`);
    expect(p.doc.querySelector('tr.detail .row-actions img')).toBeNull();
    expect(p.window.top.__pwned).toBeUndefined();
    expect(p.doc.querySelectorAll(BTN)).toHaveLength(0);
  });
});

describe('System Alerts page — an alert the firm\'s sweep sent automatically (tenancy E2)', () => {
  test('sent_to_operator_at with NO sent_to_operator_by: the open row reads "Sent to operator automatically <date>" where the button would be, and offers no button', async () => {
    const p = await boot(world({ rows: [ROW(7, { sent_to_operator_at: SENT_AT, sent_to_operator_by: null }), ROW(8)] }));
    await p.open(7);
    const sent = p.doc.querySelectorAll('tr.detail .sent-op');
    expect(sent).toHaveLength(1);
    expect(sent[0].textContent).toBe(`Sent to operator automatically ${shown(SENT_AT)}`);
    expect(sent[0].getAttribute('title')).toBe(SENT_AT);
    expect(sent[0].closest('.row-actions').textContent.replace(/\s+/g, ' ').trim()).toBe(`Ack Resolve Sent to operator automatically ${shown(SENT_AT)}`);
    expect(p.doc.querySelectorAll(BTN)).toHaveLength(0);
    expect(p.posts()).toEqual([]);
    expect(p.errors).toEqual([]);
    // the unsent row beside it still offers the button
    await p.open(8);
    expect(p.doc.querySelectorAll(BTN)).toHaveLength(1);
    expect(p.doc.querySelector('.sent-op')).toBeNull();
  });

  test('the person is missing from the row altogether (a list that names no sent_to_operator_by): read as automatic too', async () => {
    const row = ROW(7, { sent_to_operator_at: SENT_AT });
    delete row.sent_to_operator_by;
    const p = await boot(world({ rows: [row] }));
    await p.open(7);
    expect(p.doc.querySelector('tr.detail .sent-op').textContent).toBe(`Sent to operator automatically ${shown(SENT_AT)}`);
  });

  test.each([[41], [0]])('a row a person sent (sent_to_operator_by %i) does not say "automatically"', async (by) => {
    const p = await boot(world({ rows: [ROW(7, { sent_to_operator_at: SENT_AT, sent_to_operator_by: by })] }));
    await p.open(7);
    expect(p.doc.querySelector('tr.detail .sent-op').textContent).toBe(`Sent to operator ${shown(SENT_AT)}`);
    expect(p.doc.querySelectorAll(BTN)).toHaveLength(0);
  });

  test('an unsent row never says it: no date, no mark, whatever the person column holds', async () => {
    const p = await boot(world({ rows: [ROW(7, { sent_to_operator_at: null, sent_to_operator_by: null })] }));
    await p.open(7);
    expect(p.doc.querySelector('.sent-op')).toBeNull();
    expect(p.doc.querySelector('tr.detail').textContent).not.toContain('automatically');
    expect(p.doc.querySelectorAll(BTN)).toHaveLength(1);
  });

  test('on a firm whose list says its database lacks the columns, an automatic mark is still drawn from what the row holds, and no button', async () => {
    const p = await boot(world({ operator_send: false, rows: [ROW(7, { sent_to_operator_at: SENT_AT, sent_to_operator_by: null })] }));
    await p.open(7);
    expect(p.doc.querySelector('tr.detail .sent-op').textContent).toBe(`Sent to operator automatically ${shown(SENT_AT)}`);
    expect(p.doc.querySelectorAll(BTN)).toHaveLength(0);
  });
});
