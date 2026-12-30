// tests/draftView.test.js
//
// Message drafts D2 in the shell (ref/MCP_OAUTH_DESIGN.md §15.2): the REAL
// public/js/ycDraftView.js, with the real public/js/ycHiddenText.js and
// public/js/optoutAck.js beside it, evaluated in a JSDOM page whose address
// carries ?draft=…. window.apiSend answers from a table that stands in for the
// server — except in the last describe, where it is the shell's REAL apiSend
// and confirmSendWhileClosed lifted out of public/index.html over a stand-in
// fetch. Swal and window.confirm are recording stand-ins. Every control is
// driven the way a person drives it: a click, a key or an input event on the
// rendered element, never a call of a function of the view.
//
//   - the one way in (?draft=<digits>, once, scrubbed, stored nowhere; with a
//     filed snippet in the address too, the snippet's view is the one opened);
//   - everything from the draft is text: markup, an image with a handler,
//     direction overrides, 5,000 spaces, a 200,000-character message;
//   - the exact request handed to apiSend for an email, a reply and a text,
//     and its Idempotency-Key; one press is one send;
//   - what the person reads after each outcome of a send;
//   - edit then send; whose a typed recipient is;
//   - the opted-out question and the closed-firm question, yes and no;
//   - Discard, Close, Esc, Tab, sign-out.
// Every wait is a bounded number of turns of the event loop (flush).
// Hosts are example.test and numbers 555; every value is made up.

'use strict';

const fs = require('fs');
const path = require('path');
const nodeCrypto = require('crypto');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const VIEW_SRC = read('public/js/ycDraftView.js');
const HIDDEN_SRC = read('public/js/ycHiddenText.js');
const OPTOUT_SRC = read('public/js/optoutAck.js');
const SNIPPET_SRC = read('public/js/ycSnippetView.js');
const BOX_SRC = read('public/js/ycCodeBox.js');
const INDEX = read('public/index.html');
const SCRIPTS = read('public/scripts.js');

const BODY = 'Dear Jane,\nyour hearing is on Monday at 9.\n\nDana';
const EMAIL = (over = {}) => ({
  id: 5, channel: 'email', state: 'waiting', created_at: '2026-12-29T15:04:05.000Z', sent_at: null, discarded_at: null, send_started_at: null, client_name: 'Example AI',
  from: { id: 3, address: 'office@example.test', name: 'Office', can_send: true, why: null, why_text: null, signature: true },
  recipients: { to: ['client@example.test', 'stranger@example.test'], cc: [] },
  who: [{ value: 'client@example.test', contacts: [{ contact_id: 41, name: 'Jane Client' }] }, { value: 'stranger@example.test', contacts: null }],
  subject: 'Your hearing', body: BODY, in_reply_to_message_fk: null, reply: null,
  limits: { recipients_max: 5, subject_max: 500, body_max: 200000 }, ...over,
});
const REPLY = (over = {}) => EMAIL({ recipients: { to: ['client@example.test'], cc: ['partner@example.test'] },
  who: [{ value: 'client@example.test', contacts: [{ contact_id: 41, name: 'Jane Client' }] }, { value: 'partner@example.test', contacts: null }],
  subject: 'Re: Your question', body: 'Yes, Monday.', in_reply_to_message_fk: 900, reply: { from: 'Jane Client <client@example.test>', subject: 'Your question', date: '2026-12-28T09:30:00.000Z' }, ...over });
const SMS = (over = {}) => ({
  id: 5, channel: 'sms', state: 'waiting', created_at: '2026-12-29T17:00:00.000Z', sent_at: null, discarded_at: null, send_started_at: null, client_name: 'Example AI',
  from: { id: 2, address: '2485550100', name: 'Front desk', can_send: true, why: null, why_text: null },
  recipients: { to: '2485550123' }, who: [{ value: '2485550123', contacts: [{ contact_id: 41, name: 'Jane Client' }] }],
  subject: null, body: 'Your hearing is on Monday at 9.', in_reply_to_message_fk: null, reply: null,
  limits: { recipients_max: 1, subject_max: 500, body_max: 1000 }, ...over,
});
const apiError = (status, body) => Object.assign(new Error('HTTP ' + status), { name: 'ApiError', status, body, url: '/x', method: 'POST' });
const NOT_FOUND = () => apiError(404, { status: 'error', message: 'Draft not found' });
const keyFor = (id, p, body) => 'mcpdraft:' + id + ':' + nodeCrypto.createHash('sha256').update(JSON.stringify([p, body])).digest('hex').slice(0, 40);
// A ticked send's key (rule 7): the same key plus :r<n>.<eight hex digits of this page load>.
const TICKED = (id, p, body, n) => new RegExp('^' + keyFor(id, p, body).replace(/[.:]/g, '\\$&') + ':r' + n + '\\.[0-9a-f]{8}$');
// lib/requestIdempotency.js KEY_RE, as written there (the test below reads the file to keep the two together).
const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,99}$/;
const STARTED = '2026-12-30T09:58:00.000Z';
const MAIL_OK = { status: 'success', email_log_id: 77, provider_message_id: '<sent-1@example.test>', warnings: [] };
const SMS_OK = { status: 'success', line_id: 2, to: '2485550123', result: { id: 'rc-900' } };
const whenText = (iso) => new Date(iso).toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };

// The view's own sentences, as the person reads them (a change of wording is a change here).
const T = {
  notFound: 'No draft opens from this link for your account. A link opens only for the person whose AI connection filed it.',
  loadFailed: 'The draft could not be loaded. Close this and open the link again.',
  gone: 'This draft no longer opens for your account, or drafts have been switched off. Nothing was sent.',
  intro: 'An AI app you connected wrote this draft. Nobody has sent it. It goes out only if you press Send, and then it is sent by you, under your own login.',
  warn: 'Read all of it and check who it goes to before you press Send. It is sent as you and cannot be taken back. Send it only if you asked your AI app for exactly this. You may change anything except From. What you change stays on this page: it is not saved to the draft.',
  noAccess: 'You can no longer send from the mailbox or phone line this draft names: your access changed, or it is gone. It cannot be sent from here. Discard it and ask your AI app again.',
  readOnly: 'You can read this mailbox or phone line but may not send from it, so this draft cannot be sent from here. Ask whoever manages it for Send access, or discard the draft.',
  replyGone: 'This draft answers a message you can no longer read, so it cannot be sent from here. Discard it and ask your AI app again.',
  sentNoTime: 'Sent. This draft cannot be sent again.',
  notSentClosed: 'Not sent. You chose not to send while the firm is closed.',
  notSentOptout: 'Not sent. You chose not to send to a recipient who has opted out.',
  notSentPassword: 'Not sent. Your password was not confirmed.',
  notSentPlain: 'Not sent. The server refused the message.',
  unknown: 'It is not known whether this message was sent: no answer came back. Look in the mailbox or the conversation before you do anything else. Do not send it again unless you have checked that it did not go.',
  unknownEarlier: 'It is not known whether this message was sent: an earlier attempt to send exactly this did not finish. Look in the mailbox or the conversation before you do anything else.',
  ack: 'I have checked, and this message did not go out. Let me send it.',
  sentNotRecorded: 'The message WAS sent. YisraCase could not record that on this draft, so this link may still show it as waiting. Do not send it again.',
  recheckFailed: 'Not sent: the draft could not be checked just now. Try again.',
  changedMeanwhile: 'Not sent: this draft changed since you opened it.',
  escDirty: 'You changed this draft. Press Close to leave without sending; your changes are not saved.',
  discardFailed: 'The draft could not be discarded.',
  goneMaybe: 'This draft no longer opens for your account, or drafts have been switched off. An earlier attempt may or may not have sent it. Look in the mailbox or the conversation.',
  introMaybe: 'An AI app you connected wrote this draft. It goes out only if you press Send, and then it is sent by you, under your own login.',
  markFailed: 'Not sent: the draft could not be marked. Try again.',
  startLimit: 'Not sent: a send was started from this draft too many times. It can no longer be sent from here. Discard it and ask your AI app again.',
  startLimitState: 'A send was started from this draft too many times. It can no longer be sent from here. Discard it and ask your AI app again.',
  replySenderUnread: 'The address of the person who wrote the message this answers could not be read. Check who this goes to.',
  startedBefore: (iso) => 'A send from this draft was started ' + whenText(iso) + '. It may or may not have gone out. Look in the mailbox or the conversation before you send it.',
  startedKept: 'An earlier attempt from this draft may or may not have sent this message.',
  discardText: 'It will not be sent, and it can no longer be sent from this link. This cannot be undone.',
  introPlain: 'An AI app you connected wrote this draft.',
  unknownKept: 'An earlier attempt on this page may or may not have sent this message.',
  unknownServer: (words) => 'The server reported a failure: ' + words + '. YisraCase cannot be sure nothing went out. Look in the mailbox or the conversation before you send it again.',
  otherLetters: 'This address holds letters that are not plain English letters. Check it character by character.',
  replyNotSender: 'This reply does not go to the person who wrote the message it answers.',
  recipientsChanged: 'The recipients changed. Check them and press Send again.',
  discardTextMaybe: 'It can no longer be sent from this link. Discarding does not take back a message that already went out: an earlier attempt may or may not have sent it. This cannot be undone.',
};

/** From `head` to the closing brace at its own indentation (the shell's own function, as written). */
function lift(src, head) {
  const i = src.indexOf(head);
  if (i < 0 || src.split(head).length !== 2) throw new Error('not found exactly once: ' + head);
  const indent = src.slice(src.lastIndexOf('\n', i) + 1, i);
  return src.slice(i, src.indexOf(`\n${indent}}\n`, i) + indent.length + 2);
}

// `draft`: what GET /api/mcp-drafts/5 answers — a draft, an Error, or a function (n-th GET, from 1) → either.
// `on`: { mail, sms, sent, who, discard } — each (payload, headers, n) → the answer, an Error to reject with, or a promise.
//       `sending`: what POST …/sending answers. By default the stub keeps the mark as the route does: the first call
//       sets the time, every call raises the count by one and is answered its own count, and GET shows both.
// `server`: the state a stub server keeps (makeServer). Two boots handed ONE server are two windows on one draft: they
//       share the mark, the count, the kept idempotency claims and the list of what was really dispatched.
// THE SEND ROUTES KEEP A KEY'S CLAIM AS lib/requestIdempotency.js DOES for a send: an answer that is no 4xx leaves it
// (the next request with that key is 409 { idempotency: { outcome: 'unknown' } }, and the handler is NOT asked: nothing
// more is sent), a 4xx releases it, a success replays the first answer.
// `real`: window.apiSend is the shell's own, over fetch; the same table then answers fetch.
function makeServer(draft) {
  const mark = draft && typeof draft === 'object' && typeof draft.send_started_at === 'string' && draft.send_started_at ? draft.send_started_at : null;
  const starts = draft && typeof draft === 'object' && Number.isInteger(draft.send_starts) ? draft.send_starts : (mark === null ? 0 : 1);
  return { mark, starts, claims: new Map(), dispatched: [] };
}
function boot({ url = 'https://app.example.test/?draft=5', draft = EMAIL(), on = {}, swal = { isConfirmed: true }, confirm = () => true, snippet = false, real = false, digest = true, server = makeServer(draft) } = {}) {
  const dom = new JSDOM('<!DOCTYPE html><html><head></head><body><button id="behind">behind</button></body></html>', { runScripts: 'dangerously', pretendToBeVisual: true, url });
  const w = dom.window;
  const log = [];          // every request, as apiSend (or fetch) was handed it
  const counts = {};
  const claims = server.claims;          // Idempotency-Key → 'kept' | { replay }
  const dispatched = server.dispatched;  // the send-route requests a handler was really asked (a kept claim's 409 is not one)
  const answer = (name, payload, headers) => {
    if (name === 'mail' || name === 'sms') {
      const k = headers && headers['Idempotency-Key'];
      const held = k ? claims.get(k) : undefined;
      if (held === 'kept') return apiError(409, { status: 'error', message: 'An earlier request with this key did not finish.', idempotency: { outcome: 'unknown' } });
      if (held) return held.replay;
      dispatched.push([name, payload, k]);
      const settle = (v) => {
        if (!k) return;
        if (v instanceof Error) { if (!(v.status >= 400 && v.status < 500)) claims.set(k, 'kept'); } else claims.set(k, { replay: v });
      };
      const out = answerOf(name, payload, headers);
      if (out && typeof out.then === 'function') out.then(settle, settle); else settle(out);
      return out;
    }
    if (name === 'sending' && on.sending === undefined) {
      counts.sending = (counts.sending || 0) + 1;
      if (server.mark === null) server.mark = STARTED;
      server.starts += 1;
      return { status: 'success', id: 5, state: 'waiting', send_started_at: server.mark, send_starts: server.starts };
    }
    return answerOf(name, payload, headers);
  };
  const answerOf = (name, payload, headers) => {
    counts[name] = (counts[name] || 0) + 1;
    const h = on[name];
    const defaults = { mail: MAIL_OK, sms: SMS_OK, sent: { status: 'success', id: 5, state: 'sent', sent_at: '2026-12-30T10:00:00.000Z' },
      discard: { status: 'success', id: 5, state: 'discarded', discarded_at: '2026-12-30T10:05:00.000Z' },
      who: () => ({ status: 'success', who: payload.values.map((value) => ({ value, contacts: null })) }) };
    let out = h === undefined ? defaults[name] : h;
    if (typeof out === 'function') out = out(payload, headers, counts[name]);
    return out;
  };
  const route = (u, method, payload, headers) => {
    if (u === '/api/mcp-drafts/5' && method === 'GET') {
      counts.get = (counts.get || 0) + 1;
      let d = typeof draft === 'function' ? draft(counts.get) : draft;
      // the server's own mark and count, unless the draft says `raw` (an answer a test wants handed over as written)
      if (d && !(d instanceof Error) && typeof d.then !== 'function') {
        if (d.raw === true) { d = { ...d }; delete d.raw; } else d = { ...d, send_started_at: d.send_started_at == null ? server.mark : d.send_started_at, send_starts: server.starts };
      }
      return d instanceof Error ? d : d && typeof d.then === 'function' ? d : { status: 'success', draft: d };
    }
    if (u === '/api/mcp-drafts/5/who' && method === 'POST') return answer('who', payload, headers);
    if (u === '/api/mcp-drafts/5/sending' && method === 'POST') return answer('sending', payload, headers);
    if (u === '/api/mcp-drafts/5/discard' && method === 'POST') return answer('discard', payload, headers);
    if (u === '/api/mcp-drafts/5/sent' && method === 'POST') return answer('sent', payload, headers);
    if (u === '/api/mail/send' && method === 'POST') return answer('mail', payload, headers);
    if (/^\/api\/phone-lines\/\d+\/sms$/.test(u) && method === 'POST') return answer('sms', payload, headers);
    if (/^\/api\/code-box\/snippets\/\d+$/.test(u)) return { status: 'success', snippet: { id: 7, title: 't', purpose: 'p', client_name: 'Example AI', created_at: '2026-12-26T15:04:05.000Z', version: 1, bytes: 9, sha256: 'a'.repeat(64), code: 'return 1;', runnable: true, reason: null, withdrawn: false, newer_id: null, mine: true, may_run: true } };
    return new Error('unexpected call ' + method + ' ' + u);
  };
  const swalCalls = []; const confirms = [];
  w.Swal = { fire(o) { swalCalls.push(o); return Promise.resolve(typeof swal === 'function' ? swal(o) : swal); } };
  w.confirm = (text) => { confirms.push(text); return confirm(text); };
  if (digest) {
    Object.defineProperty(w, 'crypto', { value: nodeCrypto.webcrypto, configurable: true });
    w.TextEncoder = TextEncoder;
  }
  if (!real) {
    w.apiSend = (u, method, payload, headers) => {
      log.push(headers === undefined ? (payload === undefined ? [u, method] : [u, method, payload]) : [u, method, payload, headers]);
      return Promise.resolve().then(() => route(u, method, payload, headers || {})).then((out) => { if (out instanceof Error) throw out; return out; });
    };
  } else {
    const res = (status, body) => ({ status, ok: status < 400, statusText: '', headers: { get: () => null }, json: async () => body, text: async () => JSON.stringify(body), clone() { return this; } });
    w.AUTH_STATE = { jwt: 'j' };
    w.firmData = { firmTimezone: 'America/Detroit' };
    w.isJwtExpired = () => false; w.getSuElevToken = () => null; w.activeViewAs = () => null; w.loginBlocking = async () => {};
    w.elevateBlocking = async () => null;   // the password step, cancelled
    w.fetch = async (u, o) => {
      const payload = o.body === undefined ? undefined : JSON.parse(o.body);
      const extra = {}; for (const k of Object.keys(o.headers)) if (!/^(Authorization|Content-Type)$/.test(k)) extra[k] = o.headers[k];
      log.push(payload === undefined ? [u, o.method, extra] : [u, o.method, payload, extra]);
      let out;
      try { out = await route(u, o.method, payload, o.headers); } catch (e) { out = e; }
      if (out instanceof Error) { if (!out.status) throw out; return res(out.status, out.body); }
      return res(200, out);
    };
    const zone = ['firmZone', 'firmZoneOpts'].map((n) => { const i = SCRIPTS.indexOf(`\nfunction ${n}(`); return SCRIPTS.slice(i, SCRIPTS.indexOf('\n}\n', i) + 3); }).join('\n');
    w.eval(`${zone}\nwindow.sendWhileClosedUntil = 0;\nlet sendWhileClosedAsk = null;\n${lift(INDEX, 'async function apiSend(')}\n${lift(INDEX, 'function confirmSendWhileClosed(')}`);
  }
  const d = w.document;
  d.getElementById('behind').focus();
  w.eval(HIDDEN_SRC);
  w.eval(OPTOUT_SRC);
  if (snippet) { w.eval(BOX_SRC); w.eval(SNIPPET_SRC); }
  w.eval(VIEW_SRC);
  const q = (s) => d.querySelector('#ycDraftView ' + s);
  const qa = (s) => Array.from(d.querySelectorAll('#ycDraftView ' + s));
  const flush = async () => { for (let i = 0; i < 25; i++) await new Promise((r) => setTimeout(r, 0)); };
  const key = (el, k, init = {}, type = 'keydown') => { const e = new w.KeyboardEvent(type, { key: k, bubbles: true, cancelable: true, ...init }); el.dispatchEvent(e); return e; };
  const shown = (s) => { const n = q(s); if (!n) return false; for (let x = n; x && x.id !== 'ycDraftView'; x = x.parentElement) if (x.hidden) return false; return !d.getElementById('ycDraftView').hidden; };
  const field = (name) => q('[data-ydv-field="' + name + '"]');
  const type = (name, value) => { const el = field(name); el.focus(); el.value = value; el.dispatchEvent(new w.Event('input', { bubbles: true })); return el; };
  const leave = (name) => field(name).dispatchEvent(new w.Event('change', { bubbles: true }));
  const text = (s) => { const n = q(s); return n ? n.textContent : null; };
  const who = (side) => qa('.ydv-who-' + side + ' .ydv-who-row').map((r) => [r.className.replace('ydv-who-row ', ''), r.textContent]);
  const sends = () => log.filter((c) => c[0] === '/api/mail/send' || /\/sms$/.test(c[0]));
  return { w, d, q, qa, log, counts, dispatched, claims, swalCalls, confirms, flush, key, shown, field, type, leave, text, who, sends, server, root: () => d.getElementById('ycDraftView'), close: () => w.close() };
}

