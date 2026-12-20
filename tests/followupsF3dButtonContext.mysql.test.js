// tests/followupsF3dButtonContext.mysql.test.js
//
/**
 * Follow-ups F3d — scripts/followupsF3dButtonContext.js on a REAL MySQL engine: the one-off backfill of
 * cta_links.context_html on digest buttons minted before F3c. Links are minted through the real
 * services/followupDigestService.mintButtons (then context_html is set back to NULL, as a pre-F3c
 * mint left it), the script fills them from the real read model (followupListService.rowById) and the
 * real buttonContext, and a filled link is clicked through the REAL public CTA routes
 * (routes/ctaActions.js) whose plan is the REAL followup_digest_action.
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 * Its OWN *_test DB (it drops and rebuilds every table it touches):
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_followups_f3d_test npx jest tests/followupsF3dButtonContext.mysql.test.js --runInBand
 * Server: UTC (--default-time-zone=+00:00), production sql_mode (no STRICT).
 *
 * MOCKED: lib/alerting's alert. STUBBED by jest.spyOn: emailService.sendEmail (never a real send).
 * The script and the modules it calls are not mocked. Clock: the real one (the links expire 4 days on).
 *
 * Fixture data is synthetic: 202-555 numbers, example.com addresses, made-up names. No captured row.
 */
'use strict';

process.env.FIRM_TIMEZONE = 'America/Detroit';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-followups-f3d';
jest.mock('../lib/alerting', () => ({ ...jest.requireActual('../lib/alerting'), alert: jest.fn(async () => ({ ok: true })) }));

const http = require('http');
const path = require('path');
const { spawnSync } = require('child_process');
const express = require('express');
const mysql = require('mysql2/promise');
const { DateTime } = require('luxon');
const { schemaFor } = require('./helpers/commsArchiveSchema');
const { withTransaction } = require('../lib/withTransaction');

const { checkTwinUrl, vettedUrl, httpUrl } = require('./helpers/twinUrl');

