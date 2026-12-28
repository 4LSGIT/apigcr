// tests/mailboxCreate.pane.test.js
//
/**
 * "Create a mailbox" on Admin → Channels (public/mailboxAdmin.html), booted in
 * jsdom against a mocked shell apiSend. Every action is dispatched on the
 * rendered control. The answers are shaped as routes/api.mailProvider.js sendPress
 * and services/mailboxLoginService.js createProviderMailbox give them: `did` on
 * success; `done` / `not_done` on a press that ran, `done` empty unless the mailbox
 * is at the provider, `not_done` empty when the outcome is unknown; neither when it
 * was turned away before. Mutation-checked by exit code.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const HTML = read('public/mailboxAdmin.html').replace(/<!--[\s\S]*?-->/g, '');
const { RULE } = require('../public/js/mailboxPassword');
const fixture = (f) => JSON.parse(read(`scripts/mobile-survey/fixtures/api/${f}`));

const D = 'example-firm.test';
const LONG = 'a-very-long-domain-name-for-the-overflow-check.another-long-domain-name.test'; // active in the fixture; the third is not
const URL_ = '/api/mail-provider/mailboxes';
const VIEW_URL = `/api/mail-provider/domains/${D}`;
const SENDERS = '/api/email-credentials';
const NEW = `front@${D}`;
const EVIL = '<img src=x onerror="window.pwned=1">';
const PASS = 'a long enough one';
const OK = () => ({ status: 'success', mailbox: { id: 12, address: NEW, label: 'Front desk' }, did: ['first thing done', 'second <b>thing</b> done'] });
const apiError = (status, message, body = {}) => Object.assign(new Error(message), { status, body: { message, ...body } });
const sender = (id, email, over = {}) => ({ id, email, provider: 'smtp', bulk_ok: 0, mailboxes: [], ...over });
const one = (...names) => ({ status: 'success', provider: 'Migadu', domains: names.map((name) => ({ name, active: true, canSend: true, canReceive: true, catchAll: [] })) });
const view = (over = {}) => ({ ...fixture(`mail-provider/domains/${D}.json`), ...over });
const deferred = () => { let go; let fail; const p = new Promise((r, no) => { go = r; fail = no; }); return { p, go, fail }; };

const DOMS = [];
afterEach(() => { DOMS.splice(0).forEach((d) => d.window.close()); });

async function boot({ su = true, ...given } = {}) {
  const answers = {
    '/api/mailboxes': { mailboxes: [], viewer: { su } }, '/api/users': { users: [] }, [SENDERS]: { email_credentials: [] },
    '/api/mail-provider': one(D), [VIEW_URL]: () => view(), [URL_]: OK, '/api/admin/users': { users: [] }, ...given,
  };
  const dom = new JSDOM('<!DOCTYPE html><html><head></head><body></body></html>', { url: 'https://app.test/mailboxAdmin.html', runScripts: 'dangerously', pretendToBeVisual: true });
  DOMS.push(dom);
  const { window } = dom; const doc = window.document;
  const calls = []; const posts = []; const errors = []; const logged = [];
  window.addEventListener('error', (e) => errors.push(String(e.error || e.message)));
  window.addEventListener('unhandledrejection', (e) => errors.push(String(e.reason)));
  for (const k of ['log', 'warn', 'error', 'info']) window.console[k] = (...a) => logged.push(a.join(' '));
  window.confirm = () => { throw new Error('a native confirm()'); };
  window.apiSend = async (url, method = 'GET', body) => {
    if (method === 'GET') calls.push(url); else posts.push([method, url, JSON.parse(JSON.stringify(body))]);
    if (!(url in answers)) throw new Error(`unexpected ${method} ${url}`);
    const a = answers[url];
    const v = await (typeof a === 'function' ? a() : a);
    if (v instanceof Error) throw v;
    return v;
  };
  doc.body.innerHTML = /<body[^>]*>([\s\S]*)<\/body>/.exec(HTML)[1].replace(/<script[\s\S]*?<\/script>/g, '');
  for (const src of [read('public/js/mailboxPassword.js'), /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/.exec(HTML)[1]]) {
    const sc = doc.createElement('script'); sc.textContent = src; doc.body.appendChild(sc);
  }
  const E = (id) => doc.getElementById(id);
  const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
  await tick(50);
  const p = {
    window, doc, E, tick, calls, posts, answers, errors, logged,
    asked: (url) => calls.filter((c) => c === url).length,
    open: () => E('mpc-backdrop').classList.contains('open'),
    /** Type (or choose) as a person does: the value, then the event the page listens for. */
    type: (id, value) => { E(id).value = value; E(id).dispatchEvent(new window.Event('input', { bubbles: true })); },
    start: () => { E('mp-create').click(); },
    fill: (over = {}) => {
      p.start();
      p.type('mpc-local', over.local ?? 'front');
      if (over.name !== undefined) p.type('mpc-name', over.name);
      if (over.pass !== undefined) { E('mpc-pass-own').click(); p.type('mpc-pass', over.pass); }
    },
    go: async () => { E('mpc-go').click(); await tick(); },
    will: () => [...E('mpc-will').querySelectorAll('li')].map((li) => li.textContent),
    said: () => [...E('mpc-body').querySelectorAll('li')].map((li) => li.textContent),
    heads: () => [...E('mpc-body').querySelectorAll('h4')].map((h) => h.textContent),
    msg: () => (E('mpc-msg').classList.contains('show') ? E('mpc-msg').textContent : ''),
    key: (key) => doc.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true })),
    show: async () => { E('mp-body').querySelector('.mp-head button').click(); await tick(); },
    inView: () => E('mp-body').querySelector('.mp-view .mp-new'),
  };
  return p;
}

