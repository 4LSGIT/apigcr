/**
 * @jest-environment node
 *
 * tests/mailboxS2.pane.test.js — the comms hub pane (public/comms.html),
 * mailbox-system arc slice S2. Run: npx jest tests/mailboxS2.pane.test.js
 *
 * BOOTS the real pane in jsdom — the real vendored DOMPurify and the real
 * public/js/mailRender.js load as classic scripts — against a stub shell
 * apiSend, and drives it through the DOM. In jsdom a top-level window is its
 * own parent, so window.apiSend IS the pane's P.apiSend.
 *
 * WHAT IS LOCKED
 *   - Mail content never becomes markup: a hostile subject / sender / snippet /
 *     filename lands as TEXT; the body reaches the page only as the srcdoc of
 *     a sandboxed iframe, sanitized.
 *   - Calls: the list never asks for bodies; a thread opens by thread_key (or
 *     by message for threadless mail); opening marks every unread copy read in
 *     ONE bulk call; attachments ride apiSend's blob transport (the part route
 *     needs the JWT header — a bare link would 401).
 *   - Views: the default view is applied on boot; Save view sends the current
 *     mailbox set + filters; every list call is fully explicit (mailbox_ids
 *     + every toggle), so it is what the screen shows.
 *   - Mailbox picker (review follow-up): any combination of readable boxes;
 *     a view whose boxes were all revoked shows nothing, never everything.
 *   - Mailbox colour (v3): each box's STORED colour (mailboxes.color) through
 *     YCMailboxColor.variants() — per-theme legible values on the row stripe,
 *     its chip, the picker and the thread; no colour = muted grey.
 *   - Mark all read sends the picker set + the on-screen filters, after a
 *     confirm (shared state, no undo; its text: tests/mailboxS2P.pane.test.js).
 *   - Read state is unmistakable (follow-up): unread rows carry the class +
 *     "Unread." screen-reader text; thread cards say Unread / New and toggle
 *     Mark read ↔ Mark unread against the server and the list row.
 *   - Files vs inline: the server's `inline` decides (a Content-ID alone does
 *     not — Gmail gives every attachment one).
 *   - Hub polish: each file is View (PDF / raster image only, blob RE-TYPED by
 *     the page) · Download · Save to case (the documents upload flow:
 *     upload-link → Dropbox → upload-commit, case picked from suggestions or
 *     search); "Always show from <sender>" per reader; the conversation's
 *     contacts + client cases open the file.
 *   - Add to client (follow-up): outside addresses no contact holds are dashed
 *     chips (3, then "+N more") that call the SHELL's OrphanAdoptDialog with
 *     {earliest: GET /api/mail/first-seen, name}; attaching reloads the strip
 *     (never a stale conversation's); outside the shell it says so.
 *   - Client mail / Has files / the case menu (On / Not on a case) ride every
 *     list call explicitly, restore from a view, save, mark-all, read back.
 *   - Rail (desktop, borrowed from the other agent's Comms mockup): views +
 *     mailboxes as lists over the same state as the menus; a view's unread
 *     count only when its filters narrow nothing but unread; "Unsaved
 *     changes" → Save as view / Update the active one. Filter chips are
 *     pressed buttons; Inbox | All folders is one choice; a row a mailbox
 *     sent reads "To: <recipient>"; the Email tab carries the unread total.
 *   - Phone tab (S-PH) enabled and LAZY: booting the Email tab asks nothing
 *     of /api/phone-lines (the Phone tab loads on first open —
 *     tests/phoneSPH.pane.test.js); the empty hub explains itself.
 *   - Phone widths: opening a message switches to the thread (stacked
 *     navigation, .show-thread), Back returns to the list.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'public/comms.html'), 'utf8');
const PURIFY = fs.readFileSync(path.join(ROOT, 'public/js/vendor/purify-3.4.16.min.js'), 'utf8');
const RENDER = fs.readFileSync(path.join(ROOT, 'public/js/mailRender.js'), 'utf8');
const COLOR = fs.readFileSync(path.join(ROOT, 'public/js/mailboxColor.js'), 'utf8');
const YCUPLOAD = fs.readFileSync(path.join(ROOT, 'public/js/yc-upload.js'), 'utf8');   // D5c-2d: saveToCase's transfer lives there
const MC = require('../public/js/mailboxColor');

const DOMS = [];
afterEach(() => { DOMS.splice(0).forEach((d) => { try { d.window.close(); } catch (_) { /* noop */ } }); });
const tick = (w, ms = 40) => new Promise((r) => w.setTimeout(r, ms));

// S2P (D.1): the per-message actions live in the card's ⋯ menu.
const openMenuOf = (card) => { card.querySelector('.menu-btn').click(); return [...card.querySelectorAll('.mmenu button')]; };
const menuLabels = (card) => { const l = openMenuOf(card).map((b) => b.textContent.trim()); card.querySelector('.menu-btn').click(); return l; };
const menuClick = (card, label) => {
  const b = openMenuOf(card).find((x) => x.textContent.trim().startsWith(label));
  if (!b) throw new Error(`menu item not found: ${label}`);
  b.click();
};

const EVIL = '<img src=x onerror="window.top.__pwned=1">';
const MB = [
  { id: 1, address: 'billing@firm.test', display_name: 'Billing', color: '#2f6fd1', active: true, can_send: true, can_manage: false, inbox_total: 3, inbox_unread: 2 },
  { id: 2, address: 'intake@firm.test', display_name: null, color: '#fff3bf', active: true, can_send: false, can_manage: false, inbox_total: 1, inbox_unread: 1 },
];
const ROWS = [
  { id: 11, mailbox_id: 1, mailbox_address: 'billing@firm.test', folder: 'INBOX', in_inbox: true, sent: false, place: null, thread_key: 'root@x.test', from_addr: `Evil ${EVIL} <evil@x.test>`, to_addrs: 'billing@firm.test', cc_addrs: null, subject: `Subject ${EVIL}`, date: '2026-10-08T14:00:00.000Z', snippet: `snip ${EVIL}`, unread: true, attachment_count: 1, log_id: null, case: null },
  { id: 12, mailbox_id: 2, mailbox_address: 'intake@firm.test', folder: 'INBOX', in_inbox: true, sent: false, place: null, thread_key: null, from_addr: 'a@b.test', to_addrs: null, cc_addrs: null, subject: 'Threadless', date: '2026-10-07T14:00:00.000Z', snippet: null, unread: false, attachment_count: 0, log_id: 5, case: { case_id: 'CaseA1', case_number: '26-11111' } },
];
const THREAD = {
  thread_key: 'root@x.test', subject: `Subject ${EVIL}`, truncated: false,
  messages: [{
    id: 11, mailbox_id: 1, mailbox_address: 'billing@firm.test', folder: 'INBOX', in_inbox: true, sent: false, place: null, message_id: 'root@x.test', thread_key: 'root@x.test',
    from_addr: `Evil ${EVIL} <evil@x.test>`, to_addrs: 'billing@firm.test', cc_addrs: null, subject: `Subject ${EVIL}`,
    date: '2026-10-08T14:00:00.000Z', snippet: 'snip',
    body_text: 'plain', body_html: `<p>Hello</p><script>window.top.__pwned=2</script><img src="https://track.test/p.gif"><img src="cid:logo@x">${EVIL}`,
    // `inline` is the server's call (mailReadService.markInline: an image the body draws by cid:);
    // the Gmail-style PDF carries a Content-ID too and is still a FILE
    attachments: [
      { part: '2', filename: `bill ${EVIL}.pdf`, size: 2048, mime: 'application/pdf', cid: 'f_mv06z1bd0', inline: false },
      { part: '3', filename: 'logo.png', size: 10, mime: 'image/png', cid: 'logo@x', inline: true },
      { part: '4', filename: 'photo.jpg', size: 20, mime: 'image/jpeg', cid: 'f_photo', inline: false }, // attached, not drawn
    ],
    unread: true, log_id: null, case: null,
    copies: [{ id: 11, mailbox_id: 1, mailbox_address: 'billing@firm.test', folder: 'INBOX', place: null, unread: true }, { id: 31, mailbox_id: 2, mailbox_address: 'intake@firm.test', folder: 'INBOX', place: null, unread: true }],
  }],
};