// The URL is judged ONCE, here, by tests/helpers/twinUrl.js checkTwinUrl()
// (an explicit port that is not 3306, no socket path, a *_test database);
// refused, the suite is skipped — no hook runs, nothing connects. Every
// connection is built from TWIN.config, never from the URL, and the script's
// CLI is handed vettedUrl(TWIN.config), never the environment value. The
// script's own rule, a LOCAL server, is on the gate too (and the script still
// applies its assertTestUrl, below, before anything is created).
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[followupsF3dButtonContext.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const LOCAL = ['127.0.0.1', 'localhost'];
if (TWIN.ok && !LOCAL.includes(TWIN.config.host)) {
  console.warn(`[followupsF3dButtonContext.mysql] host ${TWIN.config.host} is not local — the suite is skipped, nothing connected`);
}
const d = TWIN.ok && LOCAL.includes(TWIN.config.host) ? describe : describe.skip;
jest.setTimeout(60_000);

const SCRIPT = path.join(__dirname, '..', 'scripts', 'followupsF3dButtonContext.js');
const TABLES = ['followup_items', 'followup_events', 'followup_digests', 'contacts', 'contact_phones', 'contact_emails', 'cases', 'users',
  'events', 'app_settings', 'scheduled_jobs', 'email_credentials', 'system_alerts', 'cta_links', 'cta_executions', 'log',
  'jwt_api_audit_log', 'api_keys', 'case_relate', 'tasks',
  'workflows', 'workflow_steps', 'workflow_executions', 'workflow_execution_steps'];
const SETTINGS = { followup_digest_enabled: '1', followup_digest_subject: 'Follow-ups', app_url: 'https://app.example.com',
  email_automations: 'automations@4lsg.com', email_domains: '@4lsg.com' };
const FIRM_TZ = 'America/Detroit';

let pool, conn, server, base, svc, firmConfig, list, script, ipSeq = 0, IP;
const q = async (sql, p) => (await pool.query(sql, p))[0];

async function user(id, { roles = 'staff', fname = `User${id}` } = {}) {
  await q(`INSERT INTO users (user, username, user_name, user_fname, user_lname, user_initials, user_auth, roles, ringcentral, email,
             followup_digest_on, followup_digest_days, followup_digest_time)
           VALUES (?, ?, ?, ?, 'Test', 'UT', 'authorized', ?, 0, ?, 1, 'Thursday', '18:00:00')`,
  [id, `u${id}`, `${fname} Test`, fname, roles, `u${id}@4lsg.com`]);
}
async function item({ party = `phone:20255501${String(10 + (++ipSeq % 80)).padStart(2, '0')}`, contact = null, state = 'open',
  category = 'client', want = 'Wants a call back.', closeReason = null } = {}) {
  const r = await q(
    `INSERT INTO followup_items (party_key, contact_id, state, opened_at, last_inbound_at, channels, inbound_count,
       category, want, suggested_action, priority, owner_user_id, closed_at, close_reason, snooze_until)
     VALUES (?, ?, ?, '2026-12-01 15:00:00', '2026-12-01 15:00:00', 'sms', 1, ?, ?, 'Call back.', 'normal', 1,
       IF(? IN ('open', 'snoozed'), NULL, UTC_TIMESTAMP()), ?, IF(? = 'snoozed', UTC_TIMESTAMP() + INTERVAL 2 DAY, NULL))`,
    [party, contact, state, category, want, state, closeReason, state]);
  return r.insertId;
}

/** As a pre-F3c tick left it: a ledger row (state, shown.buttons) and one link per item, context_html NULL. */
async function mintFor(ids, { state = 'sent', forUser = 1, day = 0 } = {}) {
  const date = DateTime.now().setZone(FIRM_TZ).minus({ days: day }).toISODate();
  const sh = { due_soon: [], new: [], open: ids, unknown_no_message: { count: 0, ids: [] } };
  const r = await q("INSERT INTO followup_digests (user_id, digest_date, state, claimed_at, shown) VALUES (?, ?, ?, UTC_TIMESTAMP(), ?)",
    [forUser, date, state, JSON.stringify(sh)]);
  const rows = [];
  for (const id of ids) rows.push(await list.rowById(pool, id));
  const links = await svc.mintButtons(pool, { digestId: r.insertId, user: { user: forUser }, g: { due_soon: [], new: [], open: rows }, now: new Date() });
  expect(links.size).toBe(ids.length);
  await q('UPDATE followup_digests SET shown = ? WHERE id = ?',
    [JSON.stringify({ ...sh, buttons: Object.fromEntries([...links].map(([id, b]) => [String(id), b.cta_id])) }), r.insertId]);
  await q('UPDATE cta_links SET context_html = NULL WHERE id IN (?)', [[...links.values()].map((b) => b.cta_id)]);
  return { digestId: r.insertId, links };
}
const linkOf = async (id) => (await q('SELECT * FROM cta_links WHERE id = ?', [id]))[0];
const ctxOf = async (id) => (await linkOf(id)).context_html;

/** Every table the script could touch, as JSON (key order fixed by the SELECT). */
async function snapshot() {
  const out = {};
  for (const t of ['cta_links', 'cta_executions', 'followup_items', 'followup_events', 'followup_digests']) out[t] = JSON.stringify(await q(`SELECT * FROM \`${t}\` ORDER BY 1`));
  return out;
}
const quiet = { log: () => {} };

async function reset() {
  for (const t of TABLES) await q(`TRUNCATE TABLE \`${t}\``);
  for (const [k, v] of Object.entries(SETTINGS)) await q('INSERT INTO app_settings (`key`, `value`) VALUES (?, ?)', [k, v]);
  firmConfig._test({ resetCache: true });
  await user(1, { fname: 'Avery' });
  await user(6, { roles: 'it,admin,su' });
  IP = `198.51.100.${(++ipSeq % 250) + 1}`;
}
function req(p, { method = 'GET', form, headers = {} } = {}) {
  const h = { 'x-forwarded-for': `203.0.113.7, ${IP}`, ...headers };
  let body;
  if (form) { h['content-type'] = 'application/x-www-form-urlencoded'; body = new URLSearchParams(form).toString(); }
  return fetch(base + p, { method, headers: h, body, redirect: 'manual' });
}
const pathOf = (url) => httpUrl(url).pathname;
const tokenOf = (url) => /\/c\/([A-Za-z0-9_-]+)\//.exec(url)[1];

d('followupsF3dButtonContext — real engine', () => {
  beforeAll(async () => {
    script = require('../scripts/followupsF3dButtonContext');
    script.assertTestUrl(vettedUrl(TWIN.config));   // a local *_test DB off 3306 — before anything is created or dropped (3306 is production here)
    const { database: dbName, ...noDatabase } = TWIN.config;
    const root = await mysql.createConnection(noDatabase);
    await root.query(`CREATE DATABASE IF NOT EXISTS \`${dbName}\``);
    await root.end();
    pool = mysql.createPool({ ...TWIN.config, timezone: 'Z', connectionLimit: 10 });
    pool.withTransaction = (fn, opts) => withTransaction(pool, fn, opts);
    await q('SET FOREIGN_KEY_CHECKS = 0');
    for (const t of TABLES) await q(`DROP TABLE IF EXISTS \`${t}\``);
    const { creates, alters } = schemaFor(TABLES);
    if (creates.length !== TABLES.length) throw new Error(`schemaFor found ${creates.length} of ${TABLES.length} tables`);
    for (const s of creates) await q(s);
    for (const s of alters) await q(s);
    firmConfig = require('../lib/firmConfig');
    firmConfig._test({ db: pool, resetCache: true });
    svc = require('../services/followupDigestService');
    list = require('../services/followupListService');
    jest.spyOn(require('../services/emailService'), 'sendEmail').mockImplementation(async () => ({ ok: true }));
    conn = await mysql.createConnection({ ...TWIN.config, timezone: 'Z' });   // the script's ONE connection
    const app = express();
    app.use(express.json());
    app.use(express.urlencoded({ extended: true }));
    app.use((r, _res, next) => { r.db = pool; next(); });
    app.use(require('../routes/ctaActions'));
    server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => {
    if (server) { if (server.closeAllConnections) server.closeAllConnections(); await new Promise((r) => server.close(r)); }
    if (conn) await conn.end();
    if (pool) await pool.end();
  });
  beforeEach(() => reset());

  test('CHECK writes nothing and names the plan; --apply fills each live link with the service\'s own buttonContext of the item NOW, one column only; a rerun is a no-op', async () => {
    const a = await item({ party: 'contact:101', contact: 101, want: 'Pat wants the plan.' });
    await q("INSERT INTO contacts (contact_id, contact_name, contact_type) VALUES (101, 'Pat Doe', 'Client')");
    const b = await item({ state: 'snoozed', want: 'Sam needs the 341 date.' });
    const { digestId, links } = await mintFor([a, b]);
    await q("UPDATE followup_items SET want = 'Pat now wants the payment plan.' WHERE id = ?", [a]);   // changed since the mail: NOW is what fills

    const before = await snapshot();
    const out = [];
    const chk = await script.run(conn, { log: (s) => out.push(s) });
    expect(await snapshot()).toEqual(before);
    expect(chk).toMatchObject({ ok: true, filled: 0 });
    expect(chk.entries.map((e) => [e.digest_id, e.item_id, e.outcome])).toEqual([[digestId, a, 'fill'], [digestId, b, 'fill']]);
    expect(out.join('\n')).toMatch(/recorded links: 2 — fill 2/);
    expect(out[out.length - 1]).toBe('\nGO — CHECK passed, nothing written. --apply fills context_html on 2 link(s). Next: node scripts/followupsF3dButtonContext.js --apply');

    const app = await script.run(conn, { apply: true, log: (s) => out.push(s) });
    expect(app).toMatchObject({ ok: true, filled: 2, raced: 0 });
    expect(out[out.length - 1]).toBe('\nGO — filled 2 link(s); nothing else written.');
    for (const id of [a, b]) {
      const want = svc.buttonContext(await list.rowById(pool, id));
      expect(await ctxOf(links.get(id).cta_id)).toBe(want);
    }
    expect(await ctxOf(links.get(a).cta_id)).toContain('Pat now wants the payment plan.');
    // Only context_html changed: every other column of every link, and every other table, as before.
    const after = await snapshot();
    const strip = (s) => JSON.parse(s).map(({ context_html, ...rest }) => rest);
    expect(strip(after.cta_links)).toEqual(strip(before.cta_links));
    for (const t of ['cta_executions', 'followup_items', 'followup_events', 'followup_digests']) expect([t, after[t]]).toEqual([t, before[t]]);
    // The session the script ran on held the low lock waits.
    const [[s]] = await conn.query('SELECT @@SESSION.innodb_lock_wait_timeout AS i, @@SESSION.lock_wait_timeout AS l');
    expect([Number(s.i), Number(s.l)]).toEqual([5, 5]);

    const again = await script.run(conn, { apply: true, log: (x) => out.push(x) });
    expect(again).toMatchObject({ ok: true, filled: 0 });
    expect(again.entries.map((e) => e.outcome)).toEqual(['filled', 'filled']);
    expect(out[out.length - 1]).toBe('\nGO — nothing to fill.');
    expect(await snapshot()).toEqual(after);
  });

  test('every refused shape is left alone and counted: used, expired, disabled, cancelled, a workflow mint, a claim count without a used status, already filled; a digest not sent; an item gone, closed, merged, dismissed or personal', async () => {
    const ids = {};
    for (const k of ['used', 'expired', 'disabled', 'cancelled', 'workflow', 'counted', 'filled',
      'gone', 'closed', 'merged', 'dismissed', 'personal', 'ok']) ids[k] = await item({ want: `item ${k}` });
    const order = Object.keys(ids);
    const { links } = await mintFor(order.map((k) => ids[k]));
    const L = (k) => links.get(ids[k]).cta_id;
    await q("UPDATE cta_links SET status = 'used', uses_count = 1 WHERE id = ?", [L('used')]);
    await q('UPDATE cta_links SET expires_at = UTC_TIMESTAMP() - INTERVAL 1 MINUTE WHERE id = ?', [L('expired')]);
    await q("UPDATE cta_links SET status = 'disabled' WHERE id = ?", [L('disabled')]);
    await q("UPDATE cta_links SET status = 'cancelled' WHERE id = ?", [L('cancelled')]);
    await q("UPDATE cta_links SET mint_source = 'workflow' WHERE id = ?", [L('workflow')]);
    await q('UPDATE cta_links SET uses_count = 1 WHERE id = ?', [L('counted')]);
    await q("UPDATE cta_links SET context_html = '<div>kept</div>' WHERE id = ?", [L('filled')]);
    await q('DELETE FROM followup_items WHERE id = ?', [ids.gone]);
    await q("UPDATE followup_items SET state = 'done', close_reason = 'manual', closed_at = UTC_TIMESTAMP() WHERE id = ?", [ids.closed]);
    await q("UPDATE followup_items SET state = 'done', close_reason = 'merged', closed_at = UTC_TIMESTAMP() WHERE id = ?", [ids.merged]);
    await q("UPDATE followup_items SET state = 'dismissed', close_reason = 'dismissed', closed_at = UTC_TIMESTAMP() WHERE id = ?", [ids.dismissed]);
    await q("UPDATE followup_items SET category = 'personal' WHERE id = ?", [ids.personal]);
    // A digest in every other state, its link live and empty: never read.
    const others = [];
    for (const [n, st] of ['claimed', 'failed', 'unsure', 'closed', 'empty'].entries()) {
      const it = await item({ want: `digest ${st}` });
      const m = await mintFor([it], { state: st, day: n + 1 });
      others.push(m.links.get(it).cta_id);
    }
    const before = await snapshot();
    const r = await script.run(conn, { apply: true, log: () => {} });
    expect(r).toMatchObject({ ok: true, filled: 1 });
    const keyOf = new Map(order.map((k) => [ids[k], k]));
    expect(r.entries.filter((e) => keyOf.has(e.item_id)).map((e) => [keyOf.get(e.item_id), e.outcome])).toEqual([
      ['used', 'not_live'], ['expired', 'not_live'], ['disabled', 'not_live'], ['cancelled', 'not_live'], ['workflow', 'not_live'],
      ['counted', 'not_live'], ['filled', 'filled'],
      ['gone', 'gone'], ['closed', 'closed'], ['merged', 'closed'], ['dismissed', 'closed'], ['personal', 'personal'], ['ok', 'fill'],
    ]);
    const after = await snapshot();
    const changed = JSON.parse(after.cta_links).filter((l, i) => JSON.stringify(l) !== JSON.stringify(JSON.parse(before.cta_links)[i]));
    expect(changed.map((l) => Number(l.id))).toEqual([L('ok')]);
    expect(await ctxOf(L('filled'))).toBe('<div>kept</div>');
    for (const id of others) expect(await ctxOf(id)).toBeNull();
  });

  test('a link that changes between the read and the write is left alone: spent, or filled by someone else — counted, the end state checked', async () => {
    const a = await item({ want: 'spent mid-run' });
    const b = await item({ want: 'filled mid-run' });
    const c = await item({ want: 'plain' });
    const { links } = await mintFor([a, b, c]);
    let fired = false;
    const racing = {
      query: async (sql, p) => {
        if (!fired && /^UPDATE cta_links SET context_html/.test(sql)) {
          fired = true;
          await q("UPDATE cta_links SET status = 'used', uses_count = 1 WHERE id = ?", [links.get(a).cta_id]);
          await q("UPDATE cta_links SET context_html = '<div>theirs</div>' WHERE id = ?", [links.get(b).cta_id]);
        }
        return conn.query(sql, p);
      },
    };
    const out = [];
    const r = await script.run(racing, { apply: true, log: (s) => out.push(s) });
    expect(r).toMatchObject({ ok: true, filled: 1, raced: 2 });
    expect(out[out.length - 1]).toBe('\nGO — filled 1 link(s); 2 changed since the read and were left alone (rerun to re-plan); nothing else written.');
    expect(await ctxOf(links.get(a).cta_id)).toBeNull();
    expect(await ctxOf(links.get(b).cta_id)).toBe('<div>theirs</div>');
    expect(await ctxOf(links.get(c).cta_id)).toBe(svc.buttonContext(await list.rowById(pool, c)));
  });

  test('the re-read after the write is a check: a link this run wrote that does not hold the plan is a NO-GO (thrown), not a GO', async () => {
    const a = await item({ want: 'overwritten after our write' });
    const { links } = await mintFor([a]);
    const clobbering = {
      query: async (sql, p) => {
        if (/^SELECT id, context_html FROM cta_links/.test(sql)) await q("UPDATE cta_links SET context_html = '<div>other</div>' WHERE id = ?", [links.get(a).cta_id]);
        return conn.query(sql, p);
      },
    };
    const out = [];
    const r = await script.run(clobbering, { apply: true, log: (x) => out.push(x) });
    expect(r).toMatchObject({ ok: false, filled: 1, mismatched: [links.get(a).cta_id] });
    expect(out[out.length - 1]).toBe(`\nNO-GO — this run wrote 1 link(s), but link(s) ${links.get(a).cta_id} do not hold what was written: they need a look. A rerun will not fix them — it counts them as filled.`);
  });

  test('a failure during --apply is a NO-GO that says how many links this run had already written, and which', async () => {
    const a = await item({ want: 'first' });
    const b = await item({ want: 'second' });
    const { links } = await mintFor([a, b]);
    let n = 0;
    const failing = {
      query: async (sql, p) => {
        if (/^UPDATE cta_links SET context_html/.test(sql) && ++n === 2) throw new Error('Lock wait timeout exceeded; try restarting transaction');
        return conn.query(sql, p);
      },
    };
    const out = [];
    const r = await script.run(failing, { apply: true, log: (x) => out.push(x) });
    expect(r).toMatchObject({ ok: false, filled: 1 });
    expect(out[out.length - 1]).toBe(`\nLock wait timeout exceeded; try restarting transaction\n\nNO-GO — stopped after this run wrote 1 link(s) (${links.get(a).cta_id}). Rerun to resume: a filled link is left alone.`);
    expect(await ctxOf(links.get(b).cta_id)).toBeNull();
    const again = await script.run(conn, { apply: true, log: () => {} });   // the rerun resumes
    expect(again).toMatchObject({ ok: true, filled: 1 });
    expect(again.entries.map((e) => e.outcome)).toEqual(['filled', 'fill']);
  });

  test('a recorded link of another name is an anomaly: NO-GO naming it, nothing written — in CHECK and --apply', async () => {
    const a = await item({ want: 'renamed' });
    const b = await item({ want: 'fine' });
    const { links } = await mintFor([a, b]);
    await q("UPDATE cta_links SET name = 'followup 999 digest 1' WHERE id = ?", [links.get(a).cta_id]);
    const before = await snapshot();
    for (const apply of [false, true]) {
      const out = [];
      const r = await script.run(conn, { apply, log: (x) => out.push(x) });
      expect(r).toMatchObject({ ok: false, filled: 0 });
      expect(r.entries.map((e) => e.outcome)).toEqual(['wrong_name', 'fill']);
      expect(out[out.length - 1]).toBe(`\nNO-GO — 1 recorded link(s) the digest could not have recorded; wrong name: ${links.get(a).cta_id}. Nothing written. Fred rules on these before any --apply.`);
      expect(await snapshot()).toEqual(before);
    }
  });

  test('a recorded link with no row is an anomaly: NO-GO naming it, nothing written — in CHECK and --apply', async () => {
    const a = await item({ want: 'deleted link' });
    const b = await item({ want: 'fine' });
    const { links } = await mintFor([a, b]);
    await q('DELETE FROM cta_links WHERE id = ?', [links.get(a).cta_id]);
    const before = await snapshot();
    for (const apply of [false, true]) {
      const out = [];
      const r = await script.run(conn, { apply, log: (x) => out.push(x) });
      expect(r).toMatchObject({ ok: false, filled: 0 });
      expect(r.entries.map((e) => e.outcome)).toEqual(['missing_link', 'fill']);
      expect(out[out.length - 1]).toBe(`\nNO-GO — 1 recorded link(s) the digest could not have recorded; missing: ${links.get(a).cta_id}. Nothing written. Fred rules on these before any --apply.`);
      expect(await snapshot()).toEqual(before);
    }
  });

  test('a filled link still acts through the real /c/ routes: the landing and confirm pages show the item, escaped; the click closes it; the spent page shows the prompt only', async () => {
    const a = await item({ party: 'contact:102', contact: 102, want: '</div><script>alert(1)</script><a href="javascript:x">[[1.output.message]]</a> {{contacts.contact_ssn}}' });
    await q("INSERT INTO contacts (contact_id, contact_name, contact_type) VALUES (102, ?, 'Client')", ['<img src=x onerror=alert(2)>Pat']);
    const { links } = await mintFor([a]);
    const u = links.get(a);
    await script.run(conn, { apply: true, log: () => {} });
    const ctx = await ctxOf(u.cta_id);
    expect(ctx).toBe(svc.buttonContext(await list.rowById(pool, a)));
    expect(ctx).not.toMatch(/<script|<img|<a /);
    expect(ctx).toContain('&lt;img src=x onerror=alert(2)&gt;Pat');
    for (const p of [pathOf(u.done).replace(/\/done$/, ''), pathOf(u.done)]) {
      const page = await (await req(p)).text();
      expect([p, page.includes(ctx)]).toEqual([p, true]);
      expect(page).not.toMatch(/<script>alert|<img src=x|href="javascript:/);
    }
    const r = await req(`/c/${tokenOf(u.done)}/respond`, { method: 'POST', form: { value: 'done' } });
    const html = await r.text();
    expect(r.status).toBe(200);
    expect(html).toContain('Marked done.');
    const [it] = await q('SELECT state, close_reason FROM followup_items WHERE id = ?', [a]);
    expect(it).toEqual({ state: 'done', close_reason: 'manual' });
    expect((await linkOf(u.cta_id)).status).toBe('used');
    const spent = await (await req(pathOf(u.done))).text();
    expect(spent).toContain('A follow-up from a Follow-ups digest of');
    expect(spent).not.toContain(ctx);
    expect(spent).not.toContain('Pat');
  });

  test('the CLI: CHECK and --apply each end on one GO line; an unknown argument is a NO-GO; the test URL must be a local *_test DB off 3306', async () => {
    const a = await item({ want: 'cli' });
    const { links } = await mintFor([a]);
    const env = { ...process.env, FOLLOWUPS_F3D_TEST_DB_URL: vettedUrl(TWIN.config), FIRM_TIMEZONE: FIRM_TZ };
    const lastLine = (s) => s.trim().split('\n').pop();
    const chk = spawnSync(process.execPath, [SCRIPT], { env, encoding: 'utf8', timeout: 20_000 });
    expect([chk.status, lastLine(chk.stdout)]).toEqual([0, 'GO — CHECK passed, nothing written. --apply fills context_html on 1 link(s). Next: node scripts/followupsF3dButtonContext.js --apply']);
    expect(await ctxOf(links.get(a).cta_id)).toBeNull();
    const app = spawnSync(process.execPath, [SCRIPT, '--apply'], { env, encoding: 'utf8', timeout: 20_000 });
    expect([app.status, lastLine(app.stdout)]).toEqual([0, 'GO — filled 1 link(s); nothing else written.']);
    expect(await ctxOf(links.get(a).cta_id)).toBe(svc.buttonContext(await list.rowById(pool, a)));
    await q("UPDATE cta_links SET name = 'followup 999 digest 1' WHERE id = ?", [links.get(a).cta_id]);
    const odd = spawnSync(process.execPath, [SCRIPT], { env, encoding: 'utf8', timeout: 20_000 });
    expect([odd.status, lastLine(odd.stdout)]).toEqual([1, `NO-GO — 1 recorded link(s) the digest could not have recorded; wrong name: ${links.get(a).cta_id}. Nothing written. Fred rules on these before any --apply.`]);
    const bad = spawnSync(process.execPath, [SCRIPT, '--force'], { env, encoding: 'utf8', timeout: 20_000 });
    expect([bad.status, lastLine(bad.stdout)]).toEqual([1, 'NO-GO — stopped. Rerun to resume: a filled link is left alone.']);
    for (const t of ['mysql://root@127.0.0.1:3306/x_test', 'mysql://root@db.example.com:3379/x_test', 'mysql://root@127.0.0.1:3379/prod', 'nope'])
      expect(() => script.assertTestUrl(t)).toThrow(/local \*_test database/);
    expect(() => script.assertTestUrl(vettedUrl(TWIN.config))).not.toThrow();
  });
});