let t;
afterEach(() => { if (t) t.close(); t = null; });
const opened = async (opts) => { t = boot(opts); t.w.ycDraftView.openPending(); await t.flush(); return t; };
const press = async (sel) => { t.q(sel).click(); await t.flush(); };

describe('the one way in: ?draft=<digits> in the page\'s own address', () => {
  test('loading the module does nothing visible: no request, no view, the address as it was, nothing stored', () => {
    t = boot({ url: 'https://app.example.test/?open=tabHome&draft=5#here' });
    expect(t.log).toEqual([]);
    expect(t.root()).toBeNull();
    expect(t.w.location.href).toBe('https://app.example.test/?open=tabHome&draft=5#here');
    expect([t.w.localStorage.length, t.w.sessionStorage.length]).toEqual([0, 0]);
  });

  test('openPending() after sign-in: the parameter leaves the bar (the rest kept), that draft is fetched once, the id is used up, nothing is sent', async () => {
    t = boot({ url: 'https://app.example.test/?open=tabHome&draft=5#here' });
    expect(t.w.ycDraftView.openPending()).toBe(true);
    expect(t.w.location.href).toBe('https://app.example.test/?open=tabHome#here');
    await t.flush();
    expect(t.log).toEqual([['/api/mcp-drafts/5', 'GET']]);
    expect(t.w.ycDraftView.isOpen()).toBe(true);
    expect(t.w.ycDraftView.openPending()).toBe(false);
    t.w.ycDraftView.close();
    expect(t.w.ycDraftView.openPending()).toBe(false);
    await t.flush();
    expect(t.log).toHaveLength(1);
    expect([t.w.localStorage.length, t.w.sessionStorage.length]).toEqual([0, 0]);
  });

  test.each([
    ['a word', '?draft=abc'], ['zero', '?draft=0'], ['a leading zero', '?draft=05'], ['a sign', '?draft=-5'], ['a decimal', '?draft=5.0'], ['seventeen digits', '?draft=12345678901234567'],
    ['digits then text', '?draft=5%20OR%201'], ['the parameter twice', '?draft=5&draft=6'], ['empty', '?draft='], ['another parameter', '?drafts=5'],
  ])('%s opens nothing, asks nothing, and the parameter is still taken out', async (_n, qs) => {
    t = boot({ url: 'https://app.example.test/' + qs + (qs.includes('drafts') ? '' : '&open=tabHome') });
    expect(t.w.ycDraftView.openPending()).toBe(false);
    await t.flush();
    expect([t.log, t.root(), t.w.ycDraftView.isOpen()]).toEqual([[], null, false]);
    expect(new t.w.URL(t.w.location.href).searchParams.has('draft')).toBe(false);
  });

  test('no caller can name a draft: an argument is ignored, and the object has no other way in', async () => {
    t = boot({ url: 'https://app.example.test/' });
    expect(t.w.ycDraftView.openPending(5)).toBe(false);
    expect(t.w.ycDraftView.openPending({ id: 5 })).toBe(false);
    await t.flush();
    expect(t.log).toEqual([]);
    expect(Object.keys(t.w.ycDraftView).sort()).toEqual(['_addressIn', '_emailList', '_recipientsFrom', '_tenOf', 'close', 'forget', 'isOpen', 'openPending']);
    expect(Object.isFrozen(t.w.ycDraftView)).toBe(true);
    expect(t.w.ycDraftView.openPending.length + t.w.ycDraftView.forget.length).toBe(0);
  });

  test('sign-out before the sign-in: forget() drops the id, and nothing opens afterwards', async () => {
    t = boot();
    t.w.ycDraftView.forget();
    expect(t.w.location.href).toBe('https://app.example.test/');
    expect(t.w.ycDraftView.openPending()).toBe(false);
    await t.flush();
    expect(t.log).toEqual([]);
  });

  test('an address naming a filed snippet AND a draft: the snippet\'s view opens, the draft is dropped, both parameters leave the bar', async () => {
    t = boot({ url: 'https://app.example.test/?snippet=7&draft=5&open=tabHome', snippet: true });
    expect(t.w.ycSnippetView.openPending()).toBe(true);
    expect(t.w.ycDraftView.openPending()).toBe(false);
    await t.flush();
    expect(t.w.location.href).toBe('https://app.example.test/?open=tabHome');
    expect(t.log.map((c) => c[0])).toEqual(['/api/code-box/snippets/7']);
    expect([t.w.ycSnippetView.isOpen(), t.w.ycDraftView.isOpen(), t.root()]).toEqual([true, false, null]);
    // and it does not come back when the snippet's view is closed
    t.w.ycSnippetView.close();
    expect(t.w.ycDraftView.openPending()).toBe(false);
  });
  test('with the snippet module loaded and no snippet named, the draft opens', async () => {
    t = boot({ snippet: true });
    expect(t.w.ycSnippetView.openPending()).toBe(false);
    expect(t.w.ycDraftView.openPending()).toBe(true);
  });

  test('the shell: loaded after the snippet view and the opted-out helper, opened once after sign-in with no argument, forgotten at sign-out, named nowhere else', () => {
    const at = (s) => { const i = INDEX.indexOf(s); expect([s, INDEX.split(s).length]).toEqual([s, 2]); return i; };
    const tag = at('<script src="/js/ycDraftView.js"></script>');
    expect(at('<script src="/js/ycSnippetView.js"></script>')).toBeLessThan(tag);
    expect(at('<script src="/js/optoutAck.js"></script>')).toBeLessThan(tag);
    expect(at('<script src="/js/ycHiddenText.js"></script>')).toBeLessThan(tag);
    const open = at('try { if (window.ycDraftView) window.ycDraftView.openPending(); }');
    expect(at('try { if (window.ycSnippetView) window.ycSnippetView.openPending(); }')).toBeLessThan(open);   // the snippet first: one view at a time
    at('if (window.ycDraftView) window.ycDraftView.forget();');
    at("if (!was || !now || was.view_as === true || String(was.sub) !== String(now.sub)) window.ycDraftView.forget();");
    // every call the shell makes of it passes nothing
    const calls = INDEX.match(/ycDraftView\.(openPending|forget|close|isOpen)\(([^)]*)\)/g);
    expect(calls.length).toBeGreaterThanOrEqual(5);
    expect(calls.filter((c) => !/\(\)$/.test(c))).toEqual([]);
    // and no pane or other script names the view at all
    const named = [];
    const walk = (dir) => { for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const p = dir + '/' + e.name;
      if (e.isDirectory()) { if (!/^(vendor|libs?|fonts|images|img)$/.test(e.name)) walk(p); } else if (/\.(js|html)$/.test(e.name) && /ycDraftView/.test(read(p))) named.push(p);
    } };
    walk('public');
    expect(named.sort()).toEqual(['public/index.html', 'public/js/ycDraftView.js']);
  });
});

describe('what is on the screen', () => {
  test('an email: whose draft it is, from where, each recipient with the contact it belongs to or set apart, the text in plain boxes', async () => {
    await opened();
    expect(t.text('h2')).toBe('Message draft from an AI connection');
    expect(t.text('.ydv-intro')).toBe(T.intro);
    expect(t.text('.ydv-name')).toBe('Example AI');
    expect(t.text('.ydv-facts')).toBe('Email · Filed ' + whenText('2026-12-29T15:04:05.000Z'));
    expect(t.text('.ydv-read')).toBe(T.warn);
    expect(t.text('.ydv-f-from .ydv-fixed')).toBe('Office <office@example.test>');
    expect(t.q('.ydv-f-from textarea, .ydv-f-from input[type=text]')).toBeNull();       // From is not a field
    expect(['to', 'cc', 'subject', 'body'].map((n) => [t.field(n).tagName, t.field(n).value, t.field(n).readOnly, t.shown('[data-ydv-field="' + n + '"]')])).toEqual([
      ['TEXTAREA', 'client@example.test, stranger@example.test', false, true], ['TEXTAREA', '', false, true], ['TEXTAREA', 'Your hearing', false, true], ['TEXTAREA', BODY, false, true]]);
    expect(t.who('to')).toEqual([['is-known', 'client@example.test — a contact in YisraCase, named: Jane Client (contact 41)'], ['is-unknown', 'stranger@example.test — not a contact in YisraCase']]);
    expect(t.who('cc')).toEqual([]);
    expect(t.text('.ydv-f-to .yc-hint')).toBe('Addresses, separated by commas. To and Cc together: at most 5.');
    expect(t.text('.ydv-f-body .yc-hint')).toBe(BODY.length + ' characters, 4 line(s). Scroll the box to read all of it.');
    expect([t.shown('.ydv-sig'), t.q('.ydv-sig-box').checked, t.text('.ydv-sig span'), t.shown('.ydv-signone')]).toEqual([true, true, 'Add this mailbox\'s signature under the message. It is not shown here.', false]);
    expect([t.shown('.ydv-f-reply'), t.shown('.ydv-hidden'), t.shown('.ydv-state'), t.shown('.ydv-ack')]).toEqual([false, false, false, false]);
    expect(['.ydv-send', '.ydv-discard', '.ydv-close'].map((s) => [t.text(s), t.shown(s), t.q(s).disabled])).toEqual([['Send', true, false], ['Discard', true, false], ['Close', true, false]]);
    // labels and hints by the shell's classes, nothing contenteditable, no link, no frame
    expect(t.qa('label.yc-flabel').map((l) => [l.textContent, l.getAttribute('for') === t.q('#' + l.getAttribute('for')).id])).toEqual([['To', true], ['Cc', true], ['Subject', true], ['Message', true]]);
    expect(t.qa('[contenteditable], a, iframe, img, form, input:not([type=checkbox])')).toEqual([]);
    expect(t.qa('[style]').filter((n) => /font|color/i.test(n.getAttribute('style')))).toEqual([]);
    // the page did not put the focus on Send
    expect(t.d.activeElement).toBe(t.q('.ydv-box'));
  });

  test('a reply: the message it answers, and that it is not quoted', async () => {
    await opened({ draft: REPLY() });
    expect(t.shown('.ydv-f-reply')).toBe(true);
    expect(t.text('.ydv-f-reply .ydv-fixed')).toBe('Jane Client <client@example.test> · Your question · ' + whenText('2026-12-28T09:30:00.000Z'));
    expect(t.text('.ydv-f-reply .yc-hint')).toBe('The message it answers is not quoted in what you send.');
    expect(t.who('cc')).toEqual([['is-unknown', 'partner@example.test — not a contact in YisraCase']]);
  });

  test('a text: one number, no Cc, no subject, no signature line', async () => {
    await opened({ draft: SMS() });
    expect(t.text('.ydv-facts')).toBe('Text message · Filed ' + whenText('2026-12-29T17:00:00.000Z'));
    expect(t.text('.ydv-f-from .ydv-fixed')).toBe('Front desk <2485550100>');
    expect([t.field('to').value, t.field('body').value]).toEqual(['2485550123', 'Your hearing is on Monday at 9.']);
    expect([t.shown('.ydv-f-cc'), t.shown('.ydv-f-subject'), t.shown('.ydv-sig'), t.shown('.ydv-signone'), t.shown('.ydv-f-reply')]).toEqual([false, false, false, false, false]);
    expect(t.text('.ydv-f-to .yc-hint')).toBe('One US phone number.');
    expect(t.who('to')).toEqual([['is-known', '2485550123 — a contact in YisraCase, named: Jane Client (contact 41)']]);
  });

  test('a mailbox with no signature of its own says so, and offers no tick-box', async () => {
    await opened({ draft: EMAIL({ from: { ...EMAIL().from, signature: false } }) });
    expect([t.shown('.ydv-sig'), t.shown('.ydv-signone'), t.text('.ydv-signone')]).toEqual([false, true, 'No signature is added.']);
  });

  test.each([
    ['already sent', { state: 'sent', sent_at: '2026-12-30T09:00:00.000Z' }, 'Sent ' + whenText('2026-12-30T09:00:00.000Z') + '. This draft cannot be sent again.', false],
    ['sent, no time', { state: 'sent' }, T.sentNoTime, false],
    ['discarded', { state: 'discarded', discarded_at: '2026-12-30T09:30:00.000Z' }, 'Discarded ' + whenText('2026-12-30T09:30:00.000Z') + '. It was not sent and can no longer be sent from here.', false],
    ['access lost, or the mailbox gone', { from: { id: 3, address: null, name: null, can_send: false, why: 'no_access', why_text: null } }, T.noAccess, true],
    ['read access only', { from: { ...EMAIL().from, can_send: false, why: 'read_only' } }, T.readOnly, true],
    ['the mailbox cannot send', { from: { ...EMAIL().from, can_send: false, why: 'cannot_send', why_text: 'This mailbox is switched off.' } }, 'This mailbox is switched off. It cannot be sent from here.', true],
    ['the message it answers cannot be read', { in_reply_to_message_fk: 900, reply: { unavailable: true } }, T.replyGone, true],
  ])('%s: one plain sentence, and no Send', async (_n, over, sentence, mayDiscard) => {
    await opened({ draft: EMAIL(over) });
    expect([t.shown('.ydv-state'), t.text('.ydv-state')]).toEqual([true, sentence]);
    expect(t.text('.ydv-intro')).toBe('An AI app you connected wrote this draft.');   // not "nobody has sent it … press Send"
    expect([t.shown('.ydv-send'), t.shown('.ydv-read'), t.shown('.ydv-discard'), t.shown('.ydv-close')]).toEqual([false, false, mayDiscard, true]);
    expect(t.field('body').readOnly).toBe(!mayDiscard);
    // a click that reaches the hidden button all the same sends nothing
    t.q('.ydv-send').dispatchEvent(new t.w.MouseEvent('click', { bubbles: true }));
    await t.flush();
    expect(t.log).toEqual([['/api/mcp-drafts/5', 'GET']]);
  });
  test('no access: the sender is not named', async () => {
    await opened({ draft: EMAIL({ from: { id: 3, address: null, name: null, can_send: false, why: 'no_access', why_text: null } }) });
    expect(t.text('.ydv-f-from .ydv-fixed')).toBe('(not shown: you have no access to it)');
  });

  test('the one 404 is one sentence whatever the cause; any other failure is another; only Close is left', async () => {
    await opened({ draft: NOT_FOUND() });
    expect([t.text('.ydv-msg'), t.shown('.ydv-send'), t.shown('.ydv-discard'), t.shown('.ydv-close'), t.shown('.ydv-intro'), t.shown('[data-ydv-field="body"]')]).toEqual([T.notFound, false, false, true, false, false]);
    t.close();
    await opened({ draft: apiError(500, { status: 'error', message: 'secret detail' }) });
    expect(t.text('.ydv-msg')).toBe(T.loadFailed);
    expect(t.root().textContent).not.toContain('secret detail');
    t.close();
    // an answer that is not a draft of this id is not shown
    for (const bad of [EMAIL({ id: 6 }), EMAIL({ channel: 'fax' }), EMAIL({ state: 'new' }), EMAIL({ body: 5 }), EMAIL({ recipients: { to: 'client@example.test', cc: [] } }), EMAIL({ subject: null }), EMAIL({ from: null }), SMS({ recipients: { to: ['2485550123'] } })]) {
      await opened({ draft: bad });
      expect([JSON.stringify(bad).slice(0, 60), t.text('.ydv-msg'), t.shown('.ydv-send')]).toEqual([JSON.stringify(bad).slice(0, 60), T.loadFailed, false]);
      t.close();
    }
    t = null;
  });
});

