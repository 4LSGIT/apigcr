// tests/mailboxLogin.pane.test.js
//
/**
 * Admin → Channels, "YisraCase's own login" (public/mailboxAdmin.html), booted
 * in jsdom against a mocked shell apiSend. Every action is dispatched on the
 * rendered control. Mutation-checked by exit code.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'public/mailboxAdmin.html'), 'utf8');
const COLOR = fs.readFileSync(path.join(ROOT, 'public/js/mailboxColor.js'), 'utf8');

const DOMS = [];
afterEach(() => { DOMS.splice(0).forEach((d) => d.window.close()); });

const box = (id, over = {}) => ({
  id, address: `box${id}@firm.test`, domain: 'firm.test', display_name: 'Box', color: '#2f6fd1',
  imap_host: 'imap.host.test', imap_port: 993, imap_user: `box${id}@firm.test`, has_secret: true,
  send_credential_id: 3, send_credential_email: null, alias_of: null, ingest_enabled: true,
  ingest_folders: { INBOX: { emit_to_rules: true } }, ingest_state: null, active: true, grant_count: 0,
  provider_login: { provider: 'MailHost', own_login: false },
  access: { can_read: true, can_send: true, can_manage: true, su: true }, ...over,
});

async function boot({ rows, su = true, answer }) {
  const dom = new JSDOM('<!DOCTYPE html><html><head></head><body></body></html>', { url: 'https://app.test/mailboxAdmin.html', runScripts: 'dangerously', pretendToBeVisual: true });
  DOMS.push(dom);
  const { window } = dom;
  window.Element.prototype.scrollIntoView = function () {};
  const calls = []; const asked = [];
  let yes = true;
  window.confirm = (m) => { asked.push(m); return yes; };
  window.apiSend = async (url, method = 'GET', payload = null) => {
    calls.push({ url, method, payload: payload == null ? null : JSON.parse(JSON.stringify(payload)) });
    if (/\/provider-login$/.test(url)) return answer();
    if (url === '/api/mailboxes' && method === 'GET') return { mailboxes: rows, viewer: { su } };
    if (url === '/api/users') return { users: [] };
    if (url === '/api/mail-provider') return { status: 'success', provider: null };
    if (url === '/api/email-credentials') return { email_credentials: [{ id: 3, email: 'box1@firm.test', provider: 'smtp' }, { id: 4, email: 'x@firm.test', provider: 'smtp' }] };
    if (method === 'PATCH') return { status: 'success', mailbox: {} };
    throw new Error(`unexpected ${method} ${url}`);
  };
  const clean = HTML.replace(/<!--[\s\S]*?-->/g, '');
  window.document.body.innerHTML = /<body[^>]*>([\s\S]*)<\/body>/.exec(clean)[1].replace(/<script[\s\S]*?<\/script>/g, '');
  const inline = [...clean.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  expect(inline).toHaveLength(1);
  const errors = [];
  window.addEventListener('error', (e) => errors.push(String(e.error || e.message)));
  for (const src of [COLOR, inline[0]]) {
    const sc = window.document.createElement('script');
    sc.textContent = src;
    window.document.body.appendChild(sc);
  }
  const E = (id) => window.document.getElementById(id);
  const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
  await tick(50);
  expect(errors).toEqual([]);
  const edit = async (id) => { window.document.querySelector(`tr[data-id="${id}"] [data-act="edit"]`).click(); await tick(); };
  /** On screen: neither it nor anything around it is hidden. */
  const shown = (id) => { for (let e = E(id); e; e = e.parentElement) if (e.hidden) return false; return true; };
  const writes = () => calls.filter((c) => c.method !== 'GET');
  return { window, E, tick, edit, shown, calls, writes, asked, sayNo: () => { yes = false; }, errors };
}

const done = (over = {}) => ({
  status: 'success',
  mailbox: (({ access, ...m }) => m)(box(1, { imap_user: 'yc-box1@firm.test', provider_login: { provider: 'MailHost', own_login: true } })),
  login: { imap_user: 'yc-box1@firm.test', sender: 'repointed', ...over },
});

