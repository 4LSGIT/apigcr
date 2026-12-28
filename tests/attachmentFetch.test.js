/**
 * An attachment named by its address is fetched by the server, through
 * lib/guardedFetch.js, before the message is built (lib/attachmentFetch.js) —
 * and the mail library is told to fetch nothing itself.
 *
 * The real adapters (services/adapters/email/gmail.js, smtp.js), the real
 * helper and the real nodemailer message builder. Replaced: `fetch` (a stub,
 * so "nothing was fetched" is a count of calls; guardedFetch runs on jest's
 * stand-in transport and judges the host with the production code), the one
 * function that turns a credential into a header, and nodemailer's transport
 * for SMTP (no mail server here). What the guard does on a real connection is
 * tests/guardedFetch.transport.test.js.
 *
 * Hosts and addresses are placeholders. No resolver is asked.
 */
'use strict';

process.env.CREDENTIALS_ENCRYPTION_KEY = process.env.CREDENTIALS_ENCRYPTION_KEY
  || require('crypto').randomBytes(32).toString('hex');

jest.mock('../lib/credentialInjection', () => ({
  ...jest.requireActual('../lib/credentialInjection'),
  buildHeadersForCredential: jest.fn(async () => ({ Authorization: 'Bearer placeholder' })),
}));

const nodemailer = require('nodemailer');
const gmail = require('../services/adapters/email/gmail');
const smtp = require('../services/adapters/email/smtp');
const { encrypt } = require('../lib/credentialCrypto');
const af = require('../lib/attachmentFetch');
const { REFUSED_MESSAGE } = require('../lib/guardedFetch');

const BYTES = Buffer.from('attachment-bytes-0123456789');
const GOOD = 'https://files.example.org/docs/letter.pdf';
const REFUSED = [
  'http://10.0.0.8/a.pdf', 'http://127.0.0.1:8080/a.pdf', 'http://localhost:8080/a.pdf', 'http://169.254.169.254/latest/a',
  'http://[::1]/a.pdf', 'http://[fd00::8]/a.pdf', 'http://2130706433/a.pdf', 'https://192.168.1.4/a.pdf',
];

let fetchSpy, transportSpy, sendMail, signals;
const db = { query: async () => [{}] };
beforeAll(() => { for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation(() => {}); });
afterAll(() => { for (const m of ['log', 'warn', 'error']) console[m].mockRestore(); });
beforeEach(() => {
  signals = [];
  fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
    if (String(url).includes('googleapis.com')) return new Response(JSON.stringify({ id: 'gmail-1', threadId: 't-1' }), { status: 200 });
    signals.push(init && init.signal);
    return new Response(BYTES, { status: 200, headers: { 'content-type': 'application/pdf' } });
  });
  sendMail = jest.fn(async () => ({ messageId: '<m@x>', response: '250 ok', accepted: ['p'], rejected: [] }));
  transportSpy = jest.spyOn(nodemailer, 'createTransport').mockImplementation(() => ({ sendMail }));
});
afterEach(() => { fetchSpy.mockRestore(); transportSpy.mockRestore(); });

const attachmentFetches = () => fetchSpy.mock.calls.map((c) => String(c[0])).filter((u) => !u.includes('googleapis.com'));
const gmailRaw = () => {
  const call = fetchSpy.mock.calls.find((c) => String(c[0]).includes('googleapis.com'));
  return call ? Buffer.from(JSON.parse(call[1].body).raw, 'base64url').toString('utf8') : null;
};
const viaGmail = (over) => gmail.sendEmail(db, {
  from: 'office@example.com', to: 'person@example.com', subject: 's', text: 't',
  credential: { id: 77, type: 'oauth2', name: 'Mail' }, emailRow: { id: 1, email: 'office@example.com' }, ...over,
});
const viaSmtp = (over) => smtp.sendEmail(db, {
  from: 'office@example.com', to: 'person@example.com', subject: 's', text: 't',
  emailRow: { id: 2, email: 'office@example.com', smtp_host: 'smtp.example.org', smtp_port: 587, smtp_secure: 0, smtp_user: 'u', smtp_pass: encrypt('placeholder') },
  ...over,
});
const failure = (p) => p.then(() => null, (e) => e.message);

// Every way an entry can name an address: [name, the options for the address].
const FORMS = [
  ['attachmentUrls, a string', (url) => ({ attachmentUrls: [url] })],
  ['attachmentUrls, {url, name}', (url) => ({ attachmentUrls: [{ url, name: 'named.pdf' }] })],
  ['attachments[].path', (url) => ({ attachments: [{ filename: 'p.pdf', path: url }] })],
  ['attachments[].href', (url) => ({ attachments: [{ filename: 'h.pdf', href: url }] })],
  ['attachments[].href with its own headers', (url) => ({ attachments: [{ filename: 'h.pdf', href: url, httpHeaders: { 'x-a': '1' } }] })],
];

