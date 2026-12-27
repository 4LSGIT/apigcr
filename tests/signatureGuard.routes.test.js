// tests/signatureGuard.routes.test.js
//
/**
 * A stored signature at every door (lib/signatureHtml.js): the three writers refuse
 * what may not be stored and store nothing; the three readers serve a row that got in
 * some other way blank and marked, its text only to the two editors; the send leaves
 * it off and still goes, and an allowed one goes out byte for byte.
 *
 * The routes and emailService run for real over a scripted email_credentials table;
 * sign-in and nodemailer are stubbed. The comms hub's send: tests/mailboxS3.send.test.js.
 */
'use strict';

jest.mock('../lib/auth.jwtOrApiKey', () => (req, res, next) => { req.auth = { userId: 6, username: 'fred', type: 'jwt' }; next(); });
const mockAudit = jest.fn(async () => {});
jest.mock('../lib/auth.superuser', () => ({
  ...jest.requireActual('../lib/auth.superuser'),
  superuserOnlyFor: () => (req, res, next) => { req.auth = { userId: 6, username: 'fred', type: 'jwt' }; next(); },
  auditAdminAction: (...a) => mockAudit(...a),
}));
jest.mock('../lib/trusteeRoster', () => ({ loadTrusteeRoster: async () => [] }));
jest.mock('../services/entitlementService', () => ({ deniedFor: async () => [] }));
jest.mock('../services/uiConfigService', () => ({ readFor: async () => ({ firm: {}, user: {} }) }));
const mockSendMail = jest.fn(async (o) => ({ messageId: '<m@x>', response: '250 OK', accepted: [o.to], rejected: [] }));
jest.mock('nodemailer', () => ({ ...jest.requireActual('nodemailer'), createTransport: () => ({ sendMail: mockSendMail }) }));

const express = require('express');
const { encrypt } = require('../lib/credentialCrypto');
const emailService = require('../services/emailService');

const GOOD = '<table border="0" style="color:#333"><tr><td><img src="https://a.test/l.png" width="20" alt="A &amp; B"></td><td>Jane<br><a href="tel:+1">1</a></td></tr></table>\n';
const BAD = '<b>Hi</b><img src=x onerror="steal()">';
const smtp = { provider: 'smtp', credential_id: null, smtp_host: 'mail.firm.test', smtp_port: 587, smtp_pass: encrypt('made-up'), smtp_secure: 0, bulk_ok: 0, events_driver: null, driver_config: null, owner_user: 6, signature_html: null, signature_text: null };
const ROWS = () => [
  { ...smtp, id: 1, email: 'good@firm.test', from_name: 'Good', smtp_user: 'good', signature_html: GOOD, signature_text: 'Jane' },
  { ...smtp, id: 2, email: 'bad@firm.test', from_name: 'Bad', smtp_user: 'bad', signature_html: BAD, signature_text: 'Hi there' },
  { ...smtp, id: 3, email: 'none@firm.test', from_name: 'None', smtp_user: 'none' },
  { ...smtp, id: 4, email: 'text@firm.test', from_name: 'Text', smtp_user: 'text', signature_text: 'A <b> & co\nx' },
];

let db;
function makeDb() {
  const rows = ROWS();
  const writes = [];
  const query = async (raw, p = []) => {
    const sql = raw.replace(/\s+/g, ' ').trim();
    if (/^(INSERT INTO|UPDATE) email_credentials/.test(sql)) { writes.push([sql, p]); return [{ insertId: 9, affectedRows: 1 }]; }
    if (/FROM email_credentials/.test(sql)) {
      if (/smtp_host = \?/.test(sql)) return [[]];
      const by = /WHERE owner_user = \?/.test(sql) ? (r) => r.owner_user === p[0]
        : /WHERE id = \?/.test(sql) ? (r) => r.id === Number(p[0])
          : /WHERE email = \?/.test(sql) ? (r) => r.email === p[0] : () => true;
      return [rows.filter(by).map((r) => ({ ...r }))];
    }
    return [[]];
  };
  return { query, rows, writes };
}

