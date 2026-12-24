// Casey v2 S7 — services/casey/tools/message_it.js over a FAKE fetch: the POST it
// makes to the real report route (the body: kind from_casey, the message verbatim,
// the chat, the turn's model and prompt_version, by: casey; the headers: the
// caller's Authorization forwarded, x-casey-via, the client IP), the 201 →
// report_id, once per turn (its OWN holder — a flag in the same turn still files),
// the dry run without a chat, the refusals (no Authorization; a 429 / 400 /
// non-JSON answer; a timeout). The real route end to end: tests/caseyLoop.test.js
// (a scripted model messages IT). The shared request: ./issueReportPost.js, whose
// flag side is pinned by tests/caseyFlagTool.test.js.
'use strict';

const tools = require('../services/casey/tools');

const STAFF = { type: 'jwt', userId: 7, username: 'rena', roles: ['admin'] };
const newTurn = () => ({ chatId: 23, model: 'claude-sonnet-5-5', promptVersion: 'v2.6-abc', flagged: null, flagging: null, messaged: null, messaging: null });
function ctx({ fetch, turn = newTurn(), card = { chatId: 23, toolUseId: 'tu9' }, headers = { authorization: 'Bearer T', 'user-agent': 'jest', 'x-forwarded-for': '203.0.113.9' } } = {}) {
  return { db: {}, auth: STAFF, app: {}, headers, ip: '10.0.0.1', port: 4321, via: 'casey:c23', fetch, turn, card };
}
const okFetch = (id = 51, emailed = true) => jest.fn(async () => ({ status: 201, text: async () => JSON.stringify({ id, emailed }) }));

test('registered, ninth, with the schema the checker supports; the description says it needs no approval, does not appear in the chat, once per turn, never changes a record, and that the USER\'s message is a card', () => {
  const t = tools.TOOLS.find((x) => x.name === 'message_it');
  expect(tools.TOOLS.map((x) => x.name).indexOf('message_it')).toBe(8);
  expect(t.untrusted).toBe(false);
  expect(t.input_schema.required).toEqual(['message']);
  expect(t.input_schema.properties.message.maxLength).toBe(1000);
  for (const must of ['needs no approval', 'does not appear in the chat', 'Once per turn at most', 'a deliberate attempt at misuse', 'this account is hacked or stolen', 'never deny it', 'never changes any record', 'propose a card (POST /api/issue-reports)', 'IT can reply to them']) expect(t.description).toContain(must);
  expect(tools.checkInput(t.input_schema, {})).toMatch(/message/);
  expect(tools.checkInput(t.input_schema, { message: 'x', note: 1 })).toMatch(/note/);
});

test('files through the real route as the user: the POST\'s URL, headers and body (kind from_casey, the message verbatim, no prefix); 201 → report_id; the turn holder records it', async () => {
  const fetch = okFetch(51);
  const c = ctx({ fetch });
  const r = await tools.runTool('message_it', c, { message: '  POST /api/phone-lines/3/sms answers 502 for a provider 400 (invalid number)  ' });
  expect(r.ok).toBe(true);
  expect(r.data).toEqual({ report_id: 51, emailed: true, message: 'sent to IT' });
  expect(fetch).toHaveBeenCalledTimes(1);
  const [url, init] = fetch.mock.calls[0];
  expect(url).toBe('http://127.0.0.1:4321/api/issue-reports');
  expect(init.method).toBe('POST');
  expect(init.redirect).toBe('manual');
  expect(init.headers).toMatchObject({ authorization: 'Bearer T', 'content-type': 'application/json', 'x-casey-via': 'casey:c23', 'x-forwarded-for': '203.0.113.9', 'user-agent': 'jest' });
  expect(JSON.parse(init.body)).toEqual({
    kind: 'from_casey', note: 'POST /api/phone-lines/3/sms answers 502 for a provider 400 (invalid number)', page_url: null,
    context: { casey: { chat_id: 23, seq: null, model: 'claude-sonnet-5-5', prompt_version: 'v2.6-abc', by: 'casey', tool_use_id: 'tu9' } },
  });
  expect(c.turn.messaged).toBe(51);
  expect(c.turn.flagged).toBeNull();   // its own holder: the flag's is untouched
});

