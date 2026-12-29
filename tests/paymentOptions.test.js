// tests/paymentOptions.test.js
//
/**
 * The "Send Payment Options" message is the firm's own text.
 *
 * Both sending forms carried one firm's payment details (a Zelle address, a Cash
 * App handle, a card link on that firm's host) as constants, so every firm's
 * staff would have sent them to their own clients. The wording is now the
 * "Payment options text" setting; public/js/paymentOptions.js reads it and
 * builds the email body from the same text.
 *
 * Here: the helper alone (what counts as a text, and the email body it builds,
 * escaping included), the registry entry, and what the two form files hold.
 * What the forms DO with it (the hidden section, what is sent) is in
 * tests/sendingFormSinks.pane.test.js, which boots both forms.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');
const registry = require('../lib/settingsRegistry');

const PUBLIC = path.join(__dirname, '..', 'public');
const read = (f) => fs.readFileSync(path.join(PUBLIC, f), 'utf8');

function load() {
  const ctx = { window: {} };
  vm.runInNewContext(read('js/paymentOptions.js'), ctx);
  return ctx.window.ycPaymentOptions;
}
const po = load();
const frag = (html) => new JSDOM(`<!DOCTYPE html><body>${html}</body>`).window.document.body;

describe('text(settings)', () => {
  test('the stored text, trimmed, with one kind of line break', () => {
    expect(po.text({ payment_options_text: '  Pay us\r\n- by card\r- by cheque\n\n' })).toBe('Pay us\n- by card\n- by cheque');
  });

  test('unset, blank, or not text at all → no payment message', () => {
    for (const settings of [undefined, null, {}, { payment_options_text: '' }, { payment_options_text: ' \n\t ' },
      { payment_options_text: null }, { payment_options_text: 12 }, { payment_options_text: ['Pay'] }, { payment_options_text: { a: 1 } }]) {
      expect(po.text(settings)).toBe('');
    }
  });
});

describe('html(text) — the email body, from the same text', () => {
  test('paragraphs, a bullet list and a link, in the order written', () => {
    const text = 'Please choose from one of the following convenient payment options:\n'
      + '  - Debit/Credit Card, Google Pay, or eCheck: https://pay.firm.example/r/payment\n'
      + '  - Zelle: Send to billing@firm.example\n'
      + '  - Cash App: Send to $firmexample\n'
      + '\n'
      + 'Thank You';
    expect(po.html(text)).toBe(
      '<p>Please choose from one of the following convenient payment options:</p>\n'
      + '<ul><li>Debit/Credit Card, Google Pay, or eCheck: <a href="https://pay.firm.example/r/payment">https://pay.firm.example/r/payment</a></li>'
      + '<li>Zelle: Send to billing@firm.example</li>'
      + '<li>Cash App: Send to $firmexample</li></ul>\n'
      + '<p>Thank You</p>');
  });

  test('lines of one paragraph break where they were broken; a blank line starts a new one', () => {
    expect(po.html('one\ntwo\n\n\nthree')).toBe('<p>one<br>two</p>\n<p>three</p>');
  });

  test('"-", "*" and "•" all start a bullet; a list ends at the next plain line', () => {
    expect(po.html('- a\n* b\n\u2022 c\nd')).toBe('<ul><li>a</li><li>b</li><li>c</li></ul>\n<p>d</p>');
    expect(po.html('a\n- b')).toBe('<p>a</p>\n<ul><li>b</li></ul>');
    expect(po.html('a - b\n-c')).toBe('<p>a - b<br>-c</p>');   // a dash inside a line, or with no space after it, is text
  });

  test('a full stop, comma or bracket that ends an address stays outside the link', () => {
    expect(po.html('Pay at https://pay.example/x. Thanks')).toBe('<p>Pay at <a href="https://pay.example/x">https://pay.example/x</a>. Thanks</p>');
    expect(po.html('(see http://pay.example/a?b=1&c=2), or call')).toBe(
      '<p>(see <a href="http://pay.example/a?b=1&amp;c=2">http://pay.example/a?b=1&amp;c=2</a>), or call</p>');
    expect(po.html('https://a.example/1 and https://b.example/2')).toBe(
      '<p><a href="https://a.example/1">https://a.example/1</a> and <a href="https://b.example/2">https://b.example/2</a></p>');
  });

  test('only http(s) becomes a link', () => {
    for (const t of ['javascript:alert(1)', 'pay.example/x', 'ftp://pay.example/x', 'mailto:a@b.example']) {
      expect(po.html(t)).toBe(`<p>${t}</p>`);
    }
  });

  test('everything in the text is written as text: markup, quotes and entities do not become markup', () => {
    const nasty = [
      '<img src=x onerror="window.pwned=1">',
      '- <script>window.pwned=1</script>',
      'https://pay.example/"onmouseover="window.pwned=1',
      "https://pay.example/'><svg onload=window.pwned=1>",
      'Tom & Jerry &lt;b&gt; "quoted" \'single\'',
    ].join('\n');
    const body = frag(po.html(nasty));
    const els = [...body.querySelectorAll('*')];
    expect([...new Set(els.map((e) => e.localName))].sort()).toEqual(['a', 'br', 'li', 'p', 'ul']);
    expect(els.flatMap((e) => e.getAttributeNames()).filter((n) => n !== 'href')).toEqual([]);
    expect([...body.querySelectorAll('a')].map((a) => a.getAttribute('href'))).toEqual(['https://pay.example/', 'https://pay.example/']);
    // what a reader sees is what was typed, character for character
    expect(body.textContent.replace(/\n/g, '')).toBe(nasty.replace(/^- /m, '').replace(/\n/g, ''));
  });

  test('the escaped text, exactly: before an address, after it, and both kinds of quote', () => {
    expect(po.html('<b>see</b> https://pay.example/x <i>now</i>')).toBe(
      '<p>&lt;b&gt;see&lt;/b&gt; <a href="https://pay.example/x">https://pay.example/x</a> &lt;i&gt;now&lt;/i&gt;</p>');
    expect(po.html('say "hi" & \'bye\'')).toBe('<p>say &quot;hi&quot; &amp; &#39;bye&#39;</p>');
    expect(po.html('- "a" <b>')).toBe('<ul><li>&quot;a&quot; &lt;b&gt;</li></ul>');
  });

  test('nothing to say → nothing', () => {
    for (const t of ['', '  \n ', null, undefined]) expect(po.html(t)).toBe('');
  });

  test('a long line of dashes or addresses is handled in linear time', () => {
    const t0 = Date.now();
    po.html(('- ' + 'https://a.example/'.repeat(40) + '\n').repeat(40) + '-'.repeat(20000) + ' ' + 'h'.repeat(20000));
    expect(Date.now() - t0).toBeLessThan(1000);
  });
});

describe('the setting', () => {
  test('a registered firm setting: free text of at most 1,500 characters, edited on the Firm tab', () => {
    const def = registry.SETTINGS['fe-payment_options_text'];
    expect(def).toMatchObject({ kind: 'firm', home: 'firm', section: 'identity', type: 'template' });
    expect(registry.validate('fe-payment_options_text', 'x'.repeat(1500))).toBe(true);
    expect(registry.validate('fe-payment_options_text', 'x'.repeat(1501))).toMatch(/1,500/);
    expect(registry.validate('fe-payment_options_text', '')).toBe(true);   // blank = no payment message
  });
});

describe.each(['sendingform.html', 'sendingform-bk.html'])('%s', (file) => {
  const src = read(file);

  test('holds no firm\'s payment details and no fixed host for its links', () => {
    expect(src).not.toMatch(/PAYMENT_OPTIONS_(TEXT|HTML)/);
    expect(src).not.toMatch(/zelle:|cash app:|\$stuart|metrodetroit|r\/payment/i);   // (the bankruptcy form's list of banks names CashApp; that is a bank, not an instruction)
    expect(src).not.toMatch(/\|\|\s*'https?:\/\/[^']*'/);   // no literal origin as a fallback
  });

  test('loads the helper before its own script and reads the text through it, per use', () => {
    const tag = src.indexOf('<script src="/js/paymentOptions.js"></script>');
    expect(tag).toBeGreaterThan(-1);
    expect(tag).toBeLessThan(src.indexOf('function paymentOptionsText()'));
    expect(src).toContain('return ycPaymentOptions.text(P.firmData && P.firmData.settings);');
    // what is sent and what is previewed are read at that moment, never kept in a variable of the page
    expect(src.match(/paymentOptionsText\(\)/g).length).toBeGreaterThanOrEqual(5);
    expect(src).not.toMatch(/^(const|let|var)\s+\w+\s*=\s*paymentOptionsText\(\)/m);
  });
});