const app = express();
app.use(express.json());
app.use((req, res, next) => { req.db = db; next(); });
for (const r of ['api.firmData', 'api.emailCredentials', 'api.mySignatures']) app.use(require(`../routes/${r}`));
let server; let base;
beforeAll(async () => {
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(() => new Promise((r) => server.close(r)));
beforeEach(() => {
  db = makeDb();
  mockAudit.mockClear(); mockSendMail.mockClear();
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());
async function call(method, url, body) {
  const r = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  const text = await r.text();
  return { status: r.status, text, json: JSON.parse(text) };
}

const NEW = { email: 'new@firm.test', from_name: 'New', provider: 'smtp', smtp_host: 'h', smtp_port: 587, smtp_user: 'u', smtp_pass: 'made-up' };
const WRITERS = [
  ['PUT /api/me/signatures/:id', 'PUT', '/api/me/signatures/3', { signature_text: 'Hi' }],
  ['POST /api/email-credentials', 'POST', '/api/email-credentials', NEW],
  ['PUT /api/email-credentials/:id', 'PUT', '/api/email-credentials/3', {}],
];
describe.each(WRITERS)('%s', (_, method, url, rest) => {
  test('refuses it: 400, the reason, nothing stored, nothing recorded as done', async () => {
    const r = await call(method, url, { ...rest, signature_html: BAD });
    expect([r.status, r.json]).toEqual([400, { status: 'error', code: 'signature_rejected', message: 'Signature (HTML) not saved. An image address (src) must start with https:// or http://.' }]);
    expect(db.writes).toEqual([]);
    expect(mockAudit).not.toHaveBeenCalled();
  });
  test('stores an allowed one as it was typed, and a blank one as none', async () => {
    for (const [sent, stored] of [[GOOD, GOOD], ['', null], [null, null]]) {
      db = makeDb();
      const r = await call(method, url, { ...rest, signature_html: sent });
      expect(r.status).toBe(200);
      expect(db.writes).toHaveLength(1);
      const [sql, p] = db.writes[0];
      expect(/SET \?/.test(sql) ? p[0].signature_html : p[0]).toBe(stored);
    }
  });
});
test('a sender PUT that does not name the signature is not judged on the stored one', async () => {
  const r = await call('PUT', '/api/email-credentials/2', { from_name: 'Renamed' });
  expect(r.status).toBe(200);
  expect(db.writes[0][1][0]).toEqual({ from_name: 'Renamed' });
});

describe('a stored one that is not allowed', () => {
  const pick = (r) => Object.fromEntries(Object.entries(r).filter(([k]) => k.startsWith('signature')));
  test('firm-data: blank and marked, and its text is nowhere in the answer', async () => {
    const r = await call('GET', '/api/firm-data');
    expect(r.status).toBe(200);
    expect(r.json.emailFrom.map(pick)).toEqual([
      { signature_html: GOOD, signature_text: 'Jane' },
      { signature_html: '', signature_text: 'Hi there', signature_blocked: true },
      { signature_html: null, signature_text: null },
      { signature_html: null, signature_text: 'A <b> & co\nx' },
    ]);
    expect(r.text).not.toMatch(/onerror|signature_html_raw/);
  });
  test('its owner’s editor and the superuser’s: blank and marked, the text beside it', async () => {
    const marked = { signature_html: '', signature_text: 'Hi there', signature_blocked: true, signature_html_raw: BAD };
    const mine = await call('GET', '/api/me/signatures');
    expect(mine.json.signatures.slice(0, 3).map(pick)).toEqual([{ signature_html: GOOD, signature_text: 'Jane' }, marked, { signature_html: null, signature_text: null }]);
    const one = async (id) => pick((await call('GET', `/api/email-credentials/${id}`)).json.email_credential);
    expect([await one(1), await one(2), await one(3)]).toEqual([{ signature_html: GOOD, signature_text: 'Jane' }, marked, { signature_html: null, signature_text: null }]);
  });
});

describe('the send', () => {
  let result;
  const send = async (from, over = {}) => {
    result = await emailService.sendEmail(db, { from, to: 'c@out.test', subject: 'S', html: '<p>Body</p>', text: 'Body', signature: true, sent_by: 0, ...over });
    expect(mockSendMail).toHaveBeenCalledTimes(1);
    const { html, text } = mockSendMail.mock.calls[0][0];
    return { html, text };
  };
  test('an allowed signature goes out byte for byte as stored', async () => {
    expect(await send('good@firm.test')).toEqual({ html: `<p>Body</p><br><br>${GOOD}`, text: 'Body\n\nJane' });
    expect(result).not.toHaveProperty('signature_blocked');
  });
  test('a blocked one is left off, both halves; the mail goes', async () => {
    expect(await send('bad@firm.test')).toEqual({ html: '<p>Body</p>', text: 'Body' });
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('bad@firm.test'));
    expect(JSON.stringify(console.warn.mock.calls)).not.toContain('onerror');
    expect(result).toEqual({ messageId: '<m@x>', response: '250 OK', accepted: ['c@out.test'], rejected: [], providerMessageId: null, signature_blocked: true });   // the rest as it was
  });
  test('the plain text half alone is made into HTML with its < and & escaped', async () => {
    expect((await send('text@firm.test')).html).toBe('<p>Body</p><br><br><p>A &lt;b&gt; &amp; co<br>x</p>');
  });
  test('not asked for, nothing is added or said', async () => {
    expect(await send('bad@firm.test', { signature: false })).toEqual({ html: '<p>Body</p>', text: 'Body' });
    expect(console.warn).not.toHaveBeenCalled();
    expect(result).not.toHaveProperty('signature_blocked');
  });
});
