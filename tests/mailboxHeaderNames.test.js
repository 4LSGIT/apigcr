// tests/mailboxHeaderNames.test.js
//
/**
 * services/mailbox/mailboxIngestService.parseHeaderBlock — a header NAME is the
 * sender's text. Collected into a plain `{}`, a header named after an
 * Object.prototype member (`constructor:`, `toString:`, `__proto__:`) found
 * that member where the list of values was expected and threw
 * "…push is not a function": one such message from anyone made its mailbox
 * folder fail on every run until the poison-message quarantine took it.
 *
 * Here: the parser alone, and a whole worker run over such a message (stored,
 * emitted, no error) with only its dependencies faked.
 */
'use strict';

jest.mock('../services/mailbox/imapTransport', () => {
  const actual = jest.requireActual('../services/mailbox/imapTransport');
  return { ...actual, withMailbox: jest.fn() };
});
jest.mock('../services/emailIngestService', () => ({ ingestEmail: jest.fn() }));
jest.mock('../lib/alerting', () => ({ alert: jest.fn(async () => {}) }));

const transport = require('../services/mailbox/imapTransport');
const emailIngestService = require('../services/emailIngestService');
const svc = require('../services/mailbox/mailboxIngestService');
const { makeWorld, makeImapServer, makePipeline, msg } = require('./helpers/mailboxS1World');

const HOSTILE = ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf', '__defineGetter__', 'prototype'];

describe('parseHeaderBlock', () => {
  test.each(HOSTILE)('a header named %s is a header like any other: no throw, the real ones intact', (name) => {
    const p = svc.parseHeaderBlock(`Date: Thu, 01 Oct 2026 12:00:00 +0000\r\n${name}: one\r\n${name}: two\r\n continued\r\nMessage-ID: <m1@example.test>\r\n`);
    expect(p.all.date).toEqual(['Thu, 01 Oct 2026 12:00:00 +0000']);
    expect(p.all['message-id']).toEqual(['<m1@example.test>']);
    expect(p.flat['message-id']).toBe('<m1@example.test>');
    expect(Object.keys(p.all)).toEqual(['date', name.toLowerCase(), 'message-id']);
    expect(p.all[name.toLowerCase()]).toEqual(['one', 'two continued']);
    // what is handed on is ordinary JSON: own keys only, nothing inherited or re-pointed
    expect(JSON.parse(JSON.stringify(p.flat))[name.toLowerCase()]).toEqual(['one', 'two continued']);
    expect(Object.getPrototypeOf(p.flat)).toBe(Object.prototype);
    expect({}.polluted).toBeUndefined();
  });

  test('a name that is absent is absent — not an inherited member', () => {
    const p = svc.parseHeaderBlock('Date: d\r\n');
    for (const name of ['constructor', 'tostring', '__proto__', 'references']) expect(p.all[name]).toBeUndefined();
  });

  test('ordinary blocks parse as before: folding, repeats, case, lines without a colon', () => {
    const p = svc.parseHeaderBlock('Received: a\r\n\tb\r\nReceived: c\r\nSubject: Hi: there\r\nnot a header\r\nX-One:  v \r\n');
    expect(p.all).toEqual({ received: ['a b', 'c'], subject: ['Hi: there'], 'x-one': ['v'] });
    expect(p.flat).toEqual({ received: ['a b', 'c'], subject: 'Hi: there', 'x-one': 'v' });
  });
});

describe('a message carrying such a header', () => {
  beforeEach(() => { for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation(() => {}); });
  afterEach(() => jest.restoreAllMocks());

  test('is stored and emitted like any other; the folder moves on', async () => {
    const W = makeWorld(); const S = makeImapServer(); const P = makePipeline(W);
    transport.withMailbox.mockReset().mockImplementation(S.withMailbox);
    emailIngestService.ingestEmail.mockReset().mockImplementation(P.ingestEmail);
    S.addFolder('INBOX', 777, [msg(1)]);
    const id = W.addMailbox();
    await svc.runIngest(W.db);
    S.deliver('INBOX', msg(2, { headerBlock: 'Date: Thu, 01 Oct 2026 12:00:00 +0000\r\nMessage-ID: <m2@example.com>\r\nconstructor: x\r\n__proto__: y\r\ntoString: z\r\n' }));
    S.deliver('INBOX', msg(3));
    const s = await svc.runIngest(W.db);
    expect(s).toMatchObject({ stored: 2, emitted: 2, errors: 0 });
    expect(W.rows(id, 'INBOX').map((r) => r.uid)).toEqual([1, 2, 3]);
    expect(W.state(id).INBOX.last_uid).toBe(3);
    expect(P.envelopes[0].headers.all.constructor).toBe('x');
    expect(Object.prototype.hasOwnProperty.call(P.envelopes[0].headers.all, '__proto__')).toBe(true);
  });
});
