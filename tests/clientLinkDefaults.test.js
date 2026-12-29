/**
 * Links and contact details a staff page writes for a CLIENT come from the firm
 * that is signed in (general-CRM, client-facing defects 2): the video link, the
 * campaign Booking Link entries, the designer's starter button and a new booking
 * view's footer. Each runs the page's own code; none may hold a firm's host,
 * phone or mailbox.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
function fnSrc(src, name) {
  const at = src.indexOf('function ' + name + '(');
  if (at < 0) throw new Error('no function ' + name);
  let i = src.indexOf('{', src.indexOf(')', at)), depth = 0;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(at, i + 1);
  }
  throw new Error('unclosed ' + name);
}
const DOMS = [];
afterAll(() => DOMS.forEach((d) => d.window.close()));

describe('js/videoInsert.js — the video link names the firm\'s public address', () => {
  function insert(setup) {
    const dom = new JSDOM('', { url: 'https://app.firm.example/x.html', runScripts: 'outside-only' });
    DOMS.push(dom);
    setup(dom.window);
    dom.window.eval(read('js/videoInsert.js'));
    return dom.window.YisraVideoInsert;
  }
  test('firmData on this window (the shell)', () => {
    expect(insert((w) => { w.firmData = { publicUrl: 'https://firm.example' }; }).buildUrl('s', 'tok')).toBe('https://firm.example/v/s?ct=tok');
  });
  test('firmData on the parent (a pane)', () => {
    const v = insert((w) => { Object.defineProperty(w, 'parent', { configurable: true, value: { firmData: { publicUrl: 'https://pane.example' } } }); });
    expect(v.buildUrl('s', '')).toBe('https://pane.example/v/s');
  });
  test('the shell framed by another site: top and parent hold nothing, this window\'s firm data is used', () => {
    const win = { firmData: { publicUrl: 'https://self.example' }, top: {}, parent: {}, location: { origin: 'https://app.firm.example' } };
    win.window = win;
    const ctx = vm.createContext({ window: win, document: new JSDOM('').window.document, console: { warn() {}, error() {} }, encodeURIComponent });
    new vm.Script(read('js/videoInsert.js')).runInContext(ctx);
    expect(win.YisraVideoInsert.buildUrl('s', '')).toBe('https://self.example/v/s');
  });
  test('read per call: firm data that arrives after the script loaded is used', () => {
    let win;
    const v = insert((w) => { win = w; });
    expect(v.buildUrl('s', '')).toBe('https://app.firm.example/v/s');
    win.firmData = { publicUrl: 'https://late.example' };
    expect(v.buildUrl('s', '')).toBe('https://late.example/v/s');
  });
  test.each([
    ['no firm data', undefined],
    ['no public address', { publicUrl: null }],
    ['an empty one', { publicUrl: '' }],
    ['one that is not text', { publicUrl: ['https://x.example'] }],
  ])('%s: the page\'s own origin', (_, fd) => {
    expect(insert((w) => { if (fd) w.firmData = fd; }).buildUrl('s', '')).toBe('https://app.firm.example/v/s');
  });
  test('no host is written in the file', () => {
    const code = read('js/videoInsert.js').split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
    expect(code).not.toMatch(/4lsg/i);
  });
});

describe('campaign.html — the Booking Link entries', () => {
  const src = read('campaign.html');
  function run(firmData, origin = 'https://app.firm.example') {
    const dom = new JSDOM('<select><option data-booking-link value="">a</option><option value="{{x}}">b</option></select><select><option data-booking-link value="">c</option></select>',
      { url: origin + '/campaign.html', runScripts: 'outside-only' });
    DOMS.push(dom);
    dom.window.P = { firmData };
    dom.window.eval(fnSrc(src, 'bookingLinkPlaceholder') + '\n' + fnSrc(src, 'applyBookingLinkPlaceholders') + '\napplyBookingLinkPlaceholders();');
    return [...dom.window.document.querySelectorAll('option')].map((o) => o.value);
  }
  test('both menus get the firm\'s public address; other entries are untouched', () => {
    const link = 'https://firm.example/b/your-booking-slug?c={{contacts.contact_token}}';
    expect(run({ publicUrl: 'https://firm.example' })).toEqual([link, '{{x}}', link]);
  });
  test.each([['no firm data', undefined], ['no public address', { publicUrl: null }], ['not text', { publicUrl: 5 }]])('%s: the page\'s own origin', (_, fd) => {
    expect(run(fd)[0]).toBe('https://app.firm.example/b/your-booking-slug?c={{contacts.contact_token}}');
  });
  test('the page marks exactly the two entries, holds no host for them, and init sets them', () => {
    expect(src.match(/<option data-booking-link value="">Booking Link — edit slug<\/option>/g)).toHaveLength(2);
    expect(src).not.toMatch(/4lsg\.com\/b\//);
    expect(fnSrc(src, 'init')).toMatch(/^function init\(\) \{\s*applyBookingLinkPlaceholders\(\);/);
  });
  test('the address is written out, never a merge tag (a designed email refuses one)', () => {
    const D = (() => { const w = {}; vm.runInNewContext(read('js/campaignDesigner.js'), { window: w, self: w, document: undefined, console }); return w.YcDesigner; })();
    expect(D.urlProblem(run({ publicUrl: 'https://firm.example' })[0])).toBeFalsy();
  });
});

describe('js/campaignDesigner.js — the starter\'s button', () => {
  const w = {};
  vm.runInNewContext(read('js/campaignDesigner.js'), { window: w, self: w, document: undefined, console });
  const D = w.YcDesigner;
  test('the button names the public address, the picture the app\'s', () => {
    const m = D.starterMjml('https://app.firm.example', 'https://firm.example');
    expect(m).toContain('href="https://firm.example/b/your-booking-slug?c={{contacts.contact_token}}"');
    expect(m).toContain('src="https://app.firm.example/assets/icon-512.png"');
    expect(m).not.toMatch(/4lsg/i);
  });
  test('publicOriginOf: firm data on top, then parent, then the window; else the window\'s origin', () => {
    const loc = { origin: 'https://app.firm.example' };
    expect(D.publicOriginOf({ location: loc, top: { firmData: { publicUrl: 'https://t.example' } }, parent: { firmData: { publicUrl: 'https://p.example' } } })).toBe('https://t.example');
    expect(D.publicOriginOf({ location: loc, top: {}, parent: { firmData: { publicUrl: 'https://p.example' } } })).toBe('https://p.example');
    expect(D.publicOriginOf({ location: loc, firmData: { publicUrl: 'https://w.example' } })).toBe('https://w.example');
    expect(D.publicOriginOf({ location: loc, top: { firmData: { publicUrl: null } } })).toBe('https://app.firm.example');
    expect(D.publicOriginOf({ location: loc, top: { firmData: { publicUrl: 7 } } })).toBe('https://app.firm.example');
  });
  test('a new design is built with it', () => {
    expect(fnSrc(read('js/campaignDesigner.js'), 'newDesign')).toContain('starterMjml(originOf(root), publicOriginOf(root))');
  });
});

describe('bookingviewsmanager.html — a new view\'s footer', () => {
  const src = read('bookingviewsmanager.html');
  const run = (settings, firmEmail) => {
    const ctx = { window: { top: { firmData: settings === undefined ? undefined : { settings, firmEmail } } } };
    vm.createContext(ctx);
    return vm.runInContext(fnSrc(src, 'defaultFooterHtml') + '\ndefaultFooterHtml();', ctx);
  };
  test('the firm\'s phone, as a call link', () => {
    const want = 'For more information, contact our office at <a href="tel:+15555550100">(555) 555-0100</a>.';
    expect(run({ firm_phone: '5555550100' })).toBe(want);
    expect(run({ firm_phone: 5555550100 })).toBe(want);                 // firm-data JSON-parses a digit string to a number
    expect(run({ firm_phone: '(555) 555-0100' })).toBe(want);
    expect(run({ firm_phone: '+1 555 555 0100' })).toBe(want);
  });
  test.each([
    ['no firm data', undefined], ['no phone', {}], ['a blank phone', { firm_phone: '' }], ['a short one', { firm_phone: '555010' }],
    ['eleven digits not starting with 1', { firm_phone: '25555550100' }], ['markup', { firm_phone: '<img src=x onerror=1>' }],
  ])('%s: no footer', (_, s) => { expect(run(s)).toBe(''); });
  test('only digits ever reach the markup', () => {
    expect(run({ firm_phone: '555"><script>555</script>0100' })).toBe('For more information, contact our office at <a href="tel:+15555550100">(555) 555-0100</a>.');
  });
  const TEL = '<a href="tel:+15555550100">(555) 555-0100</a>';
  const MAIL = '<a href="mailto:office@firm.example">office@firm.example</a>';
  test('phone and office email; either alone; the email trimmed', () => {
    expect(run({ firm_phone: '5555550100' }, 'office@firm.example')).toBe('For more information, contact our office at ' + TEL + ' or ' + MAIL + '.');
    expect(run({}, ' office@firm.example ')).toBe('For more information, contact our office at ' + MAIL + '.');
    expect(run({ firm_phone: '5555550100' }, null)).toBe('For more information, contact our office at ' + TEL + '.');
  });
  test.each([
    [null], [undefined], [''], [7], [['office@firm.example']], ['office'], ['office@firm'], ['a b@firm.example'],
    ['"><img src=x onerror=1>@firm.example'], ['office@firm.example"><script>1</script>'], ['office@firm.example?subject=<b>'],
    ['o&amp;@firm.example'], ['office@firm.example\nbcc:x@y.example'],
  ])('an email that is not a plain address (%j) is left out', (e) => {
    expect(run({ firm_phone: '5555550100' }, e)).toBe('For more information, contact our office at ' + TEL + '.');
    expect(run({}, e)).toBe('');
  });
  test('a new view uses it; the page holds no firm\'s phone or mailbox', () => {
    expect(src).toContain("E('f-footer').value   = v ? (v.footer_html || '')   : defaultFooterHtml();");
    expect(src).not.toMatch(/2484179800|office@4lsg\.com|DEFAULT_FOOTER_HTML/);
  });
});
