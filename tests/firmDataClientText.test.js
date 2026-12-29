/**
 * GET /api/firm-data sends two firm settings the shell writes into text for
 * clients (general-CRM, client-facing defects 3): firmEmail (setting firm_email)
 * and rebookUrl (the url of manage_fallback_url). Each is null unless plain, and
 * neither appears inside `settings`, which holds only the fe- rows.
 *
 * The database is a stub that hands back the rows given, so the statement's own
 * predicate is run on a real engine in tests/firmDataClientText.mysql.test.js.
 */
process.env.JWT_SECRET = 'firm-data-client-text-test-secret';

const express = require('express');
const jwt = require('jsonwebtoken');
const { seedPublicHosts } = require('./helpers/publicHostsSeed');

let rows = [];
let server;
beforeAll(async () => {
  seedPublicHosts('firm.example');
  const app = express();
  app.use((req, _res, next) => {
    req.db = { query: async (sql) => {
      if (/jwt_api_audit_log/.test(sql)) return [{ affectedRows: 1 }];
      if (/SELECT \* FROM users WHERE user = \?/.test(sql)) return [[{ user: 9, user_name: 'U', roles: 'staff' }]];
      if (/FROM app_settings WHERE `key` LIKE 'fe-%'/.test(sql)) return [rows];
      return [[]];
    } };
    next();
  });
  app.use(require('../routes/api.firmData'));
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
});
afterAll(async () => { server.closeAllConnections(); await new Promise((r) => server.close(r)); });

async function get(settingsRows) {
  rows = settingsRows;
  jest.spyOn(console, 'error').mockImplementation(() => {});
  const auth = 'Bearer ' + jwt.sign({ sub: 9, username: 'u9', user_type: 1, user_auth: 'authorized', roles: ['staff'], aud: 'staff' },
    process.env.JWT_SECRET, { expiresIn: '5m' });
  const r = await fetch(`http://127.0.0.1:${server.address().port}/api/firm-data`, { headers: { authorization: auth } });
  jest.restoreAllMocks();
  const body = await r.json();
  expect(r.status).toBe(200);
  return body;
}
const row = (key, value) => ({ key, value });

test('both are sent under their own names; settings holds only the fe- rows', async () => {
  const b = await get([
    row('fe-firm_phone', '5555550100'), row('firm_email', ' office@firm.example '),
    row('manage_fallback_url', '{"url":"https://firm.example/book/intake","button_text":"Book a new time"}'),
  ]);
  expect(b.firmEmail).toBe('office@firm.example');
  expect(b.rebookUrl).toBe('https://firm.example/book/intake');
  expect(Object.keys(b.settings).sort()).toEqual(['firm_phone', 'trustees']);
  expect(JSON.stringify(b.settings)).not.toMatch(/office@|book\/intake/);
});

test('a firm with neither row gets null for both', async () => {
  const b = await get([row('fe-firm_phone', '5555550100')]);
  expect([b.firmEmail, b.rebookUrl]).toEqual([null, null]);
  expect('firmEmail' in b && 'rebookUrl' in b).toBe(true);
});

test.each([
  [''], ['   '], [null], ['office'], ['office@firm'], ['a b@firm.example'], ['office@firm.example, other@firm.example'],
  ['"><img src=x>@firm.example'], ['office@firm.example"><script>'], ['office@firm.example?subject=x'], ['Office <office@firm.example>'],
])('firm_email %j is not a plain address: null', async (v) => {
  expect((await get([row('firm_email', v)])).firmEmail).toBeNull();
});

test.each([
  ['{"url":"https://firm.example/b/x?y=1&z=2"}', 'https://firm.example/b/x?y=1&z=2'],
  ['{"url":"  http://firm.example/b/x  "}', 'http://firm.example/b/x'],
  ['{"url":"https://firm.example/a b\\"c"}', 'https://firm.example/a%20b%22c'],          // as the parser writes it
  [{ url: 'https://firm.example/b/x' }, 'https://firm.example/b/x'],                      // a driver that parsed the JSON
])('manage_fallback_url %j gives %s', async (v, want) => {
  expect((await get([row('manage_fallback_url', v)])).rebookUrl).toBe(want);
});

test.each([
  [''], [null], ['https://firm.example/b/x'], ['not json'], ['{}'], ['{"url":""}'], ['{"url":9}'], ['{"url":["https://x.example"]}'], ['[]'], ['null'], ['"https://x.example"'],
  ['{"url":"javascript:alert(1)"}'], ['{"url":"/book/x"}'], ['{"url":"ftp://firm.example/x"}'], ['{"url":"mailto:a@b.example"}'],
  ['{"url":"https://"}'], [JSON.stringify({ url: 'https://firm.example/' + 'a'.repeat(500) })],
])('manage_fallback_url %j is not a usable link: null', async (v) => {
  expect((await get([row('manage_fallback_url', v)])).rebookUrl).toBeNull();
});