describe('where the button is', () => {
  test('in the section, once its list is read and has an active domain', async () => {
    const p = await boot();
    expect([p.E('mp-section').hidden, p.E('mp-create').hidden, p.E('mp-create').textContent]).toEqual([false, false, 'Create a mailbox']);
    expect(p.E('mp-section').contains(p.E('mp-create'))).toBe(true);
  });
  test('not for others: no superuser, no provider, viewing as someone else, a list that was not read, no active domain', async () => {
    const off = { ...one(D), domains: [{ ...one(D).domains[0], active: false }] };
    for (const [given, section] of [
      [{ su: false }, true], [{ '/api/mail-provider': { status: 'success', provider: null } }, true],
      [{ '/api/mail-provider': apiError(403, 'no', { code: 'not_as_someone_else' }) }, true],
      [{ '/api/mail-provider': apiError(502, 'down') }, false], [{ '/api/mail-provider': off }, false],
    ]) {
      const p = await boot(given);
      expect([p.E('mp-section').hidden, p.E('mp-create').hidden]).toEqual([section, true]);
    }
  });
  test('gone again when a later read of the list fails', async () => {
    const p = await boot();
    p.answers['/api/mail-provider'] = apiError(502, 'down');
    p.E('refresh-btn').click();
    await p.tick();
    expect(p.E('mp-create').hidden).toBe(true);
  });
  test('in an active domain\'s own panel too, not in that of one that is not', async () => {
    const p = await boot();
    await p.show();
    expect([p.inView().textContent, p.inView().getAttribute('aria-label')]).toEqual(['Create a mailbox', `Create a mailbox at ${D}`]);
    const q = await boot({ '/api/mail-provider': { ...one(D), domains: [{ ...one(D).domains[0], active: false }] } });
    await q.show();
    expect(q.E('mp-body').querySelectorAll('.mp-view table')).toHaveLength(2);
    expect(q.inView()).toBeNull();
  });
});

