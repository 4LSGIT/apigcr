/**
 * The appointment form's Cancel panel suggests the same confirmation as the
 * Cancel dialog of an appointments list (general-CRM, client-facing defects 4):
 * the shell's sentence ending on the firm's rebooking link, then the
 * appointment's brand's own text. Before, the form wrote a text of its own with
 * no link, so the message a client got depended on where staff pressed Cancel.
 *
 * The form's functions are lifted from apptform2.html and run against the
 * shell's REAL apptCancelFirmText / apptCancelBrandText, lifted from index.html;
 * only apiSend and the form's fields are stand-ins.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
const SHELL = read('index.html');
const FORM = read('apptform2.html');
function fnSrc(src, name) {
  let start = src.indexOf(`async function ${name}(`);
  if (start < 0) start = src.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`${name} not found`);
  let i = src.indexOf('{', src.indexOf(')', start)), depth = 0;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error(`${name}: unbalanced`);
}

const SENTENCE = 'Hi {{contacts.contact_fname}}, this is to confirm that your appointment on {{appts.appt_date|date:dddd MMMM Do}} at {{appts.appt_date|time:h:mm A}} has been canceled.';
const FIRM = SENTENCE + ' To book a new time: https://firm.example/b/intake';
const BRAND = { id: 7, manage_cancel_template: ' Your mediation has been canceled. New time: https://brand.example/b/m ', manage_fallback_url: null };
const DOMS = [];
afterAll(() => DOMS.forEach((d) => d.window.close()));

function world({ firmData = { rebookUrl: 'https://firm.example/b/intake' }, appt = { appt_id: 41, brand_id: null }, brand = BRAND, shell = true, brandDelay = 0, brandFails = false } = {}) {
  const calls = [];
  const apiSend = async (url, method, body) => {
    calls.push([url, method, body]);
    if (url === '/api/appts/41' || url === '/api/appts/42') return { data: appt };
    if (url === '/api/brands/7') { if (brandDelay) await new Promise((r) => setTimeout(r, brandDelay)); if (brandFails) throw new Error('down'); return { status: 'success', brand }; }
    if (url === '/api/appts/cancel') return { message: 'Canceled' };
    throw new Error('unexpected ' + url);
  };
  const shellCtx = vm.createContext({ window: { firmData }, apiSend });
  vm.runInContext([/^\s*const APPT_CANCEL_MSG = '[^'\n]*';$/m.exec(SHELL)[0], fnSrc(SHELL, 'apptCancelFirmText'), fnSrc(SHELL, 'apptCancelBrandText'),
    'this.firmText = apptCancelFirmText; this.brandText = apptCancelBrandText;'].join('\n'), shellCtx);
  const dom = new JSDOM('<input type="checkbox" id="cancelSMS"><input type="checkbox" id="cancelEmail"><div id="cancelMsgWrap" style="display:none"><textarea id="cancelMsg"></textarea></div><textarea id="cancelNote"></textarea><input type="checkbox" id="cancelTask">');
  DOMS.push(dom);
  const toasts = [];
  const P = shell ? { apiSend, apptCancelFirmText: shellCtx.firmText, apptCancelBrandText: shellCtx.brandText } : { apiSend };
  const ctx = vm.createContext({
    document: dom.window.document, P, setTimeout, Promise,
    formatDateTime: () => 'Dec 27, 2026 at 10:15 PM', Toast: { fire: (o) => toasts.push(o) }, hidePanel: () => {}, loadAppt: async () => {},
  });
  vm.runInContext(['var apptData = ' + JSON.stringify({ appt_date: '2026-12-27 22:15:00', ...appt }) + ';',
    fnSrc(FORM, 'toggleCancelMsg'), fnSrc(FORM, 'cancelFirmText'), fnSrc(FORM, 'cancelBrandText'), fnSrc(FORM, 'doCancel'),
    'this.toggle = toggleCancelMsg; this.cancel = doCancel; this.pending = () => toggleCancelMsg.pending; this.setAppt = (a) => { apptData = a; };'].join('\n'), ctx);
  const $ = (id) => dom.window.document.getElementById(id);
  const tick = (id) => { $(id).checked = true; ctx.toggle(); };
  return { ctx, calls, toasts, $, tick, sent: () => calls.filter((c) => c[0] === '/api/appts/cancel').map((c) => c[2]) };
}

test('SMS ticked: the box shows and holds the shell\'s text, the firm\'s rebooking link at its end', async () => {
  const w = world();
  expect(w.$('cancelMsgWrap').style.display).toBe('none');
  w.tick('cancelSMS');
  expect(w.$('cancelMsgWrap').style.display).toBe('');
  expect(w.$('cancelMsg').value).toBe(FIRM);
  await w.ctx.pending();
  expect(w.$('cancelMsg').value).toBe(FIRM);                         // no brand: unchanged
});

test('Email alone does the same; a firm with no rebooking link gets the sentence alone', async () => {
  const w = world({ firmData: {} });
  w.tick('cancelEmail');
  expect(w.$('cancelMsg').value).toBe(SENTENCE);
});

test('a branded appointment: the brand\'s own text replaces the untouched suggestion', async () => {
  const w = world({ appt: { appt_id: 41, brand_id: 7 } });
  w.tick('cancelSMS');
  expect(w.$('cancelMsg').value).toBe(FIRM);
  await w.ctx.pending();
  expect(w.$('cancelMsg').value).toBe('Your mediation has been canceled. New time: https://brand.example/b/m');
  expect(w.calls.map((c) => c[0])).toEqual(['/api/appts/41', '/api/brands/7']);
});

test('a brand with only a fallback link: the sentence ending on the brand\'s link', async () => {
  const w = world({ appt: { appt_id: 41, brand_id: 7 }, brand: { id: 7, manage_cancel_template: '', manage_fallback_url: { url: 'https://brand.example/b/m' } } });
  w.tick('cancelSMS');
  await w.ctx.pending();
  expect(w.$('cancelMsg').value).toBe(SENTENCE + ' To book a new time: https://brand.example/b/m');
});

test('what staff typed is never replaced — before the lookup answers, or on a second tick', async () => {
  const w = world({ appt: { appt_id: 41, brand_id: 7 }, brandDelay: 30 });
  w.tick('cancelSMS');
  w.$('cancelMsg').value = 'my own words';
  await w.ctx.pending();
  expect(w.$('cancelMsg').value).toBe('my own words');
  w.tick('cancelEmail');
  expect(w.$('cancelMsg').value).toBe('my own words');
  expect(w.calls.filter((c) => c[0] === '/api/appts/41')).toHaveLength(1);
});

test('the form moved to another appointment while the lookup was out: its box is left alone', async () => {
  const w = world({ appt: { appt_id: 41, brand_id: 7 }, brandDelay: 30 });
  w.tick('cancelSMS');
  w.ctx.setAppt({ appt_id: 42, brand_id: null });
  await w.ctx.pending();
  expect(w.$('cancelMsg').value).toBe(FIRM);
});

test('the form closed while the lookup was out: no throw, the box left alone', async () => {
  const w = world({ appt: { appt_id: 41, brand_id: 7 }, brandDelay: 30 });
  w.tick('cancelSMS');
  w.ctx.setAppt(null);
  await expect(w.ctx.pending()).resolves.toBeUndefined();
  expect(w.$('cancelMsg').value).toBe(FIRM);
});

test('Cancel waits for the brand lookup before it reads the text, and sends that text', async () => {
  const w = world({ appt: { appt_id: 41, brand_id: 7 }, brandDelay: 40 });
  w.tick('cancelSMS');
  await w.ctx.cancel();                                               // pressed at once
  expect(w.sent()).toEqual([{ appt: 41, note: '', sms: true, email: false, confirm_message: 'Your mediation has been canceled. New time: https://brand.example/b/m', create_task: false }]);
  expect(w.toasts[0]).toMatchObject({ icon: 'success' });
});

test('Cancel with no message asked for sends at once, with an empty text', async () => {
  const w = world();
  await w.ctx.cancel();
  expect(w.sent()).toEqual([{ appt: 41, note: '', sms: false, email: false, confirm_message: '', create_task: false }]);
});

test('a failed brand lookup leaves the firm\'s text and does not stop the cancel', async () => {
  const w = world({ appt: { appt_id: 41, brand_id: 7 }, brandFails: true });
  w.tick('cancelSMS');
  await w.ctx.cancel();
  expect(w.sent()[0].confirm_message).toBe(FIRM);
});

test('outside the shell (no shell functions): the text this form wrote before, and no lookup', async () => {
  const w = world({ shell: false, appt: { appt_id: 41, brand_id: 7 } });
  w.tick('cancelSMS');
  await w.ctx.pending();
  expect(w.$('cancelMsg').value).toBe('This is to confirm that I canceled our appointment on Dec 27, 2026 at 10:15 PM.');
  expect(w.calls).toEqual([]);
});

test('the shell\'s lookup never rejects', async () => {
  const w = world({ appt: { appt_id: 41, brand_id: 7 } });
  const shellCtx = vm.createContext({ window: { firmData: {} }, apiSend: async () => { throw new Error('down'); } });
  vm.runInContext([/^\s*const APPT_CANCEL_MSG = '[^'\n]*';$/m.exec(SHELL)[0], fnSrc(SHELL, 'apptCancelBrandText'), 'this.brandText = apptCancelBrandText;'].join('\n'), shellCtx);
  await expect(shellCtx.brandText(41)).resolves.toBeNull();
  expect(w).toBeTruthy();
});

test('the form reaches the shell through window.top, where both functions are declared at the top level of a script', () => {
  expect(FORM).toMatch(/^const P = window\.top;$/m);
  for (const name of ['apptCancelFirmText', 'apptCancelBrandText']) {
    expect(SHELL).toMatch(new RegExp('^    (async )?function ' + name + '\\(', 'm'));
  }
});