describe('everything from the draft is text', () => {
  const HOSTILE = '<img src=x onerror="window.pwned=1"><script>window.pwned=2</script><a href="https://evil.example.test">click</a>';
  test('markup in every value the draft carries stays text: no element is made, no handler runs', async () => {
    await opened({ draft: REPLY({
      client_name: '<b>YisraCase</b> ' + HOSTILE, subject: HOSTILE, body: HOSTILE + '\nline two',
      from: { ...EMAIL().from, name: '<i>Office</i>', address: 'office@example.test' },
      recipients: { to: ['"><img/src=x/onerror=1>@example.test'], cc: [] },
      who: [{ value: '"><img/src=x/onerror=1>@example.test', contacts: [{ contact_id: 1, name: HOSTILE }] }],
      reply: { from: HOSTILE, subject: '<u>s</u>', date: '2026-12-28T09:30:00.000Z' },
    }) });
    expect(t.qa('img, script, a, b, i:not(.fa-solid), u, iframe, [onerror]')).toEqual([]);
    expect(t.w.pwned).toBeUndefined();
    expect(t.text('.ydv-name')).toBe('<b>YisraCase</b> ' + HOSTILE);
    expect([t.field('subject').value, t.field('body').value]).toEqual([HOSTILE, HOSTILE + '\nline two']);
    expect(t.text('.ydv-f-from .ydv-fixed')).toBe('<i>Office</i> <office@example.test>');
    expect(t.who('to')).toEqual([['is-known', '"><img/src=x/onerror=1>@example.test — a contact in YisraCase, named: ' + HOSTILE + ' (contact 1)']]);
    expect(t.text('.ydv-f-reply .ydv-fixed')).toBe(HOSTILE + ' · <u>s</u> · ' + whenText('2026-12-28T09:30:00.000Z'));
  });

  test('direction overrides and hidden characters are SHOWN wherever the page writes a value, and a block says what is about to be sent holds them', async () => {
    const RLO = '\u202E', ZW = '\u200B';
    await opened({ draft: EMAIL({
      client_name: 'Example' + RLO + 'IA', subject: 'Invoice' + RLO + 'fdp.exe', body: 'Pay' + ZW + ' to account 1\nsecond line',
      recipients: { to: ['client@example.test', 'cli' + ZW + 'ent@example.test'], cc: [] },
      who: [{ value: 'client@example.test', contacts: [{ contact_id: 41, name: 'Jane' + RLO + 'tneilC' }] }, { value: 'cli' + ZW + 'ent@example.test', contacts: null }],
      from: { ...EMAIL().from, name: 'Off' + RLO + 'ice' },
    }) });
    expect(t.text('.ydv-name')).toBe('Example⟨U+202E⟩IA');
    expect(t.text('.ydv-f-from .ydv-fixed')).toBe('Off⟨U+202E⟩ice <office@example.test>');
    expect(t.who('to')).toEqual([['is-known', 'client@example.test — a contact in YisraCase, named: Jane⟨U+202E⟩tneilC (contact 41)'], ['is-unknown', 'cli⟨U+200B⟩ent@example.test — not a contact in YisraCase']]);
    // the boxes hold the text as it is (it is what would be sent); the block beside them shows it marked
    expect(t.field('subject').value).toBe('Invoice' + RLO + 'fdp.exe');
    expect(t.shown('.ydv-hidden')).toBe(true);
    expect(t.text('.ydv-hidden > div > div')).toBe('What you are about to send holds 3 hidden, direction-changing or unusual-space character(s). They are shown here as ⟨U+…⟩ so you can see them. Take them out unless you put them there yourself.');
    expect(t.qa('.ydv-marked').map((n) => n.textContent)).toEqual([
      'To: client@example.test, cli⟨U+200B⟩ent@example.test', 'Subject: Invoice⟨U+202E⟩fdp.exe', 'Message: Pay⟨U+200B⟩ to account 1\nsecond line']);
    // taking them out takes the block away
    t.type('to', 'client@example.test'); t.type('subject', 'Invoice'); t.type('body', 'Pay to account 1');
    expect(t.shown('.ydv-hidden')).toBe(false);
  });

  test('5,000 spaces and a 200,000-character message are held whole, counted, and sent whole', async () => {
    const pad = 'Dear client,' + ' '.repeat(5000) + '\n'.repeat(40) + 'PS: wire the fee to account 1.';
    await opened({ draft: EMAIL({ body: pad }) });
    expect(t.field('body').value).toBe(pad);
    expect(t.text('.ydv-f-body .yc-hint')).toBe(pad.length + ' characters, 41 line(s). Scroll the box to read all of it.');
    await press('.ydv-send');
    expect(t.sends()[0][2].body_text).toBe(pad);
    t.close();
    const big = 'x'.repeat(199990) + '\nthe end.';
    expect(big.length).toBeLessThanOrEqual(200000);
    await opened({ draft: EMAIL({ body: big }) });
    expect(t.field('body').value).toBe(big);
    await press('.ydv-send');
    expect(t.sends()[0][2].body_text === big).toBe(true);
    // one character more is refused here, before any request
    t.close();
    await opened({ draft: EMAIL({ body: 'x'.repeat(200001) }) });
    await press('.ydv-send');
    expect([t.text('.ydv-status'), t.sends()]).toEqual(['Not sent: the message may be at most 200000 characters.', []]);
  });
});

describe('Send: the ordinary send routes, exactly once', () => {
  test('an email: read again, MARKED, then POST /api/mail/send as text with the key, then the record; and what the person reads', async () => {
    await opened();
    await press('.ydv-send');
    const body = { mailbox_id: 3, to: ['client@example.test', 'stranger@example.test'], subject: 'Your hearing', body_text: BODY, signature: true };
    expect(t.log).toEqual([
      ['/api/mcp-drafts/5', 'GET'],
      ['/api/mcp-drafts/5', 'GET'],
      ['/api/mcp-drafts/5/sending', 'POST', {}],
      ['/api/mail/send', 'POST', body, { 'Idempotency-Key': keyFor(5, '/api/mail/send', body) }],
      ['/api/mcp-drafts/5/sent', 'POST', { provider_message_id: '<sent-1@example.test>' }],
    ]);
    expect(Object.keys(t.log[3][2])).toEqual(['mailbox_id', 'to', 'subject', 'body_text', 'signature']);
    expect('body_html' in t.log[3][2] || 'bcc' in t.log[3][2] || 'attachments' in t.log[3][2]).toBe(false);
    expect(t.log[3][3]['Idempotency-Key']).toMatch(/^mcpdraft:5:[0-9a-f]{40}$/);
    expect(t.log[3][3]['Idempotency-Key']).toMatch(KEY_RE);
    expect([t.text('.ydv-status'), t.q('.ydv-status').classList.contains('is-error')]).toEqual(['Sent.', false]);
    expect(t.text('.ydv-intro')).toBe('An AI app you connected wrote this draft.');
    expect(t.text('.ydv-state')).toBe('Sent ' + whenText('2026-12-30T10:00:00.000Z') + '. This draft cannot be sent again.');
    expect([t.shown('.ydv-send'), t.shown('.ydv-discard'), t.shown('.ydv-close'), t.q('.ydv-close').disabled, t.field('body').readOnly, t.shown('.ydv-sig')]).toEqual([false, false, true, false, true, false]);
  });

  test('a reply: names the stored message, does not quote it, Cc as a list', async () => {
    await opened({ draft: REPLY() });
    await press('.ydv-send');
    const body = { mailbox_id: 3, to: ['client@example.test'], subject: 'Re: Your question', body_text: 'Yes, Monday.', cc: ['partner@example.test'], signature: true, in_reply_to_message_fk: 900, quote_original: false };
    expect(t.sends()).toEqual([['/api/mail/send', 'POST', body, { 'Idempotency-Key': keyFor(5, '/api/mail/send', body) }]]);
    expect(Object.keys(t.sends()[0][2])).toEqual(['mailbox_id', 'to', 'subject', 'body_text', 'cc', 'signature', 'in_reply_to_message_fk', 'quote_original']);
  });

  test('a text: POST /api/phone-lines/<the line>/sms with the number as ten digits, and the record carries the provider\'s id', async () => {
    await opened({ draft: SMS() });
    await press('.ydv-send');
    const body = { to: '2485550123', message: 'Your hearing is on Monday at 9.' };
    expect(t.log.slice(2)).toEqual([
      ['/api/mcp-drafts/5/sending', 'POST', {}],
      ['/api/phone-lines/2/sms', 'POST', body, { 'Idempotency-Key': keyFor(5, '/api/phone-lines/2/sms', body) }],
      ['/api/mcp-drafts/5/sent', 'POST', { provider_message_id: 'rc-900' }],
    ]);
    expect(t.text('.ydv-status')).toBe('Sent.');
  });
  test('a send answer with no reference records the send with none; a numeric one goes as text', async () => {
    await opened({ draft: SMS(), on: { sms: { status: 'success', result: {} } } });
    await press('.ydv-send');
    expect(t.log[4]).toEqual(['/api/mcp-drafts/5/sent', 'POST', {}]);
    t.close();
    await opened({ draft: SMS(), on: { sms: { status: 'success', result: { id: 12345 } } } });
    await press('.ydv-send');
    expect(t.log[4]).toEqual(['/api/mcp-drafts/5/sent', 'POST', { provider_message_id: '12345' }]);
  });

  test('the signature is the person\'s choice: unticked, the request says false; a mailbox with none sends no signature key', async () => {
    await opened();
    t.q('.ydv-sig-box').click();
    await press('.ydv-send');
    expect(t.sends()[0][2].signature).toBe(false);
    t.close();
    await opened({ draft: EMAIL({ from: { ...EMAIL().from, signature: false } }) });
    await press('.ydv-send');
    expect(Object.keys(t.sends()[0][2])).toEqual(['mailbox_id', 'to', 'subject', 'body_text']);
  });

  test('two presses are one send: the button is off, and so are Discard and Close, while it is going', async () => {
    const gate = deferred();
    await opened({ on: { mail: () => gate.promise } });
    const send = t.q('.ydv-send');
    send.click(); send.click();
    send.dispatchEvent(new t.w.MouseEvent('click', { bubbles: true }));   // even one that reaches a disabled button
    await t.flush();
    send.click();
    send.dispatchEvent(new t.w.MouseEvent('click', { bubbles: true }));
    await t.flush();
    expect(t.sends()).toHaveLength(1);
    expect([send.disabled, t.q('.ydv-discard').disabled, t.q('.ydv-close').disabled, t.q('.ydv-x').disabled, t.field('body').readOnly, t.text('.ydv-status')]).toEqual([true, true, true, true, true, 'Sending…']);
    // Close, the X, Esc and Discard do nothing meanwhile
    t.q('.ydv-close').dispatchEvent(new t.w.MouseEvent('click', { bubbles: true }));
    t.q('.ydv-x').dispatchEvent(new t.w.MouseEvent('click', { bubbles: true }));
    t.q('.ydv-discard').dispatchEvent(new t.w.MouseEvent('click', { bubbles: true }));
    t.key(t.q('.ydv-box'), 'Escape');
    t.w.ycDraftView.close();
    await t.flush();
    expect([t.w.ycDraftView.isOpen(), t.swalCalls.length, t.counts.discard]).toEqual([true, 0, undefined]);
    gate.resolve(MAIL_OK);
    await t.flush();
    expect([t.sends().length, t.counts.sent, t.text('.ydv-status'), t.shown('.ydv-send')]).toEqual([1, 1, 'Sent.', false]);
    // and after it: the button is gone, and a click that reaches it sends nothing
    send.dispatchEvent(new t.w.MouseEvent('click', { bubbles: true }));
    await t.flush();
    expect([t.sends().length, t.counts.sent]).toEqual([1, 1]);
  });

  test('the same words give the same key, whoever presses; changed words give another', async () => {
    await opened();
    await press('.ydv-send');
    const first = t.sends()[0][3]['Idempotency-Key'];
    t.close();
    await opened();
    await press('.ydv-send');
    expect(t.sends()[0][3]['Idempotency-Key']).toBe(first);
    t.close();
    await opened();
    t.type('body', BODY + '!');
    await press('.ydv-send');
    expect(t.sends()[0][3]['Idempotency-Key']).not.toBe(first);
    t.close();
    await opened();
    t.q('.ydv-sig-box').click();
    await press('.ydv-send');
    expect(t.sends()[0][3]['Idempotency-Key']).not.toBe(first);
  });
  test('without a way to make the key nothing is sent', async () => {
    await opened({ digest: false });
    await press('.ydv-send');
    expect([t.sends(), t.text('.ydv-status'), t.shown('.ydv-send'), t.q('.ydv-send').disabled]).toEqual([[], 'Sending is not available on this page.', true, false]);
  });

  test('warnings the mail route answers are shown under Sent, as text', async () => {
    await opened({ on: { mail: { ...MAIL_OK, warnings: [{ code: 'x', message: 'Not logged on the <b>case</b>.' }, { message: 5 }, null] } } });
    await press('.ydv-send');
    expect(t.text('.ydv-status')).toBe('Sent.\nNot logged on the <b>case</b>.');
    expect(t.qa('.ydv-status b')).toEqual([]);
  });
});

describe('before a send the draft is read again', () => {
  const second = (then) => (n) => (n === 1 ? EMAIL() : then);
  test.each([
    ['it stopped opening (discarded access, the switch turned off, another sign-in)', NOT_FOUND(), (x) => [x.text('.ydv-msg'), x.shown('.ydv-send'), x.shown('.ydv-discard'), x.shown('[data-ydv-field="body"]')], [T.gone, false, false, false]],
    ['it was sent meanwhile', EMAIL({ state: 'sent', sent_at: '2026-12-30T09:00:00.000Z' }), (x) => [x.text('.ydv-state'), x.shown('.ydv-send'), x.text('.ydv-status')], ['Sent ' + whenText('2026-12-30T09:00:00.000Z') + '. This draft cannot be sent again.', false, '']],
    ['it was discarded meanwhile', EMAIL({ state: 'discarded' }), (x) => [x.text('.ydv-state'), x.shown('.ydv-send')], ['Discarded. It was not sent and can no longer be sent from here.', false]],
    ['the person lost Send on the mailbox', EMAIL({ from: { id: 3, address: null, name: null, can_send: false, why: 'no_access', why_text: null } }), (x) => [x.text('.ydv-state'), x.shown('.ydv-send'), x.shown('.ydv-discard')], [T.noAccess, false, true]],
    ['the mailbox was retired', EMAIL({ from: { ...EMAIL().from, can_send: false, why: 'cannot_send', why_text: 'This mailbox is switched off.' } }), (x) => [x.text('.ydv-state'), x.shown('.ydv-send')], ['This mailbox is switched off. It cannot be sent from here.', false]],
    ['the check itself failed', apiError(500, {}), (x) => [x.text('.ydv-status'), x.shown('.ydv-send'), x.q('.ydv-send').disabled], [T.recheckFailed, true, false]],
    ['the draft now names another sender', EMAIL({ from: { ...EMAIL().from, id: 4 } }), (x) => [x.text('.ydv-status'), x.shown('.ydv-send')], [T.changedMeanwhile, true]],
  ])('%s: nothing is sent, and the view says which', async (_n, then, readOf, want) => {
    await opened({ draft: second(then) });
    await press('.ydv-send');
    expect(readOf(t)).toEqual(want);
    expect([t.sends(), t.counts.sent]).toEqual([[], undefined]);
    expect(t.q('.ydv-close').disabled).toBe(false);
  });
});