async function boot({ handler, width = 1024, storage = null, before = null } = {}) {
  const dom = new JSDOM('<!DOCTYPE html><html><head></head><body></body></html>', {
    url: 'https://app.4lsg.com/comms.html', runScripts: 'dangerously', pretendToBeVisual: true,
  });
  DOMS.push(dom);
  const { window } = dom;
  if (storage === 'throw') {
    Object.defineProperty(window, 'localStorage', { configurable: true, get() { throw new Error('SecurityError: storage disabled'); } });
  } else if (storage) {
    for (const [k, v] of Object.entries(storage)) window.localStorage.setItem(k, v);
  }
  if (before) before(window);
  window.Element.prototype.scrollIntoView = function () {};
  Object.defineProperty(window, 'innerWidth', { value: width, configurable: true });
  window.firmData = { firmTimezone: 'America/Detroit' };
  const calls = [];
  window.apiSend = async (url, method = 'GET', payload = null, headers = {}, opts = {}) => {
    calls.push({ url, method, payload: payload == null ? null : JSON.parse(JSON.stringify(payload)), opts });
    return handler(url, method, payload, opts);
  };
  window.addFile = (...a) => calls.push({ addFile: a });
  const noComments = HTML.replace(/<!--[\s\S]*?-->/g, '');
  const bodyHtml = (noComments.match(/<body[^>]*>([\s\S]*)<\/body>/) || [])[1] || '';
  window.document.body.innerHTML = bodyHtml.replace(/<script[\s\S]*?<\/script>/g, '');
  const inline = [...noComments.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  expect(inline.length).toBe(1); // a second inline block means this harness is stale
  const errors = [];
  window.addEventListener('error', (e) => errors.push(String(e.error || e.message)));
  window.addEventListener('unhandledrejection', (e) => errors.push(String(e.reason)));
  for (const src of [PURIFY, RENDER, COLOR, YCUPLOAD, inline[0]]) {
    const sc = window.document.createElement('script');
    sc.textContent = src;
    window.document.body.appendChild(sc);
  }
  await tick(window, 80);
  return { window, doc: window.document, calls, errors };
}

/** Filter chips are buttons; aria-pressed is their state. */
const on = (doc, id) => doc.getElementById(id).getAttribute('aria-pressed') === 'true';

// Fresh copies per response: the pane mutates what it is handed (read flags),
// and a shared fixture would leak one test's clicks into the next.
const fresh = (v) => JSON.parse(JSON.stringify(v));
function standard(over = {}) {
  return (url, method, payload, opts) => {
    if (over[`${method} ${url}`]) return over[`${method} ${url}`](payload, opts);
    if (url === '/api/mail/mailboxes') return { mailboxes: fresh(MB), viewer: { su: true, role: null }, inbox_unread_distinct: 3 }; // S2P: the badge counts emails (the server's distinct)
    if (url === '/api/mail/views') return { views: [] };
    if (url === '/api/mail/views/counts') return { counts: {} };
    if (url === '/api/mail/messages' && method === 'GET') return { messages: fresh(ROWS), next_cursor: null };
    if (url === '/api/mail/threads/root%40x.test') return fresh(THREAD);
    if (url === '/api/mail/messages/12') return { thread_key: null, subject: 'Threadless', messages: [{ ...ROWS[1], body_text: 'only text', body_html: null, attachments: [], copies: [{ id: 12, mailbox_id: 2, folder: 'INBOX', place: null, unread: false }] }] };
    if (url === '/api/mail/read' && method === 'POST') return { marked: (payload.ids || []).length };
    if (/^\/api\/mail\/messages\/\d+\/related$/.test(url)) return { contacts: [] };
    throw new Error(`unexpected ${method} ${url}`);
  };
}

describe('comms hub pane', () => {
  test('boots: Phone tab enabled but not loaded, mailboxes + views + list loaded, no bodies asked for', async () => {
    const { doc, calls, errors } = await boot({ handler: standard() });
    expect(errors).toEqual([]);
    const phone = doc.getElementById('tab-phone');
    expect(phone.disabled).toBe(false);
    expect(doc.getElementById('phone').hidden).toBe(true);
    // Team: reserved placeholder after Phone, empty badge slot; the key is load-bearing for deep links
    const team = doc.getElementById('tab-team');
    expect(team.previousElementSibling).toBe(phone);
    expect(team.querySelector('.fa-comments')).not.toBeNull();
    expect(doc.getElementById('tab-team-n').textContent).toBe('');
    expect(doc.getElementById('team').hidden).toBe(true);
    team.click();
    expect(team.getAttribute('aria-selected')).toBe('true');
    expect(doc.getElementById('team').hidden).toBe(false);
    expect(doc.getElementById('team').textContent).toMatch(/coming soon/i);
    expect(doc.getElementById('team').closest('.hub')).not.toBeNull();
    expect(doc.getElementById('email').hidden).toBe(true);
    expect(doc.getElementById('phone').hidden).toBe(true);
    doc.getElementById('tab-email').click();
    expect(doc.getElementById('team').hidden).toBe(true);
    expect(doc.getElementById('email').hidden).toBe(false);
    // + the admin-tools slot's archive-admin flag (read once per load — tests/commsAdminTools.pane.test.js)
    // + the phone lines first (comms-polish-2 B: the Phone tab badge before the tab is opened)
    expect(calls.map((c) => c.url)).toEqual(['/api/phone-lines/readable', '/api/comms-archive/admin', '/api/mail/mailboxes', '/api/mail/views', '/api/mail/messages']);
    expect(doc.querySelectorAll('#msg-list .msg')).toHaveLength(2);
    expect(doc.querySelector('#msg-list .msg').classList.contains('unread')).toBe(true);
    // mailbox chips because two boxes are readable; the case chip on row 2
    expect(doc.querySelectorAll('#msg-list .msg')[1].querySelector('.chip.case').textContent).toContain('26-11111');
  });

  test('comms-polish-2 C2: ycOpenMessage opens ONE stored message by id (a task\'s email link) — booted, and cold through the workspace rest email~m<id>; an unreadable id opens nothing', async () => {
    const one = { 'GET /api/mail/messages/11': () => ({ messages: [THREAD.messages[0]] }), 'GET /api/mail/messages/999': () => { throw Object.assign(new Error('Message not found'), { status: 404 }); } };
    // booted pane: the shell calls it directly
    const a = await boot({ handler: standard(one) });
    expect(await a.window.ycOpenMessage('11')).toBe(true);
    await tick(a.window, 80);
    expect(a.calls.map((c) => c.url)).toContain('/api/mail/messages/11');
    expect(a.calls.map((c) => c.url)).toContain('/api/mail/threads/root%40x.test');
    expect(a.doc.getElementById('thread-head').hidden).toBe(false);
    expect(a.doc.getElementById('thread-subject').textContent).toBe(`Subject ${EVIL}`);
    expect(a.doc.getElementById('email').hidden).toBe(false);
    // an id the caller cannot read: nothing opens, no page error
    const b = await boot({ handler: standard(one) });
    expect(await b.window.ycOpenMessage(999)).toBe(false);
    expect(b.doc.getElementById('thread-head').hidden).toBe(true);
    expect(b.errors).toEqual([]);
    // cold: the shell held the rest for boot (ycSubTab.leaf.take), the pane takes it and opens the message
    const c = await boot({ handler: standard(one), before: (w) => { w.ycSubTab = { leaf: { take: () => 'email~m11', report: () => {} } }; } });
    await tick(c.window, 120);
    expect(c.calls.map((x) => x.url)).toContain('/api/mail/messages/11');
    expect(c.doc.getElementById('thread-subject').textContent).toBe(`Subject ${EVIL}`);
    // a rest that is not a message id opens nothing (and never reaches a selector)
    const d = await boot({ handler: standard(one), before: (w) => { w.ycSubTab = { leaf: { take: () => 'email~m11x', report: () => {} } }; } });
    await tick(d.window, 80);
    expect(d.calls.some((x) => /\/api\/mail\/messages\/\d/.test(x.url))).toBe(false);
    expect(d.errors).toEqual([]);
  });

  test('hostile envelope fields render as TEXT — no element is created from them', async () => {
    const { window, doc } = await boot({ handler: standard() });
    const row = doc.querySelector('#msg-list .msg');
    expect(row.querySelector('.subject').textContent).toBe(`Subject ${EVIL}`);
    expect(row.querySelector('img')).toBeNull();
    expect(doc.querySelectorAll('img').length).toBe(0);
    expect(window.__pwned).toBeUndefined();
  });

  test('opening a message: thread by key, ONE bulk mark-read of every unread copy, body only in a sandboxed srcdoc', async () => {
    const { window, doc, calls } = await boot({ handler: standard() });
    doc.querySelector('#msg-list .msg').click();
    await tick(window, 80);
    expect(calls.find((c) => c.url === '/api/mail/threads/root%40x.test')).toBeTruthy();
    const reads = calls.filter((c) => c.url === '/api/mail/read');
    expect(reads).toEqual([expect.objectContaining({ method: 'POST', payload: { ids: [11, 31] } })]);
    const frames = doc.querySelectorAll('iframe');
    expect(frames).toHaveLength(1);
    const f = frames[0];
    expect(f.getAttribute('sandbox')).toBe('allow-popups allow-popups-to-escape-sandbox');
    expect(f.srcdoc).toMatch(/^<!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy"/);
    expect(f.srcdoc).toContain('<p>Hello</p>');
    expect(f.srcdoc).not.toMatch(/<script|onerror|track\.test/);
    // the hostile header and filename stay text in the PARENT document — the
    // one-line header (S2P D.1) shows the display NAME; the full address sits
    // in its title and, as text, in the details block behind the chevron
    expect(doc.querySelector('.mfrom').textContent).toBe(`Evil ${EVIL}`);
    expect(doc.querySelector('.mfrom').getAttribute('title')).toBe(`Evil ${EVIL} <evil@x.test>`);
    doc.querySelector('.mdet-btn').click();
    const det = doc.querySelector('.mdet');
    expect(det.hidden).toBe(false);
    expect(det.textContent).toContain(`From: Evil ${EVIL} <evil@x.test>`);
    expect(doc.querySelector('.att .nm').textContent).toBe(`bill ${EVIL}.pdf`);
    expect([...doc.querySelectorAll('img')]).toEqual([]);
    expect(window.__pwned).toBeUndefined();
    // the ONE-LINE privacy notice (D.2) offers Show; the inline (cid) part is not listed as a file
    expect(doc.querySelector('.notice').textContent).toMatch(/^\s*3 images hiddenShow\s*$/); // 2 remote + 1 inline, one line (no from_email here → no trust button)
    expect(doc.querySelectorAll('.att')).toHaveLength(2);
    // the row lost its unread marker
    expect(doc.querySelector('#msg-list .msg').classList.contains('unread')).toBe(false);
  });

  test('threadless mail opens by message id', async () => {
    const { window, doc, calls } = await boot({ handler: standard() });
    doc.querySelectorAll('#msg-list .msg')[1].click();
    await tick(window, 80);
    expect(calls.find((c) => c.url === '/api/mail/messages/12' && c.method === 'GET')).toBeTruthy();
    const f = doc.querySelector('iframe');
    expect(f.srcdoc).toContain('<pre>only text</pre>');
  });

  test('"Show images" re-renders with remote allowed and fetches inline images through the part route (blob)', async () => {
    const blobs = [];
    const { window, doc, calls } = await boot({
      handler: standard({
        'GET /api/mailboxes/1/messages/11/parts/3': (p, opts) => { blobs.push(opts); return new window.Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }); },
      }),
    });
    doc.querySelector('#msg-list .msg').click();
    await tick(window, 80);
    doc.querySelector('.notice button').click();
    await tick(window, 120);
    expect(blobs).toEqual([{ responseType: 'blob' }]);
    // only the image the body draws — the attached photo (a Content-ID, not inline) is not fetched for the body
    expect(calls.filter((c) => /\/parts\//.test(c.url)).map((c) => c.url)).toEqual(['/api/mailboxes/1/messages/11/parts/3']);
    const f = doc.querySelector('iframe');
    expect(f.srcdoc).toContain("img-src data: https: http:");
    expect(f.srcdoc).toContain('src="https://track.test/p.gif"');
    expect(f.srcdoc).not.toMatch(/<script/);
    expect(doc.querySelector('.notice')).toBeNull();
    expect(calls.filter((c) => /\/parts\//.test(c.url)).every((c) => c.opts && c.opts.responseType === 'blob')).toBe(true);
  });

  test('attachments download through apiSend\'s blob transport, never a bare link', async () => {
    const { window, doc, calls } = await boot({
      handler: standard({ 'GET /api/mailboxes/1/messages/11/parts/2': () => new window.Blob(['%PDF'], { type: 'application/pdf' }) }),
    });
    window.URL.createObjectURL = () => 'blob:https://app.4lsg.com/x';
    window.URL.revokeObjectURL = () => {};
    const downloads = [];
    window.HTMLAnchorElement.prototype.click = function () { downloads.push([this.getAttribute('href'), this.getAttribute('download')]); };
    doc.querySelector('#msg-list .msg').click();
    await tick(window, 80);
    doc.querySelector('.att .att-dl').click();
    await tick(window, 40);
    const c = calls.find((x) => x.url === '/api/mailboxes/1/messages/11/parts/2');
    expect(c).toMatchObject({ method: 'GET', opts: { responseType: 'blob' } });
    expect(downloads).toEqual([['blob:https://app.4lsg.com/x', `bill ${EVIL}.pdf`]]);
    expect(doc.querySelector('a[href*="/api/"]')).toBeNull();
  });

  test('read vs unread in the list: class + screen-reader text, and the CSS gives unread four cues', async () => {
    const { window, doc } = await boot({ handler: standard() });
    const rows = [...doc.querySelectorAll('#msg-list .msg')];
    expect(rows.map((r) => [r.classList.contains('unread'), r.querySelector('.sr-state').textContent])).toEqual([[true, 'Unread. '], [false, '']]);
    // the rules themselves (jsdom does not cascade the pane's <style>; real Chrome is checked in the screenshot pass)
    for (const rule of [
      '.msg.unread { background: var(--surface); }',
      '.msg .from, .msg .subject { color: var(--text-2); }',
      '.msg.unread .from, .msg.unread .subject, .msg.unread .date { font-weight: 700; color: var(--text); }',
      'background: var(--accent-2); }',
    ]) expect(HTML).toContain(rule);
    expect(HTML.indexOf('.msg.unread { background')).toBeLessThan(HTML.indexOf('.msg:hover { background'));
    expect(HTML.indexOf('.msg:hover { background')).toBeLessThan(HTML.indexOf('.msg.selected { background'));
    rows[0].click();
    await tick(window, 80);
    expect(rows[0].querySelector('.sr-state').textContent).toBe('');
  });

  test('thread cards: Unread → New once opened; Mark unread / Mark read toggle the card, the row and the server', async () => {
    const { window, doc, calls } = await boot({
      handler: standard({ 'DELETE /api/mail/messages/11/read': () => ({ id: 11, unread: true }) }),
    });
    const row = () => doc.querySelector('#msg-list .msg[data-id="11"]');
    row().click();
    await tick(window, 80);
    const card = doc.querySelector('.mcard[data-id="11"]');
    const state = () => [card.querySelector('.mstate').textContent, card.querySelector('.mstate').classList.contains('unread'),
      card.classList.contains('is-unread'), card.classList.contains('is-new')];
    // it WAS unread as the conversation opened: marked read on open, still flagged New
    expect(state()).toEqual(['New', false, false, true]);
    expect(menuLabels(card)[0]).toBe('Mark unread'); // the ⋯ menu's label tracks the state (S2P)
    menuClick(card, 'Mark unread');
    await tick(window, 40);
    expect(calls.some((c) => c.url === '/api/mail/messages/11/read' && c.method === 'DELETE')).toBe(true);
    expect(state()).toEqual(['Unread', true, true, false]);
    expect([row().classList.contains('unread'), row().querySelector('.sr-state').textContent]).toEqual([true, 'Unread. ']);
    menuClick(card, 'Mark read');
    await tick(window, 40);
    expect(calls.filter((c) => c.url === '/api/mail/read').pop().payload).toEqual({ ids: [11] });
    expect(state()).toEqual(['New', false, false, true]);
    expect(menuLabels(card)[0]).toBe('Mark unread');
    expect(row().classList.contains('unread')).toBe(false);
  });

  test('a longer conversation: every card that was unread flips to New once the open\'s mark-read lands; read ones show nothing', async () => {
    const thread = JSON.parse(JSON.stringify(THREAD));
    const older = { ...JSON.parse(JSON.stringify(thread.messages[0])), id: 9, message_id: 'older@x.test', date: '2026-10-07T09:00:00.000Z', unread: false, attachments: [],
      copies: [{ id: 9, mailbox_id: 1, mailbox_address: 'billing@firm.test', folder: 'INBOX', unread: false }] };
    const mid = { ...JSON.parse(JSON.stringify(thread.messages[0])), id: 10, message_id: 'mid@x.test', date: '2026-10-07T12:00:00.000Z', unread: true, attachments: [],
      copies: [{ id: 10, mailbox_id: 1, mailbox_address: 'billing@firm.test', folder: 'INBOX', unread: true }] };
    thread.messages = [older, mid, thread.messages[0]];
    const { window, doc, calls, errors } = await boot({ handler: standard({ 'GET /api/mail/threads/root%40x.test': () => JSON.parse(JSON.stringify(thread)) }) });
    doc.querySelector('#msg-list .msg').click();
    await tick(window, 80);
    expect(calls.filter((c) => c.url === '/api/mail/read').pop().payload).toEqual({ ids: [10, 11, 31] });
    expect([...doc.querySelectorAll('.mcard')].map((c) => [c.dataset.id, c.querySelector('.mstate').textContent])).toEqual([['9', ''], ['10', 'New'], ['11', 'New']]);
    expect(doc.getElementById('toast').textContent).not.toMatch(/Couldn't/);
    expect(errors).toEqual([]);
  });

  test('a read message opened again shows no pill', async () => {
    const { window, doc } = await boot({ handler: standard() });
    doc.querySelectorAll('#msg-list .msg')[1].click();
    await tick(window, 80);
    const card = doc.querySelector('.mcard');
    expect([card.querySelector('.mstate').textContent, card.classList.contains('is-new'), menuLabels(card)[0]])
      .toEqual(['', false, 'Mark unread']);
  });

  test('a PDF with a Content-ID (every Gmail attachment has one) is a FILE: listed, and counted on the card head; the drawn image is not', async () => {
    const { window, doc } = await boot({ handler: standard() });
    doc.querySelector('#msg-list .msg').click();
    await tick(window, 80);
    expect([...doc.querySelectorAll('.att .nm')].map((n) => n.textContent)).toEqual([`bill ${EVIL}.pdf`, 'photo.jpg']);
    expect(doc.querySelector('.mcard .mclip').textContent.trim()).toBe('2');
    expect(doc.querySelector('.mcard .mclip').title).toBe('2 attachments');
  });

  test('Mark read after Mark unread clears the copy that was marked — even when the card\'s message id is another copy', async () => {
    // the thread collapses copies 11 (box 1, the opened row) and 31 (box 2, primary — it carries the log row)
    const thread = JSON.parse(JSON.stringify(THREAD));
    thread.messages[0].id = 31;
    thread.messages[0].copies = [{ id: 31, mailbox_id: 2, mailbox_address: 'intake@firm.test', folder: 'INBOX', unread: false }, { id: 11, mailbox_id: 1, mailbox_address: 'billing@firm.test', folder: 'INBOX', unread: true }];
    const { window, doc, calls } = await boot({
      handler: standard({ 'GET /api/mail/threads/root%40x.test': () => JSON.parse(JSON.stringify(thread)), 'DELETE /api/mail/messages/11/read': () => ({ id: 11, unread: true }) }),
    });
    doc.querySelector('#msg-list .msg[data-id="11"]').click();
    await tick(window, 80);
    expect(calls.filter((c) => c.url === '/api/mail/read').pop().payload).toEqual({ ids: [11] });
    const card = doc.querySelector('.mcard');
    menuClick(card, 'Mark unread'); // → the opened copy (11), not the card's id (31)
    await tick(window, 40);
    expect(calls.some((c) => c.url === '/api/mail/messages/11/read' && c.method === 'DELETE')).toBe(true);
    menuClick(card, 'Mark read'); // → that same copy
    await tick(window, 40);
    expect(calls.filter((c) => c.url === '/api/mail/read').pop().payload).toEqual({ ids: [11] });
    expect(doc.querySelector('#msg-list .msg[data-id="11"]').classList.contains('unread')).toBe(false);
  });

  // ── hub polish: attachments, viewer, save to case, trusted senders, related ──
  const blobCapture = (window) => {
    const made = [];
    window.URL.createObjectURL = (b) => { made.push(b); return `blob:https://app.4lsg.com/${made.length}`; };
    const revoked = [];
    window.URL.revokeObjectURL = (u) => revoked.push(u);
    return { made, revoked };
  };
  const withAtts = (atts, over = {}) => {
    const t = fresh(THREAD);
    Object.assign(t.messages[0], { attachments: atts, ...over });
    return t;
  };

  test('each file: the name views a PDF / image (else downloads); View only where viewable; Download and Save to case always', async () => {
    const thread = withAtts([
      { part: '2', filename: 'Untitled.pdf', size: 5, mime: 'application/pdf', cid: 'f_1', inline: false },
      { part: '3', filename: 'Exhibit A.docx', size: 5, mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', cid: null, inline: false },
      { part: '4', filename: 'scan.PDF', size: 5, mime: 'application/octet-stream', cid: null, inline: false },        // generic mime, .pdf name
      { part: '5', filename: 'evil.pdf', size: 5, mime: 'text/html', cid: null, inline: false },                       // HTML dressed as a PDF
      { part: '6', filename: 'logo.svg', size: 5, mime: 'image/svg+xml', cid: null, inline: false },                   // script-capable image
    ]);
    const { window, doc } = await boot({ handler: standard({ 'GET /api/mail/threads/root%40x.test': () => fresh(thread) }) });
    doc.querySelector('#msg-list .msg').click();
    await tick(window, 80);
    // S2P (D.4): no standalone View button — the NAME is the viewer for a
    // viewable file (its title says View vs Download); Download and Save stay
    // directly reachable on every chip.
    const rows = [...doc.querySelectorAll('.att')].map((r) => [r.dataset.part,
      r.querySelector('.att-name').title.startsWith('View'), !!r.querySelector('.att-view'), !!r.querySelector('.att-dl'), !!r.querySelector('.att-save')]);
    expect(rows).toEqual([['2', true, false, true, true], ['3', false, false, true, true], ['4', true, false, true, true], ['5', false, false, true, true], ['6', false, false, true, true]]);
  });

  test('viewer: the blob is re-typed by the page (never trusted), PDFs get an iframe + New tab, images an <img>; closing revokes', async () => {
    const thread = withAtts([
      { part: '2', filename: 'Untitled.pdf', size: 5, mime: 'application/pdf', cid: 'f_1', inline: false },
      { part: '4', filename: 'scan.pdf', size: 5, mime: 'application/octet-stream', cid: null, inline: false },
      { part: '7', filename: 'photo.jpg', size: 5, mime: 'image/jpeg', cid: 'f_p', inline: false },
    ]);
    const { window, doc, calls } = await boot({
      handler: standard({
        'GET /api/mail/threads/root%40x.test': () => fresh(thread),
        'GET /api/mailboxes/1/messages/11/parts/2': () => new window.Blob(['<script>x</script>'], { type: 'text/html' }),
        'GET /api/mailboxes/1/messages/11/parts/4': () => new window.Blob(['%PDF'], { type: 'application/octet-stream' }),
        'GET /api/mailboxes/1/messages/11/parts/7': () => new window.Blob(['jpg'], { type: 'image/jpeg' }),
      }),
    });
    const { made, revoked } = blobCapture(window);
    const opened = [];
    window.open = (...a) => { opened.push(a); return null; };
    doc.querySelector('#msg-list .msg').click();
    await tick(window, 80);
    doc.querySelector('.att[data-part="2"] .att-name').click();   // the name views a PDF
    await tick(window, 40);
    expect(calls.find((c) => c.url === '/api/mailboxes/1/messages/11/parts/2').opts).toEqual({ responseType: 'blob' });
    expect(made.map((b) => b.type)).toEqual(['application/pdf']);  // the server said text/html: ignored
    const frame = doc.querySelector('#viewer-body iframe');
    expect([frame.getAttribute('src'), doc.getElementById('viewer-tab').hidden, doc.getElementById('viewer-title').textContent]).toEqual(['blob:https://app.4lsg.com/1', false, 'Untitled.pdf']);
    doc.getElementById('viewer-tab').click();
    expect(opened).toEqual([['blob:https://app.4lsg.com/1', '_blank', 'noopener']]);
    doc.getElementById('viewer-close').click();
    expect(revoked).toEqual([]);                                   // a tab is reading it: revoked later, not now
    doc.querySelector('.att[data-part="4"] .att-name').click();
    await tick(window, 40);
    expect(made[1].type).toBe('application/pdf');
    doc.querySelector('.att[data-part="7"] .att-name').click();    // opening another closes (and revokes) the first
    await tick(window, 40);
    expect(revoked).toEqual(['blob:https://app.4lsg.com/2']);
    expect([made[2].type, doc.querySelector('#viewer-body img').getAttribute('src'), doc.getElementById('viewer-tab').hidden]).toEqual(['image/jpeg', 'blob:https://app.4lsg.com/3', true]);
    doc.getElementById('viewer-close').click();
    expect(revoked).toEqual(['blob:https://app.4lsg.com/2', 'blob:https://app.4lsg.com/3']);
    expect(doc.getElementById('viewer-backdrop').classList.contains('open')).toBe(false);
  });

  // Since email attachments S3 the Save button opens File attachments (tests/emailAttachmentsComms.pane.test.js);
  // the browser's direct upload stays for a file too large for the server — the dialog's "Upload … directly".
  test('save to case, too large for the server: part blob → upload-link → Dropbox → upload-commit, from the File dialog', async () => {
    const thread = withAtts([{ part: '2', filename: 'Untitled.pdf', size: 5, mime: 'application/pdf', cid: 'f_1', inline: false }],
      { case: { case_id: 'CaseA1', case_number: '26-11111' } });
    const xhrs = [];
    const { window, doc, calls } = await boot({
      handler: standard({
        'GET /api/mail/threads/root%40x.test': () => fresh(thread),
        'POST /api/mail/attachments/preview': () => ({
          case: { case_id: 'CaseB2', case_number: '26-22222', case_type: 'BK', case_stage: 'Open' }, suggested: true, candidates: [],
          messages: [{ id: 11, mailbox_id: 1, from: 'Jane Doe <jane@client.test>', subject: 'Plan objection', date: '2026-10-08T14:00:00.000Z',
            match: { case_id: 'CaseB2' }, move: null,
            parts: [{ part: '2', filename: 'Untitled.pdf', mime: 'application/pdf', bytes: 60e6, kind: 'skip', reason: 'too_large', confirm: null, filed: null, duplicate: null, checked: false }] }],
          reviewer: null, policy: { confirm_mb: 15, confirm_types: null }, max_messages: 50,
        }),
        'GET /api/mailboxes/1/messages/11/parts/2': () => new window.Blob(['%PDF-1.7'], { type: 'application/pdf' }),
        'POST /api/documents/upload-link': () => ({ link: 'https://content.dropboxapi.com/apitul/1/abc', path: '/Cases/B2/Untitled.pdf', ticket: 'tkt', placement: 'case' }),
        'POST /api/documents/upload-commit': () => ({ document: { id: 9 }, link_type: 'case', link_id: 'CaseB2' }),
      }),
    });
    window.XMLHttpRequest = class {
      constructor() { this.upload = {}; this.headers = {}; xhrs.push(this); }
      open(method, url) { this.method = method; this.url = url; }
      setRequestHeader(k, v) { this.headers[k] = v; }
      send(body) { this.body = body; this.status = 200; this.responseText = JSON.stringify({ id: 'id:dbx123' }); setTimeout(() => this.onload(), 0); }
    };
    doc.querySelector('#msg-list .msg').click();
    await tick(window, 80);
    doc.querySelector('.att .att-save').click();
    await tick(window, 80);
    expect(doc.getElementById('fd-backdrop').classList.contains('open')).toBe(true);
    expect(calls.find((c) => c.url === '/api/mail/attachments/preview').payload).toEqual({ message_ids: [11] });
    const direct = [...doc.querySelectorAll('#fd-body .fd-note .linkish')].find((b) => /directly/.test(b.textContent));
    expect(direct.textContent).toBe('Upload Untitled.pdf to the case\'s folder directly');
    direct.click();
    await tick(window, 80);
    expect(calls.find((c) => c.url === '/api/documents/upload-link').payload).toEqual({ case_id: 'CaseB2', filename: 'Untitled.pdf' });
    expect(xhrs.map((x) => [x.method, x.url, x.headers['Content-Type'], x.body && x.body.size])).toEqual([['POST', 'https://content.dropboxapi.com/apitul/1/abc', 'application/octet-stream', 8]]);
    expect(calls.find((c) => c.url === '/api/documents/upload-commit').payload).toEqual({ ticket: 'tkt', external_id: 'id:dbx123' });
    expect(doc.getElementById('toast').textContent).toBe('Saved Untitled.pdf to 26-22222');
    // and nothing was case-LINKED or filed by a direct upload
    expect(calls.some((c) => /case-link|attachments\/file/.test(c.url))).toBe(false);
  });

  // D5c-2d: the same link, on storage that hands out a key — the page sends as the link response says.
  const directUpload = async ({ issued, xhrStatus = 200 }) => {
    const thread = withAtts([{ part: '2', filename: 'Untitled.pdf', size: 5, mime: 'application/pdf', cid: 'f_1', inline: false }],
      { case: { case_id: 'CaseA1', case_number: '26-11111' } });
    const xhrs = [];
    const { window, doc, calls } = await boot({
      handler: standard({
        'GET /api/mail/threads/root%40x.test': () => fresh(thread),
        'POST /api/mail/attachments/preview': () => ({
          case: { case_id: 'CaseB2', case_number: '26-22222', case_type: 'BK', case_stage: 'Open' }, suggested: true, candidates: [],
          messages: [{ id: 11, mailbox_id: 1, from: 'Jane Doe <jane@client.test>', subject: 'Plan objection', date: '2026-10-08T14:00:00.000Z',
            match: { case_id: 'CaseB2' }, move: null,
            parts: [{ part: '2', filename: 'Untitled.pdf', mime: 'application/pdf', bytes: 60e6, kind: 'skip', reason: 'too_large', confirm: null, filed: null, duplicate: null, checked: false }] }],
          reviewer: null, policy: { confirm_mb: 15, confirm_types: null }, max_messages: 50,
        }),
        'GET /api/mailboxes/1/messages/11/parts/2': () => new window.Blob(['%PDF-1.7'], { type: 'application/pdf' }),
        'POST /api/documents/upload-link': () => issued,
        'POST /api/documents/upload-commit': () => ({ document: { id: 9 }, link_type: 'case', link_id: 'CaseB2' }),
      }),
    });
    window.XMLHttpRequest = class {
      constructor() { this.upload = {}; this.headers = {}; xhrs.push(this); }
      open(method, url) { this.method = method; this.url = url; }
      setRequestHeader(k, v) { this.headers[k] = v; }
      send(body) { this.body = body; this.status = xhrStatus; this.responseText = ''; setTimeout(() => this.onload(), 0); }
    };
    doc.querySelector('#msg-list .msg').click();
    await tick(window, 80);
    doc.querySelector('.att .att-save').click();
    await tick(window, 80);
    [...doc.querySelectorAll('#fd-body .fd-note .linkish')].find((b) => /directly/.test(b.textContent)).click();
    await tick(window, 80);
    return { doc, calls, xhrs };
  };
  const KEYED = { link: 'https://storage.googleapis.com/b/doc/k1?sig', path: '/Cases/B2/Untitled.pdf', ticket: 'tkt', placement: 'case',
    method: 'PUT', headers: { 'Content-Type': 'application/pdf', 'x-goog-if-generation-match': '0' }, key: 'doc/k1', max_bytes: 1000 };

  test('the page loads the shared uploader and carries no transfer of its own', () => {
    expect(HTML).toContain('<script src="/js/yc-upload.js"></script>');
    expect(HTML).not.toMatch(/function putToDropbox/);
  });

  test('save to case on storage that hands out a key: the method and exactly the headers of the link response, and the commit is the ticket alone', async () => {
    const { doc, calls, xhrs } = await directUpload({ issued: KEYED });
    expect(xhrs.map((x) => [x.method, x.url, x.headers, x.body && x.body.size])).toEqual([
      ['PUT', 'https://storage.googleapis.com/b/doc/k1?sig', { 'Content-Type': 'application/pdf', 'x-goog-if-generation-match': '0' }, 8]]);
    expect(calls.find((c) => c.url === '/api/documents/upload-commit').payload).toEqual({ ticket: 'tkt' });
    expect(doc.getElementById('toast').textContent).toBe('Saved Untitled.pdf to 26-22222');
  });

  test('a file over the size the link allows is not sent, and nothing is committed', async () => {
    const { doc, calls, xhrs } = await directUpload({ issued: { ...KEYED, max_bytes: 4 } });
    expect(xhrs).toHaveLength(0);
    expect(calls.some((c) => c.url === '/api/documents/upload-commit')).toBe(false);
    expect(doc.getElementById('toast').textContent).toMatch(/larger than the 1 KB upload limit/);
  });

  test('a refused transfer commits nothing and the toast says the upload failed', async () => {
    const { doc, calls } = await directUpload({ issued: KEYED, xhrStatus: 403 });
    expect(calls.some((c) => c.url === '/api/documents/upload-commit')).toBe(false);
    expect(doc.getElementById('toast').textContent).toMatch(/Upload failed \(403\)/);
  });

  test('images: "Always show from <sender>" trusts for this reader and re-renders; Stop hides them again', async () => {
    const thread = withAtts(THREAD.messages[0].attachments, { from_email: 'evil@x.test', images_trusted: false });
    const { window, doc, calls } = await boot({
      handler: standard({
        'GET /api/mail/threads/root%40x.test': () => fresh(thread),
        'POST /api/mail/image-senders': (p) => ({ address: p.address }),
        'DELETE /api/mail/image-senders/evil%40x.test': () => ({ address: 'evil@x.test', removed: 1 }),
        'GET /api/mailboxes/1/messages/11/parts/3': () => new window.Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }),
      }),
    });
    doc.querySelector('#msg-list .msg').click();
    await tick(window, 80);
    const trust = doc.querySelector('.notice .trust-btn');
    expect(trust.textContent).toBe('Always for this sender'); // D.2: one line — the address rides the title
    expect(trust.title).toContain('evil@x.test');
    trust.click();
    await tick(window, 80);
    expect(calls.find((c) => c.url === '/api/mail/image-senders' && c.method === 'POST').payload).toEqual({ address: 'evil@x.test' });
    expect(doc.querySelector('.notice')).toBeNull();
    expect(doc.querySelector('iframe').srcdoc).toContain('img-src data: https: http:');
    expect(calls.some((c) => c.url === '/api/mailboxes/1/messages/11/parts/3')).toBe(true);   // inline image fetched too
    expect(doc.querySelector('.trustline').textContent).toMatch(/you trust evil@x\.test/);
    doc.querySelector('.trustline .untrust-btn').click();
    await tick(window, 80);
    expect(calls.some((c) => c.url === '/api/mail/image-senders/evil%40x.test' && c.method === 'DELETE')).toBe(true);
    expect(doc.querySelector('.notice .trust-btn')).not.toBeNull();
    expect(doc.querySelector('iframe').srcdoc).toContain("img-src data:;");
  });

  test('a trusted sender\'s mail opens with images shown (remote allowed, inline fetched) — no click', async () => {
    const thread = withAtts(THREAD.messages[0].attachments, { from_email: 'evil@x.test', images_trusted: true });
    const { window, doc, calls } = await boot({
      handler: standard({
        'GET /api/mail/threads/root%40x.test': () => fresh(thread),
        'GET /api/mailboxes/1/messages/11/parts/3': () => new window.Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }),
      }),
    });
    doc.querySelector('#msg-list .msg').click();
    await tick(window, 120);
    expect(doc.querySelector('.notice')).toBeNull();
    expect(doc.querySelector('iframe').srcdoc).toContain('src="https://track.test/p.gif"');
    expect(calls.filter((c) => c.url === '/api/mailboxes/1/messages/11/parts/3')).toHaveLength(1);  // once, not a loop
  });

  test('related: contacts and their client cases open the file; nothing related → no strip', async () => {
    const { window, doc, calls } = await boot({
      handler: standard({
        'GET /api/mail/messages/11/related': () => ({ contacts: [
          { contact_id: 500, name: 'Doe, Jane', kind: 'person', emails: ['jane@client.test'], role: 'from', cases: [{ case_id: 'CaseB2', case_number: '26-22222', case_stage: 'Open' }] },
          { contact_id: 600, name: 'Acme Trustee LLC', kind: 'org', emails: ['t@trustee.test'], role: 'to', cases: [] },
        ], unmatched: [{ email: 'new@person.test', name: null, role: 'to' }] }),
        'GET /api/mail/messages/12/related': () => new Promise(() => {}), // still loading
      }),
    });
    doc.querySelector('#msg-list .msg').click();
    await tick(window, 80);
    expect(calls.some((c) => c.url === '/api/mail/messages/11/related')).toBe(true);
    const strip = doc.getElementById('thread-related');
    // S2P (D.3): ONE line first — the first contact, their first case, how much more
    expect([strip.hidden, strip.textContent]).toEqual([false, 'In this conversation:Doe, Jane26-22222 · Open+2 ▸']);
    const allc = strip.querySelector('.chip.allc');   // icon-only on the one-liner, named for the screen reader
    expect([allc.textContent, allc.getAttribute('aria-label')]).toEqual(['', 'All communications with Doe, Jane']);
    strip.querySelector('.rel-more').click();
    // comms-polish-2: every contact gets an "All communications" chip (their Communications tab — email, texts and calls)
    expect(strip.textContent).toBe('In this conversation:Doe, Jane All communications26-22222 · OpenAcme Trustee LLC All communicationsAdd to a client:new@person.test');
    strip.querySelector('.chip.person').click();
    strip.querySelector('.chip.case').click();
    strip.querySelector('.chip.allc').click();
    expect(calls.filter((c) => c.addFile).map((c) => c.addFile)).toEqual([['Doe, Jane', 'client', '500'], ['26-22222', 'case', 'CaseB2'], ['Doe, Jane', 'client', '500&tab=send']]);
    // the link-to-case picker (now on the log-status line — A.2) offers the same cases first
    [...doc.querySelectorAll('.logline button')].find((b) => /Link to case/.test(b.textContent)).click();
    expect([...doc.querySelectorAll('#case-sugg li .l1')].map((x) => x.textContent)).toEqual(['26-22222Open']);
    // another conversation: the previous one's people never linger while its own load
    doc.querySelectorAll('#msg-list .msg')[1].click();
    await tick(window, 80);
    expect([strip.hidden, strip.textContent]).toEqual([true, '']);
  });

  test('add to client: addresses no contact holds are dashed chips (3, then "+N more") that open the shell\'s attach-or-create dialog', async () => {
    let related = { contacts: [], unmatched: [
      { email: 'ann@new.test', name: 'Smith, Ann', role: 'from' },
      { email: 'dee@new.test', name: null, role: 'to' },
      { email: 'bob@new.test', name: 'Bob', role: 'to' },
      { email: 'carl@new.test', name: null, role: 'to' },
    ] };
    let seenFails = false;
    const { window, doc, calls, errors } = await boot({
      handler: standard({
        'GET /api/mail/messages/11/related': () => fresh(related),
        'GET /api/mail/first-seen': (p) => { if (seenFails) throw new Error('boom'); return { address: p.address, first_seen: '2026-02-28' }; },
      }),
    });
    const dialogs = [];
    window.OrphanAdoptDialog = (...a) => { dialogs.push(a); };
    doc.querySelector('#msg-list .msg').click();
    await tick(window, 80);
    const strip = doc.getElementById('thread-related');
    // one-line first (D.3) — no contacts, so it counts the unfiled addresses
    expect([strip.hidden, strip.textContent]).toEqual([false, 'In this conversation:4 addresses not on file+4 ▸']);
    strip.querySelector('.rel-more').click();
    expect(strip.textContent).toBe('Add to a client:Smith, Anndee@new.testBob+1 more');
    expect([...strip.querySelectorAll('.chip.add')].map((c) => c.title)).toEqual([
      'Add ann@new.test to a client — an existing contact or a new one', 'Add dee@new.test to a client — an existing contact or a new one',
      'Add bob@new.test to a client — an existing contact or a new one']);
    strip.querySelector('.more-adds').click();
    expect(strip.querySelectorAll('.chip.add')).toHaveLength(4);
    expect(strip.querySelector('.more-adds')).toBeNull();
    // click: the first-seen day, then the dialog with the email, the start-date hint and the name
    strip.querySelector('.chip.add').click();
    await tick(window, 40);
    expect(calls.find((c) => c.url === '/api/mail/first-seen')).toMatchObject({ method: 'GET', payload: { address: 'ann@new.test' } });
    expect(dialogs.map(([v, t, fn, o]) => [v, t, typeof fn, o])).toEqual([['ann@new.test', 'email', 'function', { earliest: '2026-02-28', name: 'Smith, Ann' }]]);
    // attached → the strip reloads: Ann is a contact now
    related = { contacts: [{ contact_id: 900, name: 'Smith, Ann', kind: 'person', emails: ['ann@new.test'], role: 'from', cases: [] }], unmatched: related.unmatched.slice(1) };
    const before = calls.filter((c) => c.url === '/api/mail/messages/11/related').length;
    dialogs[0][2]({ action: 'attached', contact_id: 900 });
    await tick(window, 40);
    expect(calls.filter((c) => c.url === '/api/mail/messages/11/related')).toHaveLength(before + 1);
    expect(strip.textContent).toBe('In this conversation:Smith, Ann All communicationsAdd to a client:dee@new.testBobcarl@new.test'); // still expanded
    // first-seen failing never blocks the dialog (it falls back to the log, then today)
    seenFails = true;
    strip.querySelector('.chip.add').click();
    await tick(window, 40);
    expect(dialogs[1][0]).toBe('dee@new.test');
    expect(dialogs[1][3]).toEqual({ earliest: null, name: '' });
    // a stale callback (another conversation opened meanwhile) does not repaint this one
    doc.querySelectorAll('#msg-list .msg')[1].click();
    await tick(window, 80);
    const n = calls.filter((c) => c.url === '/api/mail/messages/11/related').length;
    dialogs[1][2]({ action: 'created' });
    await tick(window, 40);
    expect(calls.filter((c) => c.url === '/api/mail/messages/11/related')).toHaveLength(n);
    expect(errors).toEqual([]);
  });

  test('add to client outside the shell (no dialog to call) says so instead of failing', async () => {
    const { window, doc, calls } = await boot({
      handler: standard({ 'GET /api/mail/messages/11/related': () => ({ contacts: [], unmatched: [{ email: 'ann@new.test', name: null, role: 'from' }] }) }),
    });
    doc.querySelector('#msg-list .msg').click();
    await tick(window, 80);
    doc.querySelector('#thread-related .rel-more').click(); // expand the one-line strip (D.3)
    doc.querySelector('#thread-related .chip.add').click();
    await tick(window, 20);
    expect(doc.getElementById('toast').textContent).toMatch(/needs the app window/);
    expect(calls.some((c) => c.url === '/api/mail/first-seen')).toBe(false);
  });

  test('client mail / has files / not on a case: ride every list call, restore from a view, save, and read back in words', async () => {
    const views = [{ id: 8, name: 'To file', mailbox_ids: null, filters: { client_only: true, no_case: true }, is_default: true, sort_order: 0 }];
    const { window, doc, calls } = await boot({
      handler: standard({
        'GET /api/mail/views': () => ({ views }),
        'POST /api/mail/views': (p) => ({ view: { id: 9, ...p, mailbox_ids: p.mailbox_ids || null, sort_order: 0 } }),
        'POST /api/mail/read': () => ({ marked: 0 }),
      }),
    });
    expect(['f-client', 'f-files', 'f-case-on', 'f-case-off'].map((id) => on(doc, id))).toEqual([true, false, false, true]);
    expect(calls.find((c) => c.url === '/api/mail/messages').payload).toMatchObject({ client_only: 1, has_files: 0, has_case: 0, no_case: 1 });
    doc.getElementById('f-files').click();
    await tick(window);
    expect(calls.filter((c) => c.url === '/api/mail/messages').pop().payload).toMatchObject({ client_only: 1, has_files: 1, has_case: 0, no_case: 1 });
    // S2P (D.5): the case filter is a THREE-WAY switch — exactly one pressed
    doc.getElementById('f-case-on').click();
    await tick(window);
    expect([on(doc, 'f-case-on'), on(doc, 'f-case-off'), on(doc, 'f-case-any')]).toEqual([true, false, false]);
    expect(calls.filter((c) => c.url === '/api/mail/messages').pop().payload).toMatchObject({ has_case: 1, no_case: 0 });
    doc.getElementById('f-case-any').click();              // …and Any clears it
    await tick(window);
    expect(calls.filter((c) => c.url === '/api/mail/messages').pop().payload).toMatchObject({ has_case: 0, no_case: 0 });
    doc.getElementById('f-case-off').click();
    await tick(window);
    doc.getElementById('views-btn').click();
    expect(doc.querySelector('#vw-list .vw-sum').textContent).toBe('All mailboxes— client mail, not on a case');
    doc.getElementById('vw-name').value = 'Docs to file';
    doc.getElementById('vw-save').click();
    await tick(window, 60);
    expect(calls.find((c) => c.url === '/api/mail/views' && c.method === 'POST').payload)
      .toEqual({ name: 'Docs to file', filters: { client_only: true, has_files: true, no_case: true }, is_default: false });
    // mark-all carries them too
    window.confirm = () => true;
    doc.getElementById('readall-btn').click();
    await tick(window, 40);
    expect(calls.find((c) => c.url === '/api/mail/read').payload).toEqual({ all: true, filters: { client_only: true, has_files: true, no_case: true } });
    // a view without them clears the controls (the case switch back to Any)
    doc.getElementById('view-sel').value = '';
    doc.getElementById('view-sel').dispatchEvent(new window.Event('change'));
    expect(['f-client', 'f-files', 'f-case-on', 'f-case-off'].map((id) => on(doc, id))).toEqual([false, false, false, false]);
    expect(on(doc, 'f-case-any')).toBe(true);
  });

  test('rail: views and mailboxes as lists over the SAME state as the menus — server counts per view, Unsaved changes → Save / Update', async () => {
    let views = [
      { id: 4, name: 'Billing unread', mailbox_ids: [1], filters: { unread_only: true }, is_default: false, sort_order: 0 },
      { id: 5, name: 'Client docs', mailbox_ids: null, filters: { client_only: true, has_files: true }, is_default: true, sort_order: 1 },
    ];
    const { window, doc, calls, errors } = await boot({
      handler: standard({
        'GET /api/mail/mailboxes': () => ({ mailboxes: [{ ...fresh(MB[0]), can_manage: true }, fresh(MB[1])], viewer: { su: false, role: null }, inbox_unread_distinct: 3 }),
        'GET /api/mail/views': () => ({ views: fresh(views) }),
        'GET /api/mail/views/counts': () => ({ counts: { 4: 2, 5: 7 } }),
        'PATCH /api/mail/views/5': (p) => { views = views.map((v) => (v.id === 5 ? { ...v, ...p } : v)); return { view: views[1] }; },
      }),
    });
    const lastList = () => calls.filter((c) => c.url === '/api/mail/messages').pop().payload;
    const vitems = () => [...doc.querySelectorAll('#rail-views .vitem')];
    const bitems = () => [...doc.querySelectorAll('#rail-boxes .bitem')];
    // All mail = every box's INBOX unread (summary); each saved view = the server's count under its own filters
    expect(vitems().map((b) => b.textContent)).toEqual(['All mail3', 'Billing unread2', 'Client docs ★7']);
    expect([...doc.querySelectorAll('#view-sel option')].map((o) => o.textContent)).toEqual(['No saved view', 'Billing unread (2)', 'Client docs (7) ★']);
    expect(vitems().map((b) => b.classList.contains('on'))).toEqual([false, false, true]); // the default view is active
    expect(doc.getElementById('rail-dirty').textContent).toBe('');
    expect(doc.getElementById('tab-email-n').textContent).toBe('3');
    // one row per readable box: ticked, its colour, name + address, unread —
    // D.6: the R·S·M badge is gone; only a box the caller cannot SEND from is tagged
    expect(bitems().map((b) => [b.querySelector('.btick').getAttribute('aria-pressed'), b.querySelector('.nm').textContent, (b.querySelector('.acc') || {}).textContent || null, (b.querySelector('.cnt') || {}).textContent]))
      .toEqual([['true', 'Billingbilling@firm.test', null, '2'], ['true', 'intake@firm.test', 'read-only', '1']]);
    expect(bitems()[1].querySelector('.mdot').style.getPropertyValue('--mbc-l')).toBe(MC.variants('#fff3bf').light);
    // untick a box: the list narrows (same as the picker), the picker agrees, the view is now "unsaved"
    bitems()[1].querySelector('.btick').click();
    await tick(window);
    expect(lastList()).toMatchObject({ mailbox_ids: '1', client_only: 1, has_files: 1 });
    expect(doc.querySelector('#mb-panel input[data-id="2"]').checked).toBe(false);
    expect(bitems().map((b) => b.querySelector('.btick').getAttribute('aria-pressed'))).toEqual(['true', 'false']);
    expect(vitems().some((b) => b.classList.contains('on'))).toBe(false);
    expect(doc.getElementById('rail-dirty').textContent).toBe('Unsaved changesSave as viewUpdate “Client docs”');
    // Update writes the screen into the active view; the rail is clean again
    doc.getElementById('rail-update').click();
    await tick(window, 60);
    expect(calls.find((c) => c.url === '/api/mail/views/5' && c.method === 'PATCH').payload).toEqual({ mailbox_ids: [1], filters: { client_only: true, has_files: true } });
    expect(doc.getElementById('rail-dirty').textContent).toBe('');
    expect(vitems()[2].classList.contains('on')).toBe(true);
    // All mail = no view: every box, no filters
    vitems()[0].click();
    await tick(window);
    expect(lastList()).not.toHaveProperty('mailbox_ids');
    expect(lastList()).toMatchObject({ client_only: 0, has_files: 0, unread_only: 0, all_folders: 0 });
    expect(vitems()[0].classList.contains('on')).toBe(true);
    expect(doc.getElementById('view-sel').value).toBe('');
    // a view from the rail = the same as picking it in the menu
    vitems()[1].click();
    await tick(window);
    expect(lastList()).toMatchObject({ mailbox_ids: '1', unread_only: 1 });
    expect(doc.getElementById('view-sel').value).toBe('4');
    // a filter change makes it unsaved; Save as view opens the views dialog on the name
    doc.getElementById('f-unread').click();
    await tick(window);
    expect(doc.getElementById('rail-dirty').textContent).toBe('Unsaved changesSave as viewUpdate “Billing unread”');
    doc.getElementById('rail-save').click();
    expect(doc.getElementById('views-backdrop').classList.contains('open')).toBe(true);
    expect(doc.activeElement).toBe(doc.getElementById('vw-name'));
    doc.getElementById('views-close').click();
    doc.getElementById('rail-manage').click();
    expect(doc.getElementById('views-backdrop').classList.contains('open')).toBe(true);
    expect(errors).toEqual([]);
  });

  test('view counts: fetched with the views, refreshed when read state moves, absent (never an error) when the call fails', async () => {
    let n = 0;
    let fail = false;
    const views = [{ id: 4, name: 'Clients', mailbox_ids: null, filters: { client_only: true }, is_default: false, sort_order: 0 }];
    const { window, doc, calls, errors } = await boot({
      handler: standard({
        'GET /api/mail/views': () => ({ views }),
        'GET /api/mail/views/counts': () => { if (fail) throw new Error('down'); n++; return { counts: { 4: n } }; },
      }),
    });
    const label = () => doc.querySelector('#rail-views .vitem[data-view="4"]').textContent;
    expect(label()).toBe('Clients1');
    doc.querySelector('#msg-list .msg').click();            // opening marks it read → summary + counts refresh
    await tick(window, 600);
    expect(calls.filter((c) => c.url === '/api/mail/views/counts').length).toBeGreaterThan(1);
    expect(label()).toBe(`Clients${n}`);
    fail = true;
    doc.getElementById('refresh-btn').click();
    await tick(window, 60);
    expect(label()).toBe('Clients');
    expect(errors).toEqual([]);
    // no views → no counts call at all
    const bare = await boot({ handler: standard() });
    expect(bare.calls.some((c) => c.url === '/api/mail/views/counts')).toBe(false);
  });

  test('view counts: an older response arriving last never overwrites a newer one', async () => {
    const pending = [];
    const views = [{ id: 4, name: 'Clients', mailbox_ids: null, filters: { client_only: true }, is_default: false, sort_order: 0 }];
    const { window, doc } = await boot({
      handler: standard({
        'GET /api/mail/views': () => ({ views }),
        'GET /api/mail/views/counts': () => new Promise((r) => pending.push(r)),
      }),
    });
    const label = () => doc.querySelector('#rail-views .vitem[data-view="4"]').textContent;
    // boot asked once (with the views); Refresh asks again before that answered
    doc.getElementById('refresh-btn').click();
    await new Promise((r) => window.setTimeout(r, 30));
    expect(pending.length).toBe(2);
    pending[pending.length - 1]({ counts: { 4: 9 } });     // the newest answers first
    await new Promise((r) => window.setTimeout(r, 10));
    expect(label()).toBe('Clients9');
    for (const r of pending.slice(0, -1)) r({ counts: { 4: 1 } });  // stale ones straggle in
    await new Promise((r) => window.setTimeout(r, 10));
    expect(label()).toBe('Clients9');
  });

  test('rail collapses to the menus and comes back; the choice is remembered per browser (and storage may be missing)', async () => {
    const { window, doc } = await boot({ handler: standard() });
    const email = doc.getElementById('email');
    expect(email.classList.contains('rail-off')).toBe(false);
    doc.getElementById('rail-hide').click();
    expect([email.classList.contains('rail-off'), window.localStorage.getItem('yc-comms-rail'), doc.getElementById('rail-show').getAttribute('aria-expanded')])
      .toEqual([true, 'off', 'false']);
    doc.getElementById('rail-show').click();
    expect([email.classList.contains('rail-off'), window.localStorage.getItem('yc-comms-rail')]).toEqual([false, 'on']);
    // a fresh load honours "off"
    const again = await boot({ handler: standard(), storage: { 'yc-comms-rail': 'off' } });
    expect(again.doc.getElementById('email').classList.contains('rail-off')).toBe(true);
    // storage that throws: the rail just shows, nothing breaks
    const locked = await boot({ handler: standard(), storage: 'throw' });
    expect([locked.doc.getElementById('email').classList.contains('rail-off'), locked.errors]).toEqual([false, []]);
    locked.doc.getElementById('rail-hide').click();
    expect(locked.doc.getElementById('email').classList.contains('rail-off')).toBe(true);
    // the CSS: collapsed brings the menus + the show button back, at the rail's width only
    const css = HTML.match(/@media \(min-width: 1000px\) \{([\s\S]*?)\n  \}/)[1];
    expect(css).toMatch(/\.email:not\(\.rail-off\) \.rail \{ display: flex; \}/);
    expect(css).toMatch(/\.email:not\(\.rail-off\) #view-sel/);
    expect(css).toMatch(/\.email\.rail-off #rail-show \{ display: inline-flex; \}/);
  });

  test('the shell\'s sidebar badge gets the unread total from the pane (no second fetch)', async () => {
    const got = [];
    const { window } = await boot({ handler: standard(), before: (w) => { w.commsBadgeSet = (...args) => got.push(args); } });
    expect(got[got.length - 1]).toEqual([3]);
    expect(window.document.getElementById('tab-email-n').textContent).toBe('3');
  });

  test('Inbox | All folders is one choice; mail a mailbox SENT names its recipient, not the firm', async () => {
    const sent = { ...ROWS[1], id: 13, folder: 'INBOX.Sent', in_inbox: false, place: 'INBOX.Sent', from_addr: 'Billing <billing@firm.test>', to_addrs: '"Doe, Jane" <jane@x.test>, b@y.test', thread_key: null };
    const { window, doc, calls } = await boot({ handler: standard({ 'GET /api/mail/messages': () => ({ messages: fresh([ROWS[0], sent]), next_cursor: null }) }) });
    const from = [...doc.querySelectorAll('#msg-list .msg .from')];
    expect(from.map((f) => [f.textContent, f.title])).toEqual([
      ['Evil <img src=x onerror="window.top.__pwned=1">', ROWS[0].from_addr],
      ['To: Doe, Jane', 'To: "Doe, Jane" <jane@x.test>, b@y.test'],
    ]);
    const lastList = () => calls.filter((c) => c.url === '/api/mail/messages').pop().payload;
    expect([on(doc, 'f-inbox'), on(doc, 'f-folders')]).toEqual([true, false]);
    doc.getElementById('f-folders').click();
    await tick(window);
    expect([on(doc, 'f-inbox'), on(doc, 'f-folders'), lastList().all_folders]).toEqual([false, true, 1]);
    const n = calls.length;
    doc.getElementById('f-folders').click();               // already on: nothing to do
    await tick(window);
    expect(calls.length).toBe(n);
    doc.getElementById('f-inbox').click();
    await tick(window);
    expect([on(doc, 'f-inbox'), on(doc, 'f-folders'), lastList().all_folders]).toEqual([true, false, 0]);
  });

  test('S2-L: the server\'s place is the location tag (none in the Inbox); a Gmail Sent copy names its recipient even from another From', async () => {
    const ALL = '[Gmail]/All Mail';
    const g = (over) => ({ ...ROWS[1], mailbox_id: 2, mailbox_address: 'intake@firm.test', folder: ALL, thread_key: null, case: null, log_id: null, ...over });
    const rows = [
      g({ id: 21, in_inbox: true, sent: false, place: null, from_addr: 'Client <c@client.test>', subject: 'inbound' }),
      g({ id: 22, in_inbox: false, sent: true, place: 'Sent', from_addr: 'Automations <automations@firm.test>', to_addrs: 'Client <c@client.test>', subject: 'by automation' }),
      g({ id: 23, in_inbox: false, sent: false, place: 'Archived', from_addr: 'Clio <noreply@clio.test>', subject: 'filed' }),
      { ...ROWS[0], id: 24, folder: 'INBOX.Sent', in_inbox: false, place: 'INBOX.Sent', from_addr: 'billing@firm.test', to_addrs: 'x@y.test' },
    ];
    const { window, doc } = await boot({ handler: standard({ 'GET /api/mail/messages': () => ({ messages: fresh(rows), next_cursor: null }) }) });
    const li = [...doc.querySelectorAll('#msg-list .msg')];
    expect(li.map((r) => [r.querySelector('.from').textContent, (r.querySelector('.chip.folder') || {}).textContent || null])).toEqual([
      ['Client', null],                    // folder All Mail, but in the Inbox: no tag
      ['To: Client', 'Sent'],              // From is no readable box — the server's `sent` says so
      ['Clio', 'Archived'],
      ['To: x@y.test', 'INBOX.Sent'],      // no snapshot: the folder, as before
    ]);
    expect(doc.body.textContent).not.toContain(ALL);
    // thread copies print the place too
    const thread = fresh(THREAD);
    thread.messages[0].copies = [{ id: 11, mailbox_id: 1, mailbox_address: 'billing@firm.test', folder: 'INBOX', place: null, unread: false },
      { id: 32, mailbox_id: 2, mailbox_address: 'intake@firm.test', folder: ALL, place: 'Sent', unread: false }];
    const w2 = await boot({ handler: standard({ 'GET /api/mail/threads/root%40x.test': () => thread }) });
    w2.doc.querySelector('#msg-list .msg').click();
    await tick(w2.window, 80);
    expect([...w2.doc.querySelectorAll('.mcard .cp')].map((c) => c.textContent)).toEqual(['billing@firm.test', 'intake@firm.test / Sent']);
    void window;
  });

  test('mark unread → DELETE …/read for the copy the reader opened', async () => {
    const { window, doc, calls } = await boot({ handler: standard({ 'DELETE /api/mail/messages/11/read': () => ({ id: 11, unread: true }) }) });
    doc.querySelector('#msg-list .msg').click();
    await tick(window, 80);
    menuClick(doc.querySelector('.mcard'), 'Mark unread');
    await tick(window, 40);
    expect(calls.some((c) => c.url === '/api/mail/messages/11/read' && c.method === 'DELETE')).toBe(true);
    expect(doc.querySelector('#msg-list .msg').classList.contains('unread')).toBe(true);
  });

  test('case link: search, pick, POST, chip appears', async () => {
    const { window, doc, calls } = await boot({
      handler: standard({
        'GET /api/cases/search': () => ({ cases: [{ case_id: 'CaseA1', case_number: '26-11111', case_number_full: '26-11111-tjt', case_type: 'BK', primary_contact_name: 'Doe' }] }),
        'POST /api/mail/messages/11/case-link': () => ({ id: 11, log_id: 77, log_created: true, case: { case_id: 'CaseA1', case_number: '26-11111-tjt' } }),
      }),
    });
    doc.querySelector('#msg-list .msg').click();
    await tick(window, 80);
    // S2P (A.2): the case action rides the log-status line under the header
    [...doc.querySelectorAll('.logline button')].find((b) => /Link to case/.test(b.textContent)).click();
    expect(doc.getElementById('case-backdrop').classList.contains('open')).toBe(true);
    const q = doc.getElementById('case-q');
    q.value = '26-111';
    q.dispatchEvent(new window.Event('input'));
    await tick(window, 320);
    expect(calls.find((c) => c.url === '/api/cases/search')).toMatchObject({ payload: { q: '26-111', limit: 20 } });
    doc.querySelector('#case-results li').click();
    await tick(window, 60);
    expect(calls.find((c) => c.url === '/api/mail/messages/11/case-link')).toMatchObject({ method: 'POST', payload: { case_id: 'CaseA1' } });
    expect(doc.getElementById('case-backdrop').classList.contains('open')).toBe(false);
    expect(doc.querySelector('#msg-list .msg .chip.case').textContent).toContain('26-11111-tjt');
    expect(doc.querySelector('.logline .chip.case').textContent).toContain('26-11111-tjt');
    expect([...doc.querySelectorAll('.logline button')].some((b) => /Change/.test(b.textContent))).toBe(true);
  });

  test('default view applied on boot; toggles ride every list call; Save view sends the current filters', async () => {
    const views = [{ id: 4, name: 'Unread billing', mailbox_ids: [1], filters: { unread_only: true, q: 'plan' }, is_default: true, sort_order: 0 }];
    const { window, doc, calls } = await boot({
      handler: standard({
        'GET /api/mail/views': () => ({ views }),
        'POST /api/mail/views': (p) => ({ view: { id: 5, ...p, mailbox_ids: p.mailbox_ids || null, sort_order: 0 } }),
      }),
    });
    const first = calls.find((c) => c.url === '/api/mail/messages');
    expect(first.payload).toEqual({ mailbox_ids: '1', unread_only: 1, q: 'plan', client_only: 0, has_files: 0, not_filed: 0, has_case: 0, no_case: 0, all_folders: 0, from_domain: '' });
    expect(on(doc, 'f-unread')).toBe(true);
    expect(doc.getElementById('mb-label').textContent).toBe('Billing — billing@firm.test (2)');
    doc.getElementById('f-case-on').click(); // D.5: the three-way case switch
    await tick(window);
    expect(calls.filter((c) => c.url === '/api/mail/messages').pop().payload).toMatchObject({ mailbox_ids: '1', unread_only: 1, has_case: 1 });
    doc.getElementById('views-btn').click();
    doc.getElementById('vw-name').value = 'Mine';
    doc.getElementById('vw-save').click();
    await tick(window, 60);
    expect(calls.find((c) => c.url === '/api/mail/views' && c.method === 'POST').payload)
      .toEqual({ name: 'Mine', filters: { q: 'plan', unread_only: true, has_case: true }, is_default: false, mailbox_ids: [1] });
  });

  test('mailbox picker: any combination of boxes rides mailbox_ids; All clears it', async () => {
    const MB3 = [...MB, { id: 3, address: 'shoshana@mdbl.test', display_name: null, active: true, can_send: true, can_manage: false, inbox_total: 4, inbox_unread: 4 }];
    const { window, doc, calls } = await boot({ handler: standard({ 'GET /api/mail/mailboxes': () => ({ mailboxes: MB3, viewer: { su: true, role: null } }) }) });
    const btn = doc.getElementById('mb-btn');
    const panel = doc.getElementById('mb-panel');
    expect([btn.hidden, panel.hidden, doc.getElementById('mb-label').textContent]).toEqual([false, true, 'All mailboxes (7)']);
    btn.click();
    expect([panel.hidden, btn.getAttribute('aria-expanded')]).toEqual([false, 'true']);
    const box = (id) => panel.querySelector(`input[data-id="${id}"]`);
    expect([1, 2, 3].map((id) => box(id).checked)).toEqual([true, true, true]);
    box(2).checked = false;
    box(2).dispatchEvent(new window.Event('change'));
    await tick(window);
    expect(calls.filter((c) => c.url === '/api/mail/messages').pop().payload.mailbox_ids).toBe('1,3');
    expect(doc.getElementById('mb-label').textContent).toBe('2 mailboxes (6)');
    expect(btn.title).toBe('billing@firm.test, shoshana@mdbl.test');
    box(3).checked = false;
    box(3).dispatchEvent(new window.Event('change'));
    await tick(window);
    expect(calls.filter((c) => c.url === '/api/mail/messages').pop().payload.mailbox_ids).toBe('1');
    const all = panel.querySelector('input:not([data-id])');
    all.checked = true;
    all.dispatchEvent(new window.Event('change'));
    await tick(window);
    expect(calls.filter((c) => c.url === '/api/mail/messages').pop().payload).not.toHaveProperty('mailbox_ids');
    // unticking the last remaining box = every box again, never an empty scope
    box(1).checked = false; box(1).dispatchEvent(new window.Event('change'));
    box(2).checked = false; box(2).dispatchEvent(new window.Event('change'));
    box(3).checked = false; box(3).dispatchEvent(new window.Event('change'));
    await tick(window);
    expect(calls.filter((c) => c.url === '/api/mail/messages').pop().payload).not.toHaveProperty('mailbox_ids');
    expect(doc.getElementById('mb-label').textContent).toBe('All mailboxes (7)');
  });

  test('each box is drawn in its STORED colour (per-theme legible values) on the row, its chip, the picker and the thread', async () => {
    const { window, doc } = await boot({ handler: standard() });
    const vars = (el) => [el.style.getPropertyValue('--mbc-l'), el.style.getPropertyValue('--mbc-d')];
    const blue = MC.variants('#2f6fd1');  // clears 3:1 on light as stored; lifted on dark
    const pale = MC.variants('#fff3bf');  // too pale for light: darkened there; as stored on dark
    expect(blue.light).toBe('#2f6fd1');
    expect(blue.dark).not.toBe('#2f6fd1');
    expect(pale.light).not.toBe('#fff3bf');
    expect(pale.dark).toBe('#fff3bf');
    const rows = doc.querySelectorAll('#msg-list .msg');
    expect([...rows].map((r) => [r.classList.contains('boxed'), r.classList.contains('mbc'), ...vars(r)]))
      .toEqual([[true, true, blue.light, blue.dark], [true, true, pale.light, pale.dark]]);
    expect(vars(rows[0].querySelector('.chip.box'))).toEqual([blue.light, blue.dark]);
    expect(vars(rows[0].querySelector('.chip.box .mdot'))).toEqual([blue.light, blue.dark]);
    expect(vars(doc.querySelector('#mb-panel input[data-id="2"]').parentNode.querySelector('.mdot'))).toEqual([pale.light, pale.dark]);
    rows[0].click();
    await tick(window, 80);
    expect([...doc.querySelectorAll('.mcard .cp .mdot')].map(vars)).toEqual([[blue.light, blue.dark], [pale.light, pale.dark]]);
    // the theme switch is CSS: .mbc reads --mbc-l, the dark theme --mbc-d
    expect(HTML).toContain('.mbc { --mbc: var(--mbc-l); }');
    expect(HTML).toContain('html[data-theme="dark"] .mbc { --mbc: var(--mbc-d); }');
    // the colour is the box's data, not its id or position: re-colour the boxes and
    // list them in another order (the summary sorts by address) — the colours follow the boxes
    const swapped = await boot({ handler: standard({ 'GET /api/mail/mailboxes': () => ({ mailboxes: [{ ...MB[1], color: null }, { ...MB[0], color: '#fff3bf' }], viewer: { su: true, role: null } }) }) });
    expect([...swapped.doc.querySelectorAll('#msg-list .msg')].map(vars))
      .toEqual([[pale.light, pale.dark], ['var(--text-muted)', 'var(--text-muted)']]);
    // a single readable box: no stripe, no picker
    const one = await boot({ handler: standard({ 'GET /api/mail/mailboxes': () => ({ mailboxes: [MB[0]], viewer: { su: false, role: null } }) }) });
    const r1 = one.doc.querySelector('#msg-list .msg');
    expect([r1.classList.contains('boxed'), r1.style.getPropertyValue('--mbc-l')]).toEqual([false, '']);
    expect(one.doc.getElementById('mb-btn').hidden).toBe(true);
  });

  test('views keep a combined set: Save stores it, Update replaces it, the list shows each view\'s boxes', async () => {
    const MB3 = [...MB, { id: 3, address: 'shoshana@mdbl.test', display_name: null, active: true, can_send: true, can_manage: false, inbox_total: 4, inbox_unread: 4 }];
    let views = [{ id: 4, name: 'Old', mailbox_ids: [2], filters: {}, is_default: false, sort_order: 0 }];
    const { window, doc, calls } = await boot({
      handler: standard({
        'GET /api/mail/mailboxes': () => ({ mailboxes: MB3, viewer: { su: false, role: null } }),
        'GET /api/mail/views': () => ({ views }),
        'POST /api/mail/views': (p) => { const v = { id: 5, sort_order: 0, ...p, mailbox_ids: p.mailbox_ids || null }; views = views.concat(v); return { view: v }; },
        'PATCH /api/mail/views/4': (p) => { views = views.map((v) => (v.id === 4 ? { ...v, ...p } : v)); return { view: views[0] }; },
      }),
    });
    doc.getElementById('mb-btn').click();
    const box = (id) => doc.querySelector(`#mb-panel input[data-id="${id}"]`);
    box(2).checked = false;
    box(2).dispatchEvent(new window.Event('change'));
    doc.getElementById('f-unread').click();
    await tick(window);
    doc.getElementById('views-btn').click();
    expect(doc.querySelector('#vw-list .vw-sum').textContent).toBe('intake@firm.test');
    doc.getElementById('vw-name').value = 'SB desk';
    doc.getElementById('vw-save').click();
    await tick(window, 60);
    expect(calls.find((c) => c.url === '/api/mail/views' && c.method === 'POST').payload)
      .toEqual({ name: 'SB desk', filters: { unread_only: true }, is_default: false, mailbox_ids: [1, 3] });
    const sums = [...doc.querySelectorAll('#vw-list .vw-sum')].map((x) => x.textContent);
    expect(sums).toEqual(['intake@firm.test', 'Billingshoshana@mdbl.test— unread']);
    [...doc.querySelectorAll('#vw-list button')].find((b) => b.textContent === 'Update').click();
    await tick(window, 60);
    expect(calls.find((c) => c.url === '/api/mail/views/4' && c.method === 'PATCH').payload)
      .toEqual({ mailbox_ids: [1, 3], filters: { unread_only: true } });
  });

  test('a view whose mailboxes were all revoked shows nothing — never falls back to everything', async () => {
    const views = [{ id: 7, name: 'Gone', mailbox_ids: [9], filters: {}, is_default: true, sort_order: 0 }];
    const { doc, calls } = await boot({ handler: standard({ 'GET /api/mail/views': () => ({ views }), 'GET /api/mail/messages': () => ({ messages: [], next_cursor: null }) }) });
    expect(calls.find((c) => c.url === '/api/mail/messages').payload.mailbox_ids).toBe('9');
    expect(doc.getElementById('mb-label').textContent).toBe('No shared mailboxes');
    // and it cannot be saved as a new view in that state
    doc.getElementById('views-btn').click();
    doc.getElementById('vw-name').value = 'x';
    doc.getElementById('vw-save').click();
    expect(doc.getElementById('views-msg').textContent).toMatch(/at least one mailbox/);
    expect(calls.some((c) => c.url === '/api/mail/views' && c.method === 'POST')).toBe(false);
  });

  test('Mark all read: the picker set + on-screen filters, only after a confirm', async () => {
    const { window, doc, calls } = await boot({ handler: standard({ 'POST /api/mail/read': () => ({ marked: 3 }) }) });
    doc.getElementById('mb-btn').click();
    const b2 = doc.querySelector('#mb-panel input[data-id="2"]');
    b2.checked = false; b2.dispatchEvent(new window.Event('change'));
    // D.5: the domain filter rides the search box as a from: token
    const q = doc.getElementById('f-q');
    q.value = 'from:court.test'; q.dispatchEvent(new window.Event('input'));
    await tick(window, 400); // the search box debounces

    const asked = [];
    window.confirm = (m) => { asked.push(m); return false; };
    doc.getElementById('readall-btn').click();
    await tick(window);
    expect(calls.some((c) => c.url === '/api/mail/read')).toBe(false);
    expect(asked[0]).toMatch(/only those matching the filters/);
    window.confirm = () => true;
    doc.getElementById('readall-btn').click();
    await tick(window, 60);
    expect(calls.find((c) => c.url === '/api/mail/read').payload).toEqual({ all: true, filters: { from_domain: 'court.test' }, mailbox_ids: [1] });
  });

  test('load more passes next_cursor back unchanged', async () => {
    let n = 0;
    const { window, doc, calls } = await boot({
      handler: standard({ 'GET /api/mail/messages': () => (n++ === 0 ? { messages: [ROWS[0]], next_cursor: '1759932000000.11' } : { messages: [ROWS[1]], next_cursor: null }) }),
    });
    doc.getElementById('more-btn').click();
    await tick(window);
    expect(calls.filter((c) => c.url === '/api/mail/messages')[1].payload.cursor).toBe('1759932000000.11');
    expect(doc.querySelectorAll('#msg-list .msg')).toHaveLength(2);
    expect(doc.getElementById('more-btn')).toBeNull();
  });

  test('no mailboxes shared → the empty hub says why (not an error)', async () => {
    const { doc, errors } = await boot({
      handler: standard({ 'GET /api/mail/mailboxes': () => ({ mailboxes: [], viewer: { su: false, role: null } }), 'GET /api/mail/messages': () => ({ messages: [], next_cursor: null }) }),
    });
    expect(errors).toEqual([]);
    expect(doc.querySelector('#msg-list .empty').textContent).toMatch(/No mailboxes are shared with you/);
    expect(doc.getElementById('list-error').textContent).toBe('');
  });

  test('stacked navigation: opening switches to the thread, Back returns to the list', async () => {
    const { window, doc } = await boot({ handler: standard(), width: 375 });
    const email = doc.getElementById('email');
    expect(email.classList.contains('show-thread')).toBe(false);
    doc.querySelector('#msg-list .msg').click();
    await tick(window, 80);
    expect(email.classList.contains('show-thread')).toBe(true);
    doc.getElementById('back-btn').click();
    expect(email.classList.contains('show-thread')).toBe(false);
    // the CSS that makes it stacked lives in the phone media block (anchored on its comment, not on order)
    const css = HTML.match(/stacked navigation ── \*\/\n  @media \(max-width: 768px\) \{([\s\S]*?)\n  \}/)[1];
    expect(css).toMatch(/\.email:not\(\.show-thread\) \.thread-col \{ display: none; \}/);
    expect(css).toMatch(/\.email\.show-thread \.list-col \{ display: none; \}/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// S3-R review (2026-10-12): an ALIAS box whose parent the reader also reads is
// a narrower view of mail they already have. The totals (tab, rail "All mail",
// the shell's sidebar badge, the picker) count it the way the list scopes it
// (mailReadService.branchPlan): not at all next to its parent — else mail
// addressed to the alias counts twice and its archived slice rows leave a
// badge "Mark all read" on All mail can never clear. Alone (no parent in the
// set) it counts in full.
// Mutation-checked: unreadOf reverted to a plain sum → this test fails.
// ─────────────────────────────────────────────────────────────────────────────
describe('alias boxes in the totals (S3-R)', () => {
  test('an alias next to its readable parent adds nothing to the tab, All mail, the badge or the picker; alone it counts', async () => {
    const boxes = [
      { id: 2, address: 'stuart@firm.test', display_name: null, color: '#2f6fd1', active: true, can_send: true, can_manage: false, alias_of: null, inbox_total: 4, inbox_unread: 2 },
      { id: 7, address: 'it@firm.test', display_name: null, color: '#fff3bf', active: true, can_send: true, can_manage: false, alias_of: 2, inbox_total: 9, inbox_unread: 5 },
      { id: 8, address: 'rena@other.test', display_name: null, color: null, active: true, can_send: false, can_manage: false, alias_of: 99, inbox_total: 1, inbox_unread: 1 },
    ];
    const badge = [];
    const { window, doc, errors } = await boot({
      // S2P: the tab + sidebar badge is the SERVER's distinct-emails count
      // (inbox_unread_distinct — the alias rule lives in summary() now); the
      // rail's "All mail" row and the picker labels keep the client-side
      // per-set sums with the same alias rule (unreadOf).
      handler: standard({ 'GET /api/mail/mailboxes': () => ({ mailboxes: fresh(boxes), viewer: { su: true, role: null, can_send: true }, inbox_unread_distinct: 3 }) }),
      before: (w) => { w.commsBadgeSet = (n) => badge.push(n); },
    });
    expect(errors).toEqual([]);
    expect(doc.getElementById('tab-email-n').textContent).toBe('3');              // the server's count — never it@'s 5 summed in
    expect(badge[badge.length - 1]).toBe(3);
    expect(doc.querySelector('#rail-views .vitem').textContent).toMatch(/All mail\s*3$/);
    expect(doc.getElementById('mb-label').textContent).toBe('All mailboxes (3)');
    // the alias alone (its parent unticked) is its own list: it counts in full
    for (const id of [2, 8]) doc.querySelector(`#rail-boxes .bitem[data-id="${id}"] .btick`).click();
    await tick(window);
    expect(doc.getElementById('mb-label').textContent).toMatch(/\(5\)$/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Fred, 2026-11-20: a quick way to read ONE mailbox — a mailbox row is two
// controls: the tick (+ dot) combines as before, the NAME shows that box
// alone (the name of the box already alone brings every box back) — in the
// rail and the picker panel; and a way to put the open message away (the × in
// the conversation head, wide screens; phones keep Back).
describe('comms hub: a mailbox name shows that box alone + close the open message', () => {
  const MB3 = [...MB, { id: 3, address: 'shoshana@mdbl.test', display_name: null, color: null, active: true, can_send: true, can_manage: false, inbox_total: 4, inbox_unread: 4 }];
  const three = (over = {}) => standard({ 'GET /api/mail/mailboxes': () => ({ mailboxes: fresh(MB3), viewer: { su: false, role: null }, inbox_unread_distinct: 7 }), ...over });

  test('rail: the name shows that box alone, again → every box; the tick still combines', async () => {
    const { window, doc, calls, errors } = await boot({ handler: three() });
    const lastList = () => calls.filter((c) => c.url === '/api/mail/messages').pop().payload;
    const pressedNow = () => [...doc.querySelectorAll('#rail-boxes .btick')].map((b) => b.getAttribute('aria-pressed'));
    const nameOf = (id) => doc.querySelector(`#rail-boxes .bitem[data-id="${id}"] .bname`);
    expect(doc.querySelector('#rail-boxes .bitem[data-id="2"] .btick').getAttribute('aria-label')).toBe('Include intake@firm.test');
    expect(nameOf(2).title).toBe('Show only intake@firm.test');
    nameOf(2).click();
    await tick(window);
    expect(lastList().mailbox_ids).toBe('2');
    expect(pressedNow()).toEqual(['false', 'true', 'false']);
    expect(doc.getElementById('mb-label').textContent).toBe('intake@firm.test (1)');
    expect(nameOf(2).title).toBe('Show every mailbox again');
    // from one box straight to another
    nameOf(3).click();
    await tick(window);
    expect(lastList().mailbox_ids).toBe('3');
    expect(pressedNow()).toEqual(['false', 'false', 'true']);
    // the tick still combines, as before
    doc.querySelector('#rail-boxes .bitem[data-id="1"] .btick').click();
    await tick(window);
    expect(lastList().mailbox_ids).toBe('1,3');
    // a name inside a combination: that box alone (not "every box")
    nameOf(1).click();
    await tick(window);
    expect(lastList().mailbox_ids).toBe('1');
    // the name of the box already alone: every box again
    nameOf(1).click();
    await tick(window);
    expect(lastList()).not.toHaveProperty('mailbox_ids'); // every readable box = no list sent
    expect(pressedNow()).toEqual(['true', 'true', 'true']);
    expect(doc.getElementById('mb-label').textContent).toMatch(/^All mailboxes/);
    expect(errors).toEqual([]);
  });

  test('picker panel: the name shows that box alone and closes the panel; the checkbox still combines', async () => {
    const { window, doc, calls } = await boot({ handler: three() });
    const lastList = () => calls.filter((c) => c.url === '/api/mail/messages').pop().payload;
    const checks = () => [...doc.querySelectorAll('#mb-panel input[data-id]')].map((i) => i.checked);
    doc.getElementById('mb-btn').click();
    expect(doc.getElementById('mb-panel').hidden).toBe(false);
    expect(doc.querySelector('#mb-panel input[data-id="1"]').getAttribute('aria-label')).toBe('Include Billing — billing@firm.test');
    doc.querySelector('#mb-panel .mb-name[data-id="1"]').click();
    await tick(window);
    expect(lastList().mailbox_ids).toBe('1');
    expect(doc.getElementById('mb-panel').hidden).toBe(true);
    expect(doc.getElementById('mb-btn').getAttribute('aria-expanded')).toBe('false');
    expect(checks()).toEqual([true, false, false]);
    // the checkbox (not the name) adds a box back
    doc.getElementById('mb-btn').click();
    const b3 = doc.querySelector('#mb-panel input[data-id="3"]');
    b3.checked = true; b3.dispatchEvent(new window.Event('change'));
    await tick(window);
    expect(lastList().mailbox_ids).toBe('1,3');
    expect(doc.getElementById('mb-panel').hidden).toBe(false);
    // the name of the box already alone → every box
    doc.querySelector('#mb-panel .mb-name[data-id="3"]').click();
    await tick(window);
    doc.getElementById('mb-btn').click();
    doc.querySelector('#mb-panel .mb-name[data-id="3"]').click();
    await tick(window);
    expect(lastList()).not.toHaveProperty('mailbox_ids'); // every readable box = no list sent
    expect(checks()).toEqual([true, true, true]);
  });

  test('one readable mailbox: its name changes nothing', async () => {
    const { window, doc, calls } = await boot({ handler: standard({ 'GET /api/mail/mailboxes': () => ({ mailboxes: fresh([MB[0]]), viewer: { su: false, role: null } }) }) });
    const n = calls.filter((c) => c.url === '/api/mail/messages').length;
    doc.querySelector('#rail-boxes .bname').click();
    await tick(window);
    expect(calls.filter((c) => c.url === '/api/mail/messages').length).toBe(n);
    expect(doc.querySelector('#rail-boxes .btick').getAttribute('aria-pressed')).toBe('true');
  });

  test('× closes the open message: empty pane, no row selected, head + related strip hidden', async () => {
    const { window, doc, errors } = await boot({ handler: standard({ 'GET /api/mail/messages/11/related': () => ({ contacts: [{ contact_id: 5, name: 'Ann', cases: [] }] }) }) });
    doc.querySelector('#msg-list .msg[data-id="11"]').click();
    await tick(window, 80);
    expect(doc.getElementById('thread-head').hidden).toBe(false);
    expect(doc.querySelector('#msg-list .msg.selected').dataset.id).toBe('11');
    expect(doc.getElementById('thread-empty')).toBeNull();
    doc.getElementById('close-thread').click();
    expect(doc.getElementById('thread-head').hidden).toBe(true);
    expect(doc.getElementById('thread-empty').textContent).toBe('Select a message to read it.');
    expect(doc.querySelectorAll('#msg-list .msg.selected').length).toBe(0);
    expect(doc.getElementById('thread-related').hidden).toBe(true);
    expect(doc.getElementById('email').classList.contains('show-thread')).toBe(false);
    // the list re-renders without bringing the selection back
    doc.getElementById('refresh-btn').click();
    await tick(window, 80);
    expect(doc.querySelectorAll('#msg-list .msg.selected').length).toBe(0);
    // and a message opens again normally
    doc.querySelector('#msg-list .msg[data-id="12"]').click();
    await tick(window, 80);
    expect(doc.getElementById('thread-head').hidden).toBe(false);
    expect(doc.getElementById('thread-body').textContent).toMatch(/From: a@b\.test/);
    expect(errors).toEqual([]);
  });

  test('× while a message is still loading: the late answer lands nowhere', async () => {
    let release;
    const { window, doc } = await boot({ handler: standard({ 'GET /api/mail/messages/12': () => new Promise((r) => { release = () => r({ thread_key: null, subject: 'Threadless', messages: [{ ...ROWS[1], body_text: 'only text', body_html: null, attachments: [], copies: [] }] }); }) }) });
    doc.querySelector('#msg-list .msg[data-id="12"]').click();
    await tick(window);
    expect(typeof release).toBe('function');
    doc.getElementById('close-thread').click();
    release();
    await tick(window, 80);
    expect(doc.getElementById('thread-head').hidden).toBe(true);
    expect(doc.getElementById('thread-body').textContent).toBe('Select a message to read it.');
  });

  test('phones keep Back; the × is a wide-screen control', () => {
    const css = HTML.match(/stacked navigation ── \*\/\n  @media \(max-width: 768px\) \{([\s\S]*?)\n  \}/)[1];
    expect(css).toMatch(/\.close-thread \{ display: none; \}/);
  });
});
