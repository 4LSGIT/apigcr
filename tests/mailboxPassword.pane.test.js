// tests/mailboxPassword.pane.test.js
//
/**
 * "Change password…" in Admin → Channels (public/mailboxAdmin.html) and the
 * dialog both pages share (public/js/mailboxPassword.js), booted in jsdom
 * against a mocked shell apiSend. Every action is dispatched on the rendered
 * control. The Settings card's half is tests/mySettings.test.js.
 * Mutation-checked by exit code.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
const HTML = read('mailboxAdmin.html');
const SCRIPTS = [read('js/mailboxColor.js'), read('js/mailboxPassword.js')];
const NEW = 'Correct-Horse-Battery-9';

const DOMS = [];
afterEach(() => { DOMS.splice(0).forEach((d) => { expect(d.errors).toEqual([]); d.window.close(); }); });

const box = (id, over = {}) => ({
  id, address: `box${id}@firm.test`, domain: 'firm.test', display_name: 'Box', color: '#2f6fd1',
  imap_host: 'imap.host.test', imap_port: 993, imap_user: `yc-box${id}@firm.test`, has_secret: true,
  send_credential_id: null, send_credential_email: null, alias_of: null, ingest_enabled: true,
  ingest_folders: { INBOX: { emit_to_rules: true } }, ingest_state: null, active: true, grant_count: 0,
  provider_login: { provider: 'MailHost', own_login: true }, provider_password: true,
  access: { can_read: true, can_send: true, can_manage: true, su: true }, ...over,
});

async function boot(rows, answer) {
  const dom = new JSDOM('<!DOCTYPE html><html><head></head><body></body></html>', { url: 'https://app.test/mailboxAdmin.html', runScripts: 'dangerously', pretendToBeVisual: true });
  const { window } = dom;
  const errors = [];
  DOMS.push({ window, errors });
  window.addEventListener('error', (e) => errors.push(String(e.error || e.message)));
  window.addEventListener('unhandledrejection', (e) => errors.push(String(e.reason)));
  window.confirm = () => true;
  const posts = [];
  window.apiSend = async (url, method = 'GET', payload = null) => {
    if (method !== 'GET') { posts.push({ url, method, payload: JSON.parse(JSON.stringify(payload)) }); return answer(url); }
    if (url === '/api/mailboxes') return { mailboxes: rows, viewer: { su: true } };
    if (url === '/api/users') return { users: [] };
    if (url === '/api/email-credentials') return { email_credentials: [] };
    throw new Error(`unexpected ${method} ${url}`);
  };
  const clean = HTML.replace(/<!--[\s\S]*?-->/g, '');
  window.document.head.innerHTML = /<style>[\s\S]*?<\/style>/.exec(clean)[0];
  window.document.body.innerHTML = /<body[^>]*>([\s\S]*)<\/body>/.exec(clean)[1].replace(/<script[\s\S]*?<\/script>/g, '');
  const inline = [...clean.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  for (const src of [...SCRIPTS, ...inline]) {
    const sc = window.document.createElement('script');
    sc.textContent = src;
    window.document.body.appendChild(sc);
  }
  const E = (id) => window.document.getElementById(id);
  const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
  await tick(50);
  const p = { window, E, tick, posts };
  p.edit = async (id) => { window.document.querySelector(`tr[data-id="${id}"] [data-act="edit"]`).click(); await tick(); };
  p.shown = (el) => { for (let e = el; e; e = e.parentElement) if (e.hidden) return false; return !!el; };
  p.type = (id, v) => { E(id).value = v; E(id).dispatchEvent(new window.Event('input', { bubbles: true })); };
  p.fill = (a = NEW, b = a) => { p.type('yc-mbpw-new', a); p.type('yc-mbpw-again', b); };
  p.key = (el, key) => el.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  // Tab as a browser does it: the step is its own unless the page prevented it.
  p.tab = (shiftKey = false) => (p.window.document.activeElement || p.window.document.body)
    .dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true, cancelable: true })) ? 'browser' : p.focused();
  p.focused = () => p.window.document.activeElement.id;
  p.open = async (id = 1) => { await p.edit(id); E('mb-provider-password-btn').click(); };
  return p;
}
const done = () => ({ status: 'success', message: 'The password of box1@firm.test was changed.' });

test('both pages load the one shared file; neither carries a copy of the dialog', () => {
  for (const f of ['mailboxAdmin.html', 'settings.html']) {
    expect(read(f).split('<script src="/js/mailboxPassword.js"></script>')).toHaveLength(2);
    expect(read(f)).not.toMatch(/yc-mbpw|\/provider-password'/);
  }
});

describe('the block in the editor', () => {
  test('there when the server says so; not on a box without, a new box, or a truthy stand-in', async () => {
    const p = await boot([box(1), box(2, { provider_password: false }), box(3, { alias_of: 1, provider_login: null, provider_password: false }), box(4, { provider_password: undefined }), box(5, { provider_password: 'x' })]);
    await p.edit(1);
    expect(p.shown(p.E('mb-provider-password-btn'))).toBe(true);
    expect(p.E('mb-provider-password-btn').textContent).toBe('Change password…');
    const wrap = p.E('mb-provider-password');
    expect(wrap.querySelector('.yc-flabel').textContent).toBe('Mailbox password');
    expect(wrap.querySelector('.yc-hint').textContent).toMatch(/mail apps will ask for the new password\. YisraCase is not affected/);
    expect(wrap.outerHTML).not.toMatch(/style=/);
    const next = async (open, title) => { // an open editor is closed first: it is never refilled
      p.E('mb-cancel').click();
      await open();
      expect([p.E('mb-backdrop').classList.contains('open'), p.E('mb-title').textContent]).toEqual([true, title]);
    };
    for (const id of [2, 3, 4, 5]) { await next(() => p.edit(id), `Edit ${box(id).address}`); expect([id, p.shown(wrap)]).toEqual([id, false]); }
    await next(() => p.edit(1), `Edit ${box(1).address}`);
    await next(async () => { p.E('new-btn').click(); await p.tick(); }, 'New mailbox');
    expect(p.shown(wrap)).toBe(false);
  });

  test('it appears once YisraCase has been given its own login, and waits while that runs', async () => {
    let finish;
    const own = (({ access, ...m }) => m)(box(1));
    const p = await boot([box(1, { imap_user: 'box1@firm.test', provider_login: { provider: 'MailHost', own_login: false }, provider_password: false }), box(2)],
      () => new Promise((r) => { finish = () => r({ mailbox: own, login: { imap_user: own.imap_user, sender: 'unchanged' } }); }));
    await p.edit(1);
    expect(p.shown(p.E('mb-provider-password'))).toBe(false);
    p.E('mb-own-login-btn').click();
    await p.tick();
    expect(p.E('mb-provider-password-btn').disabled).toBe(true);
    finish();
    await p.tick();
    expect(p.shown(p.E('mb-provider-password'))).toBe(true);
    expect(p.E('mb-provider-password-btn').disabled).toBe(false);
  });
});

describe('the dialog', () => {
  test('a real form of its own: hidden username = the mailbox, two new-password fields, the rule shown, labels by class', async () => {
    const p = await boot([box(1)], done);
    await p.open();
    const form = p.E('yc-mbpw-form');
    expect(form.tagName).toBe('FORM');
    expect(form.parentElement.closest('form')).toBeNull();        // not nested in the editor's
    const user = p.E('yc-mbpw-user');
    expect([user.autocomplete, user.hidden, user.value, user.form === form]).toEqual(['username', true, 'box1@firm.test', true]);
    for (const id of ['yc-mbpw-new', 'yc-mbpw-again']) {
      expect([p.E(id).type, p.E(id).autocomplete, p.E(id).form === form, p.E(id).hasAttribute('maxlength')]).toEqual(['password', 'new-password', true, false]);
      expect(p.window.document.querySelector(`label[for="${id}"]`).className).toBe('yc-flabel');
    }
    expect(p.window.getComputedStyle(user).display).toBe('none');
    expect(p.E('yc-mbpw-rule').textContent).toMatch(/8 to 128 characters \(12 or more is safer\)/);
    expect(p.E('yc-mbpw-rule').className).toBe('yc-hint');
    expect(p.E('yc-mbpw').outerHTML).not.toMatch(/ style=/);
    expect(p.E('yc-mbpw-addr').textContent).toBe('box1@firm.test');
    expect(p.window.document.activeElement.id).toBe('yc-mbpw-new');
    expect(p.E('yc-mbpw-msg').hidden).toBe(true);
    // Every rule is scoped by the dialog's id: it wins over style.css wherever that is loaded.
    const css = p.E('yc-mbpw').querySelector('style').textContent;
    for (const sel of css.split('}').map((r) => r.split('{')[0].trim()).filter(Boolean)) expect(sel).toMatch(/^#yc-mbpw\b/);
  });

  test('an address is text, never markup', async () => {
    const p = await boot([box(1, { address: '<img src=x onerror=alert(1)>@firm.test' })], done);
    await p.open();
    expect(p.E('yc-mbpw').querySelector('img')).toBeNull();
    expect(p.E('yc-mbpw-addr').textContent).toMatch(/^<img/);
  });

  test('submit is off until the password is valid and typed twice alike; a forced submit sends nothing', async () => {
    const p = await boot([box(1)], done);
    await p.open();
    const go = p.E('yc-mbpw-go');
    const state = () => [go.disabled, p.E('yc-mbpw-state').textContent];
    expect(state()).toEqual([true, '']);
    p.fill('short');
    expect(state()).toEqual([true, '']);
    p.fill(NEW, '');
    expect(state()).toEqual([true, '']);
    p.fill(NEW, `${NEW}x`);
    expect(state()).toEqual([true, 'The two do not match.']);
    go.click();
    // false = the browser's own submit is stopped: it would reload the page
    expect(p.E('yc-mbpw-form').dispatchEvent(new p.window.Event('submit', { bubbles: true, cancelable: true }))).toBe(false);
    p.fill(` ${NEW}`);
    p.E('yc-mbpw-form').dispatchEvent(new p.window.Event('submit', { bubbles: true, cancelable: true }));
    await p.tick();
    expect(p.posts).toEqual([]);
    p.fill();
    expect(state()).toEqual([false, '']);
    p.type('yc-mbpw-new', `${NEW}!`);                             // editing the FIRST field un-matches them too
    expect(go.disabled).toBe(true);
  });

  test('changed: one POST with exactly {password}; the server\'s message; the passwords are gone; Close', async () => {
    const p = await boot([box(1)], done);
    await p.open();
    p.fill();
    p.E('yc-mbpw-go').click();
    await p.tick();
    expect(p.posts).toEqual([{ url: '/api/mailboxes/1/provider-password', method: 'POST', payload: { password: NEW } }]);
    expect(p.E('yc-mbpw-msg').textContent).toBe('The password of box1@firm.test was changed.');
    expect([p.E('yc-mbpw-msg').className, p.shown(p.E('yc-mbpw-msg'))]).toEqual(['yc-mbpw-msg ok', true]);
    expect([p.E('yc-mbpw-new').value, p.E('yc-mbpw-again').value]).toEqual(['', '']);
    expect([p.shown(p.E('yc-mbpw-form')), p.shown(p.E('yc-mbpw-go'))]).toEqual([false, false]);
    expect(p.E('yc-mbpw-close').textContent).toBe('Close');
    expect(p.window.document.activeElement.id).toBe('yc-mbpw-close');
    p.E('yc-mbpw-close').click();
    expect(p.E('yc-mbpw')).toBeNull();
    expect(p.E('mb-backdrop').classList.contains('open')).toBe(true);
    expect(p.window.document.activeElement.id).toBe('mb-provider-password-btn');
  });

  test('refused: the server\'s message, as text, the form still there to correct; the next press clears it', async () => {
    let n = 0;
    const p = await boot([box(1)], () => { if (!n++) throw new Error('The mail host refused <b>that</b> password.'); return new Promise(() => {}); });
    await p.open();
    p.fill();
    p.E('yc-mbpw-go').click();
    await p.tick();
    expect(p.E('yc-mbpw-msg').textContent).toBe('The mail host refused <b>that</b> password.');
    expect(p.E('yc-mbpw-msg').className).toBe('yc-mbpw-msg');
    expect([p.shown(p.E('yc-mbpw-form')), p.E('yc-mbpw-go').disabled, p.E('yc-mbpw-close').disabled]).toEqual([true, false, false]);
    p.E('yc-mbpw-go').click();
    await p.tick();
    expect(p.E('yc-mbpw-msg').hidden).toBe(true);
  });

  test('while it runs: no second press, no edit, no way out; then all of them again', async () => {
    let finish;
    const p = await boot([box(1)], () => new Promise((_, no) => { finish = () => no(new Error('no')); }));
    await p.open();
    p.fill();
    p.E('yc-mbpw-go').click();
    await p.tick();
    expect(['yc-mbpw-go', 'yc-mbpw-close'].map((id) => p.E(id).disabled)).toEqual([true, true]);
    expect(['yc-mbpw-new', 'yc-mbpw-again'].map((id) => p.E(id).readOnly)).toEqual([true, true]);
    expect(p.E('yc-mbpw-state').textContent).toMatch(/can take a minute/);
    p.E('yc-mbpw-form').dispatchEvent(new p.window.Event('submit', { bubbles: true, cancelable: true }));
    p.key(p.E('yc-mbpw-new'), 'Escape');
    await p.tick();
    expect(p.posts).toHaveLength(1);
    expect(p.E('yc-mbpw')).not.toBeNull();
    finish();
    await p.tick();
    expect(['yc-mbpw-new', 'yc-mbpw-again'].map((id) => p.E(id).readOnly)).toEqual([false, false]);
    expect(p.E('yc-mbpw-close').disabled).toBe(false);
  });

  test('Tab stays inside: round both ways, over what is off, back in from outside, and while it runs', async () => {
    let finish;
    const p = await boot([box(1)], () => new Promise((_, no) => { finish = () => no(new Error('no')); }));
    await p.open();
    expect(p.focused()).toBe('yc-mbpw-new');
    expect(p.tab()).toBe('browser');                              // new → again
    expect(p.tab(true)).toBe('yc-mbpw-close');                    // the button is off: the last one is Cancel
    expect(p.tab()).toBe('yc-mbpw-new');
    p.fill();
    expect(p.tab(true)).toBe('yc-mbpw-go');
    expect(p.tab(true)).toBe('browser');
    expect(p.tab()).toBe('yc-mbpw-new');
    p.E('mb-provider-password-btn').focus();                      // behind the dialog
    expect(p.tab()).toBe('yc-mbpw-new');
    p.E('mb-provider-password-btn').focus();
    expect(p.tab(true)).toBe('yc-mbpw-go');
    p.E('yc-mbpw-go').click();
    await p.tick();
    expect(p.window.document.activeElement.getAttribute('role')).toBe('dialog');   // not on a button that is off
    expect(p.tab()).toBe('yc-mbpw-new');
    expect(p.tab(true)).toBe('yc-mbpw-again');
    expect(p.tab()).toBe('yc-mbpw-new');
    p.E('yc-mbpw-again').focus();
    finish();
    await p.tick();
    expect(p.focused()).toBe('yc-mbpw-new');                      // refused: ready to correct
    p.E('yc-mbpw-close').click();
    expect(p.focused()).toBe('mb-provider-password-btn');
    expect(p.tab()).toBe('browser');                              // the page's own again
  });
  test('Tab after a change: Close is the only stop', async () => {
    const p = await boot([box(1)], done);
    await p.open();
    p.fill();
    p.E('yc-mbpw-go').click();
    await p.tick();
    expect([p.focused(), p.tab(), p.tab(true)]).toEqual(['yc-mbpw-close', 'yc-mbpw-close', 'yc-mbpw-close']);
  });

  test('Escape and Cancel close the dialog and NOT the editor under it; after that Escape is the page\'s again', async () => {
    const p = await boot([box(1)], done);
    await p.open();
    p.fill();
    p.key(p.E('yc-mbpw-new'), 'a');
    expect(p.E('yc-mbpw')).not.toBeNull();
    p.key(p.window.document.body, 'Escape');
    expect(p.E('yc-mbpw')).toBeNull();
    expect(p.E('mb-backdrop').classList.contains('open')).toBe(true);
    p.E('mb-provider-password-btn').click();
    p.E('mb-provider-password-btn').click();
    expect(p.window.document.querySelectorAll('#yc-mbpw')).toHaveLength(1);
    expect(p.E('yc-mbpw-new').value).toBe('');
    p.E('yc-mbpw-close').click();
    expect(p.E('yc-mbpw')).toBeNull();
    p.key(p.window.document.body, 'Escape');
    expect(p.E('mb-backdrop').classList.contains('open')).toBe(false);
    expect(p.posts).toEqual([]);
  });
});
