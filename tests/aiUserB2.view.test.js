// tests/aiUserB2.view.test.js
//
// AI user B2 in the shell (ref/MCP_OAUTH_DESIGN.md §14.12; rule 9 of
// public/js/ycSnippetView.js): the REAL view evaluated in a JSDOM page whose
// address carries ?snippet=…, with window.apiSend answering from a table and a
// recording stand-in for the sealed box, as tests/snippetView.test.js does.
// Controls are driven as a person drives them: a click on the rendered button.
//
//   - code an AI user's connection filed says so FIRST, before the code: the
//     AI user's name and who approved its connection — "you" only on the
//     server's own approved_by_you: true — and, for a named reader, that it
//     opens because that person named them;
//   - it is never worded as the reader's own: the "of yours" lines are for
//     mine: true alone, whatever else the answer holds;
//   - both names are TEXT (markup is shown, hidden characters are marked) and
//     the app's name stays on its own labelled line;
//   - Discard is offered only on the server's may_discard: true, and works;
//   - Run posts the id and nothing of the AI user;
//   - a person's snippet, the owner's and a named person's, reads as it did;
//   - the mobile survey's two fixtures are answers this view draws.
//
// Every name is made up. Only `//` comments in this file.
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const VIEW_SRC = read('public/js/ycSnippetView.js');
const HIDDEN_SRC = read('public/js/ycHiddenText.js');
const BOX_SRC = read('public/js/ycCodeBox.js');

const CODE = 'const c = await apiSend("/api/cases/5");\nreturn c.status;';
const SNIP = (over = {}) => ({ id: 5, title: 'Close the Smith file', purpose: 'Sets the case status to Closed.', client_name: 'Example AI',
  created_at: '2026-12-26T15:04:05.000Z', version: 1, bytes: 57, sha256: 'a'.repeat(64), code: CODE, runnable: true, reason: null, withdrawn: false, newer_id: null, mine: true, may_run: true, ...over });
const AI = (over = {}) => ({ user_name: 'Intake Bot', approver_name: 'Rae Root', approved_by_you: true, ...over });
const APPROVER = (over = {}) => SNIP({ mine: false, owner_name: 'Rae Root', ai: AI(), may_discard: true, ...over });
const NAMED = (over = {}) => SNIP({ mine: false, owner_name: 'Rae Root', ai: AI({ approved_by_you: false }), ...over });
const YOU = 'Filed by the connection of the AI user Intake Bot, which you approved. An AI user is not a person, and this is not code of yours: nobody has checked it. You run it as yourself, with your own access.';
const THROUGH = 'Filed by the connection of the AI user Intake Bot, which Rae Root approved. It opens for you because that person named you; that person may not have seen this code. You run it as yourself, with your own access.';

function boot(snippet, { id = 5, answer } = {}) {
  const dom = new JSDOM('<!DOCTYPE html><html><head></head><body><button id="behind">behind</button></body></html>',
    { runScripts: 'dangerously', pretendToBeVisual: true, url: `https://app.example.test/?snippet=${id}` });
  const w = dom.window;
  const log = [];
  w.firmData = { currentUser: { user: 6, roles: 'staff,su' } };
  w.apiSend = (u, method, payload) => {
    log.push(payload === undefined ? [u, method] : [u, method, payload]);
    if (u === `/api/code-box/snippets/${id}` && method === 'GET') return Promise.resolve(answer || { status: 'success', snippet });
    if (u === `/api/code-box/snippets/${id}/withdraw` && method === 'POST') return Promise.resolve({ status: 'success', id, withdrawn_at: '2026-12-27T10:00:00.000Z' });
    if (u === '/api/code-box/runs') return Promise.resolve({ status: 'success', run_id: 9, mode: 'sealed', lifetime_s: 1800, snippet_id: payload.snippet_id, sha256: 'a'.repeat(64), code: snippet.code });
    if (/^\/api\/code-box\/runs\/\d+\/finish$/.test(u)) return Promise.resolve({ status: 'success' });
    return Promise.reject(new Error('unexpected call ' + u));
  };
  const runs = [];
  w.ycSealedBox = { run(code, opts) { runs.push([code, opts.runId]); return { done: new Promise(() => {}), stop() {} }; } };
  w.Swal = { fire: () => Promise.resolve({ isConfirmed: true }) };
  w.eval(HIDDEN_SRC); w.eval(BOX_SRC); w.eval(VIEW_SRC);
  const q = (s) => w.document.querySelector('#ycSnippetView ' + s);
  const flush = async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 0)); };
  return { w, q, log, runs, flush, close: () => w.close() };
}

