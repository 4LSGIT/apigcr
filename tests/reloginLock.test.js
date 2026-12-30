// The sign-in box on a page somebody already holds (public/index.html: PAGE_HOLDER, loginBlocking, login).
//
// Once a person has had a live session in a page load, a session that ran out signs THAT person back in: the
// name is fixed, and anyone else presses "Not <name>? Sign out", which leaves the page. The fixed field is only
// the page's own control, so login() checks again once /login has answered: a token for anyone else is stored
// for the next page load, never used on this one, and the page is left. Leaving (ycLeaveHeldPage) loads this same
// path again WITHOUT the last person's workspace: the address keeps only a ?snippet= / ?draft= link, the cached
// file names are dropped, and the workspace's address writer is stopped.
//
// What runs here is the shell's own code, lifted from public/index.html by its anchors and run in one scope in a
// JSDOM page: the auth-state block (the holder, the token readers, View-as storage, apiSend), loginBlocking,
// login and logout. The box is the REAL SweetAlert bundle the public pages ship (public/js/vendor), rendered, and
// the tests press its real buttons. Stand-ins: fetch (scripted), location (replace is recorded: JSDOM cannot
// navigate), Toast, the three forget() owners, and the three helpers apiSend names that live further down the
// shell. Every wait is bounded.

'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const INDEX = read('public/index.html');
const SWAL = read('public/js/vendor/sweetalert2-11.26.25.all.min.js');

