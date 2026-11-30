// tests/caseyOptoutHint.test.js — Casey v2 S6d-5: a send card says the
// recipient has opted out BEFORE Approve (ruling 17's "up front" half).
//
// The hint library (lib/caseyOptoutHint.js) is run for REAL over the REAL
// services/optoutService.js gate, the lookups answered from an in-memory
// consent world by statement identity (tests/helpers/optoutFake.js — the same
// fake tests/consentCore.test.js holds to MySQL). Nothing under test is mocked.
'use strict';

const { answerOptout } = require('./helpers/optoutFake');
const H = require('../lib/caseyOptoutHint');
const cards = require('../services/casey/cards');

const PAT = '3135550001';   // row flag 1 → opted out
const ANN = '3135550003';   // state opted_in
function world() {
  return {
    contacts: [{ contact_id: 1, contact_name: 'Pat One' }, { contact_id: 3, contact_name: 'Ann Three' }],
    phones: [{ id: 11, contact_id: 1, phone: PAT, sms_optout: 1, end_date: null }, { id: 13, contact_id: 3, phone: ANN, sms_optout: 0, end_date: null }],
    emails: [{ id: 21, contact_id: 1, email: 'pat@example.com', email_optout: 1, end_date: null }],
    states: [{ channel: 'sms', destination: ANN, scope: 'all', state: 'opted_in', last_event_id: 6 },
      { channel: 'email', destination: 'pat@example.com', scope: 'marketing', state: 'opted_out', last_event_id: 8 }],
    topics: [],
  };
}
function fakeDb(w = world()) {
  const calls = [];
  return { calls, async query(sql, p) { calls.push(sql); const r = answerOptout(sql, p, w); if (!r) throw new Error(`unscripted ${sql}`); return r; } };
}
const step = (o) => ({ step_no: 1, method: 'POST', path: '/api/phone-lines/2/sms', body: JSON.stringify({ to: PAT, message: 'hi' }), path_sent: null, body_sent: null, status: 'pending', ...o });
const PAT_MSG = /^Pat One \(313\) 555-0001 \(contact #1\) has opted out of texts\. Send anyway only if they asked for this message/;

describe('gateArgsOf — what the send route will ask the gate, read from the stored body', () => {
  test('the SMS send: channel sms, the ten digits the route normalises to; acknowledged false for a body api_write accepts', () => {
    expect(H.gateArgsOf(step())).toEqual({ channel: 'sms', dest: PAT, acknowledged: false });
    expect(H.gateArgsOf(step({ body: JSON.stringify({ to: '+1 (313) 555-0001', message: 'hi' }) }))).toEqual({ channel: 'sms', dest: PAT, acknowledged: false });
    expect(H.gateArgsOf(step({ body: { to: PAT, message: 'hi', acknowledge_optout: true } }))).toEqual({ channel: 'sms', dest: PAT, acknowledged: true });   // a hand-written body carrying the flag: the route would not ask
  });
  test('the path the way the router matched it: case, a trailing slash, a query string; path_sent wins over path', () => {
    for (const path of ['/API/phone-lines/2/sms', '/api/phone-lines/2/sms/', '/api/phone-lines/2/sms?x=1']) expect([path, H.gateArgsOf(step({ path }))]).toEqual([path, { channel: 'sms', dest: PAT, acknowledged: false }]);
    expect(H.gateArgsOf(step({ path: '/api/tasks', path_sent: '/api/phone-lines/2/sms' }))).toEqual({ channel: 'sms', dest: PAT, acknowledged: false });
    expect(H.gateArgsOf(step({ path_sent: '/api/tasks' }))).toBeNull();
  });
  test('the mail hub (send and schedule): every To / Cc / Bcc address, lower-cased, strings / comma lists / {email} objects; the CTA send by its body.channel', () => {
    const body = { to: ['Pat@Example.com', { email: 'Two@x.test', name: 'Two' }], cc: 'three@x.test, Four@x.test', bcc: null, subject: 's', body_text: 'b' };
    expect(H.gateArgsOf(step({ path: '/api/mail/send', body: JSON.stringify(body) }))).toEqual({ channel: 'email', dest: ['pat@example.com', 'two@x.test', 'three@x.test', 'four@x.test'], acknowledged: false });
    expect(H.gateArgsOf(step({ path: '/api/mail/send/schedule', body: JSON.stringify(body) })).channel).toBe('email');
    expect(H.gateArgsOf(step({ path: '/api/cta/7/send', body: JSON.stringify({ channel: 'sms', to: PAT }) }))).toEqual({ channel: 'sms', dest: PAT, acknowledged: false });
    expect(H.gateArgsOf(step({ path: '/api/cta/7/send', body: JSON.stringify({ channel: 'email', to: 'Pat@Example.com' }) }))).toEqual({ channel: 'email', dest: ['pat@example.com'], acknowledged: false });
    expect(H.gateArgsOf(step({ path: '/api/cta/7/send', body: JSON.stringify({ channel: 'fax', to: PAT }) }))).toBeNull();
    // the CTA route's own parser (phone10: digits only) vs the SMS route's (normalizeTo: a stricter strip) — each branch reads as ITS route does (review r1)
    expect(H.gateArgsOf(step({ path: '/api/cta/7/send', body: JSON.stringify({ channel: 'sms', to: '313/555/0001' }) }))).toEqual({ channel: 'sms', dest: PAT, acknowledged: false });
    expect(H.gateArgsOf(step({ path: '/api/cta/7/send', body: JSON.stringify({ channel: 'sms', to: '1 (313) 555-0001' }) }))).toEqual({ channel: 'sms', dest: PAT, acknowledged: false });
    expect(H.gateArgsOf(step({ path: '/api/cta/7/send', body: JSON.stringify({ channel: 'sms', to: '23135550001' }) }))).toBeNull();   // eleven digits not led by 1: the route's phone10 refuses
    expect(H.gateArgsOf(step({ path: '/api/cta/7/send', body: { channel: 'sms', to: 3135550001 } }))).toBeNull();   // the CTA route 400s a non-string `to` before its gate (review r2)
    expect(H.gateArgsOf(step({ body: JSON.stringify({ to: '313/555/0001', message: 'hi' }) }))).toBeNull();   // the SMS route would 400 this
    // a CTA dry run sends nothing and is answered before the gate — no hint (review r1)
    expect(H.gateArgsOf(step({ path: '/api/cta/7/send', body: JSON.stringify({ channel: 'sms', to: PAT, dry_run: true }) }))).toBeNull();
    expect(H.gateArgsOf(step({ path: '/api/cta/7/send', body: JSON.stringify({ channel: 'sms', to: PAT, dry_run: false }) }))).not.toBeNull();
  });
  test('the SMS route takes `to` through String(): a number or a one-element array reaches the gate exactly as the route would read it (review r1)', () => {
    expect(H.gateArgsOf(step({ body: { to: 3135550001, message: 'hi' } }))).toEqual({ channel: 'sms', dest: PAT, acknowledged: false });
    expect(H.gateArgsOf(step({ body: { to: [PAT], message: 'hi' } }))).toEqual({ channel: 'sms', dest: PAT, acknowledged: false });
    expect(H.gateArgsOf(step({ body: { to: [PAT, ANN], message: 'hi' } }))).toBeNull();   // "3135550001,3135550003" is not a number: the route's 400
    expect(H.gateArgsOf(step({ body: { to: null, message: 'hi' } }))).toBeNull();
  });
  test('no args (so no hint) when the destination cannot be known or the route would refuse the body: a $N reference, a bad number, no body, a non-object body, a non-send route', () => {
    expect(H.gateArgsOf(step({ body: JSON.stringify({ to: '$1.phone', message: 'hi' }) }))).toBeNull();
    expect(H.gateArgsOf(step({ body: JSON.stringify({ to: '12', message: 'hi' }) }))).toBeNull();
    expect(H.gateArgsOf(step({ body: null }))).toBeNull();
    expect(H.gateArgsOf(step({ body: '[1,2]' }))).toBeNull();
    expect(H.gateArgsOf(step({ body: 'not json' }))).toBeNull();
    expect(H.gateArgsOf(step({ path: '/api/tasks', body: JSON.stringify({ title: 't', to: PAT }) }))).toBeNull();
    expect(H.gateArgsOf(step({ path: '/api/mail/send', body: JSON.stringify({ to: [], subject: 's' }) }))).toBeNull();
    expect(H.gateArgsOf(step({ path: '/api/mail/send', body: JSON.stringify({ to: ['$1.email'], cc: '$2.email', subject: 's' }) }))).toBeNull();   // S3c references: not known until the claim
    expect(H.gateArgsOf(step({ path: '/internal/sms/send', body: JSON.stringify({ to: PAT, message: 'hi' }) }))).toBeNull();
  });
});

describe('optoutHint / withOptoutHints — the real gate, the route\'s own words', () => {
  test('an opted-out SMS recipient: the hint IS the route\'s 409 message (name, number, contact, "opted out of texts"); an opted-in one: no hint', async () => {
    expect((await H.optoutHint(fakeDb(), step())).message).toMatch(PAT_MSG);
    expect(await H.optoutHint(fakeDb(), step({ body: JSON.stringify({ to: ANN, message: 'hi' }) }))).toBeNull();
  });
  test('a body that already carries acknowledge_optout:true is not asked at Approve, so no hint; operational email never refuses today, so no hint for the mail hub', async () => {
    expect(await H.optoutHint(fakeDb(), step({ body: { to: PAT, message: 'hi', acknowledge_optout: true } }))).toBeNull();
    expect(await H.optoutHint(fakeDb(), step({ path: '/api/mail/send', body: JSON.stringify({ to: ['pat@example.com'], subject: 's', body_text: 'b' }) }))).toBeNull();
  });
  test('a LOAD failure in the phone service (normalizeTo throwing a non-400) is not "no hint": it surfaces in the warn line, and neither optoutHint nor withOptoutHints rejects (review r2 — the query_ai lesson)', async () => {
    const svc = require('../services/phoneCommsService');
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const spy = jest.spyOn(svc, 'normalizeTo').mockImplementation(() => { throw new TypeError('normalizeTo is not a function'); });
    try {
      await expect(H.optoutHint(fakeDb(), step())).resolves.toBeNull();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('opt-out hint skipped for step 1: normalizeTo is not a function'));
      const card = await H.withOptoutHints(fakeDb(), { id: 1, status: 'proposed', steps: [step()] });
      expect(card.steps[0]).not.toHaveProperty('optout');
      // the route's own 400 (a bad number) is the quiet case: no warn, no hint
      warn.mockClear(); spy.mockImplementation(() => { throw Object.assign(new Error('to must be a US phone number'), { status: 400 }); });
      await expect(H.optoutHint(fakeDb(), step())).resolves.toBeNull();
      expect(warn).not.toHaveBeenCalled();
    } finally { spy.mockRestore(); warn.mockRestore(); }
  });
  test('the gate throwing (the db down) yields no hint and no throw — the route still decides at Approve', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const db = { async query() { throw new Error('ECONNRESET'); } };
      expect(await H.optoutHint(db, step())).toBeNull();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('opt-out hint skipped for step 1: ECONNRESET'));
      const card = await H.withOptoutHints(db, { id: 1, steps: [step()] });
      expect(card.steps[0]).not.toHaveProperty('optout');
    } finally { warn.mockRestore(); }
  });
  test('withOptoutHints marks PENDING send steps only: an applied / failed / claimed step carries no hint (its outcome speaks), a task step none; other fields untouched; a card without steps passes through', async () => {
    const db = fakeDb();
    const card = { id: 9, status: 'approved', steps: [
      step(), step({ step_no: 2, status: 'applied', http_status: 200 }), step({ step_no: 3, status: 'failed', http_status: 409 }), step({ step_no: 4, status: 'claimed' }),
      step({ step_no: 5, path: '/api/tasks', body: JSON.stringify({ title: 'Call Pat' }) }), step({ step_no: 6, body: JSON.stringify({ to: ANN, message: 'hi' }) }),
    ] };
    const out = await H.withOptoutHints(db, card);
    expect(out.steps.map((s) => !!s.optout)).toEqual([true, false, false, false, false, false]);
    expect(out.steps[0].optout.message).toMatch(PAT_MSG);
    expect(out.steps[0]).toMatchObject({ step_no: 1, path: '/api/phone-lines/2/sms', status: 'pending' });
    expect(card.steps[0]).not.toHaveProperty('optout');   // the input is not mutated
    expect(await H.withOptoutHints(db, null)).toBeNull();
    expect(await H.withOptoutHints(db, { id: 1 })).toEqual({ id: 1 });
    // exactly the two pending SMS steps asked the gate (two lookups each: the rows, the states); nothing else touched the db
    expect(db.calls.length).toBe(4);
  });
  test('a CLOSED card (declined, resumed) carries no hints — its pending steps never run; the card is returned as is (review r1)', async () => {
    for (const status of ['declined', 'resumed']) {
      const db = fakeDb();
      const out = await H.withOptoutHints(db, { id: 9, status, steps: [step()] });
      expect(out.steps[0]).not.toHaveProperty('optout');
      expect(db.calls).toEqual([]);
    }
    expect(H.OPEN_CARD).toEqual(cards.OPEN);   // the one vocabulary
  });
  test('cards.presentFor = present (the exact-content block) + the hints — what the turn\'s card line and GET /api/casey/cards/:id answer', async () => {
    const out = await cards.presentFor(fakeDb(), { id: 9, status: 'proposed', steps: [step(), step({ step_no: 2, path: '/api/tasks', body: JSON.stringify({ title: 'Call' }) })] });
    expect(out.steps[0].content.kind).toBe('sms');
    expect(out.steps[0].optout.message).toMatch(PAT_MSG);
    expect(out.steps[1].content.kind).toBe('fields');
    expect(out.steps[1]).not.toHaveProperty('optout');
    expect(await cards.presentFor(fakeDb(), null)).toBeNull();
  });
});

describe('source pins — the two owner reads use presentFor, the review read does not', () => {
  const fs = require('fs'); const path = require('path');
  const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
  test('loop.js hands the turn\'s card line through presentFor; the GET card route too; listForChat stays present()', () => {
    expect(read('services/casey/loop.js')).toContain('const card = await cards.presentFor(db, await cards.getCard(db, newCardId, userId));');
    expect(read('routes/api.casey.js')).toContain("res.json({ status: 'success', card: await cards.presentFor(req.db, card) });");
    expect(read('services/casey/cards.js')).toContain('out.push(present(shapeCard(c, steps.map(shapeStep))));');
    expect(read('public/casey.html')).toContain("${s.optout && status === 'pending' ? `<div class=\"optout\">");
  });
  test('smsDest requires the phone service OUTSIDE its try (a load failure surfaces through the warn, never as "no hint"); only the route\'s 400 is swallowed', () => {
    const src = read('lib/caseyOptoutHint.js');
    expect(src).toContain("const { normalizeTo } = require('../services/phoneCommsService'); // lazy require (convention)\n  try { return normalizeTo(raw).ten; } catch (err) { if (err && err.status === 400) return null; throw err; }");
  });
});