let t;
afterEach(() => { if (t) t.close(); t = null; });
const opened = async (snippet, opts) => { t = boot(snippet, opts); t.w.ycSnippetView.openPending(); await t.flush(); return t; };
const first = (v) => [v.q('.ysv-from').hidden, v.q('.ysv-from').textContent];

describe('code an AI user\'s connection filed: what the reader is told, before the code', () => {
  test('the approver: the AI user by name, "which you approved", never "of yours"; Discard and Run are offered', async () => {
    await opened(APPROVER());
    expect(first(t)).toEqual([false, YOU]);
    // it stands before the code in the page, on the first line of the body that is shown
    const body = [...t.q('.ysv-body').children].filter((n) => !n.hidden);
    expect([body[0].className, body.findIndex((n) => n.classList.contains('ysv-from')) < body.findIndex((n) => n.classList.contains('ysv-codewrap'))]).toEqual(['ysv-from', true]);
    expect([t.q('.ysv-discard').hidden, t.q('.ysv-run').hidden]).toEqual([false, false]);
    // the warning is the one for code that is not the reader's own
    expect(t.q('.ysv-warn span').textContent).toMatch(/Run it only if you know what it is for\./);
    expect(t.q('#ycSnippetView') === null ? '' : t.w.document.getElementById('ycSnippetView').textContent).not.toMatch(/of yours\./);
    // the app's name: alone on its own labelled line, not in the sentence
    expect([t.q('.ysv-namewrap').hidden, t.q('.ysv-name').textContent, t.q('.ysv-from').textContent.includes('Example AI')]).toEqual([false, 'Example AI', false]);
  });

  test('a person the approver named: the AI user, the approver by name, and that it opens through that person\'s list; no Discard', async () => {
    await opened(NAMED());
    expect(first(t)).toEqual([false, THROUGH]);
    expect([t.q('.ysv-discard').hidden, t.q('.ysv-run').hidden]).toEqual([true, false]);
  });

  test('"you" is said only on the server\'s own true; Discard only on its own true', async () => {
    for (const v of [1, 'true', 'yes', {}, null, undefined, false]) {
      await opened(APPROVER({ ai: AI({ approved_by_you: v }) }));
      expect([String(v), first(t)[1]]).toEqual([String(v), THROUGH]);
      t.close(); t = null;
    }
    for (const v of [1, 'true', {}, null, undefined, false]) {
      await opened(APPROVER({ may_discard: v }));
      expect([String(v), t.q('.ysv-discard').hidden]).toEqual([String(v), true]);
      t.close(); t = null;
    }
  });

  test('never the reader\'s own: with mine true the `ai` key changes nothing; with no `ai` (or one that is no object) a named person\'s words are what they were', async () => {
    await opened(SNIP({ ai: AI() }));
    expect(first(t)).toEqual([false, 'Filed by an AI connection of yours.']);
    t.close(); t = null;
    for (const ai of [undefined, null, 'Intake Bot', 7, true]) {
      await opened(SNIP({ mine: false, owner_name: 'Rae Root', ai }));
      expect([String(ai), first(t)[1]]).toEqual([String(ai), 'Filed by the AI connection of Rae Root. That person may not have seen this code. You run it as yourself, with your own access.']);
      expect(t.q('.ysv-discard').hidden).toBe(true);
      t.close(); t = null;
    }
    // mine: anything but the server's own false is the reader's own, whatever `ai` says
    for (const mine of [undefined, null, 0, 'false']) {
      await opened(SNIP({ mine, ai: AI() }));
      expect([String(mine), first(t)[1]]).toEqual([String(mine), 'Filed by an AI connection of yours.']);
      t.close(); t = null;
    }
  });

  test('the names are text: markup is shown as written, hidden characters are marked, a missing name has the page\'s own word', async () => {
    await opened(NAMED({ ai: AI({ approved_by_you: false, user_name: '<img src=x one\u200Brror=alert(1)>', approver_name: 'Rae\u202E Root<b>' }) }));
    const from = t.q('.ysv-from');
    expect(from.children.length).toBe(0);                                  // no element was made of either name
    expect(from.textContent).toBe('Filed by the connection of the AI user <img src=x one⟨U+200B⟩rror=alert(1)>, which Rae⟨U+202E⟩ Root<b> approved. It opens for you because that person named you; that person may not have seen this code. You run it as yourself, with your own access.');
    t.close(); t = null;
    await opened(NAMED({ ai: { approved_by_you: false, user_name: 7, approver_name: ['x'] } }));
    expect(first(t)[1]).toBe('Filed by the connection of the AI user (no name), which another person approved. It opens for you because that person named you; that person may not have seen this code. You run it as yourself, with your own access.');
    t.close(); t = null;
    await opened(APPROVER({ ai: AI({ user_name: '   ' }) }));
    expect(first(t)[1]).toMatch(/^Filed by the connection of the AI user \(no name\), which you approved\./);
  });

  test('the approver discards it with the Discard button: one request, and the view says it is gone', async () => {
    await opened(APPROVER());
    t.q('.ysv-discard').click();
    await t.flush();
    expect(t.log.filter((c) => /withdraw$/.test(c[0]))).toEqual([['/api/code-box/snippets/5/withdraw', 'POST', {}]]);
    expect([t.q('.ysv-discard').hidden, t.q('.ysv-run').hidden, first(t)[1]]).toEqual([true, true, YOU]);
  });

  test('Run posts the snippet\'s id and mode and nothing else — nothing of the AI user or the approver', async () => {
    for (const s of [APPROVER(), NAMED()]) {
      await opened(s);
      t.q('.ysv-run').click();
      await t.flush();
      expect(t.log.filter((c) => c[0] === '/api/code-box/runs')).toEqual([['/api/code-box/runs', 'POST', { snippet_id: 5, mode: 'sealed' }]]);
      expect(t.runs).toEqual([[CODE, 9]]);
      t.close(); t = null;
    }
  });

  test('not runnable, or not the reader\'s to run: read-only, with the server\'s reason; the first line still says whose it is', async () => {
    await opened(APPROVER({ runnable: false, may_run: false, reason: 'The AI connection that filed this snippet is no longer active. It can no longer be run.' }));
    expect([first(t)[1], t.q('.ysv-run').hidden, t.q('.ysv-state span').textContent, t.q('.ysv-code').textContent]).toEqual([YOU, true, 'The AI connection that filed this snippet is no longer active. It can no longer be run.', CODE]);
    expect(t.q('.ysv-discard').hidden).toBe(false);                        // still the approver's to discard
    t.close(); t = null;
    await opened(NAMED({ may_run: false }));
    expect([first(t)[1], t.q('.ysv-run').hidden, t.q('.ysv-state span').textContent]).toEqual([THROUGH, true, 'You can read this code here. Running it is not open to your account.']);
  });
});