const cut = (from, to) => {
  const a = INDEX.indexOf(from);
  const b = INDEX.indexOf(to, a);
  if (a < 0 || b <= a) throw new Error('anchor not found: ' + from.slice(0, 50) + ' … ' + to.slice(0, 50));
  return INDEX.slice(a, b);
};
const AUTH = cut('    // ---- Global auth state ----', "    Object.defineProperty(window, 'apiSend'");
const LOGIN = cut(' async function loginBlocking() {', '// ── Sending while the firm is closed');
const LOGOUT = cut('    function logout() {', '    /**\n     * A file\'s sub-tab token');
// The workspace's address writer, its switch, and the leave itself.
const WS = cut('    var _wsSyncEnabled = false;', '    function enableWorkspaceUrlSync() {');

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const LIVE = 4102444800;
const PAST = 1000000000;
const tok = (claims, mark) => `${b64({ alg: 'none' })}.${b64(claims)}.${mark || 'sig'}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Bounded: a condition that never comes true fails the test instead of hanging it.
const until = async (fn, what) => {
  for (let i = 0; i < 200; i++) {
    if (fn()) return;
    await sleep(5);
  }
  throw new Error('timed out waiting for: ' + what);
};
// 'pending' when the promise has not settled within the wait.
const stateOf = (p, ms = 120) => Promise.race([
  p.then(() => 'resolved', () => 'rejected'),
  sleep(ms).then(() => 'pending'),
]);

const pages = [];
afterEach(() => { while (pages.length) { try { pages.pop().close(); } catch (_) { } } });

// A page as the shell boots it. `stored` is localStorage's jwt, `viewAs` sessionStorage's View-as token.
function boot({ stored = null, viewAs = null, at = '/', labels = null, elev = null } = {}) {
  const dom = new JSDOM('<!DOCTYPE html><html><head></head><body></body></html>', {
    runScripts: 'dangerously', pretendToBeVisual: true, url: 'https://app.example.test' + at, virtualConsole: new VirtualConsole(),
  });
  const w = dom.window;
  pages.push(w);
  if (stored != null) w.localStorage.setItem('jwt', stored);
  if (viewAs != null) w.sessionStorage.setItem('yc_view_as_jwt', viewAs);
  if (labels != null) w.sessionStorage.setItem('ycFileLabels', labels);
  if (elev != null) w.sessionStorage.setItem('su_elev', elev);
  w.matchMedia = w.matchMedia || (() => ({ matches: false, addListener() { }, removeListener() { }, addEventListener() { }, removeEventListener() { } }));
  w.scrollTo = () => { };
  w.eval(SWAL);
  const rec = { events: [], fetches: [], forgot: { snippet: 0, draft: 0, code: 0 }, loginAnswer: null };
  w.__rec = rec;
  w.ycSnippetView = { isOpen: () => true, forget: () => { rec.forgot.snippet++; } };
  w.ycDraftView = { isOpen: () => true, forget: () => { rec.forgot.draft++; } };
  w.ycCodeBox = { hasSession: () => true, forget: () => { rec.forgot.code++; } };
  w.Toast = { fire: () => { } };
  w.__fetch = async (url, opts = {}) => {
    rec.fetches.push({ url, opts });
    if (url === '/login') {
      const a = rec.loginAnswer;
      if (!a) return { ok: false, status: 401, json: async () => ({ error: 'no' }) };
      return { ok: true, status: 200, json: async () => ({ token: a }) };
    }
    const body = JSON.stringify({ ok: true });
    return { ok: true, status: 200, statusText: 'OK', json: async () => ({ ok: true }), text: async () => body, clone() { return this; } };
  };
  w.__location = {
    get href() { return w.location.href; },
    replace: (u) => { rec.events.push('leave ' + u); }, reload: () => { rec.events.push('reload'); }, assign: (u) => { rec.events.push('assign ' + u); },
  };
  w.__wsUrl = 'https://app.example.test/?files=c9&open=file%3A0';
  w.eval(`(function (location, fetch) {
    const E = (id) => document.getElementById(id);
    const getSuElevToken = () => null;
    const elevateBlocking = async () => null;
    const confirmSendWhileClosed = async () => false;
    const YC_LABEL_KEY = "ycFileLabels";
    const currentOpenFilesUrl = () => window.__wsUrl;
    ${AUTH}
    ${LOGIN}
    ${LOGOUT}
    ${WS}
    const realLogout = logout;
    logout = function () { __rec.events.push('logout'); return realLogout(); };
    window.__t = {
      loginBlocking, login, apiSend, leave: ycLeaveHeldPage, sync: syncWorkspaceUrl, enableSync: () => { _wsSyncEnabled = true; },
      breakDecode: () => { getJwtPayload = () => { throw new Error('the token reader threw'); }; },
    };
  })(window.__location, window.__fetch);`);
  const t = w.__t;
  const box = {
    name: () => w.document.getElementById('username'),
    password: () => w.document.getElementById('password'),
    hint: () => w.document.getElementById('loginLockedHint'),
    out: () => w.Swal.getCancelButton(),
    outShown: () => { const b = w.Swal.getCancelButton(); return !!b && b.style.display !== 'none'; },
    // The box is drawn at once; SweetAlert calls didOpen (the Enter keys) on a 0 ms timer after that, and a timer
    // set earlier always fires before the one this waits on.
    open: async () => { await until(() => !!w.Swal.getPopup() && !!w.document.getElementById('password'), 'the sign-in box'); await sleep(15); },
    signIn: (password = 'pw') => { box.password().value = password; w.Swal.getConfirmButton().click(); },
    reloads: () => rec.events.filter((e) => e.startsWith('leave ')).length,
    logins: () => rec.fetches.filter((f) => f.url === '/login').map((f) => JSON.parse(f.opts.body)),
  };
  return { w, t, rec, box };
}

const ALICE = { sub: 6, username: 'alice' };
const BOB = { sub: 7, username: 'bob' };
const live = (who, mark) => tok({ ...who, exp: LIVE }, mark);
const ended = (who, mark) => tok({ ...who, exp: PAST }, mark);
const A1 = live(ALICE, 'a1');

describe('a page nobody holds yet', () => {
  test('booted with no token: the name can be typed, there is no sign-out button and no hint, anyone signs in and the page is not reloaded', async () => {
    const { w, t, rec, box } = boot();
    const p = t.loginBlocking();
    await box.open();
    expect(box.name().readOnly).toBe(false);
    expect(box.name().value).toBe('');
    expect(box.outShown()).toBe(false);
    expect(box.hint()).toBeNull();
    box.name().value = 'bob';
    rec.loginAnswer = live(BOB, 'b1');
    box.signIn();
    expect(await stateOf(p)).toBe('resolved');
    expect(box.logins()).toEqual([{ username: 'bob', password: 'pw' }]);
    expect(w.AUTH_STATE.jwt).toBe(rec.loginAnswer);
    expect(w.localStorage.getItem('jwt')).toBe(rec.loginAnswer);
    expect(rec.events).toEqual([]);
  });

  test('booted with a token that had run out: the name is prefilled and can be changed, and another person signs in without a reload', async () => {
    const { w, t, rec, box } = boot({ stored: ended(ALICE) });
    const p = t.loginBlocking();
    await box.open();
    expect(box.name().readOnly).toBe(false);
    expect(box.name().value).toBe('alice');
    expect(box.outShown()).toBe(false);
    expect(box.hint()).toBeNull();
    box.name().value = 'bob';
    rec.loginAnswer = live(BOB, 'b1');
    box.signIn();
    expect(await stateOf(p)).toBe('resolved');
    expect(w.AUTH_STATE.jwt).toBe(rec.loginAnswer);
    expect(rec.events).toEqual([]);
    expect(rec.forgot).toEqual({ snippet: 1, draft: 1, code: 1 });
  });

  test('the first sign-in makes that person the holder: the next box is theirs, under the name they signed in with', async () => {
    const { t, rec, box } = boot();
    const p = t.loginBlocking();
    await box.open();
    box.name().value = 'Bob';
    rec.loginAnswer = live(BOB, 'b1');
    box.signIn();
    expect(await stateOf(p)).toBe('resolved');
    t.loginBlocking();
    await until(() => box.name() && box.name().readOnly === true, 'the fixed name');
    expect(box.name().value).toBe('Bob');
    expect(box.outShown()).toBe(true);
    expect(box.out().textContent).toBe('Not Bob? Sign out');
  });

  test('a sign-out press that reaches a box with no holder does nothing of the kind: no logout, no reload, the caller carries on', async () => {
    const { w, t, rec, box } = boot();
    const p = t.loginBlocking();
    await box.open();
    w.Swal.clickCancel();
    expect(await stateOf(p)).toBe('resolved');
    expect(rec.events).toEqual([]);
  });
});

describe('a page somebody holds', () => {
  test('the name is the holder\'s and fixed, a hint says the session ended, and one more button names them', async () => {
    const { w, t, box } = boot({ stored: live(ALICE) });
    t.loginBlocking();
    await box.open();
    expect(box.name().readOnly).toBe(true);
    expect(box.name().hasAttribute('readonly')).toBe(true);
    expect(box.name().value).toBe('alice');
    expect(box.hint().textContent).toBe('Your session ended. Enter your password to carry on where you were.');
    expect(box.hint().className).toBe('yc-hint');
    expect(box.outShown()).toBe(true);
    expect(box.out().textContent).toBe('Not alice? Sign out');
    // A long name wraps inside its button (the six-width survey measures it: dialog:relogin-locked).
    expect(box.out().style.overflowWrap).toBe('anywhere');
    expect(box.out().style.maxWidth).toBe('100%');
    // Forgot Password and Login are still there.
    expect(w.Swal.getDenyButton().style.display).not.toBe('none');
    expect(w.Swal.getDenyButton().textContent).toBe('Forgot Password');
    expect(w.Swal.getConfirmButton().textContent.trim()).toBe('Login');
  });

  test.each([
    ['"><img src=x onerror=1>'],
    ['a&b "q" \'r\' <b>bold</b> &amp; ${7*7}'],
  ])('a name is text, in the field and in the button, fixed or not: %s', async (name) => {
    for (const stored of [live({ sub: 6, username: name }), ended({ sub: 6, username: name })]) {
      const { w, t, box } = boot({ stored });
      t.loginBlocking();
      await box.open();
      const popup = w.Swal.getPopup();
      expect(box.name().value).toBe(name);
      // The box's own picture and nothing a name could have made.
      expect(popup.querySelectorAll('.swal2-html-container img').length).toBe(1);
      expect(popup.querySelectorAll('.swal2-html-container b, [onerror]').length).toBe(0);
      expect(popup.querySelectorAll('.swal2-html-container input').length).toBe(2);
      expect(w.document.querySelectorAll('#username').length).toBe(1);
      if (stored === live({ sub: 6, username: name })) {
        expect(box.name().readOnly).toBe(true);
        expect(box.out().textContent).toBe(`Not ${name}? Sign out`);
        expect(box.out().children.length).toBe(0);
      } else {
        expect(box.name().readOnly).toBe(false);
        expect(box.outShown()).toBe(false);
      }
    }
  });

  test('the same person signs back in: no reload, the new token is the page\'s, the request that waited goes out with it, nothing is forgotten', async () => {
    const { w, t, rec, box } = boot({ stored: live(ALICE, 'a1') });
    w.AUTH_STATE.jwt = ended(ALICE, 'a1');
    const call = t.apiSend('/api/thing');
    await box.open();
    expect(box.name().readOnly).toBe(true);
    rec.loginAnswer = live({ sub: '6', username: 'alice' }, 'a2');
    box.signIn('secret');
    expect(await stateOf(call)).toBe('resolved');
    expect(box.logins()).toEqual([{ username: 'alice', password: 'secret' }]);
    expect(w.AUTH_STATE.jwt).toBe(rec.loginAnswer);
    expect(w.localStorage.getItem('jwt')).toBe(rec.loginAnswer);
    const sent = rec.fetches.filter((f) => f.url === '/api/thing');
    expect(sent.length).toBe(1);
    expect(sent[0].opts.headers.Authorization).toBe('Bearer ' + rec.loginAnswer);
    expect(rec.events).toEqual([]);
    expect(rec.forgot).toEqual({ snippet: 0, draft: 0, code: 0 });
  });

  test('Enter in the password field, and in the fixed name, signs in', async () => {
    for (const id of ['password', 'username']) {
      const { w, t, rec, box } = boot({ stored: live(ALICE, 'a1') });
      const p = t.loginBlocking();
      await box.open();
      rec.loginAnswer = live(ALICE, 'a2');
      box.password().value = 'pw';
      w.document.getElementById(id).dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      expect(await stateOf(p)).toBe('resolved');
      expect(box.logins()).toEqual([{ username: 'alice', password: 'pw' }]);
      expect(w.AUTH_STATE.jwt).toBe(rec.loginAnswer);
    }
  });

  test('the name changed by script and /login answering for that other person: their token is stored for the next page load and never used on this one, the page reloads once, and what waited never carries on', async () => {
    const { w, t, rec, box } = boot({ stored: live(ALICE, 'a1') });
    const old = ended(ALICE, 'a1');
    w.AUTH_STATE.jwt = old;
    const call = t.apiSend('/api/thing');
    await box.open();
    box.name().readOnly = false;
    box.name().value = 'bob';
    rec.loginAnswer = live(BOB, 'b1');
    box.signIn();
    await until(() => box.reloads() > 0, 'the leave');
    expect(await stateOf(call)).toBe('pending');
    expect(box.logins()).toEqual([{ username: 'bob', password: 'pw' }]);
    expect(w.localStorage.getItem('jwt')).toBe(rec.loginAnswer);
    expect(w.AUTH_STATE.jwt).toBe(old);
    expect(w.AUTH_STATE.username).toBe('alice');
    expect(rec.events).toEqual(['leave /']);
    expect(rec.fetches.filter((f) => f.url === '/api/thing').length).toBe(0);
    expect(rec.forgot).toEqual({ snippet: 1, draft: 1, code: 1 });
  });

  // login() itself, past the box: each row is one way of not being provably the holder.
  test.each([
    ['another person', {}, live(BOB, 'b1')],
    ['a new token that cannot be read', {}, 'not-a-token'],
    ['a new token with no user id', {}, tok({ username: 'alice', exp: LIVE }, 'n1')],
    ['the page\'s last token gone', { jwt: null }, live(ALICE, 'a2')],
    ['the page\'s last token unreadable', { jwt: 'x.y.z' }, live(ALICE, 'a2')],
    ['the page\'s last token a View-as one for the same user id', { jwt: tok({ ...ALICE, view_as: true, act: { sub: '1', username: 'it' }, exp: PAST }, 'v1') }, live(ALICE, 'a2')],
    ['a holder whose token carried no user id', { stored: tok({ username: 'alice', exp: LIVE }, 'h0') }, tok({ username: 'alice', exp: LIVE }, 'h1')],
    // The two that a careless text comparison would let through: "undefined" against a missing id, either way round.
    ['a holder with no user id and a new token whose id is the word undefined', { stored: tok({ username: 'alice', exp: LIVE }, 'h0') }, tok({ sub: 'undefined', username: 'alice', exp: LIVE }, 'h2')],
    ['a holder whose id is the word undefined and a new token with none', { stored: tok({ sub: 'undefined', username: 'alice', exp: LIVE }, 'h3') }, tok({ username: 'alice', exp: LIVE }, 'h4')],
    ['a token reader that throws', { breakDecode: true }, live(ALICE, 'a2')],
  ])('fail closed — %s: reload, the token stored and not used, the caller left waiting', async (_what, how, answer) => {
    const stored = how.stored || A1;
    const { w, t, rec, box } = boot({ stored });
    if ('jwt' in how) w.AUTH_STATE.jwt = how.jwt;
    if (how.breakDecode) t.breakDecode();
    const before = w.AUTH_STATE.jwt;
    rec.loginAnswer = answer;
    const p = t.login('alice', 'pw');
    await until(() => box.reloads() > 0, 'the leave');
    expect(await stateOf(p)).toBe('pending');
    expect(rec.events).toEqual(['leave /']);
    expect(w.localStorage.getItem('jwt')).toBe(answer);
    expect(w.AUTH_STATE.jwt).toBe(before);
  });

  test('the control for that table: the holder\'s own new token, user id as a number or as text, is taken with no reload', async () => {
    for (const sub of [6, '6']) {
      const { w, t, rec } = boot({ stored: A1 });
      rec.loginAnswer = live({ sub, username: 'alice' }, 'a2');
      expect(await t.login('alice', 'pw')).toBe(rec.loginAnswer);
      expect(w.AUTH_STATE.jwt).toBe(rec.loginAnswer);
      expect(rec.events).toEqual([]);
    }
  });

  test('a refused password changes nothing: no reload, the box stays, the old token stays', async () => {
    const { w, t, rec, box } = boot({ stored: A1 });
    const p = t.loginBlocking();
    await box.open();
    rec.loginAnswer = null;
    box.signIn('wrong');
    await until(() => /Login failed/.test(w.Swal.getValidationMessage().textContent), 'the refusal');
    expect(await stateOf(p, 40)).toBe('pending');
    expect(rec.events).toEqual([]);
    expect(w.AUTH_STATE.jwt).toBe(A1);
    expect(w.localStorage.getItem('jwt')).toBe(A1);
    expect(box.name().readOnly).toBe(true);
  });

  test('"Not <name>? Sign out": logout, then one reload, the stored token gone, and what waited never carries on', async () => {
    const { w, t, rec, box } = boot({ stored: A1 });
    w.AUTH_STATE.jwt = ended(ALICE, 'a1');
    const call = t.apiSend('/api/thing');
    await box.open();
    box.out().click();
    await until(() => box.reloads() > 0, 'the leave');
    expect(await stateOf(call)).toBe('pending');
    expect(rec.events).toEqual(['logout', 'leave /']);
    expect(w.localStorage.getItem('jwt')).toBeNull();
    expect(w.AUTH_STATE.jwt).toBeNull();
    expect(rec.fetches).toEqual([]);
    expect(rec.forgot).toEqual({ snippet: 1, draft: 1, code: 1 });
    // logout() blanks the remembered name and opens a box of its own for the moment before the page goes: it is
    // still the holder's, by the token's name.
    expect(w.AUTH_STATE.username).toBe('');
    await box.open();
    expect(box.name().readOnly).toBe(true);
    expect(box.name().value).toBe('alice');
    expect(box.out().textContent).toBe('Not alice? Sign out');
  });

  test('a person who renamed themselves in this page load is shown the new name, and signs in with it', async () => {
    const { w, t, rec, box } = boot({ stored: A1 });
    w.AUTH_STATE.username = 'alicia';
    const p = t.loginBlocking();
    await box.open();
    expect(box.name().readOnly).toBe(true);
    expect(box.name().value).toBe('alicia');
    expect(box.out().textContent).toBe('Not alicia? Sign out');
    rec.loginAnswer = live({ sub: 6, username: 'alicia' }, 'a2');
    box.signIn();
    expect(await stateOf(p)).toBe('resolved');
    expect(box.logins()).toEqual([{ username: 'alicia', password: 'pw' }]);
    expect(w.AUTH_STATE.jwt).toBe(rec.loginAnswer);
    expect(rec.events).toEqual([]);
  });

  test('Forgot Password with the name fixed asks for that name\'s reset, and comes back to the same fixed box', async () => {
    const { w, t, rec, box } = boot({ stored: A1 });
    t.loginBlocking();
    await box.open();
    w.Swal.getDenyButton().click();
    await until(() => !!w.Swal.getPopup() && /Send reset email/.test(w.Swal.getTitle().textContent), 'the reset question');
    w.Swal.getConfirmButton().click();
    await until(() => rec.fetches.some((f) => f.url === '/auth/forgot-password'), 'the reset request');
    const sent = rec.fetches.filter((f) => f.url === '/auth/forgot-password');
    expect(sent.length).toBe(1);
    expect(JSON.parse(sent[0].opts.body)).toEqual({ identifier: 'alice' });
    await until(() => !!w.Swal.getPopup() && /reset link has been sent/.test(w.Swal.getPopup().textContent), 'the notice');
    w.Swal.getConfirmButton().click();
    await until(() => !!box.name() && box.name().readOnly === true, 'the fixed box again');
    expect(box.name().value).toBe('alice');
    expect(box.out().textContent).toBe('Not alice? Sign out');
    expect(rec.events).toEqual([]);
  });
});

describe('leaving a held page for someone else', () => {
  // [the page's address, where it leaves to]
  const ADDRESSES = [
    ['/?files=c1~docs,p2&open=file%3A0', '/'],
    ['/?files=c1&open=tabCases~x&snippet=9001', '/?snippet=9001'],
    ['/?draft=9101&case=TESTCASE1,docs&contact=9001&appt=7&ask=hello&qp=1&manual=03#frag', '/?draft=9101'],
    ['/?snippet=12&snippet=abc&draft=7x&draft=&files=c1', '/?snippet=12'],
    ['/app/index.html?open=tabAll#h', '/app/index.html'],
    // Never a fragment: the same address with one would be a move within the page, not a fresh load.
    ['/#h', '/'],
    ['/?snippet=5#h', '/?snippet=5'],
    // A workspace value that is all digits is still not a link.
    ['/?files=123&open=456&case=789', '/'],
    ['/', '/'],
  ];
  const LABELS = JSON.stringify({ 'c1~docs': 'Smith, Jo — 24-12345' });

  test.each(ADDRESSES)('a sign-in as someone else, from %s, goes to %s: the workspace is not in the address, a filed link is, the cached file names and the superuser step are gone', async (at, to) => {
    const { w, t, rec, box } = boot({ stored: A1, at, labels: LABELS, elev: 'elev-token' });
    rec.loginAnswer = live(BOB, 'b1');
    const p = t.login('bob', 'pw');
    await until(() => box.reloads() > 0, 'the leave');
    expect(await stateOf(p, 40)).toBe('pending');
    expect(rec.events).toEqual(['leave ' + to]);
    expect(w.sessionStorage.getItem('ycFileLabels')).toBeNull();
    expect(w.sessionStorage.getItem('su_elev')).toBeNull();
    expect(w.localStorage.getItem('jwt')).toBe(rec.loginAnswer);
  });

  test.each(ADDRESSES)('"Not <name>? Sign out", from %s, goes to %s, the same way', async (at, to) => {
    const { w, t, rec, box } = boot({ stored: A1, at, labels: LABELS, elev: 'elev-token' });
    const p = t.loginBlocking();
    await box.open();
    box.out().click();
    await until(() => box.reloads() > 0, 'the leave');
    expect(await stateOf(p, 40)).toBe('pending');
    expect(rec.events).toEqual(['logout', 'leave ' + to]);
    expect(w.sessionStorage.getItem('ycFileLabels')).toBeNull();
    expect(w.sessionStorage.getItem('su_elev')).toBeNull();
  });

  test('the same person signing back in leaves the address, the cached names and the superuser step alone', async () => {
    const { w, t, rec } = boot({ stored: A1, at: '/?files=c1&open=file%3A0', labels: LABELS, elev: 'elev-token' });
    rec.loginAnswer = live(ALICE, 'a2');
    expect(await t.login('alice', 'pw')).toBe(rec.loginAnswer);
    expect(rec.events).toEqual([]);
    expect(w.sessionStorage.getItem('ycFileLabels')).toBe(LABELS);
    expect(w.sessionStorage.getItem('su_elev')).toBe('elev-token');
    expect(w.location.href).toBe('https://app.example.test/?files=c1&open=file%3A0');
  });

  test('the workspace cannot write the files back into the address once the page is leaving: neither a write queued before the leave nor one asked for after', async () => {
    // The control: this harness does see the write when the page is not leaving.
    const a = boot({ stored: A1, at: '/?files=c1' });
    a.t.enableSync();
    a.t.sync();
    await sleep(10);
    expect(a.w.location.href).toBe('https://app.example.test/?files=c9&open=file%3A0');

    const b = boot({ stored: A1, at: '/?files=c1', labels: LABELS });
    b.t.enableSync();
    b.t.sync();            // queued: it would run after the leave below, in this same task
    b.t.leave();
    b.t.sync();
    await sleep(10);
    b.t.sync();
    await sleep(10);
    expect(b.w.location.href).toBe('https://app.example.test/?files=c1');
    expect(b.rec.events).toEqual(['leave /']);
    expect(b.w.sessionStorage.getItem('ycFileLabels')).toBeNull();
  });

  test('source: the cached names\' key is the one the workspace writes, and the header\'s Log Out is as it was', () => {
    expect(INDEX).toContain('const YC_LABEL_KEY = "ycFileLabels";');
    expect(INDEX).toContain('sessionStorage.setItem(YC_LABEL_KEY, JSON.stringify(labels));');
    expect(INDEX).toContain("preConfirm: () => { logout(); location.reload(); }");
    expect(INDEX.match(/ycLeaveHeldPage\(\)/g).length).toBe(4);   // the function, its two callers, one comment
    expect(LOGOUT).not.toContain('ycLeaveHeldPage');
  });
});

describe('View-as', () => {
  const VIEWED = { sub: 9, username: 'viewed', view_as: true, view_as_mode: 'readonly', act: { sub: '6', username: 'alice' } };

  test('the name is not fixed and there is no sign-out button; a sign-in — the actor\'s, or the viewed user\'s own — always reloads and leaves View-as', async () => {
    for (const who of [ALICE, { sub: 9, username: 'viewed' }]) {
      const va = tok({ ...VIEWED, exp: LIVE }, 'v1');
      const { w, t, rec, box } = boot({ stored: A1, viewAs: va });
      expect(w.AUTH_STATE.jwt).toBe(va);
      w.AUTH_STATE.jwt = tok({ ...VIEWED, exp: PAST }, 'v1');
      const before = w.AUTH_STATE.jwt;
      const call = t.apiSend('/api/thing');
      await box.open();
      expect(box.name().readOnly).toBe(false);
      expect(box.name().value).toBe('viewed');
      expect(box.outShown()).toBe(false);
      expect(box.hint()).toBeNull();
      box.name().value = who.username;
      rec.loginAnswer = live(who, 'n1');
      box.signIn();
      await until(() => box.reloads() > 0, 'the leave');
      expect(await stateOf(call)).toBe('pending');
      expect(rec.events).toEqual(['leave /']);
      expect(w.localStorage.getItem('jwt')).toBe(rec.loginAnswer);
      expect(w.sessionStorage.getItem('yc_view_as_jwt')).toBeNull();
      expect(w.AUTH_STATE.jwt).toBe(before);
      expect(rec.fetches.filter((f) => f.url === '/api/thing').length).toBe(0);
    }
  });

  test('a page that started in View-as stays "someone else" whatever its token is swapped for', async () => {
    const { w, t, rec, box } = boot({ stored: A1, viewAs: tok({ ...VIEWED, exp: LIVE }, 'v1') });
    w.AUTH_STATE.jwt = live({ sub: 9, username: 'viewed' }, 'p1');
    rec.loginAnswer = live({ sub: 9, username: 'viewed' }, 'p2');
    const p = t.login('viewed', 'pw');
    await until(() => box.reloads() > 0, 'the leave');
    expect(await stateOf(p)).toBe('pending');
    expect(w.AUTH_STATE.jwt).not.toBe(rec.loginAnswer);
    expect(rec.events).toEqual(['leave /']);
  });
});

describe('where the page takes its token from (source)', () => {
  const SHELL = INDEX.slice(INDEX.indexOf('    // ---- Global auth state ----'));
  test('the shared jwt in localStorage is read once, at boot; after that only login() gives the page a token', () => {
    expect(INDEX.match(/localStorage\.getItem\(["']jwt["']\)/g)).toEqual(['localStorage.getItem("jwt")']);
    expect(INDEX.match(/AUTH_STATE\.jwt\s*=[^=][^;\n]*/g)).toEqual([
      'AUTH_STATE.jwt = viewAsToken || localStorage.getItem("jwt")',
      'AUTH_STATE.jwt = data.token',
      'AUTH_STATE.jwt = null',
      'AUTH_STATE.jwt = null',
    ]);
    expect(INDEX).not.toMatch(/addEventListener\(\s*['"]storage['"][^)]*\)[\s\S]{0,400}?['"]jwt['"]/);
    // The holder is set in exactly two places and cleared in none.
    expect(SHELL.match(/setPageHolder\([^)]*\)/g)).toEqual(['setPageHolder(token)', 'setPageHolder(AUTH_STATE.jwt)', 'setPageHolder(data.token)']);
    expect(SHELL.match(/PAGE_HOLDER\s*=[^=]/g).length).toBe(2);
  });
  test('the check comes after /login has answered and before the page takes the token', () => {
    const a = LOGIN.indexOf('throw new Error(data.error || "Login failed");');
    const b = LOGIN.indexOf('      if (PAGE_HOLDER) {');
    const c = LOGIN.indexOf('AUTH_STATE.jwt = data.token;');
    expect(a).toBeGreaterThan(-1);
    expect(b).toBeGreaterThan(a);
    expect(c).toBeGreaterThan(b);
    expect(LOGIN.indexOf('window.ycCodeBox.forget();')).toBeLessThan(b);
  });
});
