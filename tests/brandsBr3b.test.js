// tests/brandsBr3b.test.js
//
/**
 * Brands BR3b — what the staff Cancel and Reschedule dialogs (the shell's
 * apptUpdate, public/index.html) suggest as the client's confirmation, for an
 * appointment that carries a brand.
 *
 *   - Cancel: apptCancelBrandMsg, lifted from the shell and run in a vm with a
 *     scripted apiSend and a one-element E(): no brand → no second GET, the
 *     text untouched; a brand's own cancel text wins; else the firm sentence on
 *     the brand's fallback link; else untouched. Never over staff's edit, never
 *     into another appointment's dialog, and a failed lookup changes nothing.
 *   - The firm's suggestion is byte-for-byte what the dialog always wrote.
 *   - Reschedule: the link is {{firm.public_url}}/m/…, pinned on source.
 *
 * apptCancelBrandMsg is lifted BY NAME with the two constants it reads: a new
 * call inside it must be supplied here (CLAUDE.md, launcher-nits L4a).
 *
 * Run:  npx jest tests/brandsBr3b.test.js
 */

'use strict';

const fs   = require('fs');
const path = require('path');
const vm   = require('vm');

const HTML = fs.readFileSync(path.join(__dirname, '..', 'public/index.html'), 'utf8');

const FIRM_TEXT = 'Hi {{contacts.contact_fname}}, this is to confirm that your appointment on {{appts.appt_date|date:dddd MMMM Do}} at {{appts.appt_date|time:h:mm A}} has been canceled. To book a new time: https://4lsg.com/book/consult';

/** `async function name(...) { … }` out of the shell, by brace matching from its declaration. */
function fnSrc(name) {
  const start = HTML.indexOf(`async function ${name}(`);
  if (start < 0) throw new Error(`${name} not found`);
  let i = HTML.indexOf('{', HTML.indexOf(')', start)), depth = 0;
  for (; i < HTML.length; i++) {
    if (HTML[i] === '{') depth++;
    else if (HTML[i] === '}' && --depth === 0) return HTML.slice(start, i + 1);
  }
  throw new Error(`${name}: unbalanced`);
}
const constSrc = (name) => {
  const m = new RegExp(`^\\s*const ${name} = '[^'\\n]*';$`, 'm').exec(HTML);
  if (!m) throw new Error(`${name} not found`);
  return m[0];
};

/** `function name(...) { … }` (not async) out of the shell, the same way. */
function syncFnSrc(name) {
  const start = HTML.indexOf(`    function ${name}(`);
  if (start < 0) throw new Error(`${name} not found`);
  let i = HTML.indexOf('{', HTML.indexOf(')', start)), depth = 0;
  for (; i < HTML.length; i++) {
    if (HTML[i] === '{') depth++;
    else if (HTML[i] === '}' && --depth === 0) return HTML.slice(start, i + 1);
  }
  throw new Error(`${name}: unbalanced`);
}
// The firm's own link: the url of its "Manage fallback link" setting, as firm-data sends it.
const FIRM_DATA = { rebookUrl: 'https://4lsg.com/book/consult' };

function world({ appt = { brand_id: 7 }, brand, fail = null, boxAppt = '41', value = FIRM_TEXT, firmData = FIRM_DATA } = {}) {
  const calls = [];
  const box = value === null ? null : { dataset: { appt: boxAppt }, value };
  const ctx = vm.createContext({
    window: { firmData },
    E: (id) => (id === 'cancelConfirmMessage' ? box : null),
    apiSend: async (url, method) => {
      calls.push([url, method]);
      if (fail && url.startsWith(fail)) throw new Error('down');
      if (url === '/api/appts/41') return { data: appt };
      if (url === '/api/brands/7') return { status: 'success', brand };
      throw new Error('unexpected ' + url);
    },
  });
  vm.runInContext([constSrc('APPT_CANCEL_MSG'), syncFnSrc('apptCancelFirmText'), fnSrc('apptCancelBrandText'), fnSrc('apptCancelBrandMsg'),
    'this.run = apptCancelBrandMsg; this.brandText = apptCancelBrandText; this.firmText = apptCancelFirmText; this.firm = apptCancelFirmText();'].join('\n'), ctx);
  return { ctx, calls, box };
}

const VMC = { id: 7, manage_cancel_template: ' Your appointment with VMC has been canceled. Need a new time? https://vmc.test/book/mediate ', manage_fallback_url: { url: 'https://vmc.test/book/mediate', button_text: 'Book' } };