describe('a person\'s snippet reads as it did', () => {
  test('the owner\'s own, with and without an app name; a named person\'s', async () => {
    await opened(SNIP());
    expect([first(t)[1], t.q('.ysv-discard').hidden]).toEqual(['Filed by an AI connection of yours.', false]);
    t.close(); t = null;
    await opened(SNIP({ client_name: null }));
    expect(first(t)[1]).toBe('Filed by an AI connection of yours. It gave no name.');
    t.close(); t = null;
    await opened(SNIP({ mine: false, owner_name: 'Olive Owner' }));
    expect([first(t)[1], t.q('.ysv-discard').hidden]).toEqual(['Filed by the AI connection of Olive Owner. That person may not have seen this code. You run it as yourself, with your own access.', true]);
    // may_discard means nothing without the server's own word; with it on a person's named view the button follows the server
    t.close(); t = null;
    await opened(SNIP({ mine: true, may_discard: false }));
    expect(t.q('.ysv-discard').hidden).toBe(false);
  });
});

describe('the mobile survey\'s fixtures (scripts/mobile-survey/fixtures/api/code-box/snippets)', () => {
  const fixture = (id) => JSON.parse(read(`scripts/mobile-survey/fixtures/api/code-box/snippets/${id}.json`));
  test.each([[9001, true], [9002, false]])('%i is an answer the view draws: the first line the survey waits for, Casey\'s panel, Discard as the survey expects', async (id, discard) => {
    const answer = fixture(id);
    expect(require('../lib/userKind').aiNameOf(answer.snippet.ai.user_name)).toEqual({ name: answer.snippet.ai.user_name });   // a name an AI user can really have
    expect(answer.snippet.ai.user_name).toHaveLength(require('../lib/userKind').AI_NAME_MAX);
    await opened(answer.snippet, { id, answer });
    expect(t.q('.ysv-from').textContent).toMatch(/^Filed by the connection of the AI user Intake Assistant \(2\)/);
    expect(t.q('.ysv-from').textContent).toContain(discard ? ', which you approved.' : ', which Bartholomew-Maximilian Featherstonehaugh-Cholmondeley approved.');
    expect([t.q('.ysv-discard').hidden, t.q('.ysv-run').hidden, t.q('.ysv-code').textContent.length > 100]).toEqual([!discard, false, true]);
    expect(t.q('.ysv-rv-verdict').textContent).toBe('Casey is unsure about parts of this code.');
    expect(t.log.some((c) => /review$/.test(c[0]))).toBe(false);          // a final review in the fixture: the mock is asked for none
    // the survey's own wait is for these words
    expect(read('scripts/mobile-survey/survey.js')).toContain("/^Filed by the connection of the AI user Intake Assistant \\(2\\)/.test(from.textContent)");
  });
});
