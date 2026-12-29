/**
 * The settings statement of GET /api/firm-data, lifted from the route's source
 * and run on a real engine: it returns the fe- rows and exactly the two named
 * settings the shell is sent beside them (firm_email, manage_fallback_url) —
 * no other setting, and no key that merely looks like one of them.
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_firmdata_test npx jest tests/firmDataClientText.mysql.test.js
 * Builds and drops its own `app_settings` in that database.
 */
const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
const { checkTwinUrl } = require('./helpers/twinUrl');

const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[firmDataClientText.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const suite = TWIN.ok ? describe : describe.skip;

suite('the firm-data settings statement on the real engine', () => {
  let conn;
  beforeAll(async () => {
    conn = await mysql.createConnection({ ...TWIN.config, timezone: 'Z' });
    await conn.query('DROP TABLE IF EXISTS `app_settings`');
    await conn.query('CREATE TABLE `app_settings` (`key` varchar(100) NOT NULL, `value` text, PRIMARY KEY (`key`))');
    await conn.query('INSERT INTO app_settings (`key`, `value`) VALUES ?', [[
      ['fe-firm_phone', '5555550100'], ['fe-x', '1'], ['firm_email', 'office@firm.example'], ['manage_fallback_url', '{"url":"https://firm.example/b/x"}'],
      ['feature_flag', '1'], ['fe_underscore', '1'], ['firm_email2', 'x'], ['firm_docs_email', 'x'], ['manage_fallback_url_old', 'x'],
      ['manage_cancel_template', 'x'], ['jwt_secret_like', 'x'], ['FIRM_EMAIL_X', 'x'],
    ]]);
  });
  afterAll(async () => {
    if (!conn) return;
    await conn.query('DROP TABLE IF EXISTS `app_settings`');
    await conn.end();
  });

  test('the fe- rows and the two named settings, nothing else', async () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'routes', 'api.firmData.js'), 'utf8');
    const m = /"(SELECT `key`, `value` FROM app_settings WHERE [^"\n]+)"/.exec(src);
    expect(m).not.toBeNull();
    const [got] = await conn.query(m[1]);
    expect(got.map((r) => r.key).sort()).toEqual(['fe-firm_phone', 'fe-x', 'firm_email', 'manage_fallback_url']);
  });
});
