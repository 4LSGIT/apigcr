/**
 * Booking Manager — save-time check of the trusted-HTML fields (Fred, 2026-12-07).
 *
 * footer_html and thankyou_html reach the public booking page through
 * innerHTML (admin-trusted, raw passthrough in routes/booking.js), so a typo
 * ships as visible junk. The live case that prompted this: booking view
 * fr-mediate served `…office@virtualmediationcenter.com/a>.` (the closing tag
 * lost its "<", the <a> never closed) with `href="mailto:virtualmediationcenter.com"`
 * (no "@"). public/bookingviewsmanager.html htmlFieldProblems() lists such
 * problems and saveView() asks with a native confirm() before saving — it
 * never blocks, because implied end tags (a bare <p>) are valid HTML.
 *
 * Covered here: htmlFieldProblems lifted and run in a vm (clean input, the
 * live broken string, each rule alone, void / self-closing tags), and
 * saveView lifted with stubs (no prompt on clean HTML; a prompt naming the
 * field on broken HTML; declined → no API call; accepted → saved; the
 * thank-you field checked too).
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'bookingviewsmanager.html'), 'utf8');

// Lift `function name(…) { … }` by brace matching (string/regex-naive: the
// lifted functions hold no unbalanced braces in literals).
function fnSrc(src, name) {
  const start = src.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`function ${name} not found`);
  let i = src.indexOf('{', start), depth = 0;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error(`function ${name} unterminated`);
}

function constSrc(src, name) {
  const re = new RegExp(`^const ${name} = [^\\n]*;$`, 'm');
  const m = src.match(re);
  if (!m) throw new Error(`const ${name} not found`);
  return m[0];
}

function checkerCtx() {
  const ctx = vm.createContext({});
  vm.runInContext([constSrc(SRC, 'VOID_TAGS'), fnSrc(SRC, 'htmlFieldProblems')].join('\n'), ctx);
  return ctx;
}

const GOOD_FOOTER = 'For more information, contact our office at <a href="tel:+12487832000">(248) 783-2000</a> or <a href="mailto:office@virtualmediationcenter.com">office@virtualmediationcenter.com</a>.';
const LIVE_BROKEN = 'For more information, contact our office at <a href="tel:+12484179800">(248) 417-9800</a> or <a href="mailto:virtualmediationcenter.com">office@virtualmediationcenter.com/a>.';

describe('htmlFieldProblems', () => {
  const { htmlFieldProblems } = checkerCtx();
  const list = (h) => Array.from(htmlFieldProblems(h));

  test('clean footer, the default thank-you, plain text, empty → no problems', () => {
    expect(list(GOOD_FOOTER)).toEqual([]);
    expect(list('<p><strong>You’re booked!</strong> We’ll call you at the time you selected.</p>')).toEqual([]);
    expect(list('Call us any time.')).toEqual([]);
    expect(list('')).toEqual([]);
    expect(list(null)).toEqual([]);
    expect(list('   ')).toEqual([]);
  });

  test('the live fr-mediate string → all three problems', () => {
    expect(list(LIVE_BROKEN)).toEqual([
      '<a> is never closed',
      '"/a>" in the text looks like a closing tag missing its "<"',
      'mailto link "virtualmediationcenter.com" has no @',
    ]);
  });

  test('each rule alone', () => {
    expect(list('<b>bold')).toEqual(['<b> is never closed']);
    expect(list('text</i>')).toEqual(['</i> has no opening <i>']);
    expect(list('<a href="x"><b>in</a>')).toEqual(['<b> is never closed']);
    expect(list('see /em> here')).toEqual(['"/em>" in the text looks like a closing tag missing its "<"']);
    expect(list('a <a href="x" unterminated')).toEqual(['a tag is missing its closing ">"']);
    expect(list('<a href="mailto:">x</a>')).toEqual(['mailto link "" has no @']);
    expect(list("<a href='mailto:office@4lsg.com?subject=Hi'>x</a>")).toEqual([]);
  });

  test('void and self-closing tags need no closing tag; case is ignored', () => {
    expect(list('Line one<br>Line two<hr><img src="x.png" alt="">')).toEqual([]);
    expect(list('Line<br/>two<span />')).toEqual([]);
    expect(list('<P>Para</p><A HREF="MAILTO:Office@4lsg.com">x</A>')).toEqual([]);
  });

  test('duplicates collapse', () => {
    expect(list('<b>one<b>two')).toEqual(['<b> is never closed']);
  });
});

describe('saveView — asks before saving broken trusted HTML', () => {
  function saveCtx(payloadOver, confirmAnswer) {
    const calls = { api: [], confirm: [], errs: [], toasts: 0, closed: 0 };
    const payload = {
      slug: 'mediate', title: 'Book a Mediation',
      footer_html: GOOD_FOOTER, thankyou_html: '<p>Thanks</p>',
      ...payloadOver,
    };
    const saveBtn = { disabled: false };
    const ctx = vm.createContext({
      state: { editingId: 5 },
      window: { confirm: (msg) => { calls.confirm.push(msg); return confirmAnswer; } },
      E: (id) => (id === 'f-save' ? saveBtn : null),
      hideErr: () => {},
      showErr: (m) => { calls.errs.push(m); },
      collectPayload: () => payload,
      clientValidate: () => null,
      api: async (url, method, body) => { calls.api.push([url, method, body]); return {}; },
      closeEditor: () => { calls.closed++; },
      loadViews: async () => {},
      showToast: () => { calls.toasts++; },
    });
    // fnSrc starts at `function`, so the page's `async` prefix is restored here.
    expect(SRC).toContain('async function saveView(');
    vm.runInContext([constSrc(SRC, 'VOID_TAGS'), fnSrc(SRC, 'htmlFieldProblems'), 'async ' + fnSrc(SRC, 'saveView')].join('\n'), ctx);
    return { ctx, calls };
  }

  test('clean HTML saves with no prompt', async () => {
    const { ctx, calls } = saveCtx({}, false);
    await ctx.saveView();
    expect(calls.confirm).toEqual([]);
    expect(calls.api.map(([u, m]) => [u, m])).toEqual([['/api/booking-views/5', 'PATCH']]);
    expect(calls.closed).toBe(1);
  });

  test('broken footer → one prompt naming the field and the problems; declined → nothing saved', async () => {
    const { ctx, calls } = saveCtx({ footer_html: LIVE_BROKEN }, false);
    await ctx.saveView();
    expect(calls.confirm).toHaveLength(1);
    expect(calls.confirm[0]).toMatch(/^Footer looks broken:\n• <a> is never closed\n/);
    expect(calls.confirm[0]).toContain('mailto link "virtualmediationcenter.com" has no @');
    expect(calls.confirm[0]).toMatch(/\n\nSave anyway\?$/);
    expect(calls.api).toEqual([]);
    expect(calls.closed).toBe(0);
  });

  test('broken footer, accepted → saved as written', async () => {
    const { ctx, calls } = saveCtx({ footer_html: LIVE_BROKEN }, true);
    await ctx.saveView();
    expect(calls.confirm).toHaveLength(1);
    expect(calls.api).toHaveLength(1);
    expect(calls.api[0][2].footer_html).toBe(LIVE_BROKEN);
  });

  test('the thank-you HTML is checked too', async () => {
    const { ctx, calls } = saveCtx({ thankyou_html: '<p><strong>Booked!</p>' }, false);
    await ctx.saveView();
    expect(calls.confirm).toHaveLength(1);
    expect(calls.confirm[0]).toMatch(/^Thank-you HTML looks broken:\n• <strong> is never closed/);
    expect(calls.api).toEqual([]);
  });

  test('a validation error stops before the HTML check', async () => {
    const { ctx, calls } = saveCtx({ footer_html: LIVE_BROKEN }, true);
    ctx.clientValidate = () => 'Slug is required.';
    await ctx.saveView();
    expect(calls.errs).toEqual(['Slug is required.']);
    expect(calls.confirm).toEqual([]);
    expect(calls.api).toEqual([]);
  });
});