describe('the form', () => {
  const options = (p) => [...p.E('mpc-domain').options].map((o) => [o.value, o.textContent]);
  test('one domain: chosen already; the name field has the focus; no request, no password field', async () => {
    const p = await boot();
    const before = p.calls.length;
    p.start();
    expect(p.open()).toBe(true);
    expect(p.E('mpc-title').textContent).toBe('Create a mailbox at Migadu');
    expect(p.E('mpc-msg').classList.contains('show')).toBe(false);
    expect(options(p)).toEqual([[D, D]]);
    expect(p.E('mpc-domain').value).toBe(D);
    expect(p.doc.activeElement).toBe(p.E('mpc-local'));
    expect(p.E('mpc-pass-fld').hidden).toBe(true);
    expect(p.E('mpc-pass-none').textContent).toBe('YisraCase gives the mailbox a password nobody knows. To read it outside YisraCase, set a password later with Change password, under Edit on its row.');
    expect(p.E('mpc-stays').textContent).toBe('A mailbox created here stays at Migadu. YisraCase never deletes one.');
    expect([p.E('mpc-close').textContent, p.E('mpc-go').textContent, p.E('mpc-go').hidden, p.E('mpc-go').disabled]).toEqual(['Cancel', 'Create mailbox', false, false]);
    await p.tick();
    expect([p.calls.length, p.posts]).toEqual([before, []]);
  });
  test('several: only the active ones, none chosen; from a domain\'s own panel, that one', async () => {
    const p = await boot({ '/api/mail-provider': fixture('mail-provider.json') });
    p.start();
    expect(options(p)).toEqual([['', '— choose a domain —'], [D, D], [LONG, LONG]]);
    expect(p.E('mpc-domain').value).toBe('');
    expect(p.doc.activeElement).toBe(p.E('mpc-domain'));
    expect(p.E('mpc-address').textContent).toBe('—');
    p.E('mpc-close').click();
    await p.show();
    p.inView().click();
    expect(p.E('mpc-domain').value).toBe(D);
    expect(p.doc.activeElement).toBe(p.E('mpc-local'));
    p.E('mpc-close').click();
    expect(p.doc.activeElement).toBe(p.inView());
  });
  test('the address follows what is typed, as the server will read it', async () => {
    const p = await boot({ '/api/mail-provider': one(D, LONG) });
    p.start();
    p.type('mpc-local', '  Front.Desk ');
    p.type('mpc-domain', D);
    expect(p.E('mpc-address').textContent).toBe(`front.desk@${D}`);
    p.type('mpc-domain', LONG);
    expect(p.E('mpc-address').textContent).toBe(`front.desk@${LONG}`);
  });
  test('markup is text wherever it was typed or came from', async () => {
    const answers = [apiError(400, EVIL, { done: [EVIL], not_done: [EVIL] }), { ...OK(), mailbox: { id: null, address: EVIL, label: EVIL }, did: [EVIL] }];
    let sent = 0;
    const p = await boot({
      '/api/mail-provider': { ...one(EVIL, D), provider: EVIL }, [URL_]: () => { if (sent >= answers.length) throw new Error('a request past the two answers'); return answers[sent++]; },
      [SENDERS]: { email_credentials: [sender(EVIL, `${EVIL}@${D}`.toLowerCase(), { provider: EVIL })] },
    });
    p.fill({ local: EVIL, name: EVIL, pass: EVIL });
    p.type('mpc-domain', D);
    expect(p.E('mpc-address').textContent).toBe(`${EVIL.toLowerCase()}@${D}`);
    expect(p.will()[3]).toContain(`(#${EVIL}) sends through ${EVIL}`);
    const clean = () => expect(p.E('mpc-backdrop').querySelectorAll('img, b')).toHaveLength(0);
    clean();
    await p.go();
    expect([p.msg(), p.said()]).toEqual([EVIL, [EVIL, EVIL]]);
    clean();
    p.E('mpc-close').click();
    p.start();
    p.type('mpc-domain', EVIL);
    p.type('mpc-local', 'x');
    await p.go();
    expect(p.said()).toEqual([EVIL, `To read its mail: find ${EVIL} in the list of mailboxes, press Edit and tick "Ingest enabled".`, 'To give people access: press Access on the same row.']);
    clean();
    expect(p.window.pwned).toBeUndefined();
    expect(p.E('mpc-backdrop').outerHTML).not.toMatch(/style=/);
    expect(sent).toBe(2);
  });
  test('the password field: shown on request with the one rule, Show and Hide, and emptied when taken away', async () => {
    const p = await boot();
    p.fill({ pass: PASS });
    const own = p.E('mpc-pass-own'); const f = p.E('mpc-pass');
    expect([p.E('mpc-pass-fld').hidden, p.E('mpc-pass-none').hidden, own.textContent, own.getAttribute('aria-expanded')]).toEqual([false, true, 'Use a password nobody knows', 'true']);
    expect(p.doc.activeElement).toBe(f);
    expect(p.E('mpc-pass-rule').textContent).toBe(RULE);
    expect(p.E('mpc-pass-state').textContent).toBe('Left empty: YisraCase gives the mailbox a password nobody knows.');
    expect(p.E('mpc-user').value).toBe(NEW);
    p.E('mpc-pass-show').click();
    expect([f.type, p.E('mpc-pass-show').textContent]).toEqual(['text', 'Hide']);
    p.E('mpc-pass-show').click();
    expect([f.type, p.E('mpc-pass-show').textContent]).toEqual(['password', 'Show']);
    p.E('mpc-pass-show').click();
    own.click();
    expect([p.E('mpc-pass-fld').hidden, p.E('mpc-pass-none').hidden, own.textContent, own.getAttribute('aria-expanded'), f.value, f.type]).toEqual([true, false, 'Type a password instead', 'false', '', 'password']);
    expect(p.E('mpc-pass-show').textContent).toBe('Show');
    expect(p.open()).toBe(true);
    expect(p.posts).toEqual([]);
  });
  test('opened again it is blank', async () => {
    const p = await boot();
    p.fill({ name: 'N', pass: PASS });
    p.E('mpc-close').click();
    expect(p.E('mpc-pass').value).toBe('');
    p.start();
    expect(['mpc-local', 'mpc-name', 'mpc-pass'].map((i) => p.E(i).value)).toEqual(['', '', '']);
    expect([p.E('mpc-pass-fld').hidden, p.E('mpc-address').textContent]).toEqual([true, `@${D}`]);
  });
  test('Cancel closes it; Escape and a click beside it only while nothing was typed; the focus goes back', async () => {
    const p = await boot();
    for (const leave of [() => p.key('Escape'), () => p.E('mpc-backdrop').click(), () => p.E('mpc-close').click()]) {
      p.start();
      p.E('mpc-will').click();
      expect(p.open()).toBe(true);
      leave();
      expect(p.open()).toBe(false);
      expect(p.doc.activeElement).toBe(p.E('mp-create'));
    }
    p.fill();
    p.key('Escape');
    p.E('mpc-backdrop').click();
    expect([p.open(), p.E('mpc-local').value, p.E('toast').textContent]).toEqual([true, 'front', 'Not created. Press Create mailbox, or Cancel to drop what you typed.']);
    p.E('mpc-close').click();
    expect(p.open()).toBe(false);
    expect(p.posts).toEqual([]);
  });
  test('it opens over no other dialog, and once', async () => {
    const p = await boot();
    p.E('new-btn').click();
    await p.tick();
    p.start();
    expect(p.open()).toBe(false);
    p.E('mb-cancel').click();
    p.fill();
    p.start();
    expect(p.E('mpc-local').value).toBe('front');
  });
});

