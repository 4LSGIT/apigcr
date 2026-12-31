/**
 * @jest-environment node
 *
 * tests/issueReportsHeld.test.js — a report whose notice is HELD for the
 * operator's open hours (tenancy E1): filed, not emailed yet, and not a
 * failure. What the two pages show for it.
 *
 *   1. The shell's Help & Support dialog (public/index.html, the block that
 *      defines window.reportIssue), run in jsdom with the REAL SweetAlert2 the
 *      repo vendors: the note is typed into the rendered textarea, the
 *      rendered Send button is clicked, and what is asserted is the dialog
 *      SweetAlert2 then draws. `emailed:false, held:true` → "Saved — it will be
 *      delivered when support reopens" (an info dialog), never the failure
 *      dialog; `emailed:false` alone → the failure dialog as before;
 *      `emailed:true` → the toast as before.
 *   2. The Support Inbox (public/issueReports.html), booted as
 *      tests/issueReportRespond.test.js boots it: a held row's Emailed cell is
 *      the quiet word "held" (its note in the tooltip), not the ✗; the open
 *      row says "Held — not sent yet (…)", not "NOT SENT"; a failed row and a
 *      sent row are drawn as before; every server string is text.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const SHELL = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
const SWAL = fs.readFileSync(path.join(ROOT, 'public/js/vendor/sweetalert2-11.26.25.all.min.js'), 'utf8');
const EVIL = '<img src=x onerror="window.__pwned=1">';

const DOMS = [];
afterEach(() => { for (const dom of DOMS.splice(0)) { try { dom.window.close(); } catch (_) { } } });
const wait = (w, ms = 20) => new Promise((r) => w.setTimeout(r, ms));
// bounded: until `fn` answers something, or ~2 s
async function until(w, fn) { for (let i = 0; i < 100; i += 1) { const v = fn(); if (v) return v; await wait(w); } return fn(); }

// ── 1. the shell's dialog ────────────────────────────────────────────────────

// The one inline script of the shell that defines window.reportIssue, whole.
function reportBlock() {
  const blocks = [...SHELL.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).filter((b) => b.includes('window.reportIssue = async function'));
  expect(blocks).toHaveLength(1);
  return blocks[0];
}

async function fileReport(answer) {
  const dom = new JSDOM('<!DOCTYPE html><html><head></head><body></body></html>', { url: 'https://app.4lsg.com/', runScripts: 'dangerously', pretendToBeVisual: true });
  DOMS.push(dom);
  const w = dom.window;
  w.scrollTo = () => {};
  w.matchMedia = w.matchMedia || (() => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));
  const calls = [];
  w.apiSend = async (url, method, body) => { calls.push({ url, method, kind: body && body.kind, note: body && body.note }); if (answer instanceof Error) throw answer; return answer; };
  const errors = [];
  w.addEventListener('error', (e) => errors.push(String(e.error || e.message)));
  for (const src of [SWAL, 'window.Toast = Swal.mixin({ toast: true, position: "top", showConfirmButton: true, timer: 3000 });', reportBlock()]) {
    const sc = w.document.createElement('script');
    sc.textContent = src;
    w.document.body.appendChild(sc);
  }
  expect(typeof w.reportIssue).toBe('function');
  const done = w.reportIssue();
  const d = w.document;
  const note = await until(w, () => d.getElementById('riNote'));
  expect(d.querySelector('.swal2-title').textContent).toBe('Help & Support');
  note.value = 'the page is blank';
  d.querySelector('.swal2-confirm').dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true }));
  await done;
  await wait(w, 40);
  const popup = d.querySelector('.swal2-popup');
  return {
    w, d, calls, errors, popup,
    title: popup ? popup.querySelector('.swal2-title').textContent : null,
    text: popup ? popup.querySelector('.swal2-html-container').textContent : null,
    icon: popup ? ['info', 'warning', 'error', 'success'].filter((k) => { const el = popup.querySelector(`.swal2-icon.swal2-${k}`); return el && el.style.display !== 'none'; }) : [],
    toast: !!(popup && popup.classList.contains('swal2-toast')),
  };
}

describe('Help & Support — what the dialog says after Send', () => {
  test('filed and the notice HELD (emailed false, held true): "Saved — it will be delivered when support reopens", an info dialog — not the failure dialog, not the toast', async () => {
    const r = await fileReport({ id: 41, emailed: false, held: true, email_error: 'held: the notice goes out when the operator reopens' });
    expect(r.calls).toEqual([{ url: '/api/issue-reports', method: 'POST', kind: 'problem', note: 'the page is blank' }]);
    expect(r.title).toBe('Saved \u2014 it will be delivered when support reopens');
    expect(r.text).toBe('Your report was recorded. Support is closed at the moment, so the email about it waits until support reopens. If it\u2019s urgent, mention it directly as well.');
    expect(r.icon).toEqual(['info']);
    expect(r.toast).toBe(false);
    expect(r.d.body.textContent).not.toMatch(/didn\u2019t go out|held:|operator/);
    expect(r.errors).toEqual([]);
  });

  test('filed and the notice FAILED (emailed false, no held): the failure dialog, as before', async () => {
    for (const answer of [{ id: 41, emailed: false, email_error: 'smtp down' }, { id: 41, emailed: false, held: false, email_error: 'x' }, { id: 41, emailed: false, held: 'true', email_error: 'x' }]) {
      const r = await fileReport(answer);
      expect(r.title).toBe('Saved \u2014 but the email didn\u2019t go out');
      expect(r.text).toBe('Your report was recorded, so it won\u2019t be lost. If it\u2019s urgent, mention it directly as well.');
      expect(r.icon).toEqual(['warning']);
    }
  });

  test('filed and emailed: the thank-you toast, as before — also when a stray held rides along', async () => {
    for (const answer of [{ id: 41, emailed: true }, { id: 41, emailed: true, held: true }]) {
      const r = await fileReport(answer);
      expect(r.toast).toBe(true);
      expect(r.title).toBe('Sent \u2014 thank you!');
    }
  });
});

// ── the count the inbox reads ────────────────────────────────────────────────
// The predicate is proven on MySQL by tests/issueReportsHeld.mysql.test.js, which runs only where a scratch server
// is given. This pins its text where every run sees it: a held row (email_error 'held: …') is not "never emailed".
describe('GET /api/issue-reports — never_emailed leaves a held notice out (source pin)', () => {
  test('the count is the one the real-engine twin proves, once', () => {
    const src = fs.readFileSync(path.join(ROOT, 'routes/api.issueReports.js'), 'utf8');
    const lines = src.split('\n').filter((l) => /AS never_emailed/.test(l)).map((l) => l.trim().replace(/\s+/g, ' '));
    expect(lines).toEqual(["SUM(emailed_at IS NULL AND (email_error IS NULL OR email_error NOT LIKE 'held:%')) AS never_emailed"]);
  });
});

// ── 2. the Support Inbox ─────────────────────────────────────────────────────

const HELD_NOTE = 'held: the notice goes out when the operator reopens';
function bootInbox(rows, counts = {}) {
  let html = fs.readFileSync(path.join(ROOT, 'public/issueReports.html'), 'utf8');
  for (const f of ['ycPager.js', 'ycSubTab.js']) {
    const tag = `<script src="/js/${f}"></script>`;
    expect(html.split(tag)).toHaveLength(2);
    html = html.replace(tag, () => `<script>${fs.readFileSync(path.join(ROOT, 'public/js', f), 'utf8')}</script>`);
  }
  const host = {
    firmData: { currentUser: { roles: 'staff,su' } },
    ycTakeSubTab: () => null,
    ycReportSubTab: () => {},
    apiSend: async (url, method) => {
      if (method === 'GET' && url.startsWith('/api/issue-reports?')) {
        return { rows, total: rows.length, limit: 50, offset: 0, counts: { open_total: rows.length, open_problem: rows.length, open_idea: 0, open_question: 0, resolved_7d: 0, never_emailed: 0, ...counts } };
      }
      const m = /^\/api\/issue-reports\/(\d+)$/.exec(url);
      if (method === 'GET' && m) return { row: { ...rows.find((r) => r.id === Number(m[1])), context: null }, reply_to: 's@example.test', outcomes: [] };
      return {};
    },
  };
  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    beforeParse(w) {
      Object.defineProperty(w, 'parent', { value: host, configurable: true });
      Object.defineProperty(w, 'frameElement', { value: {}, configurable: true });
      w.HTMLElement.prototype.focus = function () {};
    },
  });
  DOMS.push(dom);
  return { w: dom.window, d: dom.window.document };
}
const REPORT = (id, over = {}) => ({ id, user_id: 5, user_name: 'Shoshana', kind: 'problem', note: `report ${id}`, page_url: null,
  emailed_at: null, email_error: null, resolved_at: null, resolved_by: null, resolution: null, replied_at: null, reply_error: null, created_at: '2026-12-30T09:00:00Z', ...over });
// The Emailed cell of a list row: the one that holds a mark of the three kinds.
const mailCell = (d, id) => {
  const tr = d.querySelector(`tr.row[data-id="${id}"]`);
  const marks = tr.querySelectorAll('.mailheld, .mailfail, span[style*="--ok"]');
  expect(marks).toHaveLength(1);
  return marks[0];
};

describe('Support Inbox — a held notice has its own mark', () => {
  const ROWS = [
    REPORT(1, { emailed_at: '2026-12-30T10:00:00Z' }),
    REPORT(2, { email_error: HELD_NOTE }),
    REPORT(3, { email_error: 'the notice to the platform operator could not be sent' }),
    REPORT(4, {}),
    REPORT(5, { email_error: `held: ${EVIL}` }),
    REPORT(6, { email_error: 'the relay said: message held: for review' }),
    REPORT(7, { emailed_at: '2026-12-30T10:00:00Z', email_error: HELD_NOTE }),
  ];

  test('the list: held is the word "held" with its note in the tooltip; failed is the ✗; sent is the ✓ — and a held note is drawn as text', async () => {
    const { w, d } = bootInbox(ROWS);
    await until(w, () => d.querySelector('tr.row[data-id="1"]'));
    const cell = (id) => { const m = mailCell(d, id); return [m.className, m.textContent, m.getAttribute('title')]; };
    expect(cell(1)).toEqual(['', '✓', null]);
    expect(cell(2)).toEqual(['mailheld', 'held', HELD_NOTE]);
    expect(cell(3)).toEqual(['mailfail', '✗', 'the notice to the platform operator could not be sent']);
    expect(cell(4)).toEqual(['mailfail', '✗', 'not sent']);
    expect(cell(5)).toEqual(['mailheld', 'held', `held: ${EVIL}`]);
    expect(cell(6)).toEqual(['mailfail', '✗', 'the relay said: message held: for review']);
    expect(cell(7)).toEqual(['', '✓', null]);                       // stamped as sent: the old note no longer shows
    expect(d.querySelectorAll('tr.row img')).toHaveLength(0);
    expect(w.__pwned).toBeUndefined();
  });

  test('the open row: "Held — not sent yet (…)" for a held report, "NOT SENT — …" for a failed one', async () => {
    const { w, d } = bootInbox(ROWS);
    await until(w, () => d.querySelector('tr.row[data-id="1"]'));
    const emailedLine = async (id) => {
      d.querySelector(`tr.row[data-id="${id}"]`).dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
      const detail = await until(w, () => { const t = d.querySelector('tr.detail'); return t && /emailed/.test(t.textContent) && t.previousElementSibling.dataset.id === String(id) ? t : null; });
      const keys = [...detail.querySelectorAll('.k')];
      const k = keys.find((el) => el.textContent.trim() === 'emailed');
      const out = [k.nextElementSibling.textContent.trim(), detail.querySelectorAll('img').length];
      d.querySelector(`tr.row[data-id="${id}"]`).dispatchEvent(new w.MouseEvent('click', { bubbles: true }));   // close it again
      await wait(w);
      return out;
    };
    expect(await emailedLine(2)).toEqual(['Held — not sent yet (the notice goes out when the operator reopens)', 0]);
    expect(await emailedLine(3)).toEqual(['NOT SENT — the notice to the platform operator could not be sent', 0]);
    expect(await emailedLine(4)).toEqual(['NOT SENT — unknown error', 0]);
    expect(await emailedLine(5)).toEqual([`Held — not sent yet (${EVIL})`, 0]);
    expect(w.__pwned).toBeUndefined();
  });

  test('the "Email failed" card and the status line read the server\'s count, which leaves held reports out: none failed, nothing is said', async () => {
    const { w, d } = bootInbox([REPORT(2, { email_error: HELD_NOTE })], { never_emailed: 0 });
    await until(w, () => d.querySelector('tr.row[data-id="2"]'));
    expect(d.getElementById('cMail').textContent).toBe('0');
    expect(d.getElementById('statusBar').textContent).not.toMatch(/never went out/);
  });
});