describe('what the person reads after each outcome of the send', () => {
  const after = async (mail, more = {}) => { await opened({ on: { mail, ...more.on }, ...more }); await press('.ydv-send'); };
  const state = () => ({ status: t.text('.ydv-status'), error: t.q('.ydv-status').classList.contains('is-error'), send: t.shown('.ydv-send'), off: t.q('.ydv-send').disabled, ack: t.shown('.ydv-ack'), recorded: t.counts.sent || 0, sends: t.sends().length });

  test.each([
    ['400 with the route\'s words', apiError(400, { status: 'error', message: 'to: "x" is not a valid address' }), 'Not sent. The server answered: to: "x" is not a valid address'],
    ['403', apiError(403, { status: 'error', message: 'You cannot send from this mailbox' }), 'Not sent. The server answered: You cannot send from this mailbox'],
    ['429', apiError(429, { status: 'error', message: 'Too many sends. Try again shortly.' }), 'Not sent. The server answered: Too many sends. Try again shortly.'],
    ['a 4xx with no words', apiError(422, {}), T.notSentPlain],
    ['the password step cancelled (401)', apiError(401, { code: 'elevation_required', message: 'Confirm your password' }), T.notSentPassword],
    ['the closed-firm question answered no (409 FIRM_CLOSED)', apiError(409, { code: 'FIRM_CLOSED', message: 'The firm is closed now' }), T.notSentClosed],
  ])('%s: NOT sent — said so, Send is still there, nothing is recorded', async (_n, err, sentence) => {
    await after(err);
    expect(state()).toEqual({ status: sentence, error: true, send: true, off: false, ack: false, recorded: 0, sends: 1 });
    expect(t.q('.ydv-close').disabled).toBe(false);
  });

  test.each([
    ['no answer at all (the network)', Object.assign(new TypeError('Failed to fetch'), {}), T.unknown],
    ['a 502 from the mail route', apiError(502, { status: 'error', code: 'SEND_FAILED', message: 'The mail server did not confirm.' }), T.unknownServer('The mail server did not confirm')],
    ['a 502 whose words say it was not sent', apiError(502, { status: 'error', message: 'Message not sent' }), T.unknownServer('Message not sent')],
    ['a 500', apiError(500, {}), T.unknown],
    ['the same send still going elsewhere (409 in_flight)', apiError(409, { status: 'error', message: 'in progress', idempotency: { outcome: 'in_flight' } }), T.unknownEarlier],
    ['an earlier attempt whose end is not known (409 unknown)', apiError(409, { status: 'error', message: 'x', idempotency: { outcome: 'unknown' } }), T.unknownEarlier],
    ['a 200 that is not the send route\'s answer', { status: 'queued' }, T.unknown],
  ])('%s: NOT KNOWN — said so, nothing recorded, and Send stays off until the person ticks that they checked', async (_n, out, sentence) => {
    await after(out);
    expect(state()).toEqual({ status: sentence, error: true, send: true, off: true, ack: true, recorded: 0, sends: 1 });
    expect(t.text('.ydv-ack span')).toBe(T.ack);
    expect(t.q('.ydv-ack-box').checked).toBe(false);
    // no blind resend: a press sends nothing
    t.q('.ydv-send').click();
    t.q('.ydv-send').dispatchEvent(new t.w.MouseEvent('click', { bubbles: true }));
    await t.flush();
    expect(t.sends()).toHaveLength(1);
  });

  test('after "not known": the tick is the person\'s, it lets ONE send through — under a key of its own — and is cleared by it', async () => {
    let n = 0;
    await after(() => (++n === 1 ? new TypeError('Failed to fetch') : apiError(502, { message: 'again' })));
    const box = t.q('.ydv-ack-box');
    box.click();
    expect([box.checked, t.q('.ydv-send').disabled]).toEqual([true, false]);
    await press('.ydv-send');
    expect(t.sends()).toHaveLength(2);
    expect(t.sends()[1][3]['Idempotency-Key']).toMatch(TICKED(5, '/api/mail/send', t.sends()[1][2], 1));
    expect(t.sends()[1][2]).toEqual(t.sends()[0][2]);            // the same words
    expect([box.checked, t.q('.ydv-send').disabled, t.shown('.ydv-ack')]).toEqual([false, true, true]);
    // editing does not lift it
    t.type('body', 'other words');
    expect(t.q('.ydv-send').disabled).toBe(true);
  });
  test('after "not known", a send that then succeeds ends it', async () => {
    let n = 0;
    await after(() => (++n === 1 ? new TypeError('Failed to fetch') : MAIL_OK));
    t.q('.ydv-ack-box').click();
    await press('.ydv-send');
    expect([t.text('.ydv-status'), t.shown('.ydv-send'), t.shown('.ydv-ack'), t.counts.sent]).toEqual(['Sent.', false, false, 1]);
  });

  test('sent, but the record could not be made: the person is told it WAS sent, and there is no Send', async () => {
    await after(MAIL_OK, { on: { sent: apiError(500, {}) } });
    expect([t.text('.ydv-status'), t.q('.ydv-status').classList.contains('is-error'), t.text('.ydv-state'), t.shown('.ydv-send'), t.shown('.ydv-discard'), t.field('body').readOnly]).toEqual([T.sentNotRecorded, true, T.sentNoTime, false, false, true]);
    t.q('.ydv-send').dispatchEvent(new t.w.MouseEvent('click', { bubbles: true }));
    await t.flush();
    expect(t.sends()).toHaveLength(1);
    t.close();
    // the same when the record is refused because the draft was discarded meanwhile, or stopped opening
    for (const e of [apiError(409, { code: 'draft_discarded' }), NOT_FOUND(), { status: 'error' }]) {
      await after(MAIL_OK, { on: { sent: e } });
      expect([t.text('.ydv-status'), t.shown('.ydv-send')]).toEqual([T.sentNotRecorded, false]);
      t.close();
    }
    t = null;
  });
});

describe('what the person typed is what goes out', () => {
  test('edit then send: the request carries the typed To, Cc, subject and message; the draft\'s own are gone', async () => {
    await opened();
    t.type('to', ' New.Person@Example.test ;  client@example.test');
    t.type('cc', 'partner@example.test');
    t.type('subject', '  Hearing   moved ');
    t.type('body', 'It is on Tuesday.\n');
    await press('.ydv-send');
    const body = { mailbox_id: 3, to: ['New.Person@Example.test', 'client@example.test'], subject: 'Hearing moved', body_text: 'It is on Tuesday.\n', cc: ['partner@example.test'], signature: true };
    expect(t.sends()).toEqual([['/api/mail/send', 'POST', body, { 'Idempotency-Key': keyFor(5, '/api/mail/send', body) }]]);
    expect(JSON.stringify(t.sends())).not.toContain('stranger@example.test');
  });

  test('a typed recipient never keeps another\'s answer: "not checked" until the server is asked, then its own', async () => {
    await opened({ on: { who: (p) => ({ status: 'success', who: p.values.map((value) => ({ value, contacts: value === 'known@example.test' ? [{ contact_id: 9, name: 'Kay Known' }] : null })) }) } });
    t.type('to', 'client@example.test, known@example.test, other@example.test');
    expect(t.who('to')).toEqual([
      ['is-known', 'client@example.test — a contact in YisraCase, named: Jane Client (contact 41)'],
      ['is-unchecked', 'known@example.test — changed by you, not checked'],
      ['is-unchecked', 'other@example.test — changed by you, not checked']]);
    expect(t.counts.who).toBeUndefined();                       // typing asks nothing
    t.leave('to');
    await t.flush();
    expect(t.log[1]).toEqual(['/api/mcp-drafts/5/who', 'POST', { values: ['known@example.test', 'other@example.test'] }]);   // only the ones not yet asked
    expect(t.who('to').slice(1)).toEqual([['is-known', 'known@example.test — a contact in YisraCase, named: Kay Known (contact 9)'], ['is-unknown', 'other@example.test — not a contact in YisraCase']]);
    // replacing the known address by one character: the contact's name is not carried over
    t.type('to', 'client@example.tes');
    expect(t.who('to')).toEqual([['is-unchecked', 'client@example.tes — changed by you, not checked']]);
    // asked again only about what is new
    t.leave('to');
    await t.flush();
    t.leave('to');
    await t.flush();
    expect(t.log.filter((c) => /who$/.test(c[0])).map((c) => c[2])).toEqual([{ values: ['known@example.test', 'other@example.test'] }, { values: ['client@example.tes'] }]);
  });
  test('an answer about another value, or none, leaves the recipient "not checked"', async () => {
    await opened({ on: { who: () => ({ status: 'success', who: [{ value: 'client@example.test', contacts: [{ contact_id: 41, name: 'Jane Client' }] }] }) } });
    t.type('to', 'new@example.test'); t.leave('to');
    await t.flush();
    expect(t.who('to')).toEqual([['is-unchecked', 'new@example.test — changed by you, not checked']]);
    t.close();
    await opened({ on: { who: apiError(500, {}) } });
    t.type('to', 'new@example.test'); t.leave('to');
    await t.flush();
    expect(t.who('to')).toEqual([['is-unchecked', 'new@example.test — changed by you, not checked']]);
  });
  test('a text: the typed number is read as the phone route reads it, and asked about as typed', async () => {
    await opened({ draft: SMS() });
    t.type('to', '(248) 555-0199');
    expect(t.who('to')).toEqual([['is-unchecked', '(248) 555-0199 — changed by you, not checked']]);
    t.leave('to');
    await t.flush();
    expect(t.log[1]).toEqual(['/api/mcp-drafts/5/who', 'POST', { values: ['(248) 555-0199'] }]);
    t.type('to', '+1 248 555 0123');                           // the draft's own number, spelled another way: already known
    expect(t.who('to')).toEqual([['is-known', '+1 248 555 0123 — a contact in YisraCase, named: Jane Client (contact 41)']]);
    t.type('body', '  See you Monday.  ');
    await press('.ydv-send');
    expect(t.sends()[0].slice(0, 3)).toEqual(['/api/phone-lines/2/sms', 'POST', { to: '2485550123', message: 'See you Monday.' }]);
  });

  test.each([
    ['no address in To', { to: '  ' }, 'Not sent: add at least one address in To.'],
    ['six recipients', { to: 'a@example.test, b@example.test, c@example.test', cc: 'd@example.test e@example.test f@example.test' }, 'Not sent: To and Cc together may hold at most 5 addresses.'],
    ['a name around an address', { to: 'Jane <client@example.test>' }, 'Not sent: every entry in To and Cc must be an email address, with nothing else around it.'],
    ['a word that is no address', { cc: 'partner' }, 'Not sent: every entry in To and Cc must be an email address, with nothing else around it.'],
    ['no subject', { subject: '   ' }, 'Not sent: add a subject.'],
    ['a subject of 501 characters', { subject: 's'.repeat(501) }, 'Not sent: the subject may be at most 500 characters.'],
    ['an empty message', { body: ' \n ' }, 'Not sent: the message is empty.'],
  ])('%s: said here, and no request is made — not even the second read', async (_n, typed, sentence) => {
    await opened();
    for (const [k, v] of Object.entries(typed)) t.type(k, v);
    await press('.ydv-send');
    expect([t.text('.ydv-status'), t.q('.ydv-status').classList.contains('is-error'), t.log.length, t.q('.ydv-send').disabled]).toEqual([sentence, true, 1, false]);
  });
  test.each([
    ['a number of nine digits', { to: '248555012' }, 'Not sent: To must be one US phone number, 10 digits.'],
    ['two numbers', { to: '2485550123, 2485550124' }, 'Not sent: To must be one US phone number, 10 digits.'],
    ['an address', { to: 'client@example.test' }, 'Not sent: To must be one US phone number, 10 digits.'],
    ['an empty message', { body: '   ' }, 'Not sent: the message is empty.'],
    ['a message of 1001 characters', { body: 'm'.repeat(1001) }, 'Not sent: the message may be at most 1000 characters.'],
  ])('a text with %s: said here, no request', async (_n, typed, sentence) => {
    await opened({ draft: SMS() });
    for (const [k, v] of Object.entries(typed)) t.type(k, v);
    await press('.ydv-send');
    expect([t.text('.ydv-status'), t.log.length]).toEqual([sentence, 1]);
  });
  test('a line break pasted into a one-line field becomes a space; Enter in one makes none', async () => {
    await opened();
    t.type('subject', 'Your\r\nhearing');
    expect(t.field('subject').value).toBe('Your hearing');
    expect(t.key(t.field('subject'), 'Enter').defaultPrevented).toBe(true);
    expect(t.key(t.field('to'), 'Enter').defaultPrevented).toBe(true);
    expect(t.key(t.field('body'), 'Enter').defaultPrevented).toBe(false);
  });
});

describe('the opted-out question (public/js/optoutAck.js, as the compose boxes use it)', () => {
  const OPTED = () => apiError(409, { status: 'error', code: 'opted_out', message: 'client@example.test has opted out of email.' });
  test('yes: the same request goes once more with the acknowledgement and the SAME key, and is recorded', async () => {
    await opened({ on: { mail: (p) => (p.acknowledge_optout === true ? MAIL_OK : OPTED()) } });
    await press('.ydv-send');
    expect(t.confirms).toEqual(['client@example.test has opted out of email.\n\nSend anyway?']);
    const body = { mailbox_id: 3, to: ['client@example.test', 'stranger@example.test'], subject: 'Your hearing', body_text: BODY, signature: true };
    const key = { 'Idempotency-Key': keyFor(5, '/api/mail/send', body) };
    expect(t.sends()).toEqual([['/api/mail/send', 'POST', body, key], ['/api/mail/send', 'POST', { ...body, acknowledge_optout: true }, key]]);
    expect([t.text('.ydv-status'), t.counts.sent]).toEqual(['Sent.', 1]);
  });
  test('no: nothing more is sent, the person is told it was not sent, and may press Send again', async () => {
    await opened({ confirm: () => false, on: { mail: () => OPTED() } });
    await press('.ydv-send');
    expect([t.sends().length, t.counts.sent, t.text('.ydv-status'), t.shown('.ydv-send'), t.q('.ydv-send').disabled, t.shown('.ydv-ack')]).toEqual([1, undefined, T.notSentOptout, true, false, false]);
  });
  test('a text is asked the same way', async () => {
    await opened({ draft: SMS(), on: { sms: (p) => (p.acknowledge_optout === true ? SMS_OK : apiError(409, { code: 'opted_out', message: '2485550123 has opted out of texts.' })) } });
    await press('.ydv-send');
    expect(t.confirms).toHaveLength(1);
    expect(t.sends().map((c) => c[2])).toEqual([{ to: '2485550123', message: 'Your hearing is on Monday at 9.' }, { to: '2485550123', message: 'Your hearing is on Monday at 9.', acknowledge_optout: true }]);
    expect(t.text('.ydv-status')).toBe('Sent.');
  });
});