describe('what it says before the press', () => {
  const CREATED = 'A mailbox is created at Migadu.';
  const LOGIN = 'YisraCase makes a separate login for itself on this mailbox at Migadu, and tests it.';
  const READING = 'No mail is read until you switch reading on.';
  const MADE = 'A sender for the address is made and linked to the mailbox.';
  const ACCESS = "Nobody is given access. You give people access on the mailbox's own row in the list. Staff with the attorney role need no access given: they see the mailbox as soon as it is added, and its mail once reading is on.";
  const LASTING = `every address at ${D} counts as firm mail for password recovery: a staff member can no longer save a recovery address there. Switching the mailbox off does not undo this.`;
  const FIRST = `This is the first mailbox at ${D} in YisraCase. From then on ${LASTING}`;
  const CONTACT = "YisraCase does not check here whether this address is also a contact's email. If it is: once it is added, YisraCase counts mail from it as the firm's own: it is no longer matched to that contact's cases by its address, only when it names a case. Switching the mailbox off does not undo this.";
  const UNLESS = " If the firm's settings already name the domain as its own, this changes nothing.";
  const NEEDS = `Staff who send as ${NEW} now need Send on this mailbox to do it.`;
  const NONE = 'No sender is made or linked, so the mailbox cannot send from Comms: the sender with this address (#9)';
  const here = (address) => ({ mailboxes: [{ id: 1, address, ingest_folders: {}, active: false, access: {} }], viewer: { su: true } });

  test('every promise; the two lasting effects as open questions until the domain was looked at', async () => {
    const p = await boot();
    p.fill();
    expect(p.will()).toEqual([CREATED, LOGIN, READING, MADE, ACCESS, FIRST + UNLESS, CONTACT + UNLESS]);
  });
  test('looked at: the firm\'s own domain has neither, another has both without the "if"', async () => {
    for (const [firm_domain, more] of [[true, []], [false, [FIRST, CONTACT]]]) {
      const p = await boot({ [VIEW_URL]: view({ firm_domain }) });
      await p.show();
      p.inView().click();
      expect(p.will().slice(5)).toEqual(more);
    }
  });
  test('a mailbox at the domain, switched off or not: not the first; one at another domain does not count', async () => {
    const p = await boot({ '/api/mailboxes': here(`Old@${D.toUpperCase()}`) });
    p.fill();
    expect(p.will().slice(5)).toEqual([CONTACT + UNLESS]);
    const q = await boot({ '/api/mailboxes': here(`old@sub.${D}`) });
    q.fill();
    expect(q.will()[5]).toBe(FIRST + UNLESS);
  });
  test('the mailboxes could not be read again: whether it is the first is not claimed', async () => {
    const p = await boot({ '/api/mailboxes': here(`old@${D}`) });
    p.fill();
    p.answers['/api/mailboxes'] = apiError(500, 'down');
    p.window.ycBecameVisible();
    await p.tick();
    expect(p.will().slice(5)).toEqual([`If this is the first mailbox at ${D} in YisraCase: from then on ${LASTING}${UNLESS}`, CONTACT + UNLESS]);
    p.answers['/api/mailboxes'] = here(`old@${D}`);   // read again, with the dialog open: said anew
    p.window.ycBecameVisible();
    await p.tick();
    expect(p.will().slice(5)).toEqual([CONTACT + UNLESS]);
  });
  test('no domain chosen yet: nothing about one', async () => {
    const p = await boot({ '/api/mail-provider': one(D, LONG) });
    p.start();
    expect(p.will()).toEqual([CREATED, LOGIN, READING, MADE, ACCESS]);
  });
  test.each([
    ['smtp', {}, `A sender for this address is there already (#9). The mailbox is linked to it, and the sender is left as it is. ${NEEDS}`],
    ['gmail', { provider: 'gmail' }, `A sender for this address is there already (#9). The mailbox is linked to it, and the sender is left as it is. ${NEEDS}`],
    ['pabbly', { provider: 'pabbly' }, `${NONE} sends through Pabbly, which a mailbox cannot use. ${NEEDS}`],
    ['another kind', { provider: 'relay' }, `${NONE} sends through relay, which a mailbox cannot use. ${NEEDS}`],
    ['marketing', { bulk_ok: 1 }, `${NONE} is a marketing one, and a mailbox does not send through those. Nothing changes for that sender.`],
  ])('a sender with the address already: %s', async (_, over, words) => {
    const p = await boot({ [SENDERS]: { email_credentials: [sender(8, `front@${LONG}`), sender(9, `Front@${D}`, over)] } });
    p.fill({ local: 'fron' });
    expect(p.will()[3]).toBe(MADE);
    p.type('mpc-local', 'front');
    expect(p.will()[3]).toBe(words);
  });
  test('the senders unread, or not read yet: said so; when they arrive the line follows', async () => {
    const UNREAD = `${MADE} The senders have not been read here: if one has this address already, what became of it is said after the press.`;
    const p = await boot({ [SENDERS]: apiError(500, 'down') });
    p.fill();
    expect(p.will()[3]).toBe(UNREAD);
    const d = deferred();
    const q = await boot({ [SENDERS]: () => d.p });
    q.fill();
    expect(q.will()[3]).toBe(UNREAD);
    d.go({ email_credentials: [sender(9, NEW, { bulk_ok: 1 })] });
    await q.tick();
    expect(q.will()[3]).toContain('is a marketing one');
  });
});

