/**
 * An attachment fetched by the server (lib/attachmentFetch.js) reaches the
 * message looking as it did when nodemailer fetched it: the same part headers
 * — Content-Type with its name, Content-Disposition, Content-ID,
 * Content-Transfer-Encoding — and the same bytes.
 *
 * BEFORE is nodemailer itself, left to fetch the address (no
 * disableUrlAccess): what the SMTP adapter sent until this slice, and what
 * the Gmail adapter's message builder did for an `href`. AFTER is the real
 * adapter: smtp.js through nodemailer's stream transport, gmail.js up to the
 * request it would post. Both read the same local http server; the adapters
 * reach it on lib/guardedFetch.js's REAL transport, with a judge that lets
 * this file's 127.0.0.1 server through and nothing else. Nothing leaves the
 * machine.
 */
'use strict';

process.env.CREDENTIALS_ENCRYPTION_KEY = process.env.CREDENTIALS_ENCRYPTION_KEY
  || require('crypto').randomBytes(32).toString('hex');

jest.mock('../lib/credentialInjection', () => ({
  ...jest.requireActual('../lib/credentialInjection'),
  buildHeadersForCredential: jest.fn(async () => ({ Authorization: 'Bearer placeholder' })),
}));

const http = require('http');
const nodemailer = require('nodemailer');
const MailComposer = require('nodemailer/lib/mail-composer');
const gmail = require('../services/adapters/email/gmail');
const smtp = require('../services/adapters/email/smtp');
const { encrypt } = require('../lib/credentialCrypto');
const gf = require('../lib/guardedFetch');
const { isBlockedIp } = require('../lib/ssrfGuard');

const BYTES = Buffer.from('%PDF-or-PNG placeholder bytes \u00e9\u00e8 0123456789'.repeat(40));
const createTransport = nodemailer.createTransport;
let server, base, served, transportSpy, fetchSpy, smtpMessages;