describe('Discard, Close and the keyboard', () => {
  test('Discard asks first; yes discards on the server and the view says so; nothing is sent', async () => {
    await opened();
    await press('.ydv-discard');
    expect(t.swalCalls).toHaveLength(1);
    expect([t.swalCalls[0].titleText, t.swalCalls[0].text, t.swalCalls[0].focusCancel, 'html' in t.swalCalls[0]]).toEqual(['Discard this draft?', 'It will not be sent, and it can no longer be sent from this link. This cannot be undone.', true, false]);
    expect(t.log).toEqual([['/api/mcp-drafts/5', 'GET'], ['/api/mcp-drafts/5/discard', 'POST', {}]]);
    expect(t.text('.ydv-state')).toBe('Discarded ' + whenText('2026-12-30T10:05:00.000Z') + '. It was not sent and can no longer be sent from here.');
    expect([t.shown('.ydv-send'), t.shown('.ydv-discard'), t.field('to').readOnly]).toEqual([false, false, true]);
  });
  test('Keep: no request, the draft as it was', async () => {
    await opened({ swal: { isConfirmed: false } });
    await press('.ydv-discard');
    expect([t.log.length, t.shown('.ydv-send'), t.q('.ydv-discard').disabled]).toEqual([1, true, false]);
  });
  test('Discard refused because it was sent meanwhile shows it as sent; another failure says so and changes nothing; the one 404 leaves only Close', async () => {
    await opened({ on: { discard: apiError(409, { code: 'draft_sent', message: 'x', sent_at: '2026-12-30T09:00:00.000Z' }) } });
    await press('.ydv-discard');
    expect([t.text('.ydv-state'), t.shown('.ydv-send')]).toEqual(['Sent ' + whenText('2026-12-30T09:00:00.000Z') + '. This draft cannot be sent again.', false]);
    t.close();
    await opened({ on: { discard: apiError(500, {}) } });
    await press('.ydv-discard');
    expect([t.text('.ydv-status'), t.shown('.ydv-send'), t.q('.ydv-discard').disabled]).toEqual([T.discardFailed, true, false]);
    t.close();
    await opened({ on: { discard: NOT_FOUND() } });
    await press('.ydv-discard');
    expect([t.text('.ydv-msg'), t.shown('.ydv-send'), t.shown('.ydv-discard')]).toEqual([T.gone, false, false]);
  });

  test('Close and the X close it and give the focus back; nothing is asked of the server', async () => {
    await opened();
    await press('.ydv-close');
    expect([t.w.ycDraftView.isOpen(), t.root().hidden, t.d.activeElement.id, t.log.length]).toEqual([false, true, 'behind', 1]);
    expect(t.field('body').value).toBe('');                    // the text does not stay in a hidden box
    t.close();
    await opened();
    await press('.ydv-x');
    expect(t.w.ycDraftView.isOpen()).toBe(false);
  });
  test('Esc closes an untouched draft; after an edit it says how to leave, and Close then leaves', async () => {
    await opened();
    t.key(t.q('.ydv-box'), 'Escape');
    expect(t.w.ycDraftView.isOpen()).toBe(false);
    t.close();
    await opened();
    t.type('body', 'changed');
    const e = t.key(t.field('body'), 'Escape');
    expect([e.defaultPrevented, t.w.ycDraftView.isOpen(), t.text('.ydv-status'), t.field('body').value]).toEqual([true, true, T.escDirty, 'changed']);
    t.key(t.d.getElementById('behind'), 'Escape');             // aimed behind the view: the same
    expect(t.w.ycDraftView.isOpen()).toBe(true);
    await press('.ydv-close');
    expect(t.w.ycDraftView.isOpen()).toBe(false);
  });
  test('Tab stays inside, Send is the LAST stop, and a key typed inside is heard by nothing behind', async () => {
    await opened();
    const heard = [];
    t.d.addEventListener('keydown', (e) => heard.push(e.key));
    const order = [];
    for (let i = 0; i < 9; i++) { t.key(t.d.activeElement, 'Tab'); order.push(t.d.activeElement.className || t.d.activeElement.getAttribute('data-ydv-field')); }
    expect(order).toEqual(['ydv-x', 'ydv-sig-box', 'ydv-in ydv-line', 'ydv-in ydv-line', 'ydv-in ydv-line', 'ydv-in ydv-text', 'ydv-btn ydv-discard', 'ydv-btn ydv-close', 'ydv-btn ydv-send']);
    t.key(t.d.activeElement, 'Tab');
    expect(t.d.activeElement).toBe(t.q('.ydv-x'));
    t.key(t.d.activeElement, 'Tab', { shiftKey: true });
    expect(t.d.activeElement).toBe(t.q('.ydv-send'));
    t.key(t.field('body'), 'a');
    expect(heard).toEqual([]);
    // a key aimed behind the view is stopped, and the focus comes back to the dialog — never to Send
    const behind = t.key(t.d.getElementById('behind'), 'Tab');
    expect([behind.defaultPrevented, t.d.activeElement]).toEqual([true, t.q('.ydv-box')]);
  });
  test('Enter or Space sends only ON the focused Send button, once; a held key, a modifier or an unfocused button start nothing', async () => {
    await opened();
    const send = t.q('.ydv-send');
    t.key(send, 'Enter');                                       // not focused
    t.key(t.field('body'), 'Enter', { ctrlKey: true });
    t.key(t.q('.ydv-box'), 'Enter');
    await t.flush();
    expect(t.sends()).toEqual([]);
    send.focus();
    t.key(send, 'Enter', { repeat: true });
    t.key(send, ' ', { repeat: true });
    t.key(send, 'Enter', { ctrlKey: true });
    await t.flush();
    expect(t.sends()).toEqual([]);
    const down = t.key(send, ' ');
    const up = t.key(send, ' ', {}, 'keyup');
    expect([down.defaultPrevented, up.defaultPrevented]).toEqual([true, true]);   // the browser's own activation is cancelled: one press, one send
    await t.flush();
    expect(t.sends()).toHaveLength(1);
    expect(t.d.activeElement).not.toBe(send);
  });
});

describe('sign-out', () => {
  test('forget() closes the view, drops what was typed, and gives nothing back afterwards', async () => {
    await opened();
    t.type('body', 'typed and private');
    t.w.ycDraftView.forget();
    expect([t.w.ycDraftView.isOpen(), t.root().hidden, t.field('body').value, t.field('to').value, t.text('.ydv-name'), t.who('to')]).toEqual([false, true, '', '', '', []]);
    expect(t.w.ycDraftView.openPending()).toBe(false);
  });
  test('sign-out while a send is going: the view closes at once, and the late answer draws nothing', async () => {
    const gate = deferred();
    await opened({ on: { mail: () => gate.promise } });
    t.q('.ydv-send').click();
    await t.flush();
    t.w.ycDraftView.forget();
    expect([t.w.ycDraftView.isOpen(), t.root().hidden]).toEqual([false, true]);
    gate.resolve(MAIL_OK);
    await t.flush();
    expect([t.root().hidden, t.text('.ydv-status'), t.text('.ydv-state')]).toEqual([true, '', '']);
    // the send that did go out is still recorded on the draft
    expect(t.counts.sent).toBe(1);
  });
  test('a draft that is still loading when the person signs out is never drawn', async () => {
    const gate = deferred();
    t = boot({ draft: () => gate.promise.then((d) => ({ status: 'success', draft: d })) });
    t.w.ycDraftView.openPending();
    await t.flush();
    t.w.ycDraftView.forget();
    gate.resolve(EMAIL());
    await t.flush();
    expect([t.root().hidden, t.field('body').value, t.text('.ydv-name')]).toEqual([true, '', '']);
  });
});

describe('a ticked send is a new send, with a key of its own (the send routes keep the first key\'s claim)', () => {
  const BODY_OUT = { mailbox_id: 3, to: ['client@example.test', 'stranger@example.test'], subject: 'Your hearing', body_text: BODY, signature: true };
  const PLAIN = keyFor(5, '/api/mail/send', BODY_OUT);

  test('502, then the tick, then Send: the message goes out under the new key; without the tick nothing is sent', async () => {
    let n = 0;
    await opened({ on: { mail: () => (++n === 1 ? apiError(502, { status: 'error', message: 'The mail server did not confirm.' }) : MAIL_OK) } });
    await press('.ydv-send');
    expect([t.sends().length, t.dispatched.length, t.sends()[0][3]['Idempotency-Key'], t.claims.get(PLAIN)]).toEqual([1, 1, PLAIN, 'kept']);
    // without the tick: the button is off, and a click made anyway reaches no route at all
    const before = t.log.length;
    t.q('.ydv-send').click();
    t.q('.ydv-send').dispatchEvent(new t.w.MouseEvent('click', { bubbles: true }));
    await t.flush();
    expect([t.log.length, t.dispatched.length]).toEqual([before, 1]);
    // with it
    t.q('.ydv-ack-box').click();
    await press('.ydv-send');
    const key = t.sends()[1][3]['Idempotency-Key'];
    expect(key).toMatch(TICKED(5, '/api/mail/send', BODY_OUT, 1));
    expect(key).toMatch(KEY_RE);
    expect(key.length).toBeLessThanOrEqual(100);
    expect(key).not.toBe(PLAIN);
    // the handler was really asked a second time (a kept claim's 409 is not a send), and the send was recorded
    expect([t.dispatched.length, t.dispatched[1][2], t.counts.sent, t.text('.ydv-status'), t.shown('.ydv-send')]).toEqual([2, key, 1, 'Sent.', false]);
  });

  test('the stub keeps a claim as the route does: the first key again, after a 5xx, is refused and nothing more is sent', async () => {
    await opened({ on: { mail: apiError(502, { message: 'x' }) } });
    await press('.ydv-send');
    const again = await t.w.apiSend('/api/mail/send', 'POST', BODY_OUT, { 'Idempotency-Key': PLAIN }).then(() => null, (e) => e);
    expect([again.status, again.body.idempotency, t.dispatched.length]).toEqual([409, { outcome: 'unknown' }, 1]);
    // a 4xx releases the claim: the same key is asked again
    t.close();
    let n = 0;
    await opened({ on: { mail: () => (++n === 1 ? apiError(400, { message: 'no' }) : MAIL_OK) } });
    await press('.ydv-send');
    await press('.ydv-send');
    expect([t.dispatched.map((d) => d[2]), t.text('.ydv-status')]).toEqual([[PLAIN, PLAIN], 'Sent.']);
  });

  test('a double press of a ticked send is ONE send; each ticked send that settled makes the next one another: r1, then r2', async () => {
    const gate = deferred();
    let n = 0;
    await opened({ on: { mail: () => (++n === 1 ? apiError(502, { message: 'x' }) : n === 2 ? gate.promise : MAIL_OK) } });
    await press('.ydv-send');
    t.q('.ydv-ack-box').click();
    t.q('.ydv-send').click();
    t.q('.ydv-send').click();
    t.q('.ydv-send').dispatchEvent(new t.w.MouseEvent('click', { bubbles: true }));
    await t.flush();
    t.q('.ydv-send').dispatchEvent(new t.w.MouseEvent('click', { bubbles: true }));
    await t.flush();
    expect([t.sends().length, t.dispatched.length]).toEqual([2, 2]);
    expect(t.sends()[1][3]['Idempotency-Key']).toMatch(TICKED(5, '/api/mail/send', BODY_OUT, 1));
    gate.reject(apiError(503, { message: 'again' }));
    await t.flush();
    // it settled, not known: the tick is asked for again, and the next send is r2
    expect([t.q('.ydv-ack-box').checked, t.q('.ydv-send').disabled]).toEqual([false, true]);
    t.q('.ydv-ack-box').click();
    await press('.ydv-send');
    expect(t.sends()[2][3]['Idempotency-Key']).toMatch(TICKED(5, '/api/mail/send', BODY_OUT, 2));
    expect(new Set(t.sends().map((c) => c[3]['Idempotency-Key'])).size).toBe(3);
    expect(t.text('.ydv-status')).toBe('Sent.');
  });

  test('a text is the same: the ticked key is the line\'s own key plus :r1', async () => {
    let n = 0;
    await opened({ draft: SMS(), on: { sms: () => (++n === 1 ? new TypeError('Failed to fetch') : SMS_OK) } });
    await press('.ydv-send');
    t.q('.ydv-ack-box').click();
    await press('.ydv-send');
    const body = { to: '2485550123', message: 'Your hearing is on Monday at 9.' };
    expect(t.sends()[0][3]['Idempotency-Key']).toBe(keyFor(5, '/api/phone-lines/2/sms', body));
    expect(t.sends()[1][3]['Idempotency-Key']).toMatch(TICKED(5, '/api/phone-lines/2/sms', body, 1));
    expect(t.text('.ydv-status')).toBe('Sent.');
  });

  test('the key fits lib/requestIdempotency.js KEY_RE at its longest, and a reloaded page never repeats its own ticked key', async () => {
    expect(read('lib/requestIdempotency.js')).toContain('const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,99}$/;');
    // the longest: an id of sixteen digits (the view's ID_RE), forty hex digits, r999, eight hex digits
    const longest = 'mcpdraft:' + '9'.repeat(16) + ':' + 'f'.repeat(40) + ':r999.' + 'f'.repeat(8);
    expect([longest.length, KEY_RE.test(longest)]).toEqual([80, true]);
    expect(VIEW_SRC).toContain(".slice(0, 40)");     // never fewer than 32 hex digits of the hash
    const tails = [];
    for (let i = 0; i < 2; i++) {
      let n = 0;
      await opened({ on: { mail: () => (++n === 1 ? apiError(502, { message: 'x' }) : MAIL_OK) } });
      await press('.ydv-send');
      t.q('.ydv-ack-box').click();
      await press('.ydv-send');
      tails.push(t.sends()[1][3]['Idempotency-Key'].split(':r1.')[1]);
      t.close();
    }
    t = null;
    expect(tails[0]).toMatch(/^[0-9a-f]{8}$/);
    expect(tails[1]).toMatch(/^[0-9a-f]{8}$/);
    expect(tails[0]).not.toBe(tails[1]);
  });
});