describe('the press', () => {
  test.each([
    ['nothing more', {}, {}],
    ['a name', { name: '  Front desk ' }, { name: 'Front desk' }],
    ['a name of spaces', { name: '   ' }, {}],
    ['the password field shown and left empty', { pass: '' }, {}],
    ['a password', { pass: PASS }, { password: PASS }],
    ['both', { name: 'Front desk', pass: PASS }, { name: 'Front desk', password: PASS }],
  ])('sends exactly what was given: %s', async (_, given, more) => {
    const p = await boot();
    p.fill({ local: ' Front ', ...given });
    await p.go();
    expect(p.posts).toEqual([['POST', URL_, { domain: D, local: 'front', ...more }]]);
  });
  test('a password typed and then taken away is not sent; the domain chosen is', async () => {
    const p = await boot({ '/api/mail-provider': one(D, LONG) });
    p.fill({ pass: PASS });
    p.type('mpc-domain', LONG);
    p.E('mpc-pass-own').click();
    await p.go();
    expect(p.posts).toEqual([['POST', URL_, { domain: LONG, local: 'front' }]]);
  });
  test('something missing, or a password against the rule: said at the top, nothing sent, nothing lost', async () => {
    const p = await boot({ '/api/mail-provider': one(D, LONG) });
    p.start();
    await p.go();
    expect([p.msg(), p.doc.activeElement.id]).toEqual(['Choose a domain.', 'mpc-msg']);
    p.type('mpc-domain', D);
    p.type('mpc-local', '  ');
    await p.go();
    expect(p.msg()).toBe('Type the name before the @.');
    p.type('mpc-local', 'front');
    p.E('mpc-pass-own').click();
    p.type('mpc-pass', 'short');
    await p.go();
    expect([p.msg(), p.E('mpc-pass').value, p.posts]).toEqual([RULE, 'short', []]);
    p.type('mpc-pass', PASS);
    await p.go();
    expect([p.msg(), p.posts.length]).toEqual(['', 1]);
  });
  test('Enter in a field sends it as the button does', async () => {
    const p = await boot();
    p.fill();
    p.E('mpc-form').requestSubmit();
    await p.tick();
    expect(p.posts).toHaveLength(1);
  });
  test('while it runs: one request, no form, nothing to press or close; the typed password is gone', async () => {
    const d = deferred();
    const p = await boot({ [URL_]: () => d.p });
    p.fill({ pass: PASS });
    p.E('mpc-pass-show').click();
    p.E('mpc-go').click();
    p.E('mpc-go').click();
    p.E('mpc-form').requestSubmit();
    p.key('Escape');
    p.E('mpc-backdrop').click();
    p.E('mpc-close').click();
    expect([p.open(), p.E('mpc-go').disabled, p.E('mpc-go').hidden, p.E('mpc-close').disabled, p.E('mpc-form').hidden]).toEqual([true, true, false, true, true]);
    expect(p.E('mpc-title').textContent).toBe(`Creating ${NEW}`);
    expect(p.E('mpc-body').textContent).toBe("Creating it at Migadu, then making YisraCase's login and testing it. A new mailbox may not be let in to send at once: YisraCase tries again for up to a minute, so this can take two or three minutes. Closing the page does not stop it.");
    expect(p.doc.activeElement).toBe(p.E('mpc-body'));
    expect([p.E('mpc-pass').value, p.E('mpc-pass').type]).toEqual(['', 'password']);
    expect(p.window.eval('JSON.stringify(state)')).not.toContain(PASS);
    d.go(OK());
    await p.tick();
    expect(p.posts).toHaveLength(1);
    expect(p.E('mpc-close').disabled).toBe(false);
  });
  test('the password prompt cancelled: the dialog as it was, the password with it; nothing read again', async () => {
    const p = await boot({ [URL_]: apiError(409, 'before', { done: [], not_done: ['not'] }) });
    p.fill({ name: 'N', pass: PASS });
    await p.go();
    p.answers[URL_] = apiError(401, 'Elevation required', { code: 'elevation_required' });
    p.type('mpc-pass', PASS);
    const was = [p.E('mpc-title').textContent, p.msg(), p.said(), p.calls.length];
    await p.go();
    expect([p.E('mpc-title').textContent, p.msg(), p.said(), p.calls.length]).toEqual(was);
    expect(['mpc-local', 'mpc-name', 'mpc-pass'].map((i) => p.E(i).value)).toEqual(['front', 'N', PASS]);
    expect([p.open(), p.E('mpc-form').hidden, p.E('mpc-go').disabled, p.doc.activeElement.id]).toEqual([true, false, false, 'mpc-go']);
    p.answers[URL_] = OK();
    await p.go();
    expect(p.posts[2][2]).toEqual({ domain: D, local: 'front', name: 'N', password: PASS });
  });
});

