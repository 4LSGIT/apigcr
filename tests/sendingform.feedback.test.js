/**
 * tests/sendingform.feedback.test.js
 *
 * The Client Feedback Survey action in BOTH sending forms (sendingform.html,
 * sendingform-bk.html), 2026-12-02.
 *
 * The link is the whole point: <landing host>/p/form?f=feedback&case_id=<case>.
 * `f` is the /p/form host page's form-key param and `case_id` is the ONLY
 * credential /api/ext/forms reads. The form is badLink:"degrade", so a wrong
 * spelling fails SILENTLY — the client fills the survey anonymously and the
 * submission lands unlinked in the Form Inbox, with no case on the office
 * email. The form key must also be the template's (the record in
 * ref/migrations).
 *
 * Same approach as tests/sendingformBk.dbkqLink.test.js: the pages are
 * 900–1800 lines with Quill/SweetAlert and a parent-frame data source, so the
 * shipped feedback block is EXTRACTED and evaluated (the real functions,
 * really run) and the wiring around it is asserted statically.
 *
 *   npx jest tests/sendingform.feedback.test.js
 */

'use strict';

const fs   = require('fs');
const path = require('path');
const vm   = require('vm');

const ROOT = path.join(__dirname, '..');
const TPL  = JSON.parse(fs.readFileSync(path.join(ROOT, 'ref/migrations/2026-12-02_feedback_template.json'), 'utf8'));

const PAGES = ['public/sendingform.html', 'public/sendingform-bk.html'];

/** The page's feedback block: from `const FEEDBACK_FORM_KEY` to the end of feedbackHtml. */
function feedbackBlock(src) {
  const start = src.indexOf('const FEEDBACK_FORM_KEY');
  const fnAt = src.indexOf('function feedbackHtml(', start);
  expect(start).toBeGreaterThan(-1);
  expect(fnAt).toBeGreaterThan(start);
  const end = src.indexOf('\n}\n', fnAt) + 3;
  return src.slice(start, end);
}

function evalBlock(src, { caseId, publicUrl }) {
  const ctx = { P: { firmData: publicUrl === undefined ? {} : { publicUrl } }, caseId, location: { origin: 'https://app.firm.example' } };
  vm.runInNewContext(feedbackBlock(src) +
    '\nthis.out = { key: FEEDBACK_FORM_KEY, link: feedbackLink, text: feedbackText, html: feedbackHtml };', ctx);
  return ctx.out;
}

describe.each(PAGES)('%s — Client Feedback Survey action', (page) => {
  const SRC = fs.readFileSync(path.join(ROOT, page), 'utf8');

  test('the form key is the template\'s', () => {
    expect(evalBlock(SRC, { caseId: 'x' }).key).toBe(TPL.form_key);
  });

  test('link: landing host + /p/form, f= the form key, case_id= this case (encoded)', () => {
    const fb = evalBlock(SRC, { caseId: 'Ab3dE5fG', publicUrl: 'https://4lsg.com' });
    expect(fb.link()).toBe('https://4lsg.com/p/form?f=feedback&case_id=Ab3dE5fG');
    const odd = evalBlock(SRC, { caseId: 'a b&c', publicUrl: 'https://4lsg.com/' });
    expect(odd.link()).toBe('https://4lsg.com/p/form?f=feedback&case_id=a%20b%26c');   // trailing slash trimmed
  });

  test('no landing host configured → the host staff are on (its /p/form serves the same page), never a fixed one', () => {
    expect(evalBlock(SRC, { caseId: 'Ab3dE5fG' }).link()).toBe('https://app.firm.example/p/form?f=feedback&case_id=Ab3dE5fG');
    expect(evalBlock(SRC, { caseId: 'Ab3dE5fG', publicUrl: '' }).link()).toBe('https://app.firm.example/p/form?f=feedback&case_id=Ab3dE5fG');
  });

  test('SMS text: the office\'s wording, greeting by first name, the link on its own line', () => {
    const fb = evalBlock(SRC, { caseId: 'Ab3dE5fG', publicUrl: 'https://4lsg.com' });
    expect(fb.text('Monika')).toBe('Hi Monika! Can we ask you to please fill out the following feedback form so we can improve our services? As a thank you, you will be entered into a raffle for an Amazon gift card.\nhttps://4lsg.com/p/form?f=feedback&case_id=Ab3dE5fG\nThanks!');
    expect(fb.text('')).toMatch(/^Hi! Can we ask/);
  });

  test('email HTML: link in an anchor, first name escaped', () => {
    const fb = evalBlock(SRC, { caseId: 'Ab3dE5fG', publicUrl: 'https://4lsg.com' });
    const html = fb.html('<b>Mo</b>');
    expect(html).toContain('<a href="https://4lsg.com/p/form?f=feedback&amp;case_id=Ab3dE5fG">Open the feedback form</a>');
    expect(html).toContain('Hi &lt;b&gt;Mo&lt;/b&gt;!');
    expect(html).not.toContain('<b>Mo</b>');
  });

  test('wiring: the checkbox, collectActions, preview, and the per-recipient SMS + email send', () => {
    expect(SRC).toContain('<input type="checkbox" id="chkFeedback"> Client Feedback Survey');
    expect(SRC).toContain("if (document.getElementById('chkFeedback').checked) actions.push({ type: 'feedback' });");
    expect(SRC).toMatch(/if \(action\.type === 'feedback'\) \{\s*lines\.push\('── CLIENT FEEDBACK SURVEY ──\\n'/);
    expect(SRC).toContain("await optoutSend('/internal/sms/send', 'POST', { from: smsFrom, to: r.phone, message: feedbackText(r.fname) });");
    expect(SRC).toContain("await optoutSend('/internal/email/send', 'POST', withSig({ from: emailFrom, to: r.email, subject: 'We would love your feedback', html: feedbackHtml(r.fname), text: feedbackText(r.fname) }));");
    // exactly one send block per page
    expect(SRC.split("if (action.type === 'feedback') {").length - 1).toBe(2);   // preview + send
  });
});

describe('public/feedback.html — the old short link forwards to the YisraForm', () => {
  const SRC = fs.readFileSync(path.join(ROOT, 'public/feedback.html'), 'utf8');
  const script = SRC.match(/<script>([\s\S]*?)<\/script>/)[1];
  const run = (search) => {
    const calls = [];
    vm.runInNewContext(script, { URLSearchParams, location: { search, replace: (u) => calls.push(u) } });
    return calls;
  };

  test('no query → the branded host page for form "feedback"', () => {
    expect(run('')).toEqual(['/p/form?f=feedback']);
  });

  test('every param rides along (case_id links the answers); a stray f is dropped, not obeyed', () => {
    expect(run('?case_id=Ab3dE5fG&src=sms')).toEqual(['/p/form?f=feedback&case_id=Ab3dE5fG&src=sms']);
    expect(run('?f=intake&case_id=Ab3dE5fG')).toEqual(['/p/form?f=feedback&case_id=Ab3dE5fG']);
  });

  test('the Jotform is gone from the page; no-JS fallback points at the same form', () => {
    expect(SRC).not.toMatch(/jotform\.com|jotfor\.ms|<iframe/i);    // no embed left (the comment may name it)
    expect(SRC).toContain('<meta http-equiv="refresh" content="0; url=/p/form?f=feedback">');
    expect(SRC).toContain('<meta name="referrer" content="no-referrer">');
  });
});
