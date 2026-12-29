// tests/mailboxAdd.pane.test.js
//
/**
 * "Add to YisraCase" on Admin → Channels (public/mailboxAdmin.html), booted in
 * jsdom against a mocked shell apiSend. Every action is dispatched on the
 * rendered control. The answers of the POST are the ones
 * tests/mailboxAdd.test.js pins on the real service. Mutation-checked by exit code.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'public/mailboxAdmin.html'), 'utf8').replace(/<!--[\s\S]*?-->/g, '');
const FIX = path.join(ROOT, 'scripts/mobile-survey/fixtures/api');
const fixture = (f) => JSON.parse(fs.readFileSync(path.join(FIX, f), 'utf8'));
const DOMAIN_URL = '/api/mail-provider/domains/example-firm.test';
const LOCAL = 'a-very-long-mailbox-name-nobody-told-yisracase-about-yet';
const ADDRESS = `${LOCAL}@example-firm.test`;
const ADD_URL = `${DOMAIN_URL}/mailboxes/${LOCAL}/add`;
const OK = { status: 'success', mailbox: { id: 12, address: ADDRESS, label: 'Front desk' }, did: ['first thing done', 'second <b>thing</b> done'] };
const apiError = (status, body) => Object.assign(new Error(body ? body.message : 'Failed to fetch'), { status, body });

const DOMS = [];
afterEach(() => { DOMS.splice(0).forEach((d) => d.window.close()); });

async function boot(given = {}) {
  const answers = {
    '/api/mailboxes': { mailboxes: [], viewer: { su: true } }, '/api/users': { users: [] }, '/api/email-credentials': { email_credentials: [] },
    '/api/mail-provider': fixture('mail-provider.json'), [DOMAIN_URL]: () => fixture('mail-provider/domains/example-firm.test.json'), [ADD_URL]: OK, ...given,
  };
  const dom = new JSDOM('<!DOCTYPE html><html><head></head><body></body></html>', { url: 'https://app.test/mailboxAdmin.html', runScripts: 'dangerously', pretendToBeVisual: true });
  DOMS.push(dom);
  const { window } = dom;
  const calls = []; const errors = [];
  window.addEventListener('error', (e) => errors.push(String(e.error || e.message)));
  window.addEventListener('unhandledrejection', (e) => errors.push(String(e.reason)));
  window.confirm = () => { throw new Error('a native confirm()'); };
  window.apiSend = async (url, method = 'GET', body) => {
    calls.push(method === 'GET' ? `GET ${url}` : [method, url, JSON.parse(JSON.stringify(body))]);
    if (!(url in answers)) throw new Error(`unexpected ${method} ${url}`);
    const a = answers[url];
    const v = await (typeof a === 'function' ? a() : a);
    if (v instanceof Error) throw v;
    return v;
  };
  window.document.body.innerHTML = /<body[^>]*>([\s\S]*)<\/body>/.exec(HTML)[1].replace(/<script[\s\S]*?<\/script>/g, '');
  const sc = window.document.createElement('script');
  sc.textContent = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/.exec(HTML)[1];
  window.document.body.appendChild(sc);
  const E = (id) => window.document.getElementById(id);
  const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
  await tick(50);
  E('mp-body').querySelector('.mp-head button').click();
  await tick();
  const addButtons = () => [...E('mp-body').querySelectorAll('.mp-add')];
  return {
    window, E, tick, calls, answers, errors, addButtons,
    posts: () => calls.filter(Array.isArray),
    asked: (url) => calls.filter((c) => c === `GET ${url}`).length,
    open: () => E('mpa-backdrop').classList.contains('open'),
    items: () => [...E('mpa-body').querySelectorAll('li')].map((li) => li.textContent),
    heads: () => [...E('mpa-body').querySelectorAll('h4')].map((h) => h.textContent),
    key: (key) => window.document.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true })),
    press: async () => { addButtons()[0].click(); E('mpa-go').click(); await tick(); },
  };
}
const deferred = () => { let go; const p = new Promise((r) => { go = r; }); return { p, go }; };

describe('where the button is', () => {
  test('on the mailbox that is not in YisraCase, and nowhere else: not on a known one, not on an alias', async () => {
    const p = await boot();
    expect(p.addButtons().map((b) => [b.textContent, b.getAttribute('aria-label'), b.closest('tr').firstChild.textContent])).toEqual([['Add to YisraCase', `Add ${ADDRESS} to YisraCase`, ADDRESS]]);
    expect(p.addButtons()[0].closest('td').firstChild.textContent).toBe('Not in YisraCase');
  });
  test('not on an entry whose address the provider did not send whole, or that is not of this domain', async () => {
    const v = fixture('mail-provider/domains/example-firm.test.json');
    const base = v.mailboxes.find((m) => !m.yc);
    v.mailboxes = [{ address: '' }, { local: '' }, { address: 'x@elsewhere.test' }, { address: 'b@example-firm.test' }].map((over) => ({ ...base, ...over }));
    const p = await boot({ [DOMAIN_URL]: v });
    expect(p.E('mp-body').textContent.split('Not in YisraCase')).toHaveLength(6);   // four mailboxes, one alias
    expect(p.addButtons()).toEqual([]);
  });
});

describe('the question', () => {
  const view = (top, box) => {
    const v = { ...fixture('mail-provider/domains/example-firm.test.json'), first_on_domain: false, firm_domain: false, ...top };
    v.mailboxes = v.mailboxes.map((m) => (m.yc ? m : { ...m, sender_id: null, is_contact_email: false, ...box }));
    return v;
  };
  const NEEDS = `Staff who send as ${ADDRESS} now need Send on this mailbox to do it.`;
  const SENDER = `A sender for this address is there already (#9), and is left as it is. Whether the mailbox could be linked to it is said after the press. ${NEEDS}`;
  const MADE = 'A sender for the address is made and linked to the mailbox.';
  const FIRST = "This is the first mailbox at example-firm.test in YisraCase. From then on every address at example-firm.test counts as firm mail for password recovery: a staff member can no longer save a recovery address there. Switching the mailbox off does not undo this.";
  const CONTACT = "This address is also a contact's email. Once it is added, YisraCase counts mail from it as the firm's own: it is no longer matched to that contact's cases by its address, only when it names a case. Switching the mailbox off does not undo this.";
  const asked = async (top, box) => {
    const p = await boot({ [DOMAIN_URL]: view(top, box) });
    p.addButtons()[0].click();
    return p.items();
  };
  test('each further fact only when it is so; on a domain the firm\'s settings name, neither of the two', async () => {
    const [LOGIN, PASSWORD, READING, NONE, ACCESS, ...more] = await asked({}, {});
    expect(more).toEqual([]);
    expect(await asked({}, { sender_id: 9 })).toEqual([LOGIN, PASSWORD, READING, SENDER, ACCESS]);
    expect(await asked({ first_on_domain: true }, {})).toEqual([LOGIN, PASSWORD, READING, NONE, ACCESS, FIRST]);
    expect(await asked({}, { is_contact_email: true })).toEqual([LOGIN, PASSWORD, READING, NONE, ACCESS, CONTACT]);
    expect(await asked({ first_on_domain: true, firm_domain: true }, { sender_id: 9, is_contact_email: true })).toEqual([LOGIN, PASSWORD, READING, SENDER, ACCESS]);
    // The survey's fixture is the longest form.
    const p = await boot();
    p.addButtons()[0].click();
    expect(p.items()).toEqual([LOGIN, PASSWORD, READING, SENDER, ACCESS, FIRST, CONTACT]);
  });
  const NONE = 'No sender is made or linked, so the mailbox cannot send from Comms: the sender with this address (#9)';
  test.each([
    ['none', null, null, MADE],
    ['an ordinary one', 9, {}, `A sender for this address is there already (#9). The mailbox is linked to it, and the sender is left as it is. ${NEEDS}`],
    ['a Google one', 9, { provider: 'gmail' }, `A sender for this address is there already (#9). The mailbox is linked to it, and the sender is left as it is. ${NEEDS}`],
    ['a Pabbly one', 9, { provider: 'pabbly' }, `${NONE} sends through Pabbly, which a mailbox cannot use. ${NEEDS}`],
    ['a marketing one, which the domain\'s panel does not name', null, { bulk_ok: 1 }, `${NONE} is a marketing one, and a mailbox does not send through those. Nothing changes for that sender.`],
    ['one the list of senders does not have yet', 9, null, SENDER],
  ])('what becomes of a sender with the address: %s', async (_, sender_id, over, words) => {
    const email_credentials = [{ id: 8, email: 'other@example-firm.test', provider: 'smtp', bulk_ok: 0, mailboxes: [] },
      ...(over ? [{ id: 9, email: ` ${ADDRESS.toUpperCase()}`, provider: 'smtp', bulk_ok: 0, mailboxes: [], ...over }] : [])];
    const p = await boot({ [DOMAIN_URL]: view({}, { sender_id }), '/api/email-credentials': { email_credentials } });
    p.addButtons()[0].click();
    expect(p.items()[3]).toBe(words);
  });
  test('the senders could not be read: said so, unless the domain\'s panel names one', async () => {
    for (const [sender_id, words] of [[null, `${MADE} The senders have not been read here: if one has this address already, what became of it is said after the press.`], [9, SENDER]]) {
      const p = await boot({ [DOMAIN_URL]: view({}, { sender_id }), '/api/email-credentials': apiError(500, { message: 'down' }) });
      p.addButtons()[0].click();
      expect(p.items()[3]).toBe(words);
    }
  });
  test('names the address and says every promise; one button that does it', async () => {
    const p = await boot({ [DOMAIN_URL]: view({}, {}) });
    expect(p.open()).toBe(false);
    p.addButtons()[0].click();
    expect(p.open()).toBe(true);
    expect(p.E('mpa-title').textContent).toBe(`Add ${ADDRESS} to YisraCase?`);
    expect(p.items()).toEqual([
      'YisraCase makes a separate login for itself on this mailbox at Migadu, and tests it.',
      "The person's own password is not changed, and you do not need to know it.",
      'No mail is read until you switch reading on.',
      MADE,
      "You give people access on the mailbox's own row in the list. Staff with the attorney role need no access given: they see the mailbox as soon as it is added, and its mail once reading is on.",
    ]);
    const shown = [...p.E('mpa-backdrop').querySelectorAll('button')].filter((b) => !b.hidden);
    expect(shown.map((b) => b.textContent)).toEqual(['Cancel', 'Add to YisraCase']);
    expect(p.window.document.activeElement).toBe(p.E('mpa-close'));
    expect(p.posts()).toEqual([]);
  });
  test('Cancel, Escape and a click beside it: nothing is sent, and focus goes back to the button', async () => {
    const p = await boot();
    for (const leave of [() => p.E('mpa-close').click(), () => p.key('Escape'), () => p.E('mpa-backdrop').click()]) {
      p.addButtons()[0].click();
      leave();
      expect(p.open()).toBe(false);
      expect(p.window.document.activeElement).toBe(p.addButtons()[0]);
    }
    p.addButtons()[0].click();
    p.E('mpa-body').click();                       // inside it: stays
    expect(p.open()).toBe(true);
    await p.tick();
    expect(p.posts()).toEqual([]);
  });
});

describe('the press', () => {
  test('one POST with an empty body; while it runs nothing can be pressed or closed', async () => {
    const d = deferred();
    const p = await boot({ [ADD_URL]: () => d.p });
    p.addButtons()[0].click();
    p.E('mpa-go').click();
    p.E('mpa-go').click();
    p.window.eval('sendAdd()');
    p.key('Escape');
    p.E('mpa-backdrop').click();
    expect([p.open(), p.E('mpa-go').disabled, p.E('mpa-close').disabled]).toEqual([true, true, true]);
    expect(p.E('mpa-title').textContent).toBe(`Adding ${ADDRESS}`);
    expect(p.E('mpa-body').textContent).toBe('Making the login at Migadu and testing it. This can take a minute or two…');
    expect(p.window.document.activeElement).toBe(p.E('mpa-body'));
    d.go(OK);
    await p.tick();
    expect(p.posts()).toEqual([['POST', ADD_URL, {}]]);
    expect([p.E('mpa-go').hidden, p.E('mpa-close').disabled]).toEqual([true, false]);
  });
  test('success: what was done as the server words it, what to do next; the list and the domain asked again', async () => {
    const p = await boot();
    const [lists, views] = [p.asked('/api/mailboxes'), p.asked(DOMAIN_URL)];
    await p.press();
    expect(p.E('mpa-title').textContent).toBe(`${ADDRESS} was added to YisraCase`);
    expect(p.heads()).toEqual(['What was done', 'What to do next']);
    expect(p.items()).toEqual(OK.did);                      // what to do next is done from there: tests/mailboxNextSteps.pane.test.js
    expect(p.E('mpa-body').querySelector('b')).toBeNull();
    expect(p.E('mpa-msg').classList.contains('show')).toBe(false);
    expect([p.asked('/api/mailboxes'), p.asked(DOMAIN_URL), p.asked('/api/mail-provider')]).toEqual([lists + 1, views + 1, 1]);
    p.E('mpa-close').click();
    expect(p.open()).toBe(false);
    expect(p.window.document.activeElement.textContent).toBe('Hide');   // the button pressed is gone: the domain's own
    expect(p.errors).toEqual([]);
  });
  test('a failure: done and not done as the server words them, that pressing again is safe, and the button to do it', async () => {
    const p = await boot({ [ADD_URL]: apiError(502, { message: 'The <b>login</b> could not read mail.', done: ['one'], not_done: ['two', 'three'] }) });
    await p.press();
    expect(p.E('mpa-title').textContent).toBe(`${ADDRESS} was not added`);
    expect([p.E('mpa-msg').textContent, p.E('mpa-msg').classList.contains('show')]).toEqual(['The <b>login</b> could not read mail.', true]);
    expect(p.heads()).toEqual(['Done', 'Not done']);
    expect(p.items()).toEqual(['one', 'two', 'three']);
    expect(p.E('mpa-body').lastChild.textContent).toBe('Pressing Add to YisraCase again is safe: it starts over and never adds the mailbox twice.');
    p.answers[ADD_URL] = OK;
    p.E('mpa-go').click();
    await p.tick();
    expect(p.posts()).toHaveLength(2);
    expect([p.E('mpa-title').textContent, p.E('mpa-msg').textContent]).toEqual([`${ADDRESS} was added to YisraCase`, '']);
  });
  test('refused at the door (no lists): nothing was done', async () => {
    const p = await boot({ [ADD_URL]: apiError(429, { message: 'Too many.' }) });
    await p.press();
    expect([p.E('mpa-title').textContent, p.E('mpa-msg').textContent]).toEqual([`${ADDRESS} was not added`, 'Too many.']);
    expect(p.items()).toEqual(['Nothing.', `${ADDRESS} was not added to YisraCase by this press.`]);
  });
  test('the outcome is not known: never "not added" — by the server\'s word, or because no answer came', async () => {
    const p = await boot({ [ADD_URL]: apiError(500, { message: 'could not confirm', done: ['a login was made'], not_done: [] }) });
    await p.press();
    expect([p.E('mpa-title').textContent, p.E('mpa-msg').textContent, p.heads(), p.items()]).toEqual([`${ADDRESS} may or may not have been added`, 'could not confirm', ['Done'], ['a login was made']]);
    for (const err of [apiError(undefined), apiError(504, { message: 'upstream' })]) {
      p.answers[ADD_URL] = err;
      p.E('mpa-go').click();
      await p.tick();
      expect(p.E('mpa-title').textContent).toBe(`${ADDRESS} may or may not have been added`);
      expect(p.E('mpa-msg').textContent).toBe(`YisraCase did not say whether ${ADDRESS} was added. Look for it in the list of mailboxes: if it is there, it was added; if not, press the button again.`);
      expect(p.heads()).toEqual([]);
    }
  });
  test('the domain was hidden meanwhile: it is not opened again', async () => {
    const d = deferred();
    const p = await boot({ [ADD_URL]: () => d.p });
    p.addButtons()[0].click();
    p.E('mpa-go').click();
    p.E('mp-body').querySelector('.mp-head button').click();
    const views = p.asked(DOMAIN_URL);
    d.go(OK);
    await p.tick();
    expect(p.asked(DOMAIN_URL)).toBe(views);
  });
});

test('markup in a label is text; the name in the address is encoded', async () => {
  const v = fixture('mail-provider/domains/example-firm.test.json');
  const X = 'a/b<img src=x>';
  v.mailboxes = [{ ...v.mailboxes.find((m) => !m.yc), local: X, address: `${X}@example-firm.test` }];
  const url = `${DOMAIN_URL}/mailboxes/${encodeURIComponent(X)}/add`;
  const p = await boot({ [DOMAIN_URL]: v, [url]: { ...OK, mailbox: { id: null, address: X, label: X } } });
  p.addButtons()[0].click();
  expect(p.E('mpa-title').textContent).toContain(X);
  p.E('mpa-go').click();
  await p.tick();
  expect(p.posts()).toEqual([['POST', url, {}]]);
  expect(p.items()[2]).toBe(`To read its mail: find ${X} in the list of mailboxes, press Edit and tick "Ingest enabled".`);
  expect(p.E('mpa-backdrop').querySelector('img')).toBeNull();
  expect(p.E('mpa-backdrop').outerHTML).not.toMatch(/style=/);
});