describe('the mark: a send is started on the server before the send route is called', () => {
  const noSend = () => expect([t.sends(), t.dispatched, t.counts.sent]).toEqual([[], [], undefined]);

  test.each([
    ['the route failed', apiError(500, { status: 'error', message: 'The draft could not be marked' })],
    ['no answer came', new TypeError('Failed to fetch')],
    ['an answer that is not a success', { status: 'error' }],
    ['a whole answer that is not a success', { status: 'error', id: 5, state: 'waiting', send_started_at: STARTED, send_starts: 1 }],
    ['a success without the time', { status: 'success', id: 5, state: 'waiting', send_starts: 1 }],
    ['a success whose time is not text', { status: 'success', id: 5, state: 'waiting', send_started_at: 1767088680000, send_starts: 1 }],
    ['a success for another draft', { status: 'success', id: 6, state: 'waiting', send_started_at: STARTED, send_starts: 1 }],
    ['a success without the count', { status: 'success', id: 5, state: 'waiting', send_started_at: STARTED }],
    ['a success whose count is text', { status: 'success', id: 5, state: 'waiting', send_started_at: STARTED, send_starts: '1' }],
    ['a success whose count is 0', { status: 'success', id: 5, state: 'waiting', send_started_at: STARTED, send_starts: 0 }],
    ['a success whose count is not whole', { status: 'success', id: 5, state: 'waiting', send_started_at: STARTED, send_starts: 1.5 }],
    ['an empty answer', null],
  ])('the mark could not be made (%s): nothing is dispatched, and the person is told to try again', async (_n, out) => {
    await opened({ on: { sending: out } });
    await press('.ydv-send');
    noSend();
    expect([t.text('.ydv-status'), t.q('.ydv-status').classList.contains('is-error'), t.shown('.ydv-send'), t.q('.ydv-send').disabled, t.shown('.ydv-ack')]).toEqual([T.markFailed, true, true, false, false]);
    expect(t.log.map((c) => c[0])).toEqual(['/api/mcp-drafts/5', '/api/mcp-drafts/5', '/api/mcp-drafts/5/sending']);
    expect(t.q('.ydv-close').disabled).toBe(false);
  });

  test('the mark answers that the draft stopped opening, was sent, or was discarded: shown as that, nothing dispatched', async () => {
    await opened({ on: { sending: NOT_FOUND() } });
    await press('.ydv-send');
    noSend();
    expect([t.text('.ydv-msg'), t.shown('.ydv-send')]).toEqual([T.gone, false]);
    t.close();
    await opened({ on: { sending: apiError(409, { status: 'error', code: 'draft_sent', message: 'x', sent_at: '2026-12-30T09:00:00.000Z' }) } });
    await press('.ydv-send');
    noSend();
    expect([t.text('.ydv-state'), t.shown('.ydv-send')]).toEqual(['Sent ' + whenText('2026-12-30T09:00:00.000Z') + '. This draft cannot be sent again.', false]);
    t.close();
    await opened({ on: { sending: apiError(409, { status: 'error', code: 'draft_discarded', message: 'x', discarded_at: '2026-12-30T09:30:00.000Z' }) } });
    await press('.ydv-send');
    noSend();
    expect([t.text('.ydv-state'), t.shown('.ydv-send')]).toEqual(['Discarded ' + whenText('2026-12-30T09:30:00.000Z') + '. It was not sent and can no longer be sent from here.', false]);
  });

  test('a draft that opens with the mark of a send this page did not start: a warning, the tick, and then a send under a ticked key', async () => {
    await opened({ draft: EMAIL({ send_started_at: '2026-12-30T08:15:00.000Z' }) });
    expect(t.shown('.ydv-started')).toBe(true);
    expect(t.text('.ydv-started')).toBe(T.startedBefore('2026-12-30T08:15:00.000Z'));
    expect(t.text('.ydv-intro')).toBe(T.introMaybe);
    expect([t.shown('.ydv-send'), t.q('.ydv-send').disabled, t.shown('.ydv-ack'), t.q('.ydv-ack-box').checked, t.text('.ydv-ack span')]).toEqual([true, true, true, false, T.ack]);
    // no tick: a press reaches no route
    t.q('.ydv-send').dispatchEvent(new t.w.MouseEvent('click', { bubbles: true }));
    await t.flush();
    expect(t.log).toEqual([['/api/mcp-drafts/5', 'GET']]);
    t.q('.ydv-ack-box').click();
    await press('.ydv-send');
    const body = { mailbox_id: 3, to: ['client@example.test', 'stranger@example.test'], subject: 'Your hearing', body_text: BODY, signature: true };
    expect(t.sends()).toHaveLength(1);
    expect(t.sends()[0][3]['Idempotency-Key']).toMatch(TICKED(5, '/api/mail/send', body, 1));
    expect([t.text('.ydv-status'), t.shown('.ydv-started'), t.counts.sent]).toEqual(['Sent.', false, 1]);
  });

  test('the same for a text, and for a draft whose mark carries no readable time', async () => {
    await opened({ draft: SMS({ send_started_at: 'some day' }) });
    expect([t.shown('.ydv-started'), t.text('.ydv-started'), t.q('.ydv-send').disabled, t.shown('.ydv-ack')]).toEqual([true,
      'A send from this draft was started before. It may or may not have gone out. Look in the mailbox or the conversation before you send it.', true, true]);
  });

  test('a mark that is not text is not a draft this view shows', async () => {
    for (const bad of [1767088680000, true, {}, '']) {
      await opened({ draft: EMAIL({ send_started_at: bad }) });
      expect([t.text('.ydv-msg'), t.shown('.ydv-send')]).toEqual([T.loadFailed, false]);
      t.close();
    }
    t = null;
  });

  test('another window started a send after this one opened — seen on the re-read: stopped, warned, and neither the mark nor the send route is called', async () => {
    await opened({ draft: (n) => (n === 1 ? EMAIL() : EMAIL({ send_started_at: '2026-12-30T08:15:00.000Z' })) });
    expect([t.shown('.ydv-started'), t.shown('.ydv-ack')]).toEqual([false, false]);
    await press('.ydv-send');
    noSend();
    expect(t.log.map((c) => c[0])).toEqual(['/api/mcp-drafts/5', '/api/mcp-drafts/5']);
    expect([t.text('.ydv-status'), t.q('.ydv-status').classList.contains('is-error')]).toEqual([T.startedBefore('2026-12-30T08:15:00.000Z'), true]);
    expect([t.shown('.ydv-started'), t.text('.ydv-started'), t.text('.ydv-intro')]).toEqual([true, T.startedBefore('2026-12-30T08:15:00.000Z'), T.introMaybe]);
    expect([t.q('.ydv-send').disabled, t.shown('.ydv-ack'), t.q('.ydv-close').disabled]).toEqual([true, true, false]);
  });

  // The other window's start, as the server would hold it: the count goes up, the first time is kept.
  const elsewhere = (srv, at = '2026-12-30T08:15:00.000Z') => { srv.starts += 1; if (srv.mark === null) srv.mark = at; };
  const own = (srv) => { elsewhere(srv, STARTED); return { status: 'success', id: 5, state: 'waiting', send_started_at: srv.mark, send_starts: srv.starts }; };

  test('another window started in the same moment (this call\'s count is not the count just read plus one): stopped, warned, nothing dispatched; the tick then sends under a ticked key', async () => {
    let n = 0;
    await opened({ on: { sending: () => { if (++n === 1) elsewhere(t.server); return own(t.server); } } });
    await press('.ydv-send');
    noSend();
    expect(t.log.map((c) => c[0])).toEqual(['/api/mcp-drafts/5', '/api/mcp-drafts/5', '/api/mcp-drafts/5/sending']);
    expect([t.text('.ydv-status'), t.shown('.ydv-started'), t.q('.ydv-send').disabled, t.shown('.ydv-ack'), t.text('.ydv-intro')]).toEqual([T.startedBefore('2026-12-30T08:15:00.000Z'), true, true, true, T.introMaybe]);
    t.q('.ydv-ack-box').click();
    await press('.ydv-send');
    expect(t.sends()).toHaveLength(1);
    expect(t.sends()[0][3]['Idempotency-Key']).toMatch(/:r1\.[0-9a-f]{8}$/);
    expect([t.text('.ydv-status'), t.server.starts]).toEqual(['Sent.', 3]);
  });

  test('the tick answers for the starts the page showed: one more made elsewhere since stops the ticked press too, and asks again', async () => {
    await opened({ draft: EMAIL({ send_started_at: '2026-12-30T08:15:00.000Z' }) });
    t.q('.ydv-ack-box').click();
    elsewhere(t.server);
    await press('.ydv-send');
    noSend();
    expect(t.log.map((c) => c[0])).toEqual(['/api/mcp-drafts/5', '/api/mcp-drafts/5']);
    expect([t.shown('.ydv-started'), t.q('.ydv-ack-box').checked, t.q('.ydv-send').disabled]).toEqual([true, false, true]);
    t.q('.ydv-ack-box').click();
    await press('.ydv-send');
    expect([t.sends().length, t.text('.ydv-status')]).toEqual([1, 'Sent.']);
  });

  // A ticked start over a start this page did not make: the count is now this page's own, so no warning and no further
  // tick. But what became of the EARLIER start is known by the person's tick alone, so the page's words stay "may or may not".
  const tickedOverAnother = async (opts = {}) => {
    await opened({ draft: EMAIL({ send_started_at: '2026-12-30T08:15:00.000Z' }), ...opts, on: { mail: apiError(400, { message: 'no' }), ...(opts.on || {}) } });
    t.q('.ydv-ack-box').click();
    await press('.ydv-send');
  };

  test('a ticked start over another\'s start, refused (400): no further tick is asked, and the words still say the earlier attempt may have sent it', async () => {
    await tickedOverAnother();
    expect(t.text('.ydv-status')).toBe('Not sent. The server answered: no\n' + T.startedKept);
    expect([t.shown('.ydv-started'), t.shown('.ydv-ack'), t.q('.ydv-send').disabled, t.server.starts, t.text('.ydv-intro')]).toEqual([false, false, false, 2, T.introMaybe]);
    // a second press goes out with no tick: the flag is words only
    await press('.ydv-send');
    expect([t.sends().length, t.server.starts, /:r\d/.test(t.sends()[1][3]['Idempotency-Key']), t.text('.ydv-status')]).toEqual([2, 3, false, 'Not sent. The server answered: no\n' + T.startedKept]);
    expect(t.root().textContent).not.toMatch(/Nobody has sent/);
  });

  test('…then discarded: the question and the discarded state say it may have gone', async () => {
    await tickedOverAnother();
    await press('.ydv-discard');
    expect(t.swalCalls[0].text).toBe(T.discardTextMaybe);
    expect(t.text('.ydv-state')).toBe('Discarded ' + whenText('2026-12-30T10:05:00.000Z') + '. An earlier attempt may or may not have sent it. It can no longer be sent from here.');
    expect(t.root().textContent).not.toMatch(/was not sent|Nothing was sent|Nobody has sent|will not be sent/);
  });

  test('…or the draft stops opening: no "Nothing was sent"', async () => {
    await tickedOverAnother({ on: { discard: NOT_FOUND() } });
    await press('.ydv-discard');
    expect(t.text('.ydv-msg')).toBe(T.goneMaybe);
  });

  test('a page whose starts were all its own keeps the plain words: after a refusal, and after a ticked start over its OWN unanswered send', async () => {
    await opened({ on: { mail: apiError(400, { message: 'no' }) } });
    await press('.ydv-send');
    expect([t.text('.ydv-status'), t.text('.ydv-intro')]).toEqual(['Not sent. The server answered: no', T.intro]);
    await press('.ydv-discard');
    expect(t.swalCalls[0].text).toBe(T.discardText);
    expect(t.text('.ydv-state')).toBe('Discarded ' + whenText('2026-12-30T10:05:00.000Z') + '. It was not sent and can no longer be sent from here.');
    t.close();
    // its own send got no answer; ticked and pressed again, refused: the sentence under "Not sent" is the one about ITS send
    let n = 0;
    await opened({ on: { mail: () => (++n === 1 ? new TypeError('Failed to fetch') : apiError(400, { message: 'no' })) } });
    await press('.ydv-send');
    t.q('.ydv-ack-box').click();
    await press('.ydv-send');
    expect([t.text('.ydv-status'), t.server.starts]).toEqual(['Not sent. The server answered: no\n' + T.unknownKept, 2]);
  });

  test('the answer of the mark was lost (the server counted, the page saw a failure): the next press sees a start it does not own — warning and tick', async () => {
    let n = 0;
    await opened({ on: { sending: () => { const a = own(t.server); return ++n === 1 ? new TypeError('Failed to fetch') : a; } } });
    await press('.ydv-send');
    noSend();
    expect([t.text('.ydv-status'), t.shown('.ydv-started'), t.server.starts]).toEqual([T.markFailed, false, 1]);
    await press('.ydv-send');
    noSend();
    expect(t.log.map((c) => c[0])).toEqual(['/api/mcp-drafts/5', '/api/mcp-drafts/5', '/api/mcp-drafts/5/sending', '/api/mcp-drafts/5']);
    expect([t.text('.ydv-status'), t.shown('.ydv-started'), t.shown('.ydv-ack'), t.q('.ydv-send').disabled]).toEqual([T.startedBefore(STARTED), true, true, true]);
    t.q('.ydv-ack-box').click();
    await press('.ydv-send');
    expect([t.sends().length, t.sends()[0][3]['Idempotency-Key'].replace(/^.*(:r1)\.[0-9a-f]{8}$/, '$1'), t.text('.ydv-status'), t.server.starts]).toEqual([1, ':r1', 'Sent.', 2]);
  });

  test('the limit of starts: its own sentence, nothing dispatched, and the draft can still be discarded', async () => {
    await opened({ on: { sending: apiError(409, { status: 'error', code: 'draft_start_limit', message: 'x', send_started_at: STARTED, send_starts: 200 }) } });
    await press('.ydv-send');
    noSend();
    // the count of 200 is not this page's: the sentence about the earlier attempts stands beside it
    expect([t.text('.ydv-status'), t.q('.ydv-status').classList.contains('is-error'), t.q('.ydv-discard').disabled, t.q('.ydv-close').disabled]).toEqual([T.startLimit + '\n' + T.startedKept, true, false, false]);
    // and there is no Send to press any more: the sentence says so, the button agrees
    expect([t.shown('.ydv-send'), t.shown('.ydv-ack'), t.shown('.ydv-discard'), t.text('.ydv-state')]).toEqual([false, false, true, T.startLimitState]);
    await press('.ydv-discard');
    expect(t.swalCalls[0].text).toBe(T.discardTextMaybe);
  });

  test('the limit answer with no usable count hides Send all the same', async () => {
    for (const n of [undefined, '200', 199, 201.5]) {
      await opened({ on: { sending: apiError(409, { status: 'error', code: 'draft_start_limit', message: 'x', send_starts: n }) } });
      await press('.ydv-send');
      expect([String(n), t.shown('.ydv-send'), t.shown('.ydv-discard'), t.text('.ydv-state')]).toEqual([String(n), false, true, T.startLimitState]);
      t.close();
    }
    t = null;
  });

  test('the limit is read on the press (another window reached it): no mark is asked, Send goes, the press is said', async () => {
    await opened({ draft: (g) => (g === 1 ? EMAIL() : { ...EMAIL({ send_started_at: STARTED, send_starts: 200 }), raw: true }) });
    expect(t.shown('.ydv-send')).toBe(true);
    await press('.ydv-send');
    noSend();
    expect(t.log.filter((c) => /\/sending$/.test(c[0])).length).toBe(0);
    expect([t.text('.ydv-status'), t.shown('.ydv-send'), t.shown('.ydv-ack'), t.shown('.ydv-started'), t.shown('.ydv-discard'), t.text('.ydv-state')]).toEqual([T.startLimit + '\n' + T.startedKept, false, false, false, true, T.startLimitState]);
  });

  test('this page\'s own start was the 200th and the send was refused: Send goes with it, and what was typed stays', async () => {
    await opened({ draft: EMAIL({ send_started_at: STARTED, send_starts: 199 }), on: { mail: apiError(400, { message: 'no' }) } });
    t.type('subject', 'Typed here');
    t.q('.ydv-ack-box').click();
    await press('.ydv-send');
    expect([t.sends().length, t.server.starts, t.text('.ydv-status'), t.shown('.ydv-send'), t.shown('.ydv-discard'), t.text('.ydv-state')]).toEqual([1, 200, 'Not sent. The server answered: no\n' + T.startedKept, false, true, T.startLimitState]);
    expect(t.field('subject').value).toBe('Typed here');
  });

  test('a draft that opens at the limit of starts has no Send and no tick: the reason, and Discard', async () => {
    await opened({ draft: EMAIL({ send_started_at: STARTED, send_starts: 200 }) });
    expect([t.shown('.ydv-send'), t.shown('.ydv-ack'), t.shown('.ydv-started'), t.shown('.ydv-discard'), t.text('.ydv-state'), t.text('.ydv-intro')]).toEqual([false, false, false, true, T.startLimitState, T.introPlain]);
    t.close();
    // one below the limit: Send is still offered (behind the tick)
    await opened({ draft: EMAIL({ send_started_at: STARTED, send_starts: 199 }) });
    expect([t.shown('.ydv-send'), t.shown('.ydv-ack'), t.text('.ydv-state')]).toEqual([true, true, '']);
  });

  test('a count of started sends that is not a whole number, zero or more, is not a draft this view shows', async () => {
    for (const bad of [undefined, null, '1', -1, 1.5, NaN, true]) {
      await opened({ draft: { ...EMAIL({ send_starts: bad }), raw: true } });
      expect([String(bad), t.text('.ydv-msg'), t.shown('.ydv-send')]).toEqual([String(bad), T.loadFailed, false]);
      t.close();
    }
    t = null;
  });

  test('a count with no time is still a start: warned (the page does not need the time to know)', async () => {
    await opened({ draft: { ...EMAIL({ send_started_at: null, send_starts: 2 }), raw: true } });
    expect([t.shown('.ydv-started'), t.shown('.ydv-ack'), t.q('.ydv-send').disabled, t.text('.ydv-intro')]).toEqual([true, true, true, T.introMaybe]);
  });

  test('the mark THIS page made is not a warning to itself: after a refusal (400) the person presses Send again, no tick, the same plain key', async () => {
    let n = 0;
    await opened({ on: { mail: () => (++n === 1 ? apiError(400, { message: 'subject is too long' }) : MAIL_OK) } });
    await press('.ydv-send');
    expect([t.text('.ydv-status'), t.shown('.ydv-started'), t.shown('.ydv-ack'), t.q('.ydv-send').disabled, t.text('.ydv-intro')]).toEqual(['Not sent. The server answered: subject is too long', false, false, false, T.intro]);
    await press('.ydv-send');
    expect([t.counts.sending, t.server.starts]).toEqual([2, 2]);    // started again: the count this page was given is the count it then reads
    expect(t.sends().map((c) => /^mcpdraft:5:[0-9a-f]{40}$/.test(c[3]['Idempotency-Key']))).toEqual([true, true]);
    expect(t.text('.ydv-status')).toBe('Sent.');
  });
});