describe('when the button is there', () => {
  test('editing a box a driver serves; not for a send-as address, another host, or a new box', async () => {
    const p = await boot({ rows: [box(1), box(2, { provider_login: null }), box(3, { alias_of: 1, provider_login: null })] });
    await p.edit(1);
    expect(p.shown('mb-own-login-btn')).toBe(true);
    expect(p.E('mb-own-login-btn').textContent).toBe('Give YisraCase its own login');
    expect(p.E('mb-own-login-state').textContent).toMatch(/the mailbox's own login.*at MailHost/);
    const next = async (open, title) => { // an open editor is closed first: it is never refilled
      p.E('mb-cancel').click();
      await open();
      expect([p.E('mb-backdrop').classList.contains('open'), p.E('mb-title').textContent]).toEqual([true, title]);
    };
    for (const id of [2, 3]) { await next(() => p.edit(id), `Edit ${box(id).address}`); expect(p.shown('mb-own-login-btn')).toBe(false); }
    await next(() => p.edit(1), `Edit ${box(1).address}`);
    await next(async () => { p.E('new-btn').click(); await p.tick(); }, 'New mailbox');
    expect(p.shown('mb-own-login-btn')).toBe(false);
    expect(p.writes()).toEqual([]);
  });

  test('a box that has its own login says which, and offers to renew it', async () => {
    const p = await boot({ rows: [box(1, { imap_user: 'yc@firm.test', provider_login: { provider: 'MailHost', own_login: true } })] });
    await p.edit(1);
    expect(p.E('mb-own-login-btn').textContent).toBe('Renew the login');
    expect(p.E('mb-own-login-state').textContent).toContain('yc@firm.test');
  });

  test('not for a viewer who is not a superuser, even on a row that carries the field', async () => {
    const p = await boot({ rows: [box(1)], su: false });
    p.window.eval('openForm(state.rows[0])');
    await p.tick();
    expect(p.shown('mb-own-login-btn')).toBe(false);
  });

  test('no call beyond the page\'s own at load; label and hint by class, no inline style', async () => {
    const p = await boot({ rows: [box(1)] });
    expect(p.calls.map((c) => c.url)).toEqual(['/api/mailboxes', '/api/users', '/api/email-credentials', '/api/mail-provider']);
    const wrap = p.E('mb-own-login');
    expect(wrap.querySelector('.yc-flabel')).not.toBeNull();
    expect(p.E('mb-own-login-state').className).toBe('yc-hint');
    expect(wrap.outerHTML).not.toMatch(/style=/);
    expect(p.E('mb-conn-section').contains(wrap)).toBe(true);
  });
});

describe('pressing it', () => {
  test('asks first; No sends nothing', async () => {
    const p = await boot({ rows: [box(1)], answer: done });
    await p.edit(1);
    p.sayNo();
    p.E('mb-own-login-btn').click();
    await p.tick();
    expect(p.asked).toHaveLength(1);
    expect(p.asked[0]).toMatch(/box1@firm\.test/);
    expect(p.asked[0]).toContain('A login YisraCase made earlier is then removed; any other login on the mailbox is left as it is.');
    expect(p.asked[0]).not.toMatch(/keeps working until then/);
    expect(p.writes()).toEqual([]);
  });

  test('then Save on the untouched form sends NOTHING: the old login does not go back', async () => {
    const p = await boot({ rows: [box(1)], answer: done });
    await p.edit(1);
    p.E('mb-own-login-btn').click();
    await p.tick();
    expect(p.writes()).toEqual([{ url: '/api/mailboxes/1/provider-login', method: 'POST', payload: {} }]);
    expect(p.E('mb-user').value).toBe('yc-box1@firm.test');
    expect(p.E('mb-own-login-state').textContent).toBe('Done. YisraCase now reads this mailbox as yc-box1@firm.test. It sends with that login too.');
    expect(p.E('mb-own-login-btn').textContent).toBe('Renew the login');
    p.E('mb-save').click();
    await p.tick();
    expect(p.writes()).toHaveLength(1);
  });

  test('then Save after another edit sends that edit alone', async () => {
    const p = await boot({ rows: [box(1)], answer: done });
    await p.edit(1);
    p.E('mb-display').value = 'Renamed';                 // typed BEFORE the press: kept
    p.E('mb-own-login-btn').click();
    await p.tick();
    p.E('mb-save').click();
    await p.tick();
    expect(p.writes()[1]).toEqual({ url: '/api/mailboxes/1', method: 'PATCH', payload: { display_name: 'Renamed' } });
  });

  test('closed and opened again, the form shows the new login without a reload', async () => {
    const p = await boot({ rows: [box(1)], answer: done });
    await p.edit(1);
    p.E('mb-own-login-btn').click();
    await p.tick();
    p.E('mb-cancel').click();
    await p.edit(1);
    expect(p.E('mb-user').value).toBe('yc-box1@firm.test');
    expect(p.calls.filter((c) => c.url === '/api/mailboxes')).toHaveLength(1);
    // The row keeps what the answer does not carry: who may do what.
    expect(p.window.eval('state.rows[0].access.su')).toBe(true);
  });

  test('sending left alone: the line says so, with the reason', async () => {
    const p = await boot({ rows: [box(1)], answer: () => done({ sender: 'unchanged', reason: 'Its sender (#3) is a marketing sender.' }) });
    await p.edit(1);
    p.E('mb-own-login-btn').click();
    await p.tick();
    expect(p.E('mb-own-login-state').textContent).toMatch(/Sending was left as it was\. Its sender \(#3\) is a marketing sender\.$/);
  });

  test('what became of the login before it is said too; renewing says the present one works until then', async () => {
    const own = { imap_user: 'yc@firm.test', provider_login: { provider: 'MailHost', own_login: true } };
    const p = await boot({ rows: [box(1, own)], answer: () => done({ note: 'The login used before, yc@firm.test, was not made by YisraCase and was left at MailHost.' }) });
    await p.edit(1);
    p.E('mb-own-login-btn').click();
    await p.tick();
    expect(p.asked[0]).toMatch(/^Renew .*The login it uses now keeps working until then\. A login YisraCase made earlier is then removed; any other login on the mailbox is left as it is\./s);
    expect(p.E('mb-own-login-state').textContent).toMatch(/It sends with that login too\. The login used before, yc@firm\.test, was not made by YisraCase and was left at MailHost\.$/);
  });

  test.each([
    ['mb-host', 'other.test'], ['mb-port', '143'], ['mb-user', 'x'], ['mb-secret', 's'], ['mb-cred', '4'],
  ])('unsaved %s: asked to save first, nothing sent', async (id, value) => {
    const p = await boot({ rows: [box(1)], answer: done });
    await p.edit(1);
    p.E(id).value = value;
    expect(p.E(id).value).toBe(value);
    p.E('mb-own-login-btn').click();
    await p.tick();
    expect(p.E('mb-msg').textContent).toMatch(/Save or undo your changes/);
    expect(p.asked).toEqual([]);
    expect(p.writes()).toEqual([]);
  });

  test('while it runs: no second press, no Save by button or Enter', async () => {
    let finish;
    const p = await boot({ rows: [box(1)], answer: () => new Promise((r) => { finish = () => r(done()); }) });
    await p.edit(1);
    p.E('mb-display').value = 'Renamed';
    p.E('mb-own-login-btn').click();
    await p.tick();
    expect([p.E('mb-own-login-btn').disabled, p.E('mb-save').disabled]).toEqual([true, true]);
    p.E('mb-own-login-btn').click();
    p.E('mb-form').dispatchEvent(new p.window.Event('submit', { cancelable: true }));
    await p.tick();
    expect(p.writes()).toHaveLength(1);
    finish();
    await p.tick();
    expect([p.E('mb-own-login-btn').disabled, p.E('mb-save').disabled]).toEqual([false, false]);
  });

  test('refused: the message shows, the form and its row are as before', async () => {
    const p = await boot({ rows: [box(1)], answer: () => { throw new Error('MailHost did not answer.'); } });
    await p.edit(1);
    p.E('mb-own-login-btn').click();
    await p.tick();
    expect(p.E('mb-msg').textContent).toBe('MailHost did not answer.');
    expect(p.E('mb-user').value).toBe('box1@firm.test');
    expect(p.E('mb-own-login-state').textContent).toMatch(/the mailbox's own login/);
    expect(p.E('mb-save').disabled).toBe(false);
  });

  test('another box opened while it runs is not written over', async () => {
    let finish;
    const p = await boot({ rows: [box(1), box(2)], answer: () => new Promise((r) => { finish = () => r(done()); }) });
    await p.edit(1);
    p.E('mb-own-login-btn').click();
    await p.tick();
    p.E('mb-cancel').click();
    await p.edit(2);
    finish();
    await p.tick();
    expect(p.E('mb-user').value).toBe('box2@firm.test');
    expect(p.E('mb-own-login-state').textContent).toMatch(/the mailbox's own login/);
    expect(p.window.eval('state.rows[0].imap_user')).toBe('yc-box1@firm.test');
  });
});
