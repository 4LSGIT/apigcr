// tests/sendingDocsLink.test.js
//
// POST /api/compose-docs-message builds the document-upload link on the APP
// host from the app_url setting (docReq is not on the public hosts'
// allowlist), not on a host typed into the code (hosts-routes S3b).
// Auth is stood in; firmConfig is the real module reading APP_URL from env.

jest.mock('../lib/auth.jwtOrApiKey', () => (req, _res, next) => next());

const express = require('express');
const firmConfig = require('../lib/firmConfig');

let server, base;
const post = async (body) => {
  const res = await fetch(base + '/api/compose-docs-message', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return res.json();
};
const setAppUrl = (v) => {
  if (v == null) delete process.env.APP_URL; else process.env.APP_URL = v;
  firmConfig._test({ resetCache: true });
};

beforeAll((done) => {
  const app = express();
  app.use(express.json());
  app.use(require('../routes/api.sending'));
  server = app.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}`; done(); });
});
afterAll((done) => { setAppUrl(null); server.close(done); });

const BODY = { docs: ['Driver license'], send_docs_to: 'portal' };

test('with a case: the link is app_url + /docReq?case=…, in the text, the email text and the email html', async () => {
  setAppUrl('https://app.acme.example/');
  const r = await post({ ...BODY, case_id: 'PVXC1RMM' });
  expect(r.status).toBe('success');
  const link = 'https://app.acme.example/docReq?case=PVXC1RMM';
  expect(r.sms).toContain(`upload portal at ${link} . Thanks!`);
  expect(r.email_text).toContain(`upload portal at ${link} . Thanks!`);
  expect(r.email_html).toContain(link);
  expect(JSON.stringify(r)).not.toContain('4lsg.com/docReq');
});

test('without a case: the bare address is app_url\'s host + /docReq', async () => {
  setAppUrl('https://app.acme.example');
  const r = await post(BODY);
  expect(r.sms).toContain('upload portal at app.acme.example/docReq . Thanks!');
  expect(r.email_text).toContain('upload portal at app.acme.example/docReq . Thanks!');
  expect(JSON.stringify(r)).not.toContain('4lsg.com/docReq');
});

test('no app_url set: the firm\'s app host, as before', async () => {
  setAppUrl(null);
  const r = await post({ ...BODY, case_id: 'A1' });
  expect(r.sms).toContain('upload portal at https://app.4lsg.com/docReq?case=A1 . Thanks!');
});
