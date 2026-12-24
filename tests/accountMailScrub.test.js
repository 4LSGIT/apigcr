// tests/accountMailScrub.test.js
//
/**
 * MCP OAuth P1b-1 — no forgotten-password link is kept in what the app stores
 * (lib/accountMailScrub.js; ref/MCP_OAUTH_DESIGN.md §12 P1b-1).
 *
 * Here: the scrub itself, and each place a message is first written, driven
 * for real with only its dependencies faked — the three send adapters' log
 * rows (the message as SENT keeps its link), the mailbox worker's
 * mail_messages row and the envelope it hands on, the legacy trap; and the
 * list of files that write a mail store, so a new writer is a decision.
 * The ingest pipeline's own writes, on a real engine:
 * tests/accountMailScrub.mysql.test.js.
 *
 * TOKEN is 22 base62 characters built here; it was never a reset token.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const mockSendMail = jest.fn();
jest.mock('nodemailer', () => ({ createTransport: jest.fn(() => ({ sendMail: mockSendMail })) }));
jest.mock('../lib/credentialCrypto', () => ({ isEncrypted: jest.fn(() => true), decrypt: jest.fn(() => 'plaintext-pw') }));
jest.mock('../services/mailbox/imapTransport', () => {
  const actual = jest.requireActual('../services/mailbox/imapTransport');
  return { ...actual, withMailbox: jest.fn() };
});
jest.mock('../lib/alerting', () => ({ alert: jest.fn(async () => {}) }));

const { scrub, scrubDeep, scrubLive, holdsLive, liveResetTokens, REMOVED, WITHHELD, LIVE_SQL, MAX_DEPTH, WINDOW, RESIDUE } = require('../lib/accountMailScrub');

const TOKEN = 'Qx7'.repeat(7) + 'K';
const LINK = `https://app.example.test/reset-password?token=${TOKEN}`;
const CLEAN = `https://app.example.test/reset-password?token=${REMOVED}`;
// 22 characters with no repeating pattern, built here; never a reset token
const FAKE_LIVE = Array.from({ length: 22 }, (_, i) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'[(i * 7 + 3) % 62]).join('');

describe('scrub', () => {
  test('the link as mailed: plain text, an href, both in one message — the rest of the text untouched', () => {
    expect(scrub(`Click ${LINK} now.`)).toBe(`Click ${CLEAN} now.`);
    expect(scrub(`<p><a href="${LINK}">${LINK}</a></p>`)).toBe(`<p><a href="${CLEAN}">${CLEAN}</a></p>`);
    expect(scrub(`> ${LINK}\n> quoted\n\n${LINK}`)).toBe(`> ${CLEAN}\n> quoted\n\n${CLEAN}`);
  });

  test.each([
    ['upper case', `HTTPS://APP.EXAMPLE.TEST/RESET-PASSWORD?TOKEN=${TOKEN}`],
    ['percent-encoded (a gateway re-wrapped the link)', `https://gw.example.test/?u=https%3A%2F%2Fapp.example.test%2Freset-password%3Ftoken%3D${TOKEN}&x=1`],
    ['lower-case percent escapes', `reset-password%3ftoken%3d${TOKEN}`],
    ['encoded twice', `reset%252Dpassword%253Ftoken%253D${TOKEN}`],
    ['Proofpoint form', `reset-2Dpassword-3Ftoken-3D${TOKEN}`],
    ['HTML character references', `reset-password&#63;token&#x3D;${TOKEN}`],
    ['decimal references', `reset-password&#63;token&#61;${TOKEN}`],
    ['hexadecimal references, either case', `reset-password&#x3F;token&#X3d;${TOKEN}`],
    ['references with leading zeros, and named ones', `reset&#045;password&quest;token&equals;${TOKEN}`],
    ['backslash-escaped (markdown)', `reset-password\\?token\\=${TOKEN}`],
    ['\\u-escaped (text that went through JSON twice)', `reset-password\\u003ftoken\\u003d${TOKEN}`],
    ['wrapped after the hyphen', `reset-\npassword?token=${TOKEN}`],
    ['wrapped after token=, inside a quoted reply', `reset-password?token=\r\n> ${TOKEN}`],
    ['a raw quoted-printable copy: a soft break in the link and =3D for =', `reset-password?=\r\ntoken=3D${TOKEN}`],
    ['a soft break inside the token', `reset-password?token=3D${TOKEN.slice(0, 9)}=\r\n${TOKEN.slice(9)}`],
    ['<wbr> where a mail program lets the line break', `reset-<wbr>password?<wbr/>token=${TOKEN.slice(0, 5)}<wbr>${TOKEN.slice(5)}`],
    ['invisible characters', `reset-password?\u200btoken=${TOKEN.slice(0, 11)}\u00ad${TOKEN.slice(11)}`],
    ['invisible characters written as references', `reset&shy;-password&#8203;?token&#173;=${TOKEN}`],
    ['zero-width joiners', `reset-password?\u200ctoken=${TOKEN.slice(0, 4)}\u200d${TOKEN.slice(4)}`],
    ['the older 64-hex token', `reset-password?token=${'0f'.repeat(32)}`],
  ])('%s', (_name, text) => {
    const out = scrub(text);
    expect(out).toContain(REMOVED);
    expect(out).not.toContain(TOKEN);
    expect(out).not.toContain('0f0f0f0f');
    expect(out).not.toContain(TOKEN.slice(0, 5));
    expect(out).not.toContain(TOKEN.slice(-8));
  });

  test('the mail as it is really built (nodemailer, the adapters\' composer): its RAW source holds no token after the scrub', async () => {
    const MailComposer = require('nodemailer/lib/mail-composer');
    const crypto = require('crypto');
    let n = 0;
    for (const base of ['https://app.4lsg.com', 'https://app.example.test', 'https://a-much-longer-host-name.firm.example.test']) {
      for (const user of ['fp', 'a.much.longer.username.here']) {
        for (let i = 0; i < 15; i++) {
          const token = crypto.randomBytes(40).toString('base64').replace(/[^A-Za-z0-9]/g, '').slice(0, 22);
          const resetLink = `${base}/reset-password?token=${token}`;
          // the template of routes/auth.password.js
          const html = `\n        <p>Hello,</p>\n        <p>A password reset was requested for the account <strong>${user}</strong>.</p>\n        <p>Click the link below to reset your password. This link expires in 60 minutes.</p>\n        <p><a href="${resetLink}">${resetLink}</a></p>\n        <p>If you did not request this, you can safely ignore this email.</p>\n      `;
          const raw = (await new MailComposer({ from: 'desk@example.test', to: 'p@example.test', subject: 'Password Reset Request', html, text: html.replace(/<[^>]+>/g, '') }).compile().build()).toString();
          const joined = raw.replace(/=\r?\n/g, '');
          expect(joined).toContain(token.slice(0, 10));                        // the fixture does carry it
          const out = scrub(raw).replace(/=\r?\n/g, '');
          for (let k = 0; k + 8 <= token.length; k++) expect([n, k, out.includes(token.slice(k, k + 8))]).toEqual([n, k, false]);
          n++;
        }
      }
    }
    expect(n).toBe(90);
  });

  test('a word after the link is not swallowed', () => {
    expect(scrub(`${LINK}\nThanks,\nIT`)).toBe(`${CLEAN}\nThanks,\nIT`);
    expect(scrub(`${LINK} Thanks`)).toBe(`${CLEAN} Thanks`);
    expect(scrub(`<a href="${LINK}">reset</a>`)).toBe(`<a href="${CLEAN}">reset</a>`);
  });

  test('scrubbed twice is scrubbed once (a reply quoting a stored copy)', () => {
    const once = scrub(`a ${LINK} b`);
    expect(scrub(once)).toBe(once);
    expect(REMOVED).toMatch(/^[A-Za-z0-9]+$/);
  });

  test('what is not a link is returned as it came — other text, other types', () => {
    for (const s of ['', 'short', 'the /reset-password page; token = none', `token=${TOKEN} alone`, `https://x.example.test/reset?token=${TOKEN}`, 'reset-password?token=']) expect(scrub(s)).toBe(s);
    const o = {};
    for (const v of [null, undefined, 0, 12, true, o, [LINK]]) expect(scrub(v)).toBe(v);
  });

  test('linear on hostile input: a megabyte of near-matches in well under a second', () => {
    for (const unit of ['reset-password?token', 'reset-password%25252525', 'reset%2Dpassword%3Ftoken%3D', 'reset-password&#x3F;token&#', 'reset-=\n', 'reset\n\n\n-', 'reset-password?token==\n', 'reset-password?token=a=\n', 'reset<wbr><wbr><wbr>', 'reset<', 'reset<a<a<a', 'reset-password&#0000', 'reset-password\\\\']) {
      const big = unit.repeat(Math.ceil(2 * 1024 * 1024 / unit.length));
      const t0 = process.hrtime.bigint();
      scrub(big);
      expect(Number(process.hrtime.bigint() - t0) / 1e6).toBeLessThan(500);
    }
  });
});

describe('a run too long to be a token', () => {
  test('nine million characters after token= neither throw nor take long', () => {
    const big = `reset-password?token=${'a'.repeat(9 * 1000 * 1000)}`;
    const t0 = process.hrtime.bigint();
    const out = scrub(big);
    expect(Number(process.hrtime.bigint() - t0) / 1e6).toBeLessThan(1000);
    expect(out.startsWith(`reset-password?token=${REMOVED}`)).toBe(true);
    const broken = `reset-password?token=${'a=\n'.repeat(3 * 1000 * 1000)}`;
    expect(() => scrub(broken)).not.toThrow();
  });
});

// ── the second layer: whatever shape the link took, a live code is not stored ──
describe('the codes that are live right now', () => {
  const LIVE = FAKE_LIVE;
  const OTHER = 'c4'.repeat(32);                      // the older 64-hex shape
  const link = `https://app.example.test/reset-password?token=${LIVE}`;
  test('the fixture: the code holds two characters that read as a quoted-printable escape', () => {
    expect(LIVE.slice(7, 9)).toMatch(/^[0-9A-Fa-f]{2}$/);
    expect(LIVE).toHaveLength(22);
  });
  const half = (n) => `${LIVE.slice(0, n)}<br>\n${LIVE.slice(n)}`;

  test.each([
    ['a raw copy turned into HTML line by line', `reset-password?token=3D${LIVE.slice(0, 6)}=<br>\n${LIVE.slice(6)}`],
    ['each line its own block', `<div>reset-password?token=${LIVE.slice(0, 9)}</div><div>${LIVE.slice(9)}</div>`],
    ['quoted-printable of quoted-printable', `reset-password?token=3D3D${LIVE.slice(0, 7)}=3D\r\n${LIVE.slice(7)}`],
    ['quoted twice', `> > reset-password?token=${LIVE.slice(0, 8)}\n> > ${LIVE.slice(8)}`],
    ['the code alone, no link around it', `your code: ${LIVE}`],
    ['cut by markup the pattern does not follow', `tok<b>en</b>=${LIVE.slice(0, 3)}<span class="x">${LIVE.slice(3)}</span>`],
    ['a stray angle bracket before it', `a < b and ${half(10)} > c`],
    ['spaced out', LIVE.split('').join(' ')],
    ['a character reference inside it', `tok ${LIVE.slice(0, 8)}&#8203;${LIVE.slice(8)}`],
    ['a line break written out as text', `tok ${LIVE.slice(0, 8)}\\r\\n${LIVE.slice(8)}`],
    ['a line break written as in a URL', `tok ${LIVE.slice(0, 8)}%0D%0A${LIVE.slice(8)}`],
    ['between angle brackets (stripping tags would take it along)', `use <${LIVE}> within the hour`],
    ['after an = with two characters that read as an escape', `${LIVE.slice(0, 7)}=${LIVE.slice(7)}`],
  ])('%s → the text is not stored', (_n, text) => {
    expect(holdsLive(text, [LIVE])).toBe(true);
    expect(scrubLive(text, [LIVE])).toBe(WITHHELD);
    expect(scrubLive(text, [OTHER, LIVE])).toBe(WITHHELD);
  });

  test('the ordinary link is cut by the pattern first: the rest of the message is kept', () => {
    expect(scrubLive(`Click ${link} now.`, [LIVE])).toBe(`Click https://app.example.test/reset-password?token=${REMOVED} now.`);
  });

  test('nothing live, another code, or too short a piece of one: the text is returned scrubbed, nothing more', () => {
    const text = `your code: ${LIVE}`;
    expect(scrubLive(text, [])).toBe(text);
    expect(scrubLive(text, null)).toBe(text);
    expect(scrubLive(text, [OTHER])).toBe(text);
    expect(holdsLive(`piece ${LIVE.slice(0, WINDOW - 1)} only`, [LIVE])).toBe(false);
    expect(holdsLive(`piece ${LIVE.slice(0, WINDOW)} only`, [LIVE])).toBe(true);
    expect(holdsLive(`tail ${LIVE.slice(-WINDOW)}`, [LIVE])).toBe(true);
    expect(holdsLive(`hex ${OTHER.slice(20, 20 + WINDOW)}`, [LIVE, OTHER])).toBe(true);
    for (const v of [null, undefined, 7, {}]) { expect(holdsLive(v, [LIVE])).toBe(false); expect(scrubLive(v, [LIVE])).toBe(v); }
    expect(WINDOW).toBe(16);
  });

  test('the pattern cut the first lines of a broken code: what it left is too short to recognise alone, and is still not stored', () => {
    const text = `> > reset-password?token=${LIVE.slice(0, 8)}\n> > ${LIVE.slice(8)}`;
    const cut = scrub(text);
    expect(cut).toContain(LIVE.slice(8));                    // 14 characters of the code survive the pattern
    expect(holdsLive(cut, [LIVE])).toBe(false);              // …fewer than a text is judged by
    expect(scrubLive(text, [LIVE])).toBe(WITHHELD);
    expect(RESIDUE).toBe(8);
    // a text that never carried the code is not judged by the short piece
    const chance = `ref ${LIVE.slice(3, 3 + RESIDUE + 2)} in passing`;
    expect(scrubLive(chance, [LIVE])).toBe(chance);
    // and a carried code may leave less than RESIDUE behind
    const tail = `reset-password?token=${LIVE.slice(0, 16)}\n> > > > > > > > > > > > > > > > > > ${LIVE.slice(16)}`;
    expect(holdsLive(tail, [LIVE])).toBe(true);
    expect(scrubLive(tail, [LIVE])).not.toBe(WITHHELD);
    expect(scrubLive(tail, [LIVE])).toContain(REMOVED);
  });

  test('scrubDeep with the live codes: the one string that carries a code is replaced whole, the others kept', () => {
    const out = scrubDeep({ subject: 'hello', text: `a ${half(11)} b`, nested: { html: `<p>${link}</p>`, list: [`x ${LIVE}`, 'y'] } }, [LIVE]);
    expect(out).toEqual({ subject: 'hello', text: WITHHELD, nested: { html: `<p>https://app.example.test/reset-password?token=${REMOVED}</p>`, list: [WITHHELD, 'y'] } });
    expect(scrubDeep({ text: `a ${half(11)} b` }).text).toBe(`a ${half(11)} b`);      // without the codes there is only the pattern
  });

  test('liveResetTokens: the one read, only code-shaped values, and a failed read is not swallowed', async () => {
    const seen = [];
    const db = { query: async (sql) => { seen.push(sql); return [[{ reset_token: LIVE }, { reset_token: null }, { reset_token: 'short' }, { reset_token: 12345678901234567890 }, { reset_token: `${LIVE}%` }, { reset_token: OTHER }]]; } };
    expect(await liveResetTokens(db)).toEqual([LIVE, OTHER]);
    expect(seen).toEqual([LIVE_SQL]);
    expect(LIVE_SQL).toBe('SELECT reset_token FROM user_secrets WHERE reset_token IS NOT NULL AND reset_expires > NOW()');
    expect(await liveResetTokens({ query: async () => [[]] })).toEqual([]);
    await expect(liveResetTokens({ query: async () => { throw new Error('down'); } })).rejects.toThrow('down');
  });

  test('measured on hostile input: ten megabytes against three live codes', () => {
    const codes = [LIVE, OTHER, 'Rt9'.repeat(7) + 'B'];
    for (const unit of ['<', '=', '\n', ' ', '<a', '=4', 'a ', `${LIVE.slice(0, 15)}<`, '&#', 'a<b>=\n']) {
      const big = unit.repeat(Math.ceil(10 * 1024 * 1024 / unit.length));
      const t0 = process.hrtime.bigint();
      expect(holdsLive(big, codes)).toBe(false);
      expect(Number(process.hrtime.bigint() - t0) / 1e6).toBeLessThan(20000);   // about a second alone; the bound is for a loaded machine
    }
  });
});

describe('scrubDeep', () => {
  test('every string at every depth, keys and other values untouched, the input not changed', () => {
    const d = new Date(0); const b = Buffer.from('x');
    const input = { text: `x ${LINK}`, html: `<a href="${LINK}">y</a>`, n: 3, z: null, t: true, d, b, headers: { all: { 'x-original': [`a ${LINK}`, 'b'] } }, [`k ${LINK}`]: 1 };
    const out = scrubDeep(input);
    expect(out).toEqual({ text: `x ${CLEAN}`, html: `<a href="${CLEAN}">y</a>`, n: 3, z: null, t: true, d, b, headers: { all: { 'x-original': [`a ${CLEAN}`, 'b'] } }, [`k ${LINK}`]: 1 });
    expect(input.text).toBe(`x ${LINK}`);
    expect(input.headers.all['x-original'][0]).toBe(`a ${LINK}`);
    expect(scrubDeep(`s ${LINK}`)).toBe(`s ${CLEAN}`);
    for (const v of [null, undefined, 5, false]) expect(scrubDeep(v)).toBe(v);
  });

  test('an own __proto__ key in parsed JSON does not become the copy\'s prototype', () => {
    const out = scrubDeep(JSON.parse(`{"__proto__":{"from":"x ${LINK}"},"a":1}`));
    expect(out.from).toBeUndefined();
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(JSON.stringify(out)).toBe('{"a":1}');
  });

  test('too deep to read is dropped, never stored unread', () => {
    let deep = `bottom ${LINK}`;
    for (let i = 0; i < MAX_DEPTH + 3; i++) deep = { in: deep };
    const flat = JSON.stringify(scrubDeep(deep));
    expect(flat).not.toContain(TOKEN);
    expect(flat).toContain('null');
    let ok = `bottom ${LINK}`;
    for (let i = 0; i < MAX_DEPTH - 1; i++) ok = { in: ok };
    expect(JSON.stringify(scrubDeep(ok))).toContain(REMOVED);
  });
});

// ── the send adapters: the message goes out whole; its log row does not hold the link ──
describe('what a send writes to email_log', () => {
  const makeDb = () => { const calls = []; return { calls, query: jest.fn((sql, params) => { calls.push({ sql: String(sql), params }); return Promise.resolve([{}]); }) }; };
  const logged = (db) => db.calls.filter((c) => /INSERT INTO email_log/.test(c.sql));
  const html = `<p>Click <a href="${LINK}">${LINK}</a></p>`;
  const text = `Click ${LINK}`;
  beforeEach(() => { mockSendMail.mockReset(); jest.spyOn(console, 'log').mockImplementation(() => {}); });
  afterEach(() => jest.restoreAllMocks());

  test('smtp: sent with the link, logged without it', async () => {
    const smtp = require('../services/adapters/email/smtp');
    mockSendMail.mockResolvedValue({ messageId: '<a@b>', response: '250 OK', accepted: ['p@example.test'], rejected: [] });
    const db = makeDb();
    await smtp.sendEmail(db, { from: 'desk@example.test', to: 'p@example.test', subject: `Fwd: ${LINK}`, text, html, emailRow: { id: 4, smtp_host: 'h.example.test', smtp_port: 587, smtp_secure: false, smtp_user: 'u', smtp_pass: 'ENCv1:x' } });
    expect(JSON.stringify(mockSendMail.mock.calls[0][0])).toContain(TOKEN);
    expect(logged(db)).toHaveLength(1);
    expect(JSON.stringify(logged(db)[0].params)).not.toContain(TOKEN);
    expect(JSON.stringify(logged(db)[0].params)).toContain(REMOVED);
    expect(logged(db)[0].params[3]).toBe(`Fwd: ${CLEAN}`);                // the subject too
  });

  test('gmail and pabbly: the row\'s subject and body are scrubbed, in the one writer each has', () => {
    for (const a of ['gmail', 'pabbly', 'smtp']) {
      const src = fs.readFileSync(path.join(__dirname, `../services/adapters/email/${a}.js`), 'utf8');
      expect([a, (src.match(/INSERT INTO email_log/g) || []).length]).toEqual([a, 1]);
      const fn = src.slice(src.indexOf('function logEmail('), src.indexOf('\n}\n', src.indexOf('function logEmail(')));
      expect([a, /INSERT INTO email_log/.test(fn), /\[messageId, from, to, scrub\(subject\), scrub\(body\),/.test(fn)]).toEqual([a, true, true]);
      expect(src).toContain("const { scrub } = require('../../../lib/accountMailScrub');");
    }
  });
});

// ── the mailbox worker: the mail_messages row and the envelope handed to ingest ──
describe('what the mailbox worker stores', () => {
  const transport = require('../services/mailbox/imapTransport');
  const { makeWorld, makeImapServer, makePipeline, msg } = require('./helpers/mailboxS1World');
  beforeEach(() => { for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation(() => {}); });
  afterEach(() => jest.restoreAllMocks());

  test('a reset mail arriving in a mailbox: body_text, body_html and the snippet hold no link, and neither does what ingest is handed', async () => {
    jest.resetModules();
    jest.doMock('../services/emailIngestService', () => ({ ingestEmail: jest.fn() }));
    const svc = require('../services/mailbox/mailboxIngestService');
    const ingest = require('../services/emailIngestService');
    const t2 = require('../services/mailbox/imapTransport');
    const W = makeWorld(); const S = makeImapServer(); const P = makePipeline(W);
    t2.withMailbox.mockReset().mockImplementation(S.withMailbox);
    ingest.ingestEmail.mockReset().mockImplementation(P.ingestEmail);
    S.addFolder('INBOX', 777, [msg(1)]);
    const id = W.addMailbox();
    await svc.runIngest(W.db);                                           // baseline
    S.deliver('INBOX', msg(2, { text: `${LINK} is your link`, html: `<a href="${LINK}">reset</a>` }));
    S.deliver('INBOX', msg(3, { text: null, html: `<p>${LINK}</p>`, subject: `Fwd: ${LINK}` }));   // html only: the snippet is derived from it
    S.deliver('INBOX', msg(4, { text: null, html: `<p>reset-<b></b>password?<i></i>token=${TOKEN}</p>` }));   // markup splits the link; stripping tags rejoins it
    S.deliver('INBOX', msg(5, { text: null, html: `<p>see reset-<b></b><i></i><u></u><s></s>password?token=${TOKEN}</p>` }));   // more markup than the pattern follows: the snippet, built from the stripped text, is still clean
    // a code that is LIVE, in a shape the pattern does not follow (a raw copy turned into HTML line by line)
    const LIVE = FAKE_LIVE;
    W.T.live_reset_tokens = [LIVE];
    S.deliver('INBOX', msg(7, { text: 'plain', from: [{ name: `x ${LINK}`, address: 'p@example.test' }], attachments: [{ filename: `fwd ${LINK}.txt`, contentType: 'text/plain', size: 3, partId: '2' }] }));
    S.deliver('INBOX', msg(6, { text: `kept? reset-password?token=3D${LIVE.slice(0, 6)}=<br>\n${LIVE.slice(6)}`, html: `<div>${LIVE.slice(0, 9)}</div><div>${LIVE.slice(9)}</div>`, subject: `Re: ${LIVE.slice(0, 12)} ${LIVE.slice(12)}` }));
    const s = await svc.runIngest(W.db);
    expect(s).toMatchObject({ stored: 6, errors: 0 });
    const named = W.rows(id, 'INBOX').find((r) => r.uid === 7);
    expect(JSON.stringify(named)).not.toContain(TOKEN);                     // the sender's display name, an attachment's file name
    expect(named.from_addr).toContain(REMOVED);
    P.envelopes.splice(P.envelopes.findIndex((e) => JSON.stringify(e).includes('p@example.test')), 1);
    const held = W.rows(id, 'INBOX').find((r) => r.uid === 6);
    expect([held.body_text, held.body_html, held.subject]).toEqual([WITHHELD, WITHHELD, WITHHELD]);
    expect(held.snippet).toBe(WITHHELD);
    expect(JSON.stringify(held)).not.toContain(LIVE.slice(0, 6));
    expect(JSON.stringify(P.envelopes[4])).not.toContain(LIVE.slice(0, 6));
    expect(P.envelopes[4].subject).toBe(WITHHELD);
    P.envelopes.length = 4;
    const rows = W.rows(id, 'INBOX').filter((r) => r.uid > 1 && r.uid < 6);
    expect(rows).toHaveLength(4);
    expect(JSON.stringify(rows.slice(0, 3))).not.toContain(TOKEN);
    expect(rows[3].snippet).toBe(`see reset-password?token=${REMOVED}`);
    expect(rows[2].body_html).toBe(`<p>reset-<b></b>password?<i></i>token=${REMOVED}</p>`);
    expect(rows[1].subject).toBe(`Fwd: ${CLEAN}`);
    expect(P.envelopes[1].subject).toBe(`Fwd: ${CLEAN}`);                  // the same subject ingest will store
    expect(rows[2].snippet).toBe(`reset-password?token=${REMOVED}`);
    expect(rows[0].body_text).toBe(`${CLEAN} is your link`);
    expect(rows[0].body_html).toBe(`<a href="${CLEAN}">reset</a>`);
    expect(rows[0].snippet).toContain(REMOVED);
    expect(rows[1].snippet).toContain(REMOVED);
    expect(P.envelopes).toHaveLength(4);
    expect(JSON.stringify(P.envelopes.slice(0, 3))).not.toContain(TOKEN);
    expect(JSON.stringify(P.envelopes)).toContain(REMOVED);
    void transport;
  });
});

describe('the legacy trap', () => {
  test('the stored request body holds no link', async () => {
    const trap = require('../lib/legacyTrap');
    const calls = [];
    const req = { db: { query: (sql, p) => { calls.push(p); return Promise.resolve([{}]); } }, method: 'POST', ip: '203.0.113.9', get: () => 'ua', query: {}, body: { body_plain: `x ${LINK}` }, headers: {} };
    await new Promise((next) => trap('logEmail')(req, {}, next));
    expect(calls).toHaveLength(1);
    expect(JSON.stringify(calls[0])).not.toContain(TOKEN);
    expect(calls[0][5]).toBe(JSON.stringify({ body_plain: `x ${CLEAN}` }));
  });

  test('a link wrapped across lines is cut too: the body is scrubbed as text, before it is made JSON', async () => {
    const trap = require('../lib/legacyTrap');
    const calls = [];
    const req = { db: { query: (sql, p) => { calls.push(p); return Promise.resolve([{}]); } }, method: 'POST', ip: '203.0.113.9', get: () => 'ua', query: {}, body: { body_plain: `reset-\npassword?token=\n> ${TOKEN}` }, headers: {} };
    await new Promise((next) => trap('logEmail')(req, {}, next));
    expect(JSON.stringify(calls[0])).not.toContain(TOKEN);
    expect(calls[0][5]).toContain(REMOVED);
  });
});

// ── a new place that stores mail text is a decision, not an accident ──
describe('the writers of a mail store', () => {
  const ROOT = path.join(__dirname, '..');
  const STORES = /INSERT (?:IGNORE )?INTO (email_log|mail_messages|email_ingest_executions|legacy_route_log)\b/;
  const OUTSIDE = ['services/mailbox/mailboxSendService.js', 'services/mailbox/mailReadService.js'];
  // file → why it holds no unscrubbed mail text
  const KNOWN = {
    'services/adapters/email/smtp.js': 'scrub(body)',
    'services/adapters/email/gmail.js': 'scrub(body)',
    'services/adapters/email/pabbly.js': 'scrub(body)',
    'services/emailIngestService.js': 'envelope = scrubDeep(envelope, live)',
    'services/mailbox/mailboxIngestService.js': 'insertRow(db, scrubDeep(buildRow(mb.id, folder, m), live))',
    // not one of the four tables: the activity-log entry of a hub send, and of a stored message linked to a
    // case. Driven for real in tests/mailboxS2P.send.test.js ("a forwarded reset link", "caseLink of a stored copy").
    [OUTSIDE[0]]: 'let message = scrub(bodies.text',
    [OUTSIDE[1]]: 'let message = scrub(emitText(msg.body_text, msg.body_html).text',
    'lib/legacyTrap.js': 'JSON.stringify(scrubDeep(req.body',
    'routes/logs.js': 'scrub(req.body.body_plain)',
    'routes/api.emailIngest.js': null,              // two status rows (auth_failed, error): no message text in either
  };
  const walk = (dir) => fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(`${dir}/${e.name}`) : e.name.endsWith('.js') ? [`${dir}/${e.name}`] : []));

  test('exactly these files insert into email_log, mail_messages, email_ingest_executions or legacy_route_log — each through the scrub', () => {
    const found = ['services', 'lib', 'routes'].flatMap(walk).filter((f) => STORES.test(fs.readFileSync(path.join(ROOT, f), 'utf8'))).sort();
    expect(found).toEqual(Object.keys(KNOWN).filter((f) => !OUTSIDE.includes(f)).sort());
    for (const [f, how] of Object.entries(KNOWN)) {
      const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
      if (how) expect([f, src.includes(how)]).toEqual([f, true]);
      else expect([f, /raw_input|body|subject/.test(src.slice(src.indexOf('INSERT INTO email_ingest_executions')).split(';')[0])]).toEqual([f, false]);
    }
  });

  test('ingestEmail scrubs before anything else, the caller\'s snapshot included; the worker before its row', () => {
    const ing = fs.readFileSync(path.join(ROOT, 'services/emailIngestService.js'), 'utf8');
    const body = ing.slice(ing.indexOf('async function ingestEmail('));
    const first = body.slice(body.indexOf('{') + 1).replace(/^\s*\/\/.*$/gm, '').trim();
    expect(first.replace(/\s+/g, ' ').startsWith('const live = await liveResetTokens(db); envelope = scrubDeep(envelope, live);')).toBe(true);
    expect(body.slice(0, 1200)).toContain('? scrubDeep(rawInputSnapshot, live)');
    const w = fs.readFileSync(path.join(ROOT, 'services/mailbox/mailboxIngestService.js'), 'utf8');
    const pm = w.slice(w.indexOf('async function processMessage('));
    expect(pm.indexOf('m.text = scrubLive(m.text, live)')).toBeGreaterThan(0);
    for (const line of ['const live = await liveResetTokens(db);', 'm.text = scrubLive(m.text, live)', 'm.html = scrubLive(m.html, live)', 'm.envelope.subject = scrubLive(m.envelope.subject, live)']) {
      expect([line, pm.indexOf(line) > 0 && pm.indexOf(line) < pm.indexOf('buildRow(')]).toEqual([line, true]);
    }
    const logs = fs.readFileSync(path.join(ROOT, 'routes/logs.js'), 'utf8');
    expect(logs).toContain('const subject = scrub(req.body.subject);');
  });

  test('the reset mail is never held for later (a held message is stored whole): it is sent as a reply', () => {
    const src = fs.readFileSync(path.join(ROOT, 'routes/auth.password.js'), 'utf8');
    const send = src.slice(src.indexOf('subject: "Password Reset Request"'), src.indexOf('Notify IT'));
    expect(send).toContain('purpose: "reply"');
    expect(send).toContain('${resetLink}');
  });
});