describe('the firm\'s suggestion is unchanged', () => {
  test('the sentence and the firm\'s own link make the text; the textarea is filled as a value when the dialog opens', () => {
    expect(world().ctx.firm).toBe(FIRM_TEXT);
    expect(HTML).toContain('<textarea id="cancelConfirmMessage" data-appt="${appt}" style="display:none;height:60px;width:300px;resize:none;"></textarea>');
  });

  test('the Cancel dialog writes the firm\'s text, then runs the lookup for its own appointment, when it opens', () => {
    const dlg = HTML.slice(HTML.indexOf('title: `Cancel appointment #${appt}?`'), HTML.indexOf('confirmButtonText: "Yes, Cancel it!"'));
    expect(dlg).toContain("didOpen: () => { E('cancelConfirmMessage').value = apptCancelFirmText(); apptCancelBrandMsg.pending = apptCancelBrandMsg(appt); },");
  });

  const SENTENCE = FIRM_TEXT.slice(0, FIRM_TEXT.indexOf(' To book a new time: '));
  test('the link is the firm\'s own setting: another firm\'s link, and no host in the page', () => {
    expect(world({ firmData: { rebookUrl: 'https://other.example/b/intake?x=1&lt=2' } }).ctx.firm).toBe(SENTENCE + ' To book a new time: https://other.example/b/intake?x=1&lt=2');
    expect(HTML).not.toMatch(/APPT_CANCEL_FIRM_LINK|4lsg\.com\/book\//);
  });

  test.each([
    ['no firm data', null], ['no link', {}], ['null', { rebookUrl: null }], ['empty', { rebookUrl: '' }],
    ['not text', { rebookUrl: ['https://x.example'] }], ['not a web address', { rebookUrl: 'javascript:alert(1)' }],
    ['a relative one', { rebookUrl: '/book/x' }], ['one with a space', { rebookUrl: 'https://x.example/a b' }],
  ])('a firm with %s gets the sentence without the invitation', (_, firmData) => {
    const w = world({ firmData });
    expect(w.ctx.firm).toBe(SENTENCE);
    expect(SENTENCE.endsWith('has been canceled.')).toBe(true);
  });

  test('a brand\'s text still replaces a link-less firm text, and only the untouched one', async () => {
    const a = world({ brand: VMC, firmData: {}, value: SENTENCE });
    await a.ctx.run(41);
    expect(a.box.value).toBe(VMC.manage_cancel_template.trim());
    const b = world({ brand: VMC, firmData: {}, value: FIRM_TEXT });      // not this firm's text: staff typed it
    await b.ctx.run(41);
    expect(b.box.value).toBe(FIRM_TEXT);
  });

  test('…and its Cancel button waits for that lookup BEFORE it reads the text', () => {
    const dlg = HTML.slice(HTML.indexOf('title: `Cancel appointment #${appt}?`'), HTML.indexOf('apiSend("/api/appts/cancel", "POST"'));
    const wait = dlg.indexOf('await Promise.race([apptCancelBrandMsg.pending, new Promise((r) => setTimeout(r, 4000))]);');
    const read = dlg.indexOf('E("cancelConfirmMessage").value');
    expect(wait).toBeGreaterThan(dlg.indexOf('preConfirm: async () => {'));
    expect(read).toBeGreaterThan(wait);
  });

  test('the lookup never rejects, so the wait cannot block a cancel', async () => {
    for (const fail of ['/api/appts/', '/api/brands/']) {
      await expect(world({ brand: VMC, fail }).ctx.run(41)).resolves.toBeUndefined();
    }
  });
});

describe('apptCancelBrandMsg', () => {
  test.each([[{ brand_id: null }], [{}], [null]])('appointment %j has no brand: one GET, the text untouched', async (appt) => {
    const w = world({ appt });
    await w.ctx.run(41);
    expect(w.calls).toEqual([['/api/appts/41', 'GET']]);
    expect(w.box.value).toBe(FIRM_TEXT);
  });

  test('a brand with its own cancel text: that text, trimmed', async () => {
    const w = world({ brand: VMC });
    await w.ctx.run(41);
    expect(w.calls).toEqual([['/api/appts/41', 'GET'], ['/api/brands/7', 'GET']]);
    expect(w.box.value).toBe('Your appointment with VMC has been canceled. Need a new time? https://vmc.test/book/mediate');
  });

  test.each([[null], [''], ['   '], [undefined], [5]])('cancel text %j, a fallback link: the firm sentence ending on the brand\'s link', async (t) => {
    const w = world({ brand: { ...VMC, manage_cancel_template: t } });
    await w.ctx.run(41);
    expect(w.box.value).toBe(FIRM_TEXT.replace('https://4lsg.com/book/consult', 'https://vmc.test/book/mediate'));
  });

  test.each([[null], [{}], [{ url: '' }], [{ url: 9 }], ['https://x.test']])('neither a text nor a usable fallback (%j): untouched', async (fb) => {
    const w = world({ brand: { id: 7, manage_cancel_template: null, manage_fallback_url: fb } });
    await w.ctx.run(41);
    expect(w.box.value).toBe(FIRM_TEXT);
  });

  test('staff already edited the text: never overwritten', async () => {
    const w = world({ brand: VMC, value: FIRM_TEXT + ' Thanks!' });
    await w.ctx.run(41);
    expect(w.box.value).toBe(FIRM_TEXT + ' Thanks!');
  });

  test('the dialog on screen is another appointment\'s: untouched', async () => {
    const w = world({ brand: VMC, boxAppt: '42' });
    await w.ctx.run(41);
    expect(w.box.value).toBe(FIRM_TEXT);
  });

  test('the dialog is gone: no throw', async () => {
    const w = world({ brand: VMC, value: null });
    await expect(w.ctx.run(41)).resolves.toBeUndefined();
  });

  test.each([['/api/appts/'], ['/api/brands/']])('a failed %s read: no throw, untouched', async (fail) => {
    const w = world({ brand: VMC, fail });
    await expect(w.ctx.run(41)).resolves.toBeUndefined();
    expect(w.box.value).toBe(FIRM_TEXT);
  });

  test('an unknown brand (no row in the answer): untouched', async () => {
    const w = world({ brand: undefined });
    await w.ctx.run(41);
    expect(w.box.value).toBe(FIRM_TEXT);
  });
});

describe('the Reschedule dialog', () => {
  test('its suggested link is the appointment\'s public address, not a literal host', () => {
    const m = /<textarea id="rescheduleConfirmMessage"[^>]*>([^<]*)<\/textarea>/.exec(HTML);
    expect(m).not.toBeNull();
    expect(m[1]).toBe('Hi {{contacts.contact_fname}}, this is to confirm that your appointment is now {{appts.appt_date|date:dddd MMMM Do}} at {{appts.appt_date|time:h:mm A}}. To view or cancel it: {{firm.public_url}}/m/{{appts.appt_manage_token|default:}}');
  });
});