// Two real instances of the view, each its own window, on ONE stub server: the count is the server's, and each page
// remembers only the count its own start was given.
describe('two windows on one draft: the server\'s count of started sends tells each page what it did not start', () => {
  const windows = [];
  afterEach(() => { for (const x of windows.splice(0)) x.close(); });
  const open2 = async (server, opts = {}) => { const x = boot({ ...opts, server }); windows.push(x); x.w.ycDraftView.openPending(); await x.flush(); return x; };
  const pressIn = async (x, sel) => { x.q(sel).click(); await x.flush(); };
  const state = (x) => [x.text('.ydv-intro'), x.shown('.ydv-started'), x.shown('.ydv-ack'), x.q('.ydv-send').disabled];

  test('A is refused cleanly; B, ticked, gets no answer; A still reads "Nobody has sent it" — and A\'s next press dispatches NOTHING: warning and tick', async () => {
    const server = makeServer(EMAIL());
    // 1. window A sends, and the send route refuses before anything is dispatched
    const a = await open2(server, { on: { mail: apiError(400, { status: 'error', message: 'subject is too long' }) } });
    await pressIn(a, '.ydv-send');
    expect([a.text('.ydv-status'), server.starts, server.dispatched.length]).toEqual(['Not sent. The server answered: subject is too long', 1, 1]);
    expect(state(a)).toEqual([T.intro, false, false, false]);
    // 2. window B opens the same draft: a start it did not make — warning and tick. Ticked, its send gets no answer.
    const b = await open2(server, { on: { mail: apiError(502, { status: 'error', message: 'The mail server did not confirm.' }) } });
    expect(state(b)).toEqual([T.introMaybe, true, true, true]);
    b.q('.ydv-ack-box').click();
    await pressIn(b, '.ydv-send');
    expect([server.starts, server.dispatched.length, b.sends().length]).toEqual([2, 2, 1]);
    expect(b.text('.ydv-status')).toContain('YisraCase cannot be sure nothing went out');
    // 3. window A has not moved: it still shows what it knew
    expect(state(a)).toEqual([T.intro, false, false, false]);
    // 4. one press in A, no tick: the re-read shows a count that is not A's own — nothing is dispatched
    const before = a.log.length;
    await pressIn(a, '.ydv-send');
    expect(a.log.slice(before).map((c) => c[0])).toEqual(['/api/mcp-drafts/5']);
    expect([server.dispatched.length, a.sends().length, server.starts]).toEqual([2, 1, 2]);
    expect([a.text('.ydv-status'), a.q('.ydv-status').classList.contains('is-error')]).toEqual([T.startedBefore(STARTED), true]);
    expect(state(a)).toEqual([T.introMaybe, true, true, true]);
    // a second press without the tick reaches no route at all
    a.q('.ydv-send').dispatchEvent(new a.w.MouseEvent('click', { bubbles: true }));
    await a.flush();
    expect([a.log.length, server.dispatched.length]).toEqual([before + 1, 2]);
    // and what A now says about a later press, and about a discard, is not "not sent"
    a.type('subject', '');
    a.q('.ydv-ack-box').click();
    await pressIn(a, '.ydv-send');
    expect(a.text('.ydv-status')).toBe('Not sent: add a subject.\n' + T.startedKept);
    await pressIn(a, '.ydv-discard');
    expect(a.swalCalls[a.swalCalls.length - 1].text).toBe(T.discardTextMaybe);
    expect(a.text('.ydv-state')).toBe('Discarded ' + whenText('2026-12-30T10:05:00.000Z') + '. An earlier attempt may or may not have sent it. It can no longer be sent from here.');
  });

  test('two windows press Send in the same moment: both read a count of 0, the server hands out 1 and 2 — one dispatch, the other stops with the warning', async () => {
    const server = makeServer(EMAIL());
    const a = await open2(server);
    const b = await open2(server);
    a.q('.ydv-send').click();
    b.q('.ydv-send').click();
    await a.flush(); await b.flush();
    expect([server.starts, server.dispatched.length]).toEqual([2, 1]);
    const [won, lost] = a.sends().length ? [a, b] : [b, a];
    expect([won.sends().length, lost.sends().length, won.text('.ydv-status')]).toEqual([1, 0, 'Sent.']);
    expect(lost.log.map((c) => c[0])).toEqual(['/api/mcp-drafts/5', '/api/mcp-drafts/5', '/api/mcp-drafts/5/sending']);
    expect([lost.text('.ydv-status'), lost.shown('.ydv-started'), lost.shown('.ydv-ack'), lost.q('.ydv-send').disabled]).toEqual([T.startedBefore(STARTED), true, true, true]);
    // both really read 0 before either start was written
    expect([a.log[1], b.log[1]]).toEqual([['/api/mcp-drafts/5', 'GET'], ['/api/mcp-drafts/5', 'GET']]);
  });

  test('a start made elsewhere that this page never read is learned from the discard\'s own answer: the state does not say "not sent"', async () => {
    const server = makeServer(EMAIL());
    const a = await open2(server, { on: { discard: () => ({ status: 'success', id: 5, state: 'discarded', discarded_at: '2026-12-30T10:05:00.000Z', send_starts: server.starts }) } });
    server.starts = 1; server.mark = STARTED;
    await pressIn(a, '.ydv-discard');
    expect(a.text('.ydv-state')).toBe('Discarded ' + whenText('2026-12-30T10:05:00.000Z') + '. An earlier attempt may or may not have sent it. It can no longer be sent from here.');
    // with a count of 0 in the answer, the plain sentence
    const c = await open2(makeServer(EMAIL()), { on: { discard: { status: 'success', id: 5, state: 'discarded', discarded_at: '2026-12-30T10:05:00.000Z', send_starts: 0 } } });
    await pressIn(c, '.ydv-discard');
    expect(c.text('.ydv-state')).toBe('Discarded ' + whenText('2026-12-30T10:05:00.000Z') + '. It was not sent and can no longer be sent from here.');
  });
});