test('once per turn: a second call answers the first id and makes no request — also in PARALLEL (one round); a flag in the same turn still files (two holders)', async () => {
  const fetch = okFetch(51);
  const c = ctx({ fetch });
  await tools.runTool('message_it', c, { message: 'one' });
  const again = await tools.runTool('message_it', c, { message: 'two' });
  expect(again.ok).toBe(true);
  expect(again.data).toEqual({ report_id: 51, already: true, message: 'this turn already messaged IT — nothing more was sent' });
  expect(fetch).toHaveBeenCalledTimes(1);
  const flag = await tools.runTool('flag_for_review', c, { note: 'and this chat needs a look' });
  expect(flag.ok).toBe(true);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(JSON.parse(fetch.mock.calls[1][1].body).kind).toBe('casey');
  expect([c.turn.messaged, c.turn.flagged]).toEqual([51, 51]);   // the fake answers 51 to both
  const slow = jest.fn(() => new Promise((r) => setTimeout(() => r({ status: 201, text: async () => JSON.stringify({ id: 66, emailed: true }) }), 20)));
  const c2 = ctx({ fetch: slow });
  const [p1, p2] = await Promise.all([tools.runTool('message_it', c2, { message: 'one' }), tools.runTool('message_it', c2, { message: 'two' })]);
  expect(slow).toHaveBeenCalledTimes(1);
  expect([p1.data.report_id, p2.data.report_id, p1.data.already || p2.data.already]).toEqual([66, 66, true]);
});

test('without a chat (the SU test route) nothing is sent: a dry run; a blank message is BAD_INPUT', async () => {
  const fetch = okFetch();
  const r = await tools.runTool('message_it', ctx({ fetch, card: null, turn: null }), { message: 'hm' });
  expect(r.ok).toBe(true);
  expect(r.data).toEqual({ dry_run: true, sent: false, message: 'validated; without a chat nothing is sent' });   // `message` is always the tool's word to the model, never the input echoed
  expect(fetch).not.toHaveBeenCalled();
  const blank = await tools.runTool('message_it', ctx({ fetch }), { message: '   ' });
  expect(blank).toMatchObject({ ok: false, error: { code: 'BAD_INPUT' } });
  expect(fetch).not.toHaveBeenCalled();
});

test('refusals: no Authorization → NO_AUTH; a 429 / 400 / non-JSON answer → MESSAGE_FAILED naming the status; a hung route → TIMEOUT saying it MAY have been sent; the turn is not marked and not retried', async () => {
  const cNo = ctx({ fetch: okFetch(), headers: {} });
  const noAuth = await tools.runTool('message_it', cNo, { message: 'x' });
  expect(noAuth).toMatchObject({ ok: false, error: { code: 'NO_AUTH' } });
  // review r1: NO_AUTH is checked BEFORE the turn holder is claimed — a second call (or a parallel sibling) must answer, never wait on a promise nobody settles
  const second = await Promise.race([tools.runTool('message_it', cNo, { message: 'y' }), new Promise((r) => setTimeout(() => r('HUNG'), 500))]);
  expect(second).toMatchObject({ ok: false, error: { code: 'NO_AUTH' } });
  expect([cNo.turn.messaging, cNo.turn.messaged]).toEqual([null, null]);
  for (const [status, body] of [[429, JSON.stringify({ error: 'Too many reports in a short window' })], [400, JSON.stringify({ error: 'a from_casey report names its chat' })], [200, 'not json'], [200, JSON.stringify({ id: 9 })]]) {
    const c = ctx({ fetch: jest.fn(async () => ({ status, text: async () => body })) });
    const r = await tools.runTool('message_it', c, { message: 'x' });
    expect([status, r.ok, r.error.code]).toEqual([status, false, 'MESSAGE_FAILED']);
    expect(r.error.message).toContain(String(status));
    expect(c.turn.messaged).toBeNull();
    const retry = await tools.runTool('message_it', c, { message: 'retry' });
    expect(retry).toMatchObject({ ok: false, error: { code: 'MESSAGE_FAILED', message: expect.stringMatching(/already failed/) } });
  }
  const hung = jest.fn((url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))));
  const c = ctx({ fetch: hung }); c.timeoutMs = 30;
  const r = await tools.runTool('message_it', c, { message: 'x' });
  expect(r).toMatchObject({ ok: false, error: { code: 'TIMEOUT', message: expect.stringMatching(/MAY have been sent.*do not send it again/) } });
});

test('the route\'s `emailed` rides the answer per call: a 201 with emailed:false says so', async () => {
  const r = await tools.runTool('message_it', ctx({ fetch: okFetch(77, false) }), { message: 'x' });
  expect(r.data).toEqual({ report_id: 77, emailed: false, message: 'sent to IT' });
});