describe('the answer', () => {
  const run = async (answer, given = {}, more = {}) => {
    const p = await boot({ [URL_]: answer, ...more });
    p.fill(given);
    const [lists, senders, all] = [p.asked('/api/mailboxes'), p.asked(SENDERS), p.asked('/api/mail-provider')];
    await p.go();
    p.again = () => [p.asked('/api/mailboxes') - lists, p.asked(SENDERS) - senders > 0, p.asked('/api/mail-provider') - all, p.asked(VIEW_URL)];
    return p;
  };
  const face = (p) => ({ title: p.E('mpc-title').textContent, msg: p.msg(), heads: p.heads(), said: p.said(), form: !p.E('mpc-form').hidden, go: !p.E('mpc-go').hidden, close: p.E('mpc-close').textContent });
  const SAFE = 'Pressing Create mailbox again is safe: it never creates the mailbox twice.';
  const last = (p) => p.E('mpc-body').lastChild.textContent;

  test('success: what was done in the server\'s words, what to do next; the row is in the list, a filter that hid it gone', async () => {
    const p = await boot();
    p.type('f-q', 'nobody');
    p.fill({ pass: PASS });
    p.answers['/api/mailboxes'] = { mailboxes: [{ id: 12, address: NEW, display_name: 'Front desk', ingest_folders: {}, active: true, access: {} }], viewer: { su: true } };
    const senders = p.asked(SENDERS);
    await p.go();
    expect(face(p)).toEqual({
      title: `${NEW} was created and is in YisraCase`, msg: '', heads: ['What was done', 'What to do next'], form: false, go: false, close: 'Close',
      said: OK().did,                                   // what to do next is done from there: tests/mailboxNextSteps.pane.test.js
    });
    expect(p.E('mpc-body').querySelector('b')).toBeNull();
    expect(p.doc.activeElement).toBe(p.E('mpc-body'));
    expect(p.E('mb-tbody').querySelector('tr[data-id="12"]').textContent).toContain(NEW);
    expect(p.E('f-q').value).toBe('');
    expect(p.asked(SENDERS)).toBeGreaterThan(senders);
    expect(p.asked(VIEW_URL)).toBe(0);                  // its panel was closed, and is left so
    expect(p.E('mpc-pass').value).toBe('');
    p.E('mpc-form').requestSubmit();
    p.key('Escape');                                    // typed, but there is nothing left to lose
    expect([p.open(), p.doc.activeElement.id, p.posts.length, p.errors]).toEqual([false, 'mp-create', 1, []]);
  });
  test('success: a filter the row passes stays, by address or by name', async () => {
    for (const q of ['FRONT@', 'front desk']) {
      const p = await boot();
      p.type('f-q', q);
      p.fill();
      await p.go();
      expect(p.E('f-q').value).toBe(q);
    }
  });
  test('success from the domain\'s own panel: it is asked again, and gets the focus back', async () => {
    const p = await boot();
    await p.show();
    p.inView().click();
    p.type('mpc-local', 'front');
    await p.go();
    expect(p.asked(VIEW_URL)).toBe(2);
    p.E('mpc-close').click();
    expect(p.doc.activeElement.textContent).toBe('Hide');
  });
  test('refused, nothing made: why, both lists, and the form to try again; the password has to be typed again', async () => {
    const p = await run(apiError(409, 'It is an alias.', { done: [], not_done: ['It was not created.'] }), { name: 'N', pass: PASS });
    expect(face(p)).toEqual({ title: `${NEW} was not created`, msg: 'It is an alias.', heads: ['Done', 'Not done'], said: ['Nothing.', 'It was not created.'], form: true, go: true, close: 'Cancel' });
    expect(last(p)).toBe(SAFE);
    expect(p.doc.activeElement.id).toBe('mpc-msg');
    expect(['mpc-local', 'mpc-name', 'mpc-pass'].map((i) => p.E(i).value)).toEqual(['front', 'N', '']);
    expect(p.E('mpc-pass-state').textContent).toBe('What you typed is not kept. Type it again, or leave it empty: YisraCase then gives the mailbox a password nobody knows.');
    expect(p.again()).toEqual([1, true, 0, 0]);
    p.answers[URL_] = OK();
    p.type('mpc-local', 'front2');
    await p.go();
    expect(p.posts[1][2]).toEqual({ domain: D, local: 'front2', name: 'N' });
    expect(p.msg()).toBe('');
  });
  test('refused with no password typed: nothing is said about one', async () => {
    const p = await run(apiError(409, 'no', { done: [], not_done: ['x'] }), { pass: '' });
    expect(p.E('mpc-pass-state').textContent).toBe('Left empty: YisraCase gives the mailbox a password nobody knows.');
  });
  test('no clear answer from the provider, and not listed: not created only as far as can be seen', async () => {
    const p = await run(apiError(502, 'did not confirm', { done: [], not_done: ['As far as YisraCase can see, not.'] }));
    expect(face(p)).toMatchObject({ title: `${NEW} was not created, as far as YisraCase can see`, msg: 'did not confirm', form: true, go: true });
  });
  test('turned away at the door: nothing was done, and nothing is read again', async () => {
    const p = await run(apiError(429, 'Too many.'), { pass: PASS });
    expect(face(p)).toEqual({ title: `${NEW} was not created`, msg: 'Too many.', heads: ['Done', 'Not done'], said: ['Nothing.', `${NEW} was not created by this press.`], form: true, go: true, close: 'Cancel' });
    expect(p.again()).toEqual([0, false, 0, 0]);
    expect(p.E('mpc-pass').value).toBe('');
  });
  test('created there, not brought in: both lists, no form; the domain is opened, with "Add to YisraCase" in it', async () => {
    const p = await run(apiError(502, 'exists at Migadu now, but was not brought in', { done: ['created', 'a login was left'], not_done: ['not here', 'no sender'] }), { pass: PASS });
    expect(face(p)).toEqual({ title: `${NEW} was created, but not added to YisraCase`, msg: 'exists at Migadu now, but was not brought in', heads: ['Done', 'Not done'], said: ['created', 'a login was left', 'not here', 'no sender'], form: false, go: false, close: 'Close' });
    expect(p.E('mpc-body').textContent).not.toContain(SAFE);
    expect(p.again()).toEqual([1, true, 0, 1]);
    expect(p.E('mp-body').querySelector('.mp-view').hidden).toBe(false);
    expect(p.E('mp-body').querySelector('.mp-add').textContent).toBe('Add to YisraCase');
    expect(p.E('mpc-pass').value).toBe('');
    p.E('mpc-form').requestSubmit();
    expect(p.posts).toHaveLength(1);
  });
  test('created there with its panel open already: asked again, not closed', async () => {
    const p = await boot({ [URL_]: apiError(502, 'x', { done: ['created'], not_done: ['not here'] }) });
    await p.show();
    p.fill();
    await p.go();
    expect([p.asked(VIEW_URL), p.E('mp-body').querySelector('.mp-view').hidden]).toEqual([2, false]);
  });
  test('created there, and whether it is here is unknown: never "not added"', async () => {
    const p = await run(apiError(500, 'could not confirm', { done: ['created'], not_done: [] }));
    expect(face(p)).toEqual({ title: `${NEW} was created, and may or may not be in YisraCase`, msg: 'could not confirm', heads: ['Done'], said: ['created'], form: false, go: false, close: 'Close' });
  });
  test('whether it was created is unknown: by the server\'s word, or because no answer came', async () => {
    const p = await run(apiError(502, 'could not confirm', { done: [], not_done: [] }), { pass: PASS });
    expect(face(p)).toEqual({ title: `${NEW} may or may not have been created`, msg: 'could not confirm', heads: [], said: [], form: true, go: true, close: 'Cancel' });
    expect(last(p)).toBe(SAFE);
    expect(p.again()).toEqual([1, true, 0, 1]);
    for (const answer of [Object.assign(new Error('Failed to fetch')), apiError(504, 'upstream'), { status: 'success' }]) {
      const q = await run(answer, { pass: PASS });
      expect(face(q)).toEqual({
        title: `${NEW} may or may not have been created`, heads: [], said: [], form: true, go: true, close: 'Cancel',
        msg: `YisraCase did not say whether ${NEW} was created. Look for it in the list of mailboxes: if it is there, it was created and added. If not, look under "At the mail provider": if it is listed there, press "Add to YisraCase" beside it; if not, press the button again.`,
      });
      expect(q.again()).toEqual([1, true, 0, 1]);
      expect(q.E('mpc-pass').value).toBe('');
    }
  });
  test('the typed password is nowhere once it was sent: not in the page, its state, a toast or the console', async () => {
    for (const answer of [OK(), apiError(409, 'no', { done: [], not_done: ['x'] }), apiError(502, 'x', { done: ['y'], not_done: ['z'] }), new Error('Failed to fetch')]) {
      const p = await run(answer, { pass: PASS });
      const fields = [...p.doc.querySelectorAll('input, textarea')].map((i) => i.value);
      expect([p.doc.body.textContent, p.window.eval('JSON.stringify(state)'), ...fields, ...p.logged].filter((s) => s.includes(PASS))).toEqual([]);
      expect(p.posts[0][2].password).toBe(PASS);
    }
  });
  test('late: another tab is open, or a dialog over this one: the answer is drawn in its own dialog and takes no focus', async () => {
    const d = deferred();
    const p = await boot({ [URL_]: () => d.p });
    p.fill();
    p.E('mpc-go').click();
    p.E('tab-senders').click();
    p.E('email-new').click();
    await p.tick();
    expect([p.E('sd-backdrop').classList.contains('open'), p.doc.activeElement.id]).toEqual([true, 'email-from-name']);
    p.type('email-from-name', 'being typed');
    d.go(OK());
    await p.tick();
    expect([p.doc.activeElement.id, p.E('email-from-name').value, p.E('sd-title').textContent]).toEqual(['email-from-name', 'being typed', 'New sender']);
    expect([p.E('tab-senders').classList.contains('active'), p.E('sec-mailboxes').hidden, p.E('mpc-title').textContent]).toEqual([true, true, `${NEW} was created and is in YisraCase`]);
    expect(p.errors).toEqual([]);
  });
});