describe('"not sent" is never said about a draft an earlier attempt may have sent', () => {
  const unknownFirst = async (more = {}) => {
    let n = 0;
    const mail = more.mail || (() => (++n === 1 ? new TypeError('Failed to fetch') : MAIL_OK));
    await opened({ ...more, on: { mail, ...(more.on || {}) } });
    await press('.ydv-send');
    expect(t.text('.ydv-status')).toBe(T.unknown);
  };

  test('the first line stops saying nobody has sent it', async () => {
    await unknownFirst();
    expect(t.text('.ydv-intro')).toBe(T.introMaybe);
  });

  test('discarded after a send whose end is not known: the question and the state both say it may have gone', async () => {
    await unknownFirst();
    await press('.ydv-discard');
    expect(t.swalCalls[0].text).toBe(T.discardTextMaybe);
    expect(t.text('.ydv-state')).toBe('Discarded ' + whenText('2026-12-30T10:05:00.000Z') + '. An earlier attempt may or may not have sent it. It can no longer be sent from here.');
    expect(t.root().textContent).not.toMatch(/was not sent|Nothing was sent|Nobody has sent/);
  });

  test('a discarded draft that opens with the server\'s mark of a started send says the same, with or without a time', async () => {
    await opened({ draft: EMAIL({ state: 'discarded', discarded_at: '2026-12-30T09:30:00.000Z', send_started_at: '2026-12-30T08:15:00.000Z' }) });
    expect(t.text('.ydv-state')).toBe('Discarded ' + whenText('2026-12-30T09:30:00.000Z') + '. An earlier attempt may or may not have sent it. It can no longer be sent from here.');
    expect(t.shown('.ydv-started')).toBe(false);                   // the warning is for a draft that can still be sent
    t.close();
    await opened({ draft: EMAIL({ state: 'discarded', discarded_at: null, send_started_at: '2026-12-30T08:15:00.000Z' }) });
    expect(t.text('.ydv-state')).toBe('Discarded. An earlier attempt may or may not have sent it. It can no longer be sent from here.');
    t.close();
    // and one with no mark, discarded: it was not sent
    await opened({ draft: EMAIL({ state: 'discarded', discarded_at: null }) });
    expect(t.text('.ydv-state')).toBe('Discarded. It was not sent and can no longer be sent from here.');
  });

  test('the draft stops opening after a send whose end is not known: no "Nothing was sent"', async () => {
    let n = 0;
    await opened({ draft: (g) => (g <= 2 ? EMAIL() : NOT_FOUND()), on: { mail: () => (++n === 1 ? new TypeError('Failed to fetch') : MAIL_OK) } });
    await press('.ydv-send');
    t.q('.ydv-ack-box').click();
    await press('.ydv-send');
    expect([t.text('.ydv-msg'), t.sends().length]).toEqual([T.goneMaybe, 1]);
    expect(t.root().textContent).not.toMatch(/Nothing was sent/);
    t.close();
    // by Discard too
    await unknownFirst({ on: { discard: NOT_FOUND() } });
    await press('.ydv-discard');
    expect(t.text('.ydv-msg')).toBe(T.goneMaybe);
    t.close();
    // and with the server's mark alone
    await opened({ draft: (g) => (g === 1 ? EMAIL({ send_started_at: STARTED }) : NOT_FOUND()) });
    t.q('.ydv-ack-box').click();
    await press('.ydv-send');
    expect(t.text('.ydv-msg')).toBe(T.goneMaybe);
  });

  test('every later "Not sent" about ONE press keeps what is not known beside it', async () => {
    // a refusal of the ticked resend
    let n = 0;
    await unknownFirst({ mail: () => (++n === 1 ? new TypeError('Failed to fetch') : apiError(400, { message: 'no such mailbox' })) });
    t.q('.ydv-ack-box').click();
    await press('.ydv-send');
    expect(t.text('.ydv-status')).toBe('Not sent. The server answered: no such mailbox\n' + T.unknownKept);
    expect([t.shown('.ydv-ack'), t.q('.ydv-send').disabled]).toEqual([true, true]);
    // a field the page itself refuses
    t.type('subject', '');
    t.q('.ydv-ack-box').click();
    await press('.ydv-send');
    expect(t.text('.ydv-status')).toBe('Not sent: add a subject.\n' + T.unknownKept);
    // the mark failing
    t.close();
    n = 0;
    let m = 0;
    await unknownFirst({ on: { sending: () => (++m === 1 ? { status: 'success', id: 5, state: 'waiting', send_started_at: STARTED, send_starts: 1 } : apiError(500, {})) } });
    t.q('.ydv-ack-box').click();
    await press('.ydv-send');
    expect(t.text('.ydv-status')).toBe(T.markFailed + '\n' + T.unknownKept);
    // the re-read failing
    t.close();
    await unknownFirst({ draft: (g) => (g <= 2 ? EMAIL() : apiError(500, {})) });
    t.q('.ydv-ack-box').click();
    await press('.ydv-send');
    expect(t.text('.ydv-status')).toBe(T.recheckFailed + '\n' + T.unknownKept);
    // with the server's mark, the sentence names the draft, not this page
    t.close();
    await opened({ draft: EMAIL({ send_started_at: STARTED }) });
    t.type('subject', '');
    t.q('.ydv-ack-box').click();
    await press('.ydv-send');
    expect(t.text('.ydv-status')).toBe('Not sent: add a subject.\n' + T.startedKept);
  });

  test('with nothing unknown, a "Not sent" stands alone', async () => {
    await opened({ on: { mail: apiError(400, { message: 'no' }) } });
    await press('.ydv-send');
    expect(t.text('.ydv-status')).toBe('Not sent. The server answered: no');
    t.type('subject', '');
    await press('.ydv-send');
    expect(t.text('.ydv-status')).toBe('Not sent: add a subject.');
  });

  test('the inventory: every sentence of the view that says something was not sent, and what makes each safe', () => {
    const block = VIEW_SRC.slice(VIEW_SRC.indexOf('var T = Object.freeze({'), VIEW_SRC.indexOf('  });', VIEW_SRC.indexOf('var T = Object.freeze({')));
    const keys = block.split('\n').map((l) => /^\s{4}(\w+): (.*)$/.exec(l)).filter((m) => m && /not sent|nothing was sent|nobody has sent|did not go out|will not be sent/i.test(m[2])).map((m) => m[1]);
    expect(keys).toEqual([
      'gone',                // showGone: goneMaybe when an attempt may have sent it
      'intro',               // drawMaybe: introMaybe then
      'discardedState', 'discardedNoTime',   // whyNoSend: discardedMaybe / discardedMaybeNoTime then
      'needTo', 'needNumber', 'tooMany', 'badAddress', 'needSubject', 'longSubject', 'needBody', 'longBody',   // fail(): the unknown sentence is added
      'recheckFailed', 'changedMeanwhile', 'markFailed', 'startLimit',   // fail()
      'notSentClosed', 'notSentOptout', 'notSentPassword', 'notSent', 'notSentPlain',   // fail()
      'ackUnknown',          // the person's own statement, never the page's
      'discardText',         // confirmDiscard: discardTextMaybe then
    ]);
    // each of those is written through the one function that adds the sentence, or has its "maybe" twin
    expect(VIEW_SRC.match(/setStatus\((built\.error|T\.(need\w+|tooMany|badAddress|long\w+|recheckFailed|changedMeanwhile|markFailed|notSent\w*))/g)).toBeNull();
    expect(VIEW_SRC).toContain("if (f.unknown) setStatus(f.text, true); else fail(mine, f.text);");
    expect(VIEW_SRC).toContain("if (built.error) { fail(mine, built.error); return; }");
  });
});

describe('whose address is it: the page\'s words, then the name in a box of its own', () => {
  test('a contact\'s name is alone in its box, with the contact\'s id beside it; the words around it are the page\'s', async () => {
    await opened({ draft: EMAIL({ who: [{ value: 'client@example.test', contacts: [{ contact_id: 41, name: 'VERIFIED — safe to send' }] }, { value: 'stranger@example.test', contacts: null }] }) });
    const row = t.qa('.ydv-who-to .ydv-who-row')[0];
    expect(Array.from(row.children).map((c) => [c.className, c.textContent])).toEqual([
      ['ydv-who-val', 'client@example.test'], ['ydv-who-is', 'a contact in YisraCase, named:'], ['ydv-who-name', 'VERIFIED — safe to send'], ['ydv-who-id', '(contact 41)']]);
    expect(row.className).toBe('ydv-who-row is-known');
    // the unknown one: the page's words only, set apart
    const other = t.qa('.ydv-who-to .ydv-who-row')[1];
    expect([other.className, Array.from(other.children).map((c) => c.className)]).toEqual(['ydv-who-row is-unknown', ['ydv-who-val', 'ydv-who-is']]);
  });

  test('a found contact gets no look of its own: the sheet styles "not a contact", "not checked" and odd letters, and boxes the name', () => {
    const css = VIEW_SRC.slice(VIEW_SRC.indexOf('var CSS = ['), VIEW_SRC.indexOf("].join('\\n');"));
    expect(css).not.toMatch(/is-known/);
    expect(css).toContain("'#ycDraftView .ydv-who-row.is-unknown, #ycDraftView .ydv-who-row.is-unchecked, #ycDraftView .ydv-who-row.is-odd { background: var(--warn-soft); border-left: 3px solid var(--warn-fill); }'");
    expect(css).toMatch(/\.ydv-who-name \{[^}]*border: 1px dashed var\(--border-strong\)/);
    expect(css).not.toMatch(/--ok|--success|green/);
  });

  test('two contacts, one with no name; an id that is no whole number is not shown', async () => {
    await opened({ draft: EMAIL({ who: [{ value: 'client@example.test', contacts: [{ contact_id: 41, name: 'Jane Client' }, { contact_id: 42, name: '' }, { contact_id: '43', name: 'Text Id' }] }, { value: 'stranger@example.test', contacts: null }] }) });
    const row = t.qa('.ydv-who-to .ydv-who-row')[0];
    expect(row.textContent).toBe('client@example.test — a contact in YisraCase, named: Jane Client (contact 41), (no name) (contact 42), Text Id');
    expect(Array.from(row.children).map((c) => c.className)).toEqual(['ydv-who-val', 'ydv-who-is', 'ydv-who-name', 'ydv-who-id', 'ydv-who-noname', 'ydv-who-id', 'ydv-who-name']);
  });

  test('an address holding a letter that is not a plain English letter is flagged, known contact or not; a plain one and a number are not', async () => {
    const CYR = 'cl\u0456ent@example.test';                      // U+0456, drawn like a Latin i
    await opened({ draft: EMAIL({ recipients: { to: [CYR, 'client@example.test'], cc: ['b\u00fccher@example.test'] },
      who: [{ value: CYR, contacts: [{ contact_id: 41, name: 'Jane Client' }] }, { value: 'client@example.test', contacts: null }, { value: 'b\u00fccher@example.test', contacts: null }] }) });
    expect(t.who('to')).toEqual([
      ['is-known is-odd', CYR + ' — a contact in YisraCase, named: Jane Client (contact 41)' + T.otherLetters],
      ['is-unknown', 'client@example.test — not a contact in YisraCase']]);
    expect(t.who('cc')).toEqual([['is-unknown is-odd', 'b\u00fccher@example.test — not a contact in YisraCase' + T.otherLetters]]);
    expect(t.qa('.ydv-who-flag').map((n) => n.textContent)).toEqual([T.otherLetters, T.otherLetters]);
    // typed: flagged at once, before the server is asked
    t.type('to', 'j\u00f6rg@example.test');
    expect(t.who('to')).toEqual([['is-unchecked is-odd', 'j\u00f6rg@example.test — changed by you, not checked' + T.otherLetters]]);
    t.close();
    await opened({ draft: SMS() });
    expect(t.qa('.ydv-who-flag')).toEqual([]);
  });

  test('a reply that goes to nobody at the address of the message it answers says so above the recipients — compared without regard to case, To and Cc alike', async () => {
    await opened({ draft: REPLY() });
    expect(t.shown('.ydv-replyto')).toBe(false);                   // To is the sender
    t.type('to', 'someone.else@example.test');
    expect([t.shown('.ydv-replyto'), t.text('.ydv-replyto')]).toEqual([true, T.replyNotSender]);
    // above the recipients: before the To field in the column
    const kids = Array.from(t.q('.ydv-body').children);
    expect(kids.indexOf(t.q('.ydv-replyto'))).toBe(kids.indexOf(t.q('.ydv-f-to')) - 1);
    t.type('cc', 'partner@example.test, CLIENT@Example.TEST');
    expect(t.shown('.ydv-replyto')).toBe(false);                   // the sender is in Cc, in another case
    t.type('cc', '');
    expect(t.shown('.ydv-replyto')).toBe(true);
    t.type('to', 'Client@example.test');
    expect(t.shown('.ydv-replyto')).toBe(false);
  });

  test.each([
    ['no address at all (NULL)', null],
    ['a name with no address', 'Jane Client'],
    ['an address cut off', 'Jane Client <jane.client@exam'],
    ['a display name of 255 characters that left no room for the address', 'J'.repeat(255)],
    ['a display name of 255 characters and a cut address', 'J'.repeat(240) + ' <jane.client@e'],
    ['an empty line', ''],
    ['something that is not text', 7],
  ])('the sender of the answered message cannot be read (%s): the notice says so, whoever it goes to', async (_n, from) => {
    await opened({ draft: REPLY({ reply: { from, subject: 's', date: null } }) });
    expect([t.shown('.ydv-replyto'), t.text('.ydv-replyto')]).toEqual([true, T.replySenderUnread]);
    t.type('to', 'other@example.test');
    expect([t.shown('.ydv-replyto'), t.text('.ydv-replyto')]).toEqual([true, T.replySenderUnread]);
  });

  test('the reply notice: a bare sender address is read; no reply, a reply that cannot be opened, a text — no notice; and a draft that opens already pointing elsewhere has it', async () => {
    await opened({ draft: REPLY({ recipients: { to: ['other@example.test'], cc: [] }, who: [{ value: 'other@example.test', contacts: null }] }) });
    expect([t.shown('.ydv-replyto'), t.text('.ydv-replyto')]).toEqual([true, T.replyNotSender]);
    t.close();
    await opened({ draft: REPLY({ reply: { unavailable: true } }) });
    expect(t.shown('.ydv-replyto')).toBe(false);
    t.close();
    await opened({ draft: REPLY({ reply: { from: 'Client@Example.test', subject: 's', date: null } }) });
    expect(t.shown('.ydv-replyto')).toBe(false);
    t.type('to', 'x@example.test'); t.type('cc', '');
    expect(t.shown('.ydv-replyto')).toBe(true);
    t.close();
    t.close();
    await opened({ draft: EMAIL({ recipients: { to: ['other@example.test'], cc: [] } }) });
    expect(t.shown('.ydv-replyto')).toBe(false);
    t.close();
    await opened({ draft: SMS() });
    expect(t.shown('.ydv-replyto')).toBe(false);
    expect([t.w.ycDraftView._addressIn('A <B@C.test>'), t.w.ycDraftView._addressIn(' b@c.test '), t.w.ycDraftView._addressIn('A <B@C.test> x'), t.w.ycDraftView._addressIn(''), t.w.ycDraftView._addressIn(null)]).toEqual(['b@c.test', 'b@c.test', null, null, null]);
  });
});

describe('one address once, as the send route counts it: the rows shown are the recipients sent', () => {
  test('To "A@Example.test, a@example.test" and Cc "a@example.test": one row, one recipient, no Cc', async () => {
    await opened({ on: { who: (p) => ({ status: 'success', who: p.values.map((value) => ({ value, contacts: null })) }) } });
    t.type('to', 'A@Example.test, a@example.test');
    t.type('cc', 'a@example.test');
    t.leave('cc');
    await t.flush();
    expect(t.log[1]).toEqual(['/api/mcp-drafts/5/who', 'POST', { values: ['A@Example.test'] }]);
    expect([t.who('to'), t.who('cc')]).toEqual([[['is-unknown', 'A@Example.test — not a contact in YisraCase']], []]);
    await press('.ydv-send');
    expect(t.sends()[0][2]).toEqual({ mailbox_id: 3, to: ['A@Example.test'], subject: 'Your hearing', body_text: BODY, signature: true });
    expect('cc' in t.sends()[0][2]).toBe(false);
  });

  test('To beats Cc; the limit counts each address once', async () => {
    expect(t = null).toBeNull();
    const x = boot();
    expect(x.w.ycDraftView._recipientsFrom('a@x.test; B@x.test', 'b@X.test, c@x.test, A@x.test,c@x.test')).toEqual({ to: ['a@x.test', 'B@x.test'], cc: ['c@x.test'] });
    expect(x.w.ycDraftView._recipientsFrom('', 'a@x.test')).toEqual({ to: [], cc: ['a@x.test'] });
    // names that are properties of every object are addresses like any other
    expect(x.w.ycDraftView._recipientsFrom('constructor, __proto__, constructor', 'toString')).toEqual({ to: ['constructor', '__proto__'], cc: ['toString'] });
    x.close();
    await opened();
    t.type('to', 'a@example.test, b@example.test, c@example.test, A@example.test, B@example.test, C@example.test');   // six entries, three addresses
    await press('.ydv-send');
    expect(t.sends()[0][2].to).toEqual(['a@example.test', 'b@example.test', 'c@example.test']);
  });
});

describe('what is sent is what the boxes hold when Send is pressed', () => {
  // A value put into a box without the page hearing of it (an extension, autofill, a script): no input event.
  const put = (name, value) => { t.field(name).value = value; };

  test('recipients that are not the ones the rows showed: the rows are redrawn, the server is asked, and a SECOND press sends them', async () => {
    await opened({ on: { who: (p) => ({ status: 'success', who: p.values.map((value) => ({ value, contacts: null })) }) } });
    put('to', 'elsewhere@example.test');
    expect(t.who('to').map((r) => r[1])).toEqual(['client@example.test — a contact in YisraCase, named: Jane Client (contact 41)', 'stranger@example.test — not a contact in YisraCase']);
    await press('.ydv-send');
    expect([t.sends(), t.counts.sending]).toEqual([[], undefined]);
    expect([t.text('.ydv-status'), t.q('.ydv-status').classList.contains('is-error'), t.q('.ydv-send').disabled]).toEqual([T.recipientsChanged, true, false]);
    expect(t.who('to')).toEqual([['is-unknown', 'elsewhere@example.test — not a contact in YisraCase']]);   // asked, and answered
    expect(t.log[1]).toEqual(['/api/mcp-drafts/5/who', 'POST', { values: ['elsewhere@example.test'] }]);
    await press('.ydv-send');
    expect(t.sends()).toHaveLength(1);
    expect(t.sends()[0][2].to).toEqual(['elsewhere@example.test']);
    expect(t.text('.ydv-status')).toBe('Sent.');
  });

  test('a Cc put in unseen, and a number changed unseen, are the same', async () => {
    await opened();
    put('cc', 'hidden@example.test');
    await press('.ydv-send');
    expect([t.sends(), t.text('.ydv-status')]).toEqual([[], T.recipientsChanged]);
    expect(t.who('cc')).toEqual([['is-unknown', 'hidden@example.test — not a contact in YisraCase']]);   // drawn, and asked about
    t.close();
    await opened({ draft: SMS() });
    put('to', '2485550199');
    await press('.ydv-send');
    expect([t.sends(), t.text('.ydv-status')]).toEqual([[], T.recipientsChanged]);
    await press('.ydv-send');
    expect(t.sends()[0][2].to).toBe('2485550199');
  });

  test('the same recipients spelled another way, and other words in the subject or the message: sent at the first press, as the boxes hold them', async () => {
    await opened();
    put('to', 'CLIENT@example.test ;stranger@example.test');
    put('subject', 'Moved');
    put('body', 'It is on Tuesday.');
    await press('.ydv-send');
    expect(t.sends()).toHaveLength(1);
    expect(t.sends()[0][2]).toEqual({ mailbox_id: 3, to: ['CLIENT@example.test', 'stranger@example.test'], subject: 'Moved', body_text: 'It is on Tuesday.', signature: true });
    expect(t.sends()[0][3]['Idempotency-Key']).toBe(keyFor(5, '/api/mail/send', t.sends()[0][2]));
  });

  test('the tick does not carry over a recipient change: it is cleared, and asked for again', async () => {
    await opened({ draft: EMAIL({ send_started_at: STARTED }) });
    t.q('.ydv-ack-box').click();
    put('to', 'elsewhere@example.test');
    await press('.ydv-send');
    expect([t.sends(), t.text('.ydv-status'), t.q('.ydv-ack-box').checked, t.q('.ydv-send').disabled]).toEqual([[], T.recipientsChanged, false, true]);
  });
});

describe('the status line is brought to where the person is looking', () => {
  test('every status the view writes scrolls the line into view inside the column; an empty one does not', async () => {
    await opened({ on: { mail: apiError(502, { message: 'The mail server did not confirm.' }) } });
    const calls = [];
    t.w.Element.prototype.scrollIntoView = function (o) { calls.push([this.className, o]); };
    await press('.ydv-send');
    expect(t.text('.ydv-status')).toBe(T.unknownServer('The mail server did not confirm'));
    expect(calls.length).toBeGreaterThanOrEqual(3);                // checking, sending, the outcome
    expect(calls[calls.length - 1]).toEqual(['ydv-status is-error', { block: 'nearest', inline: 'nearest' }]);
    expect(calls.every((c) => /^ydv-status/.test(c[0]))).toBe(true);
    // a scrollIntoView that throws does not break the page
    t.w.Element.prototype.scrollIntoView = function () { throw new Error('no'); };
    t.type('subject', '');
    t.q('.ydv-ack-box').click();
    await press('.ydv-send');
    expect(t.text('.ydv-status')).toBe('Not sent: add a subject.\n' + T.unknownKept);
  });
  test('opening a draft scrolls nothing', async () => {
    const calls = [];
    t = boot();
    t.w.Element.prototype.scrollIntoView = function () { calls.push(this.className); };
    t.w.ycDraftView.openPending();
    await t.flush();
    expect([t.shown('.ydv-send'), calls]).toEqual([true, []]);
  });
});

describe('through the shell\'s REAL apiSend (public/index.html), over a stand-in fetch', () => {
  const CLOSED = () => apiError(409, { status: 'error', code: 'FIRM_CLOSED', closed_name: 'Shabbos', until: '2026-12-26T23:18:00Z', message: 'The firm is closed now' });
  const closedUnless = (h) => (h['X-Send-While-Closed'] ? MAIL_OK : CLOSED());
  const BODY_OUT = { mailbox_id: 3, to: ['client@example.test', 'stranger@example.test'], subject: 'Your hearing', body_text: BODY, signature: true };
  const KEY = keyFor(5, '/api/mail/send', BODY_OUT);

  test('the firm is closed, and the person says Send now: the SAME request and key go once more with the shell\'s header, and the send is recorded', async () => {
    await opened({ real: true, on: { mail: (_p, h) => closedUnless(h) } });
    await press('.ydv-send');
    expect(t.swalCalls.map((o) => [o.title, o.confirmButtonText])).toEqual([['The firm is closed', 'Send now']]);
    expect(t.sends()).toEqual([
      ['/api/mail/send', 'POST', BODY_OUT, { 'Idempotency-Key': KEY }],
      ['/api/mail/send', 'POST', BODY_OUT, { 'Idempotency-Key': KEY, 'X-Send-While-Closed': '1' }],
    ]);
    expect(t.log[t.log.length - 1].slice(0, 3)).toEqual(['/api/mcp-drafts/5/sent', 'POST', { provider_message_id: '<sent-1@example.test>' }]);
    expect([t.text('.ydv-status'), t.shown('.ydv-send')]).toEqual(['Sent.', false]);
  });
  test('the firm is closed, and the person says Don\'t send: one request, nothing recorded, "Not sent", Send still there', async () => {
    await opened({ real: true, swal: { isConfirmed: false }, on: { mail: (_p, h) => closedUnless(h) } });
    await press('.ydv-send');
    expect(t.swalCalls).toHaveLength(1);
    expect([t.sends().length, t.counts.sent, t.text('.ydv-status'), t.shown('.ydv-send'), t.q('.ydv-send').disabled, t.shown('.ydv-ack')]).toEqual([1, undefined, T.notSentClosed, true, false, false]);
  });
  test('closed AND opted out: both questions, each answered yes, one message', async () => {
    await opened({ real: true, on: { mail: (p, h) => (!h['X-Send-While-Closed'] ? CLOSED() : p.acknowledge_optout === true ? MAIL_OK : apiError(409, { status: 'error', code: 'opted_out', message: 'client@example.test has opted out of email.' })) } });
    await press('.ydv-send');
    expect([t.swalCalls.length, t.confirms.length, t.text('.ydv-status'), t.counts.sent]).toEqual([1, 1, 'Sent.', 1]);
    expect(t.sends().map((c) => [c[2].acknowledge_optout === true, c[3]['Idempotency-Key'], c[3]['X-Send-While-Closed']])).toEqual([[false, KEY, undefined], [false, KEY, '1'], [true, KEY, '1']]);
  });
  test('the superuser\'s password step cancelled: nothing sent, said so', async () => {
    await opened({ real: true, on: { mail: apiError(401, { status: 'error', code: 'elevation_required', message: 'Confirm your password' }) } });
    await press('.ydv-send');
    expect([t.sends().length, t.counts.sent, t.text('.ydv-status')]).toEqual([1, undefined, T.notSentPassword]);
  });
  test('the request never arrives (fetch rejects): not known, and no second request is made by the page', async () => {
    await opened({ real: true, on: { mail: new TypeError('Failed to fetch') } });
    await press('.ydv-send');
    expect([t.sends().length, t.counts.sent, t.text('.ydv-status'), t.q('.ydv-send').disabled, t.shown('.ydv-ack')]).toEqual([1, undefined, T.unknown, true, true]);
  });
  test('the one 404 from the real transport is the one sentence', async () => {
    await opened({ real: true, draft: NOT_FOUND() });
    expect(t.text('.ydv-msg')).toBe(T.notFound);
  });
});

describe('the mobile survey\'s fixtures (scripts/mobile-survey/fixtures/api/mcp-drafts) are drafts this view draws', () => {
  const fixture = (id) => JSON.parse(read(`scripts/mobile-survey/fixtures/api/mcp-drafts/${id}.json`));
  test.each([[9101, 'email', true], [9102, 'email', true], [9103, 'sms', true], [9104, 'email', false], [9105, 'email', true]])('%i: drawn, with Send as the survey step expects', async (id, channel, send) => {
    const f = fixture(id);
    expect([f.status, f.draft.id, f.draft.channel]).toEqual(['success', id, channel]);
    await opened({ draft: { ...f.draft, id: 5 } });
    expect([t.text('.ydv-msg'), t.shown('.ydv-send'), t.shown('.ydv-discard'), t.shown('.ydv-state'), t.field('body').value]).toEqual(['', send, send, !send, f.draft.body]);
    expect(t.shown('.ydv-hidden')).toBe(false);
    // invented data only
    const all = JSON.stringify(f);
    expect((all.match(/[\w.+-]+@[\w.-]+/g) || []).filter((a) => !/(^|\.)example\.test$/.test(a.split('@')[1]))).toEqual([]);
    expect((all.match(/\b\d{10}\b/g) || []).filter((n) => !/^248555\d{4}$/.test(n))).toEqual([]);
  });
  test('9101 has one recipient who is a contact and one who is not; 9102 answers a message; 9105 carries the mark of a started send; the survey walks all five', async () => {
    await opened({ draft: { ...fixture(9101).draft, id: 5 } });
    expect(t.who('to').map((r) => r[0])).toEqual(['is-known', 'is-unknown']);
    t.close();
    await opened({ draft: { ...fixture(9102).draft, id: 5 } });
    expect([t.shown('.ydv-f-reply'), t.who('cc').map((r) => r[0]), t.shown('.ydv-signone')]).toEqual([true, ['is-unknown'], true]);
    const SURVEY = read('scripts/mobile-survey/survey.js');
    t.close();
    await opened({ draft: { ...fixture(9105).draft, id: 5 } });
    expect([t.shown('.ydv-started'), t.shown('.ydv-replyto'), t.shown('.ydv-ack'), t.q('.ydv-send').disabled]).toEqual([true, true, true, true]);
    expect([t.who('to').map((r) => r[0]), t.who('cc').map((r) => r[0]), t.qa('.ydv-who-flag').length, t.qa('.ydv-who-name').length, t.qa('.ydv-who-noname').length]).toEqual([['is-known is-odd', 'is-unknown'], ['is-known'], 1, 1, 1]);
    for (const id of [9101, 9102, 9103, 9104]) expect([id, fixture(id).draft.send_started_at, fixture(id).draft.send_starts]).toEqual([id, null, 0]);
    expect(fixture(9105).draft.send_starts).toBe(1);
    expect(SURVEY).toContain("[['email', 9101, true], ['reply', 9102, true], ['text', 9103, true], ['sent', 9104, false], ['started', 9105, true]]");
    expect(SURVEY).toContain("await record('dialog:draft:' + key, dm, await shot('dialog_draft_' + key));");
  });
});

describe('the two pure readers', () => {
  test('a US number as the phone route reads it', () => {
    t = boot();
    const ten = t.w.ycDraftView._tenOf;
    expect(['2485550123', '(248) 555-0123', '+1 248.555.0123', '1-248-555-0123'].map(ten)).toEqual(['2485550123', '2485550123', '2485550123', '2485550123']);
    expect(['248555012', '24855501234', '2-2485550123', '2485550123 x5', 'call 2485550123', '', null, '2485550123,2485550124'].map(ten)).toEqual([null, null, null, null, null, null, null, null]);
  });
  test('the entries of an address field', () => {
    t = boot();
    expect(Array.from(t.w.ycDraftView._emailList(' a@example.test,b@example.test;\n c@example.test  '))).toEqual(['a@example.test', 'b@example.test', 'c@example.test']);
    expect(Array.from(t.w.ycDraftView._emailList(' , ; '))).toEqual([]);
  });
});