beforeAll(async () => {
  for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation(() => {});
  served = [];
  server = http.createServer((req, res) => {
    served.push(req.url);
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    res.end(BYTES);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  gf._setTransportForTests(gf.realTransport);
  gf._setScreenForTests((address, family) => address !== '127.0.0.1' && isBlockedIp(address, family));
});
afterAll(async () => {
  gf._resetForTests();
  for (const m of ['log', 'warn', 'error']) console[m].mockRestore();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});
beforeEach(() => {
  served.length = 0;
  smtpMessages = [];
  // The adapter's own transport options decide; only the wire is replaced.
  transportSpy = jest.spyOn(nodemailer, 'createTransport').mockImplementation((cfg) => {
    const t = createTransport({ streamTransport: true, buffer: true, disableFileAccess: cfg.disableFileAccess, disableUrlAccess: cfg.disableUrlAccess });
    return { sendMail: async (o) => { const info = await t.sendMail(o); smtpMessages.push(info.message.toString('latin1')); return { ...info, response: '250 ok', accepted: [o.to], rejected: [] }; } };
  });
  fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async () => new Response(JSON.stringify({ id: 'g-1', threadId: 't-1' }), { status: 200 }));
});
afterEach(() => { transportSpy.mockRestore(); fetchSpy.mockRestore(); });

const MAIL = { from: 'office@example.com', to: 'person@example.com', subject: 's', text: 't', html: '<p>t <img src="cid:logo@x"></p>' };
const db = { query: async () => [{}] };

// The parts that are attachments, as their headers (unfolded, lower-cased
// names, sorted) and their decoded bytes.
function attachmentParts(raw) {
  const out = [];
  for (const part of raw.split(/\r\n--[^\r\n]+(?:\r\n|$)/)) {
    const cut = part.indexOf('\r\n\r\n');
    if (cut < 0) continue;
    const head = part.slice(0, cut).replace(/\r\n[ \t]+/g, ' ').split('\r\n');
    const headers = {};
    for (const line of head) {
      const m = /^([A-Za-z-]+):\s*(.*)$/.exec(line);
      if (m && /^content-(type|disposition|id|transfer-encoding)$/i.test(m[1])) headers[m[1].toLowerCase()] = m[2];
    }
    if (!headers['content-disposition'] && !headers['content-id']) continue;
    if (/^multipart\//i.test(headers['content-type'] || '')) continue;
    const body = part.slice(cut + 4);
    const bytes = headers['content-transfer-encoding'] === 'base64' ? Buffer.from(body.replace(/\s+/g, ''), 'base64') : Buffer.from(body, 'latin1');
    out.push({ headers, same: bytes.equals(BYTES) });
  }
  return out;
}

const before = async (attachments) => new Promise((resolve, reject) => {
  new MailComposer({ ...MAIL, attachments, disableFileAccess: true }).compile().build((err, message) => (err ? reject(err) : resolve(message.toString('latin1'))));
});
const afterSmtp = async (attachments) => {
  await smtp.sendEmail(db, { ...MAIL, attachments,
    emailRow: { id: 2, email: MAIL.from, smtp_host: 'smtp.example.org', smtp_port: 587, smtp_secure: 0, smtp_user: 'u', smtp_pass: encrypt('placeholder') } });
  return smtpMessages[smtpMessages.length - 1];
};
const afterGmail = async (attachments) => {
  await gmail.sendEmail(db, { ...MAIL, attachments, credential: { id: 77, type: 'oauth2', name: 'Mail' }, emailRow: { id: 1, email: MAIL.from } });
  const call = fetchSpy.mock.calls.find((c) => String(c[0]).includes('googleapis.com'));
  return Buffer.from(JSON.parse(call[1].body).raw, 'base64url').toString('latin1');
};

// [name, the entry for a base address]
const ENTRIES = [
  ['{path}', (b) => ({ path: `${b}/docs/letter.pdf` })],
  ['{href}', (b) => ({ href: `${b}/docs/letter.pdf` })],
  ['{path, cid}', (b) => ({ path: `${b}/img/logo.png`, cid: 'logo@x' })],
  ['{href, cid}', (b) => ({ href: `${b}/img/logo.png`, cid: 'logo@x' })],
  ['{filename: false, path}', (b) => ({ filename: false, path: `${b}/docs/letter.pdf` })],
  ['{filename: false, href, cid}', (b) => ({ filename: false, href: `${b}/img/logo.png`, cid: 'logo@x' })],
  ['{path} with a query', (b) => ({ path: `${b}/docs/scan.jpeg?token=PLACEHOLDER&x=1` })],
  ['{href} with no extension', (b) => ({ href: `${b}/download/12345` })],
  ['{path} ending in a slash', (b) => ({ path: `${b}/docs/` })],
  ['{path} with a type of its own', (b) => ({ path: `${b}/docs/letter.pdf`, contentType: 'text/csv' })],
  ['{href} with a disposition of its own', (b) => ({ href: `${b}/img/logo.png`, contentDisposition: 'inline' })],
  ['{filename, path}', (b) => ({ filename: 'Named File.pdf', path: `${b}/docs/letter.pdf` })],
  ['{filename, href} whose name has another extension', (b) => ({ filename: 'notes.txt', href: `${b}/docs/letter.pdf` })],
];

describe.each([['smtp', afterSmtp], ['gmail', afterGmail]])('%s adapter: a fetched attachment keeps its name, type and place', (_which, after) => {
  test.each(ENTRIES)('%s', async (_name, entry) => {
    const was = attachmentParts(await before([entry(base)]));
    served.length = 0;
    const is = attachmentParts(await after([entry(base)]));
    expect(was).toHaveLength(1);
    expect(was[0].same).toBe(true);
    expect(is).toEqual(was);
    // The adapter fetched it, once; nodemailer fetched nothing.
    expect(served).toHaveLength(1);
  });

  test('several entries keep their order and their own names', async () => {
    const list = () => [ENTRIES[0][1](base), ENTRIES[2][1](base), ENTRIES[7][1](base), ENTRIES[8][1](base)];
    const was = attachmentParts(await before(list()));
    const is = attachmentParts(await after(list()));
    expect(was).toHaveLength(4);
    expect(is).toEqual(was);
  });
});

test('the comparison reads real headers', async () => {
  const [part] = attachmentParts(await before([{ path: `${base}/img/logo.png`, cid: 'logo@x' }]));
  expect(part.headers).toEqual({
    'content-type': 'image/png; name=logo.png', 'content-disposition': 'inline; filename=logo.png',
    'content-id': '<logo@x>', 'content-transfer-encoding': 'base64',
  });
});
