// tests/smtpAdapter.timeouts.test.js
//
// services/adapters/email/smtp.js gives up on a mail server that does not
// answer. The real nodemailer talks to real local sockets here: one server that
// accepts and never says a word, one that greets and then goes silent. Only
// credentialCrypto is mocked. Every wait is bounded by the test's own timeout.

'use strict';

jest.mock('../lib/credentialCrypto', () => ({
  isEncrypted: () => true,
  decrypt:     () => 'pw',
}));

const net = require('net');
const nodemailer = require('nodemailer');
const smtp = require('../services/adapters/email/smtp');

const DEFAULTS = { ...smtp.limits };
let server;
let sockets;

/** A server on a free port that writes `greeting` (or nothing), then stays silent. */
async function silentServer(greeting) {
  sockets = [];
  server = net.createServer((s) => {
    sockets.push(s);
    s.on('error', () => {});
    if (greeting) s.write(greeting);
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  return server.address().port;
}

function send(port) {
  const inserts = [];
  const db = { query: (sql, params) => { inserts.push(params); return Promise.resolve([{}]); } };
  const p = smtp.sendEmail(db, {
    from: 'a@firm.test', to: 'b@firm.test', subject: 's', text: 't',
    emailRow: { id: 1, smtp_host: '127.0.0.1', smtp_port: port, smtp_secure: 0, smtp_user: 'a', smtp_pass: 'x' },
  });
  return { p, inserts };
}

afterEach(async () => {
  jest.restoreAllMocks();
  Object.assign(smtp.limits, DEFAULTS);
  if (server) {
    sockets.forEach((s) => s.destroy());
    await new Promise((r) => { server.close(r); });
    server = null;
  }
});

test('the limits: 20 s to connect, 15 s for the greeting, 2 min of silence, and all three reach nodemailer', async () => {
  expect(DEFAULTS).toEqual({ connectionTimeoutMs: 20000, greetingTimeoutMs: 15000, socketTimeoutMs: 120000 });
  const spy = jest.spyOn(nodemailer, 'createTransport').mockReturnValue({ sendMail: async () => ({ messageId: '<m>' }) });
  await send(1).p;
  expect(spy.mock.calls[0][0]).toMatchObject({ connectionTimeout: 20000, greetingTimeout: 15000, socketTimeout: 120000 });
});

test('a server that accepts and never greets: the send fails at the connection limit and is logged FAILED', async () => {
  const port = await silentServer(null);
  smtp.limits.connectionTimeoutMs = 200;
  const { p, inserts } = send(port);
  await expect(p).rejects.toMatchObject({ code: 'ETIMEDOUT' });
  expect(inserts[0][0]).toMatch(/^FAILED-/);
}, 4000);

test('the greeting limit applies on its own', async () => {
  const port = await silentServer(null);
  smtp.limits.greetingTimeoutMs = 200;
  await expect(send(port).p).rejects.toMatchObject({ code: 'ETIMEDOUT' });
}, 4000);

test('a server that greets and then goes silent: the socket limit ends the send', async () => {
  const port = await silentServer('220 mail.firm.test ESMTP\r\n');
  smtp.limits.socketTimeoutMs = 200;
  await expect(send(port).p).rejects.toMatchObject({ code: 'ETIMEDOUT' });
}, 4000);