describe.each([['gmail', viaGmail], ['smtp', viaSmtp]])('%s adapter', (which, send) => {
  describe.each(FORMS)('%s', (_form, options) => {
    test.each(REFUSED)('%s — refused: nothing is fetched and nothing is sent', async (url) => {
      const message = await failure(send(options(url)));
      expect(message).toBe(`Attachment fetch network error for ${url}: ${REFUSED_MESSAGE}`);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(sendMail).not.toHaveBeenCalled();
    });

    test('a public address is fetched once, through the guard with a time limit, and its bytes are attached', async () => {
      await send(options(GOOD));
      expect(attachmentFetches()).toEqual([GOOD]);
      expect(signals[0]).toBeInstanceOf(AbortSignal);
      if (which === 'smtp') {
        const [a] = sendMail.mock.calls[0][0].attachments;
        expect(Buffer.isBuffer(a.content) && a.content.equals(BYTES)).toBe(true);
        expect([a.path, a.href, a.httpHeaders]).toEqual([undefined, undefined, undefined]);
      } else {
        expect(gmailRaw()).toContain(BYTES.toString('base64'));
      }
    });
  });

  test('a redirect to a refused address is refused', async () => {
    fetchSpy.mockImplementationOnce(async () => new Response(null, { status: 302, headers: { location: 'http://10.0.0.8/a.pdf' } }));
    const message = await failure(send({ attachments: [{ filename: 'h.pdf', href: GOOD }] }));
    expect(message).toContain(REFUSED_MESSAGE);
    expect(attachmentFetches()).toEqual([GOOD]);
    expect(sendMail).not.toHaveBeenCalled();
  });

  test('bytes given inline and a data: address are left alone', async () => {
    await send({ attachments: [{ filename: 'a.txt', content: 'inline text' }, { filename: 'b.txt', path: 'data:text/plain;base64,aGVsbG8=' }] });
    expect(attachmentFetches()).toEqual([]);
  });
});

describe('nothing is left for the mail library to fetch', () => {
  test('smtp: the transport is made with url access and file access both off', async () => {
    await viaSmtp({ attachmentUrls: [GOOD] });
    expect(transportSpy.mock.calls[0][0]).toEqual(expect.objectContaining({ disableUrlAccess: true, disableFileAccess: true }));
  });

  // A part given as an address is not an attachment, so nothing has turned it
  // into bytes: the builder must refuse it rather than fetch it. The address
  // is a closed local port, so even a builder that tried would reach nothing.
  test('gmail: a body part given as an address fails the send, unfetched', async () => {
    const message = await failure(viaGmail({ html: { href: 'http://127.0.0.1:1/body.html' } }));
    expect(message).toMatch(/MIME compilation failed: Url access rejected/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test('smtp: all attachments fetched by address share one total of 25 MB', async () => {
    const big = Buffer.alloc(13 * 1024 * 1024, 1);
    fetchSpy.mockImplementation(async () => new Response(big, { status: 200 }));
    const message = await failure(viaSmtp({ attachmentUrls: [GOOD, `${GOOD}?2`] }));
    expect(message).toMatch(/exceeds remaining attachment budget of 12\.00 MB/);
    expect(sendMail).not.toHaveBeenCalled();
  });
});

describe('lib/attachmentFetch', () => {
  test('attachmentUrlOf: path first, then href; nothing else is an address', () => {
    expect(af.attachmentUrlOf({ path: GOOD })).toBe(GOOD);
    expect(af.attachmentUrlOf({ href: GOOD })).toBe(GOOD);
    expect(af.attachmentUrlOf({ path: 'HTTP://files.example.org/a', href: GOOD })).toBe('HTTP://files.example.org/a');
    expect(af.attachmentUrlOf({ path: '/tmp/x', href: GOOD })).toBe(GOOD);
    for (const a of [{ path: '/tmp/x' }, { path: 'data:text/plain,hi' }, { href: 'ftp://files.example.org/a' }, { content: 'x' }, {}, null, 'x']) {
      expect(af.attachmentUrlOf(a)).toBeNull();
    }
  });

  test('the limit on one fetch is 60 s; a non-2xx answer and an oversize one fail with their own words', async () => {
    expect(af.ATTACHMENT_FETCH_TIMEOUT_MS).toBe(60000);
    fetchSpy.mockImplementationOnce(async () => new Response('no', { status: 404 }));
    await expect(af.fetchAttachmentToBuffer(GOOD, 100)).rejects.toThrow(`Attachment fetch failed: HTTP 404 for ${GOOD}`);
    fetchSpy.mockImplementationOnce(async () => new Response(BYTES, { status: 200, headers: { 'content-length': '500' } }));
    await expect(af.fetchAttachmentToBuffer(GOOD, 100)).rejects.toThrow(/exceeds remaining attachment budget/);
    fetchSpy.mockImplementationOnce(async () => new Response(BYTES, { status: 200 }));
    await expect(af.fetchAttachmentToBuffer(GOOD, 5)).rejects.toThrow(/exceeds remaining attachment budget .*aborted after/);
    fetchSpy.mockImplementationOnce(async () => new Response(BYTES, { status: 200 }));
    expect((await af.fetchAttachmentToBuffer(GOOD, 100)).equals(BYTES)).toBe(true);
  });
});
