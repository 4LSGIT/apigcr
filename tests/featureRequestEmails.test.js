/**
 * routes/api.featureRequests.js — the four emails: the submitter is greeted by
 * lib/staffName goesBy, and everything typed is escaped in the HTML (the text
 * part carries it as typed). The real router on a fake db that THROWS on an
 * unknown statement and returns only the columns a statement selects
 * (tests/helpers/projectedRow.js); only emailService is stubbed.
 */
'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'feature-request-emails';
jest.mock('../services/emailService', () => ({ sendEmail: jest.fn(async () => ({})) }));

const express = require('express');
const jwt = require('jsonwebtoken');
const { sendEmail } = require('../services/emailService');
const { projectedRow } = require('./helpers/projectedRow');

const BAD = '<img src=x>&"q"';
const SAFE = '&lt;img src=x&gt;&amp;&quot;q&quot;';
const user = (over) => ({ user_name: 'Fred Ross', user_fname: 'Fred', user_lname: 'Ross', user_title: null, user_pname: null, user_name_style: null, ...over });
let who; let server; let base;

const db = { query: async (sql) => {
  const s = String(sql).replace(/\s+/g, ' ').trim();
  if (/^INSERT INTO jwt_api_audit_log/.test(s)) return [{ insertId: 1 }];   // lib/auth.jwtOrApiKey
  if (/^INSERT INTO feature_request/.test(s)) return [{ insertId: 1 }];
  if (/^UPDATE feature_requests/.test(s)) return [{ affectedRows: 1 }];
  if (/^SELECT user_name FROM users/.test(s)) return [[{ user_name: BAD }]];
  if (/^SELECT fr\.\*, u\.email AS submitter_email, .*user_name_style FROM feature_requests/.test(s)) {
    // only the columns the statement selects: a dropped name column greets by the first name, and fails below
    return [[projectedRow(s, { fr: { id: 1, type: 'feature', title: BAD, stage: 'planning', status_note: null, progress: 0 }, u: { ...who, email: 'f@x.test' } })]];
  }
  throw new Error('unrouted: ' + s.slice(0, 100));
} };

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.db = db; next(); });
  app.use(require('../routes/api.featureRequests'));
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}/api/feature-requests`;
});
afterAll(() => new Promise((r) => server.close(r)));
beforeEach(() => { sendEmail.mockClear(); who = user(); jest.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => { const own = console.error.mock.calls.map((c) => c.join(' ')); jest.restoreAllMocks(); expect(own).toEqual([]); });

async function mail(method, url, body, roles = ['staff']) {
  const token = jwt.sign({ sub: '6', username: 'u6', user_auth: 'authorized', roles, aud: 'staff' }, process.env.JWT_SECRET);
  const r = await fetch(base + url, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  expect(r.status).toBeLessThan(300);
  for (let i = 0; i < 100 && !sendEmail.mock.calls.length; i++) await new Promise((x) => setTimeout(x, 10));
  expect(sendEmail).toHaveBeenCalledTimes(1);
  return sendEmail.mock.calls[0][1];
}
const SU = ['su'];

test.each([
  ['nothing set', {}, 'Fred'],
  ['formal', { user_title: 'Lord', user_name_style: 'formal' }, 'Lord Ross'],
  ['full', { user_name_style: 'full' }, 'Fred Ross'],
  ['preferred', { user_pname: 'Freddie', user_name_style: 'preferred' }, 'Freddie'],
  ['no first name: the display name', { user_fname: null, user_name: 'F. Ross' }, 'F. Ross'],
  ['no user', { user_name: null, user_fname: null, user_lname: null }, 'there'],
])('update and reply greet by goesBy: %s', async (_n, over, name) => {
  who = user(over);
  const up = await mail('PATCH', '/1', { stage: 'planning' }, SU);
  expect(up.text).toContain(`Hi ${name},`);
  expect(up.html).toContain(`Hi <strong>${name}</strong>,`);
  sendEmail.mockClear();
  const re = await mail('POST', '/1/comments', { comment: 'ok' }, SU);
  expect(re.text).toContain(`Hi ${name},`);
  expect(re.html).toContain(`Hi <strong>${name}</strong>,`);
});

test('all four emails escape what was typed, in the HTML only', async () => {
  who = user({ user_pname: BAD, user_name_style: 'preferred' });
  for (const [method, url, body, roles] of [
    ['POST', '', { title: BAD, description: `${BAD}\nline 2` }],
    ['POST', '/1/comments', { comment: `${BAD}\nline 2` }],
    ['POST', '/1/comments', { comment: `${BAD}\nline 2` }, SU],
    ['PATCH', '/1', { stage: 'planning', status_note: BAD }, SU],
  ]) {
    sendEmail.mockClear();
    const m = await mail(method, url, body, roles);
    expect(m.html).not.toContain('<img');
    expect(m.html).toContain(SAFE);
    if (method === 'POST') expect(m.html).toContain(`${SAFE}<br>line 2`);
    expect(m.text).toContain(BAD);
  }
});
