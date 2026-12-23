// tests/followupDigestButtons.mysql.test.js
//
/**
 * Follow-ups F3b — the digest buttons on a REAL MySQL engine, end to end:
 * the tick mints one CTA per listed item (services/followupDigestService.js
 * mintButtons → services/ctaService.mintCta), the mail carries their confirm
 * links, the REAL public CTA routes (routes/ctaActions.js) serve the GET pages
 * and run the POST, whose plan is the REAL followup_digest_action
 * (lib/internal_functions/followupDigest.js) acting through the REAL
 * followupActionService.act — the only writer. Also the F4 routes
 * (routes/api.followups.js, real requireAuth) for "a request body cannot
 * claim the cta actor", the read model's dropped view and F2's --retriage
 * (scripts/followupsF2Eval.js) for "a button close is a person's close".
 * ref/FOLLOWUPS_DESIGN.md §6, §13 F3b; ref/CTA_DESIGN.md §4, §5.1, §6.
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 * Its OWN *_test DB (it drops and rebuilds every table it touches):
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_followups_f3b_test npx jest tests/followupDigestButtons.mysql.test.js --runInBand
 * Server: UTC (--default-time-zone=+00:00), production sql_mode (no STRICT).
 *
 * Tables are lifted from ref/database.sql as they stand (F3's users columns
 * and followup_digests included — the live schema carries them).
 *
 * MOCKED: lib/alerting's alert (calls asserted). STUBBED by jest.spyOn, never
 * replaced: emailService.sendEmail (the send seam — never a real send),
 * Hebcal behind global.fetch (no network; no holidays), and — in the
 * one test each — ctaService.mintCta (one mint fails) and
 * followupActionService.act (a busy span). The modules under test are not mocked.
 *
 * Clock: the tick runs at a fixed instant (Thursday 2026-12-10 18:00 EST);
 * the CTA routes and the action read the real clock, so a test that clicks a
 * tick-minted link first asserts its expiry (mint + 4 days) and then moves
 * expires_at to a day after the real now — the respond claim compares
 * expires_at with the server's NOW(). Tests that mint by hand use the real now.
 *
 * Each test posts from its own client address (x-forwarded-for): the /c/
 * limiters are per address, 10 POSTs a minute (routes/ctaActions.js).
 *
 * Fixture data is synthetic: 202-555 numbers, example.com addresses, made-up
 * names and case ids. No captured row.
 */
'use strict';

process.env.FIRM_TIMEZONE = 'America/Detroit';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-followups-f3b';
jest.mock('../lib/alerting', () => ({ ...jest.requireActual('../lib/alerting'), alert: jest.fn(async () => ({ ok: true })) }));

const http = require('http');
const express = require('express');
const jwt = require('jsonwebtoken');
const mysql = require('mysql2/promise');
const { DateTime } = require('luxon');
const { schemaFor } = require('./helpers/commsArchiveSchema');
const { withTransaction } = require('../lib/withTransaction');

const { checkTwinUrl } = require('./helpers/twinUrl');

// The URL is judged ONCE, here, by tests/helpers/twinUrl.js checkTwinUrl()
// (an explicit port that is not 3306, no socket path, a *_test database);
// refused, the suite is skipped — no hook runs, nothing connects. Every
// connection is built from TWIN.config, never from the URL.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[followupDigestButtons.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;
jest.setTimeout(60_000);

const TABLES = ['firm_blocks', 'followup_items', 'followup_events', 'followup_digests', 'contacts', 'contact_phones', 'contact_emails', 'cases', 'users',
  'events', 'app_settings', 'scheduled_jobs', 'email_credentials', 'system_alerts', 'cta_links', 'cta_executions', 'log',
  'jwt_api_audit_log', 'api_keys', 'case_relate', 'tasks',
  'workflows', 'workflow_steps', 'workflow_executions', 'workflow_execution_steps'];
const SETTINGS = {
  followup_digest_enabled: '1',
  followup_digest_subject: 'Follow-ups',
  followup_digest_default_days: 'Sunday,Monday,Tuesday,Wednesday,Thursday',
  followup_digest_default_time: '18:00',
  email_automations: 'automations@4lsg.com',
  email_domains: '@4lsg.com',
  app_url: 'https://app.example.com',
  firm_closed_days: '[]',
};
const NOW = new Date('2026-12-10T23:00:00Z');   // Thursday 18:00 EST: user 1's slot
const FIRM_TZ = 'America/Detroit';

let pool, server, base, svc, firmConfig, alerting, emailService, sendSpy, actions, fns, list, ctaService, ipSeq = 0, IP;
const q = async (sql, p) => (await pool.query(sql, p))[0];

// ── Rows ─────────────────────────────────────────────────────────────────────
async function user(id, { roles = 'staff', auth = 'authorized', fname = `User${id}`, on = 1 } = {}) {
  await q(`INSERT INTO users (user, username, user_name, user_fname, user_lname, user_initials, user_auth, roles, ringcentral, email,
             followup_digest_on, followup_digest_days, followup_digest_time)
           VALUES (?, ?, ?, ?, 'Test', 'UT', ?, ?, 0, ?, ?, 'Thursday', '18:00:00')`,
  [id, `u${id}`, `${fname} Test`, fname, auth, roles, `u${id}@4lsg.com`, on]);
}
async function item({ party = 'phone:2025550100', contact = null, state = 'open', opened = '2026-12-01 15:00:00', last = null,
  category = 'client', want = 'Wants a call back.', owner = 1, closeReason = null }) {
  const r = await q(
    `INSERT INTO followup_items (party_key, contact_id, state, opened_at, last_inbound_at, channels, inbound_count,
       category, want, suggested_action, priority, owner_user_id, closed_at, close_reason)
     VALUES (?, ?, ?, ?, ?, 'sms', 1, ?, ?, 'Call back.', 'normal', ?, IF(? IN ('open', 'snoozed'), NULL, UTC_TIMESTAMP()), ?)`,
    [party, contact, state, opened, last || opened, category, want, owner, state, closeReason]);
  return r.insertId;
}
const row = async (id) => (await q('SELECT * FROM followup_items WHERE id = ?', [id]))[0];
const evs = (id) => q('SELECT actor, action, detail FROM followup_events WHERE item_id = ? ORDER BY id', [id]);
const nEvents = async () => Number((await q('SELECT COUNT(*) n FROM followup_events'))[0].n);
const nCta = async () => Number((await q('SELECT COUNT(*) n FROM cta_links'))[0].n);
const mailOf = () => sendSpy.mock.calls[sendSpy.mock.calls.length - 1][1];
const firmDay = (n) => DateTime.now().setZone(FIRM_TZ).startOf('day').plus({ days: n });

async function reset(over = {}) {
  for (const t of TABLES) await q(`TRUNCATE TABLE \`${t}\``);
  for (const [k, v] of Object.entries({ ...SETTINGS, ...over })) {
    if (v !== null) await q('INSERT INTO app_settings (`key`, `value`) VALUES (?, ?)', [k, v]);
  }
  firmConfig._test({ resetCache: true });
  await user(1, { fname: 'Avery' });
  await user(6, { roles: 'it,admin,su', on: 0 });   // the active superuser the buttons are minted as
  sendSpy.mockReset().mockImplementation(async () => ({ ok: true }));
  alerting.alert.mockClear();
  IP = `198.51.100.${++ipSeq}`;
}

// ── HTTP ─────────────────────────────────────────────────────────────────────
function req(path, { method = 'GET', form, json, headers = {} } = {}) {
  const h = { 'x-forwarded-for': `203.0.113.7, ${IP}`, ...headers };
  let body;
  if (form) { h['content-type'] = 'application/x-www-form-urlencoded'; body = new URLSearchParams(form).toString(); }
  if (json) { h['content-type'] = 'application/json'; body = JSON.stringify(json); }
  return fetch(base + path, { method, headers: h, body, redirect: 'manual' });
}
const pathOf = (url) => url.slice(firmConfig.publicUrl().length);
const tokenOf = (url) => /\/c\/([A-Za-z0-9_-]+)\//.exec(url)[1];
async function click(url) {
  const r = await req(`/c/${tokenOf(url)}/respond`, { method: 'POST', form: { value: url.split('/').pop() } });
  return { status: r.status, html: await r.text() };
}
const staffTok = (sub) => ({ authorization: 'Bearer ' + jwt.sign(
  { sub, username: `u${sub}`, user_type: 1, user_auth: 'authorized', roles: ['staff'], aud: 'staff', ver: 1 }, process.env.JWT_SECRET, { expiresIn: '5m' }) });

/** An item's three button URLs from a rendered mail (or null when its line has none). */
function buttonsIn(html, id) {
  const blk = html.split('<div data-item="').find((b) => b.startsWith(`${id}"`));
  const one = blk.slice(0, blk.indexOf('</div></div>'));
  const hrefs = [...one.matchAll(/href="([^"]*\/c\/[^"]*)"/g)].map((m) => m[1]);
  if (!hrefs.length) return null;
  const by = (v) => hrefs.find((h) => h.endsWith(`/${v}`));
  return { done: by('done'), snooze: by('snooze'), not_needed: by('not_needed'), all: hrefs };
}

/** Mint buttons by hand on the real clock: a ledger row (sent, listing the items) and one CTA per item. */
async function mintFor(ids, { forUser = 1, state = 'sent', shown, day = 0 } = {}) {
  const date = DateTime.now().setZone(FIRM_TZ).plus({ days: day }).toISODate();
  const sh = shown === undefined ? { due_soon: [], new: [], open: ids, unknown_no_message: { count: 0, ids: [] } } : shown;
  const r = await q("INSERT INTO followup_digests (user_id, digest_date, state, claimed_at, shown) VALUES (?, ?, ?, UTC_TIMESTAMP(), ?)",
    [forUser, date, state, sh === null ? null : JSON.stringify(sh)]);
  const rows = [];
  for (const id of ids) rows.push(await list.rowById(pool, id));
  const links = await svc.mintButtons(pool, { digestId: r.insertId, user: { user: forUser }, g: { due_soon: [], new: [], open: rows }, now: new Date() });
  // As the tick does: shown records each item's minted link id (the one row the action accepts).
  if (sh !== null) {
    const withIds = { ...sh, buttons: Object.fromEntries([...links].map(([id, b]) => [String(id), b.cta_id])) };
    await q('UPDATE followup_digests SET shown = ? WHERE id = ?', [JSON.stringify(withIds), r.insertId]);
  }
  return { digestId: r.insertId, links };
}

/**
 * A tick ran at the fixed NOW; its links and its ledger row are moved onto the real clock (the /c/ claim
 * reads the server's NOW(), the action's age bound the real firm date) — after their NOW values were asserted.
 */
async function nudge() {
  await q('UPDATE cta_links SET expires_at = UTC_TIMESTAMP() + INTERVAL 1 DAY');
  await q('UPDATE followup_digests SET digest_date = ?', [DateTime.now().setZone(FIRM_TZ).toISODate()]);
}

/**
 * Open a click on an item's digest button the way ctaService.claimAndOpen does — spend the once-link
 * and insert its 'running' execution in one statement pair — WITHOUT running the plan; → the option's
 * frozen params, for a direct call of followup_digest_action inside that click.
 */
async function armClick(itemId, digestId, action, { agoMin = 0 } = {}) {
  const [l] = await q('SELECT id, options FROM cta_links WHERE name = ?', [svc.buttonName(itemId, digestId)]);
  await q("UPDATE cta_links SET status = 'used', uses_count = 1 WHERE id = ?", [l.id]);
  await q("INSERT INTO cta_executions (cta_id, option_value, status, responded_via, executed_at) VALUES (?, ?, 'running', 'link', NOW() - INTERVAL ? MINUTE)",
    [l.id, action, agoMin]);
  const opts = typeof l.options === 'string' ? JSON.parse(l.options) : l.options;
  return { ctaId: l.id, params: opts.find((o) => o.value === action).plan[0].params };
}
const INVALID = { success: true, output: { changed: false, message: 'Nothing changed: this link is no longer valid.' } };

d('follow-ups digest buttons — real engine, real CTA routes', () => {
  beforeAll(async () => {
    const dbName = TWIN.config.database;
    const root = await mysql.createConnection({ host: TWIN.config.host, port: TWIN.config.port, user: TWIN.config.user,
      password: TWIN.config.password });
    await root.query(`CREATE DATABASE IF NOT EXISTS \`${dbName}\``);
    await root.end();
    pool = mysql.createPool({ ...TWIN.config, timezone: 'Z', connectionLimit: 10 });
    pool.withTransaction = (fn, opts) => withTransaction(pool, fn, opts);   // startup/db.js gives the real pool this
    await q('SET FOREIGN_KEY_CHECKS = 0');
    for (const t of TABLES) await q(`DROP TABLE IF EXISTS \`${t}\``);
    const { creates, alters } = schemaFor(TABLES);
    if (creates.length !== TABLES.length) throw new Error(`schemaFor found ${creates.length} of ${TABLES.length} tables`);
    for (const s of creates) await q(s);
    for (const s of alters) await q(s);
    firmConfig = require('../lib/firmConfig');
    firmConfig._test({ db: pool, resetCache: true });
    svc = require('../services/followupDigestService');
    alerting = require('../lib/alerting');
    emailService = require('../services/emailService');
    sendSpy = jest.spyOn(emailService, 'sendEmail');
    const realFetch = global.fetch;
    global.fetch = async (url, o) => (/hebcal/.test(String(url)) ? { ok: true, json: async () => ({ items: [] }) } : realFetch(url, o));
    actions = require('../services/followupActionService');
    list = require('../services/followupListService');
    ctaService = require('../services/ctaService');
    fns = require('../lib/internal_functions');
    const app = express();
    app.use(express.json());
    app.use(express.urlencoded({ extended: true }));
    app.use((r, _res, next) => { r.db = pool; next(); });
    app.use(require('../routes/ctaActions'));
    app.use(require('../routes/api.followups'));
    app.use(require('../routes/workflows'));
    server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => {
    if (server) { if (server.closeAllConnections) server.closeAllConnections(); await new Promise((r) => server.close(r)); }
    if (pool) await pool.end();
  });
  beforeEach(() => reset());
  afterEach(() => { for (const s of [sendSpy]) s.mockClear(); });

  // ── The tick mints, the mail carries the links ─────────────────────────────
  test('the tick: one once-link per listed item (three options), on the public host; none on the unknown-caller line; the pages show that item\'s email line and nothing else', async () => {
    const a = await item({ party: 'contact:101', contact: 101, want: 'Pat wants the <b>plan</b> & a call.' });
    await q("INSERT INTO contacts (contact_id, contact_name, contact_type) VALUES (101, 'Pat <i>Doe</i>', 'Client')");
    const b = await item({ party: 'email:x@example.com', want: 'Sam needs the 341 date.' });
    const bare = await item({ party: 'phone:2025550170', category: 'unknown', want: null });
    await q("INSERT INTO followup_events (item_id, actor, action, detail) VALUES (?, 'system', 'triaged', JSON_OBJECT('kept', 'bare_call'))", [bare]);
    const r = await svc.runTick(pool, { now: NOW });
    expect(r.sent).toBe(1);
    const m = mailOf();
    const [dg] = await q('SELECT id FROM followup_digests');
    const ctas = await q('SELECT name, prompt, context_html, options, mode, protection, mint_source, minted_by, attributed_user_id, status, expires_at FROM cta_links ORDER BY id');
    expect(ctas).toHaveLength(2);                       // the two listed items, not the collapsed caller
    for (const c of ctas) {
      expect(c).toMatchObject({ mode: 'once', protection: 'none', mint_source: 'su', minted_by: 6, attributed_user_id: 1, status: 'active',
        prompt: 'A follow-up from a Follow-ups digest of Thursday, December 10.' });
      expect(new Date(c.expires_at).toISOString()).toBe(new Date(NOW.getTime() + 4 * 86_400_000).toISOString());
      const opts = typeof c.options === 'string' ? JSON.parse(c.options) : c.options;
      expect(opts.map((o) => [o.value, o.label, o.confirm_text])).toEqual([
        ['done', 'Done', 'Mark this follow-up done?'],
        ['snooze', 'Snooze 2 days', 'Snooze this follow-up for 2 days?'],
        ['not_needed', 'Not needed', 'Close this follow-up as not needing a reply?'],
      ]);
      for (const o of opts) {
        expect(o.plan).toHaveLength(1);
        expect(o.plan[0].fn).toBe('followup_digest_action');
        expect(o.plan[0].params).toMatchObject({ action: o.value, for_user: 1, digest_id: Number(dg.id) });
      }
    }
    expect(ctas.map((c) => c.name)).toEqual([`followup ${a} digest ${dg.id}`, `followup ${b} digest ${dg.id}`]);
    // F3c: frozen at mint — the email line's who (channels) · age, want, matter; context_html escaped, the result template TEXT.
    expect(ctas.map((c) => c.context_html)).toEqual([
      '<div style="font-weight:bold">Pat &lt;i&gt;Doe&lt;/i&gt; (text) · 9 days open</div><div>Pat wants the &lt;b&gt;plan&lt;/b&gt; &amp; a call.</div>',
      '<div style="font-weight:bold">x@example.com (text) · 9 days open</div><div>Sam needs the 341 date.</div>',
    ]);
    const tpls = ctas.map((c) => (typeof c.options === 'string' ? JSON.parse(c.options) : c.options).map((o) => o.result_template));
    expect(tpls).toEqual([
      Array(3).fill('Pat <i>Doe</i> (text) · 9 days open\nPat wants the <b>plan</b> & a call.\n\n[[1.output.message]]'),
      Array(3).fill('x@example.com (text) · 9 days open\nSam needs the 341 date.\n\n[[1.output.message]]'),
    ]);
    const opts0 = typeof ctas[0].options === 'string' ? JSON.parse(ctas[0].options) : ctas[0].options;
    const pa = opts0[1].plan[0].params;
    expect(pa).toEqual({ item_id: a, action: 'snooze', for_user: 1, digest_id: Number(dg.id), expect_last_inbound_at: '2026-12-01T15:00:00.000Z', snooze_days: 2 });
    const ba = buttonsIn(m.html, a);
    expect(ba.all).toHaveLength(3);
    for (const u of ba.all) expect(u.startsWith(`${firmConfig.publicUrl()}/c/`)).toBe(true);
    expect(buttonsIn(m.html, b).all).toHaveLength(3);
    expect(m.html).not.toMatch(new RegExp(`data-item="${bare}"`));     // the collapsed line has no item block
    expect(m.text).not.toContain('/c/');                                 // the text part: item links only
    // Every CTA page of item a — landing, the three confirm pages, the result — shows a's line, escaped, and nothing of b or the caller.
    await nudge();
    const pages = [await (await req(pathOf(ba.done).replace(/\/done$/, ''))).text()];
    for (const u of ba.all) pages.push(await (await req(pathOf(u))).text());
    const result = (await click(ba.done)).html;
    for (const p of [...pages, result]) {
      expect(p).toContain('A follow-up from a Follow-ups digest of Thursday, December 10.');
      expect(p).toContain('Pat &lt;i&gt;Doe&lt;/i&gt; (text) · 9 days open');
      expect(p).toContain('Pat wants the &lt;b&gt;plan&lt;/b&gt; &amp; a call.');
      for (const raw of ['<i>Doe', '<b>plan']) expect([raw, p.includes(raw)]).toEqual([raw, false]);
      for (const other of ['Sam', '341', '2025550170', 'x@example.com']) expect([other, p.includes(other)]).toEqual([other, false]);
    }
    for (const p of pages) expect(p).toContain(ctas[0].context_html);           // the context block, verbatim
    expect(result).toContain('Pat &lt;i&gt;Doe&lt;/i&gt; (text) · 9 days open<br>Pat wants the &lt;b&gt;plan&lt;/b&gt; &amp; a call.<br><br>Marked done.');
    // A spent link's page is back to the date: it names no item.
    const spent = await (await req(pathOf(ba.done))).text();
    expect(spent).toContain('This link has already been used.');
    for (const x of ['Pat', 'plan', '9 days']) expect([x, spent.includes(x)]).toEqual([x, false]);
    // The JSON descriptor (Accept: application/json): the date prompt, the labels, the link's state — no item text.
    const bb = buttonsIn(m.html, b);
    const dj = await (await req(pathOf(bb.done), { headers: { accept: 'application/json' } })).json();
    expect(Object.keys(dj).sort()).toEqual(['expires_at', 'mode', 'options', 'prompt', 'protection', 'selected', 'status', 'uses_remaining']);
    expect(dj.selected).toEqual({ value: 'done', label: 'Done' });
    expect(JSON.stringify(dj)).not.toMatch(/Sam|341|x@example\.com|9 days|context/);
    expect(dj.prompt).toBe('A follow-up from a Follow-ups digest of Thursday, December 10.');
    // The JSON click answers the result text: that item's line, then the sentence — the same fields as the mail line.
    const pj = await (await req(`/c/${tokenOf(bb.done)}/respond`, { method: 'POST', json: { value: 'done' }, headers: { accept: 'application/json' } })).json();
    expect(pj).toMatchObject({ ok: true, status: 'success', result: 'x@example.com (text) · 9 days open\nSam needs the 341 date.\n\nMarked done.' });
    expect(JSON.stringify(pj)).not.toMatch(/Pat|plan/);
  });

  test('the line carries the matter and the urgent mark, as the mail does', async () => {
    await q(`INSERT INTO cases (case_id, case_number, case_number_full, case_caption, case_type, case_stage, case_status, case_rec)
             VALUES ('CASEAAAA', '26-1234', '26-1234', 'x', 'Chapter 7', 'Filed', '', '')`);
    const a = await item({ party: 'contact:103', contact: 103, want: 'Needs the plan.' });
    await q("INSERT INTO contacts (contact_id, contact_name, contact_type) VALUES (103, 'Kim Lee', 'Client')");
    await q("UPDATE followup_items SET case_id = 'CASEAAAA', priority = 'high' WHERE id = ?", [a]);
    await svc.runTick(pool, { now: NOW });
    expect(mailOf().text).toContain('- Kim Lee (text) · 9 days open · urgent\n  Needs the plan.\n  26-1234');
    const [c] = await q('SELECT context_html, options FROM cta_links');
    expect(c.context_html).toBe('<div style="font-weight:bold">Kim Lee (text) · 9 days open · urgent</div><div>Needs the plan.</div><div>26-1234</div>');
    const opts = typeof c.options === 'string' ? JSON.parse(c.options) : c.options;
    expect(opts[0].result_template).toBe('Kim Lee (text) · 9 days open · urgent\nNeeds the plan.\n26-1234\n\n[[1.output.message]]');
  });

  test('hostile name and want reach the confirm and result pages inert: escaped in the context block, no [[token]] read from item text', async () => {
    const hostileName = 'Eve</div><script>alert(1)</script><a href="javascript:alert(2)">x</a>';
    const hostileWant = '"><img src=x onerror=alert(3)> [[1.output]] [[[1.output.message]]] {{contacts.contact_ssn}}';
    const a = await item({ party: 'contact:102', contact: 102, want: hostileWant });
    await q('INSERT INTO contacts (contact_id, contact_name, contact_type) VALUES (102, ?, \'Client\')', [hostileName]);
    await svc.runTick(pool, { now: NOW });
    await nudge();
    const ba = buttonsIn(mailOf().html, a);
    expect(ba.all).toHaveLength(3);                                   // the mint did not refuse the template
    const pages = [];
    for (const u of ba.all) pages.push(await (await req(pathOf(u))).text());
    const result = (await click(ba.not_needed)).html;
    for (const p of [...pages, result]) {
      for (const live of ['<script>alert', '<img src=x', 'href="javascript:', '</div><script']) expect([live, p.includes(live)]).toEqual([live, false]);
      expect(p).toContain('Eve&lt;/div&gt;&lt;script&gt;alert(1)&lt;/script&gt;');
      expect(p).toContain('&quot;&gt;&lt;img src=x onerror=alert(3)&gt;');
    }
    // The item's own [[…]] stay text: none rendered the step's output.
    expect(result).toContain('[ [1.output]] [ [ [1.output.message]]] {{contacts.contact_ssn}}');
    expect(result).toContain('Closed: no reply needed.');
    expect(result).not.toMatch(/&quot;success&quot;|&quot;changed&quot;/);
    expect(await row(a)).toMatchObject({ state: 'done', close_reason: 'no_reply_needed' });
  });

  test('text cut at its cap never splits a character: an emoji at the want / name / caption / event-title cap still mints (a lone surrogate is refused by the JSON column)', async () => {
    const E = '\u{1F600}';
    const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    const a = await item({ party: 'contact:104', contact: 104, want: 'a'.repeat(254) + E });
    await q('INSERT INTO contacts (contact_id, contact_name, contact_type) VALUES (104, ?, \'Client\')', ['b'.repeat(119) + E]);
    await q(`INSERT INTO cases (case_id, case_number, case_number_full, case_caption, case_type, case_stage, case_status, case_rec)
             VALUES ('CASEEMO1', '26-7', '26-7', ?, 'Chapter 7', 'Filed', '', ''), ('CASEEMO2', NULL, NULL, ?, 'Chapter 7', 'Filed', '', '')`,
    ['c'.repeat(79) + E, 'd'.repeat(59) + E]);
    await q("INSERT INTO events (event_link_type, event_link_id, event_title, event_date, event_status) VALUES ('case', 'CASEEMO1', ?, '2026-12-20', 'Scheduled')", ['e'.repeat(79) + E]);
    const b = await item({ party: 'phone:2025550141' });
    const c = await item({ party: 'phone:2025550142' });
    await q("UPDATE followup_items SET case_id = 'CASEEMO1' WHERE id = ?", [b]);
    await q("UPDATE followup_items SET case_id = 'CASEEMO2' WHERE id = ?", [c]);
    await svc.runTick(pool, { now: NOW });
    const m = mailOf();
    for (const id of [a, b, c]) expect([id, (buttonsIn(m.html, id) || { all: [] }).all.length]).toEqual([id, 3]);
    expect(alerting.alert.mock.calls.filter((x) => x[1].kind === 'followup_digest_buttons')).toHaveLength(0);
    const rows = await q('SELECT context_html, options FROM cta_links ORDER BY id');
    expect(rows).toHaveLength(3);
    for (const r of rows) {
      const o = typeof r.options === 'string' ? r.options : JSON.stringify(r.options);
      expect([lone.test(r.context_html), lone.test(o)]).toEqual([false, false]);
    }
    // At the cap the whole emoji is kept (the caps count characters, not UTF-16 units).
    expect(rows[0].context_html).toContain(`${'b'.repeat(119)}${E} (text)`);
    expect(rows[0].context_html).toContain(`<div>${'a'.repeat(254)}${E}</div>`);
    expect(rows[1].context_html).toContain(`${'c'.repeat(79)}${E} · (202) 555-0141`);
    expect(rows[1].context_html).toContain(`next: ${'e'.repeat(79)}${E} Sun Dec 20`);
    expect(rows[2].context_html).toContain(`<div>${'d'.repeat(59)}${E}</div>`);
    expect(lone.test(m.html) || lone.test(m.text)).toBe(false);
  });

  test('hostile case caption and event title reach the confirm page inert (the same escape as the name and want)', async () => {
    const cap = '</div><script>alert(4)</script>';
    const title = '"><svg onload=alert(5)> [[1.output]]';
    await q(`INSERT INTO cases (case_id, case_number, case_number_full, case_caption, case_type, case_stage, case_status, case_rec)
             VALUES ('CASEHOST', NULL, NULL, ?, 'Chapter 7', 'Filed', '', '')`, [cap]);
    await q("INSERT INTO events (event_link_type, event_link_id, event_title, event_date, event_status) VALUES ('case', 'CASEHOST', ?, '2026-12-20', 'Scheduled')", [title]);
    const a = await item({ party: 'phone:2025550143' });
    await q("UPDATE followup_items SET case_id = 'CASEHOST' WHERE id = ?", [a]);
    await svc.runTick(pool, { now: NOW });
    await nudge();
    const ba = buttonsIn(mailOf().html, a);
    const page = await (await req(pathOf(ba.done))).text();
    for (const live of ['<script>alert(4)', '<svg', '</div><script']) expect([live, page.includes(live)]).toEqual([live, false]);
    expect(page).toContain('&lt;/div&gt;&lt;script&gt;alert(4)&lt;/script&gt; · (202) 555-0143');
    expect(page).toContain('next: &quot;&gt;&lt;svg onload=alert(5)&gt; [[1.output]] Sun Dec 20');
    const result = (await click(ba.done)).html;
    expect(result).toContain('next: &quot;&gt;&lt;svg onload=alert(5)&gt; [ [1.output]] Sun Dec 20');
    expect(result).not.toContain('<svg');
    expect(result).toContain('Marked done.');
  });

  test('a personal item carries nothing: buttonItemLines / buttonContext are empty for it (and group() never lists it)', async () => {
    const r = { id: 1, category: 'personal', who: { kind: 'phone', display: '(202) 555-0100' }, want: 'private', channels: ['sms'], days_open: 1 };
    expect(svc.buttonItemLines(r)).toEqual([]);
    expect(svc.buttonContext(r)).toBeNull();
    const opts = svc.buttonOptions({ ...r, last_inbound_at: '2026-12-10 12:00:00' }, { digestId: 1, userId: 1 });
    for (const o of opts) expect(o.result_template).toBe('[[1.output.message]]');
    const p = await item({ category: 'personal', want: 'private' });
    await item({ party: 'phone:2025550111' });
    await svc.runTick(pool, { now: NOW });
    expect(await q('SELECT name FROM cta_links')).toHaveLength(1);
    expect(mailOf().html).not.toMatch(new RegExp(`data-item="${p}"`));
  });

  test('a link scanner GETting every link in the mail, twice, changes nothing and spends no link', async () => {
    const a = await item({});
    const b = await item({ party: 'email:y@example.com' });
    await svc.runTick(pool, { now: NOW });
    await nudge();
    const html = mailOf().html;
    const urls = [...html.matchAll(/href="([^"]*)"/g)].map((x) => x[1].replace(/&amp;/g, '&'));
    const local = urls.filter((u) => u.startsWith(firmConfig.publicUrl() + '/c/'));
    expect(local).toHaveLength(6);
    const before = { items: await q('SELECT id, state, closed_by, snooze_until FROM followup_items ORDER BY id'), events: await nEvents() };
    for (let pass = 0; pass < 2; pass++) {
      for (const u of local) {
        IP = `198.51.100.${++ipSeq}`;   // a scanner's many addresses (and the read limiter's 30/min)
        expect((await req(pathOf(u))).status).toBe(200);
        expect((await req(pathOf(u).replace(/\/[a-z_]+$/, ''))).status).toBe(200);
      }
    }
    expect(await q('SELECT id, state, closed_by, snooze_until FROM followup_items ORDER BY id')).toEqual(before.items);
    expect(await nEvents()).toBe(before.events);
    expect(await q("SELECT COUNT(*) n FROM cta_links WHERE status <> 'active' OR uses_count <> 0")).toEqual([{ n: 0 }]);
    expect(await q('SELECT COUNT(*) n FROM cta_executions')).toEqual([{ n: 0 }]);
    // …and each link still works afterwards.
    expect((await click(buttonsIn(html, a).done)).html).toContain('Marked done.');
    expect((await row(a)).state).toBe('done');
    expect((await row(b)).state).toBe('open');
  });

  // ── The three actions ──────────────────────────────────────────────────────
  test('Done: closes as the recipient (closed_by), ONE event with actor cta and the digest detail; a second click is "already used"', async () => {
    const a = await item({ party: 'contact:101', contact: 101 });
    await svc.runTick(pool, { now: NOW });
    const [dg] = await q('SELECT id FROM followup_digests');
    await nudge();
    const btn = buttonsIn(mailOf().html, a);
    const res = await click(btn.done);
    expect(res.status).toBe(200);
    expect(res.html).toContain('Marked done.');
    expect(await row(a)).toMatchObject({ state: 'done', close_reason: 'manual', closed_by: 1 });
    const e = await evs(a);
    expect(e).toHaveLength(1);
    expect(e[0]).toMatchObject({ actor: 'cta', action: 'done' });
    expect(e[0].detail).toEqual({ from_state: 'open', for_user: 1, digest_id: Number(dg.id), via: 'digest' });
    expect(await q("SELECT status, uses_count FROM cta_links")).toEqual([{ status: 'used', uses_count: 1 }]);
    expect(await q("SELECT option_value, status FROM cta_executions")).toEqual([{ option_value: 'done', status: 'success' }]);
    expect(alerting.alert.mock.calls.filter((c) => c[1].source === 'cta')).toHaveLength(0);
    // The other two buttons of that item now meet the spent link; nothing changes.
    for (const u of [btn.snooze, btn.not_needed, btn.done]) expect((await click(u)).html).toContain('This link has already been used.');
    expect(await evs(a)).toHaveLength(1);
    // The page's history names the person, as an email button.
    const det = await actions.getDetail(pool, a);
    expect(det.events[0]).toMatchObject({ actor: 'cta', actor_name: 'Avery Test (email button)' });
  });

  test('Not needed: closed no_reply_needed as the recipient; Snooze: until the start of the day 2 calendar days after the click, named on the page', async () => {
    const a = await item({});
    const b = await item({ party: 'email:z@example.com' });
    const { links } = await mintFor([a, b]);
    const r1 = await click(links.get(a).not_needed);
    expect(r1.html).toContain('Closed: no reply needed.');
    expect(await row(a)).toMatchObject({ state: 'done', close_reason: 'no_reply_needed', closed_by: 1 });
    expect((await evs(a))[0]).toMatchObject({ actor: 'cta', action: 'not_needed' });
    const r2 = await click(links.get(b).snooze);
    const until = firmDay(2);
    expect(r2.html).toContain(`Snoozed until ${until.setLocale('en-US').toFormat('cccc, LLLL d')}.`);
    const rb = await row(b);
    expect(rb.state).toBe('snoozed');
    expect(new Date(rb.snooze_until).toISOString()).toBe(until.toUTC().toISO());
    expect((await evs(b))[0]).toMatchObject({ actor: 'cta', action: 'snoozed' });
    expect(rb.closed_by).toBeNull();
  });

  test('Snooze counts firm-local days: at 10:30 PM office time (already tomorrow in UTC) "2 days" is the day after tomorrow, office time', async () => {
    const a = await item({});
    const { digestId } = await mintFor([a]);
    const { params } = await armClick(a, digestId, 'snooze');
    // Only Date is faked: timers, ticks and the pool's sockets run on the real clock.
    jest.useFakeTimers({ now: new Date('2026-12-11T03:30:00Z'), doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout',
      'setInterval', 'clearInterval', 'queueMicrotask', 'hrtime', 'performance', 'requestAnimationFrame', 'cancelAnimationFrame', 'requestIdleCallback', 'cancelIdleCallback'] });
    let out;
    try { out = await fns.followup_digest_action(params, pool); }
    finally { jest.useRealTimers(); }
    expect(out.output).toEqual({ changed: true, message: 'Snoozed until Saturday, December 12.', state: 'snoozed' });
    expect(new Date((await row(a)).snooze_until).toISOString()).toBe('2026-12-12T05:00:00.000Z');
  });

  // ── Stale and repeated clicks: a sentence that starts "Nothing changed:" ────
  test('a newer inbound refuses the button: "Nothing changed: a new message arrived…"; the item stays open; no IT alert', async () => {
    const a = await item({});
    const { links } = await mintFor([a]);
    await q("UPDATE followup_items SET last_inbound_at = '2026-12-02 09:00:00' WHERE id = ?", [a]);
    const r = await click(links.get(a).done);
    expect(r.html).toContain('Nothing changed: a new message arrived after this digest was sent. Open the Follow-ups page to see it.');
    expect((await row(a)).state).toBe('open');
    expect(await evs(a)).toEqual([]);
    expect(await q("SELECT status FROM cta_executions")).toEqual([{ status: 'success' }]);
    expect(alerting.alert.mock.calls.filter((c) => c[1].source === 'cta')).toHaveLength(0);
  });

  test('closed on the page first, merged, or gone: each a "Nothing changed: …" sentence, nothing written', async () => {
    const a = await item({});
    const b = await item({ party: 'email:m@example.com' });
    const c = await item({ party: 'email:g@example.com' });
    const { links } = await mintFor([a, b, c]);
    await actions.act(pool, a, 'done', {}, { userId: 1 });
    await q("UPDATE followup_items SET state = 'done', close_reason = 'merged', closed_at = UTC_TIMESTAMP() WHERE id = ?", [b]);
    await q('DELETE FROM followup_items WHERE id = ?', [c]);
    const n = await nEvents();
    expect((await click(links.get(a).done)).html).toContain('Nothing changed: this follow-up is already closed.');
    expect((await click(links.get(b).snooze)).html).toContain('Nothing changed: this follow-up was merged into another one.');
    expect((await click(links.get(c).not_needed)).html).toContain('Nothing changed: this follow-up no longer exists.');
    expect(await nEvents()).toBe(n);
    expect(await q("SELECT COUNT(*) n FROM cta_executions WHERE status <> 'success'")).toEqual([{ n: 0 }]);
  });

  test('the old button after a close and a NEW inbound (a new item for the same party) never touches the new item', async () => {
    const old = await item({ party: 'phone:2025550180' });
    const { links } = await mintFor([old]);
    await actions.act(pool, old, 'done', {}, { userId: 1 });
    const fresh = await item({ party: 'phone:2025550180', opened: '2026-12-09 10:00:00' });   // the sweep's new item
    const before = await row(fresh);
    for (const v of ['not_needed']) expect((await click(links.get(old)[v])).html).toContain('Nothing changed: this follow-up is already closed.');
    expect(await row(fresh)).toEqual(before);
    expect(await evs(fresh)).toEqual([]);
  });

  test('a busy span answers a sentence, never the generic failure page or an IT alert', async () => {
    const a = await item({});
    const { links } = await mintFor([a]);
    const spy = jest.spyOn(actions, 'act').mockRejectedValueOnce(Object.assign(new Error('Someone else is changing this follow-up right now. Try again.'), { status: 409, code: 'busy' }));
    const r = await click(links.get(a).done);
    spy.mockRestore();
    expect(r.html).toContain('Nothing changed: someone else was changing this follow-up. Open the Follow-ups page to try again.');
    expect(alerting.alert.mock.calls.filter((c) => c[1].source === 'cta')).toHaveLength(0);
  });

  // ── The guards ─────────────────────────────────────────────────────────────
  describe('followup_digest_action guards', () => {
    const call = (p) => fns.followup_digest_action(p, pool);
    test('(i) refuses inside a workflow step (the engine\'s _execution_id), first; params outside the frozen shape throw', async () => {
      const a = await item({});
      const { digestId } = await mintFor([a]);
      const { params } = await armClick(a, digestId, 'done');
      await expect(call({ ...params, _execution_id: 77 })).rejects.toThrow(/not in a workflow/);
      // Params outside the frozen shape: a thrown fault, never an action.
      await expect(call({ ...params, for_user: 128 })).rejects.toThrow(/for_user \(1-127\)/);
      await expect(call({ ...params, action: 'reassign' })).rejects.toThrow(/action/);
      for (const n of [0, 31, 1.5]) await expect(call({ ...params, action: 'snooze', snooze_days: n })).rejects.toThrow(/snooze_days/);
      expect((await row(a)).state).toBe('open');
      expect(await call(params)).toEqual({ success: true, output: { changed: true, message: 'Marked done.', state: 'done' } });
    });

    test('(a) only inside a click on THIS item\'s own digest button: every other shape of call changes nothing', async () => {
      const a = await item({});
      await user(2);
      const { digestId } = await mintFor([a]);
      const [l] = await q('SELECT id, options FROM cta_links');
      const params = JSON.parse(typeof l.options === 'string' ? l.options : JSON.stringify(l.options))[0].plan[0].params;
      const arm = async (link = {}, exec = {}) => {
        await q('DELETE FROM cta_executions');
        const L = { status: 'used', mint_source: 'su', mode: 'once', attributed_user_id: 1, name: svc.buttonName(a, digestId), expires: 'UTC_TIMESTAMP() + INTERVAL 1 DAY', ...link };
        await q(`UPDATE cta_links SET status = ?, mint_source = ?, mode = ?, attributed_user_id = ?, name = ?, expires_at = ${L.expires} WHERE id = ?`,
          [L.status, L.mint_source, L.mode, L.attributed_user_id, L.name, l.id]);
        const E = { option: 'done', status: 'running', via: 'link', ago: 0, ...exec };
        if (E.none) return;
        await q("INSERT INTO cta_executions (cta_id, option_value, status, responded_via, executed_at) VALUES (?, ?, ?, ?, NOW() - INTERVAL ? MINUTE)",
          [l.id, E.option, E.status, E.via, E.ago]);
      };
      const cases = [
        ['no click at all (a test-step, a job, a sequence / hook / trigger / form action)', {}, { none: true }, params],
        ['a click on another option of the link', {}, { option: 'snooze' }, params],
        ['a finished click', {}, { status: 'success' }, params],
        ['a click older than the window', {}, { ago: svc.BUTTON_CLICK_WINDOW_MIN + 1 }, params],
        ['a timeout claim', {}, { via: 'timeout' }, params],
        ['a link not spent', { status: 'active' }, {}, params],
        ['a cancelled link', { status: 'cancelled' }, {}, params],
        ['a link expired at its claim', { expires: 'UTC_TIMESTAMP() - INTERVAL 1 MINUTE' }, {}, params],
        ['a link attributed to someone else', { attributed_user_id: 2 }, {}, params],
        ['a workflow-minted link (create_cta)', { mint_source: 'workflow' }, {}, params],
        ['a repeatable link', { mode: 'repeatable' }, {}, params],
        ['a link of another name', { name: `followup ${a} digest ${digestId + 1}` }, {}, params],
        ['params not the frozen ones (an added key)', {}, {}, { ...params, _variables: {} }],
        ['params not the frozen ones (another inbound)', {}, {}, { ...params, expect_last_inbound_at: '2026-12-09T00:00:00.000Z' }],
      ];
      for (const [why, link, exec, p] of cases) {
        await arm(link, exec);
        expect([why, await call(p)]).toEqual([why, INVALID]);
      }
      expect((await row(a)).state).toBe('open');
      expect(await evs(a)).toEqual([]);
      await arm();
      const reversed = Object.fromEntries(Object.entries(params).reverse());
      expect(Object.keys(reversed)).not.toEqual(Object.keys(params));
      expect((await call(reversed)).output).toMatchObject({ changed: true, message: 'Marked done.' });   // key order is not identity
    });

    test('(a) the real entries: test-step, a scheduled job, the workflow engine, a hand-made SU CTA and a workflow-minted CTA change nothing; the real button still works', async () => {
      const a = await item({});
      const { digestId, links } = await mintFor([a]);
      const [l] = await q('SELECT options FROM cta_links');
      const params = JSON.parse(typeof l.options === 'string' ? l.options : JSON.stringify(l.options))[0].plan[0].params;
      const step = { type: 'internal_function', config: { function_name: 'followup_digest_action', params } };
      // POST /workflows/test-step — any staff JWT.
      const ts = await req('/workflows/test-step', { method: 'POST', headers: staffTok(1), json: { step } });
      expect(ts.status).toBe(200);
      expect(JSON.stringify(await ts.json())).toContain('Nothing changed: this link is no longer valid.');
      // A scheduled job's internal_function (and every action dispatcher that lands in executeJob).
      expect(await require('../lib/job_executor').executeJob({ data: { type: 'internal_function', function_name: 'followup_digest_action', params } }, pool)).toEqual(INVALID);
      // The workflow engine: it injects _execution_id into every internal_function step — refused before anything.
      await q("INSERT INTO workflows (id, name) VALUES (1, 'wf')");
      await q("INSERT INTO workflow_steps (workflow_id, version, step_number, type, config, error_policy) VALUES (1, 1, 1, 'internal_function', ?, '{\"strategy\":\"abort\"}')", [JSON.stringify(step.config)]);
      const [ex] = await pool.query("INSERT INTO workflow_executions (workflow_id, status, init_data, variables, workflow_version) VALUES (1, 'failed', '{}', '{}', 1)");
      const out = await require('../lib/workflow_engine').executeSingleStep(ex.insertId, 1, pool);
      expect(out.success).toBe(false);
      const [st] = await q('SELECT status, error_message FROM workflow_execution_steps WHERE workflow_execution_id = ?', [ex.insertId]);
      expect(st.error_message).toMatch(/not in a workflow/);
      // An SU-minted CTA with a hand-made plan (the frozen params copied), and a workflow-minted one under the button's own name.
      const hand = await ctaService.mintCta(pool, { name: 'my own button', prompt: 'p', mode: 'once', timeout: '1d', protection: 'none', mint_source: 'su', minted_by: 6,
        attributed_user_id: 1, options: [{ value: 'done', label: 'Done', plan: [{ fn: 'followup_digest_action', params }], result_template: '[[1.output.message]]' }] });
      const wf = await ctaService.mintCta(pool, { name: svc.buttonName(a, digestId), prompt: 'p', mode: 'once', timeout: '1d', protection: 'none', mint_source: 'workflow', source_execution_id: ex.insertId,
        attributed_user_id: 1, options: [{ value: 'done', label: 'Done', plan: [{ fn: 'followup_digest_action', params }], result_template: '[[1.output.message]]' }] });
      // A superuser's hand-mint under the button's OWN name, su-minted, attributed to the recipient, the frozen params:
      // indistinguishable but for its id, which is not the one the ledger recorded.
      const forged = await ctaService.mintCta(pool, { name: svc.buttonName(a, digestId), prompt: 'p', mode: 'once', timeout: '1d', protection: 'none', mint_source: 'su', minted_by: 6,
        attributed_user_id: 1, options: [{ value: 'done', label: 'Done', plan: [{ fn: 'followup_digest_action', params }], result_template: '[[1.output.message]]' }] });
      for (const r of [hand, wf, forged]) {
        const u = require('../lib/ctaLinks').ctaUrls(r.token, r.options).urls.done;
        expect((await click(u)).html).toContain('Nothing changed: this link is no longer valid.');
      }
      expect((await row(a)).state).toBe('open');
      expect(await evs(a)).toEqual([]);
      expect((await click(links.get(a).done)).html).toContain('Marked done.');
      expect((await row(a)).state).toBe('done');
    });

    test('two clicks on the same button at once: one acts, the other meets the spent link', async () => {
      const a = await item({});
      const { links } = await mintFor([a]);
      const rs = await Promise.all([click(links.get(a).done), click(links.get(a).not_needed)]);
      const acted = rs.filter((r) => /Marked done\.|Closed: no reply needed\./.test(r.html));
      expect(acted).toHaveLength(1);
      expect(rs.filter((r) => r.html.includes('This link has already been used.'))).toHaveLength(1);
      expect(await evs(a)).toHaveLength(1);
      expect(await q('SELECT COUNT(*) n FROM cta_executions')).toEqual([{ n: 1 }]);
    });

    test('(ii) a real digest: of that person, a mailable state, listing the item', async () => {
      const a = await item({});
      const other = await item({ party: 'email:o@example.com' });
      const { digestId } = await mintFor([a, other], { shown: { due_soon: [], new: [], open: [a] } });
      const { params } = await armClick(a, digestId, 'snooze');
      const ot = await armClick(other, digestId, 'done');
      expect(await call(ot.params)).toEqual(INVALID);                                                   // not in its shown lists
      await q('UPDATE followup_digests SET user_id = 2 WHERE id = ?', [digestId]);
      expect(await call(params)).toEqual(INVALID);                                                      // another person's digest
      await q('UPDATE followup_digests SET user_id = 1 WHERE id = ?', [digestId]);
      for (const st of ['empty', 'failed', 'closed']) {
        await q('UPDATE followup_digests SET state = ? WHERE id = ?', [st, digestId]);
        expect([st, await call(params)]).toEqual([st, INVALID]);
      }
      expect((await row(a)).state).toBe('open');
      expect((await row(other)).state).toBe('open');
      const until = `Snoozed until ${firmDay(2).setLocale('en-US').toFormat('cccc, LLLL d')}.`;
      await q("UPDATE followup_digests SET state = 'unsure' WHERE id = ?", [digestId]);
      expect(await call(params)).toEqual({ success: true, output: { changed: true, message: until, state: 'snoozed' } });
      await q("UPDATE followup_items SET state = 'open', snooze_until = NULL WHERE id = ?", [a]);
      await q("UPDATE followup_digests SET state = 'sent' WHERE id = ?", [digestId]);
      expect(await call(params)).toEqual({ success: true, output: { changed: true, message: until, state: 'snoozed' } });
      await q('DELETE FROM followup_digests WHERE id = ?', [digestId]);
      expect(await call(params)).toEqual(INVALID);                                                      // no such digest
    });

    test('(b) a digest older than the links\' life + a day changes nothing', async () => {
      const a = await item({});
      const { digestId } = await mintFor([a]);
      const { params } = await armClick(a, digestId, 'done');
      expect(svc.BUTTON_DIGEST_MAX_AGE_DAYS).toBe(5);   // the links' 4 days + 1
      await q('UPDATE followup_digests SET digest_date = ? WHERE id = ?', [firmDay(-6).toISODate(), digestId]);
      expect(await call(params)).toEqual(INVALID);
      expect((await row(a)).state).toBe('open');
      await q('UPDATE followup_digests SET digest_date = ? WHERE id = ?', [firmDay(-5).toISODate(), digestId]);
      expect((await call(params)).output.changed).toBe(true);
    });

    test('(c) a row still "claimed": without shown (it died before its send) nothing; with shown (stuck after its send) the button works', async () => {
      const a = await item({});
      const { digestId } = await mintFor([a], { state: 'claimed', shown: null });
      const { params } = await armClick(a, digestId, 'done');
      expect(await call(params)).toEqual(INVALID);
      expect((await row(a)).state).toBe('open');
      const [l] = await q('SELECT id FROM cta_links');
      await q('UPDATE followup_digests SET shown = ? WHERE id = ?', [JSON.stringify({ due_soon: [], new: [], open: [a] }), digestId]);
      expect(await call(params)).toEqual(INVALID);                                   // listed, but no recorded link id
      await q('UPDATE followup_digests SET shown = ? WHERE id = ?', [JSON.stringify({ due_soon: [], new: [], open: [a], buttons: { [a]: l.id + 1 } }), digestId]);
      expect(await call(params)).toEqual(INVALID);                                   // another link's id
      await q('UPDATE followup_digests SET shown = ? WHERE id = ?', [JSON.stringify({ due_soon: [], new: [], open: [a], buttons: { [a]: l.id } }), digestId]);
      expect((await call(params)).output.changed).toBe(true);
    });

    test('(c) the tick writes shown on the claimed row BEFORE the send; a retry re-claim clears the last attempt\'s', async () => {
      const a = await item({});
      let atSend = null;
      sendSpy.mockImplementation(async () => { atSend = (await q('SELECT state, shown FROM followup_digests'))[0]; return { ok: true }; });
      await svc.runTick(pool, { now: NOW });
      expect(atSend.state).toBe('claimed');
      const [l] = await q('SELECT id FROM cta_links');
      expect(atSend.shown).toMatchObject({ open: [a], buttons: { [a]: l.id } });
      await q("UPDATE followup_digests SET state = 'failed', attempts = 1");
      const c = await svc.claim(pool, 1, '2026-12-10', NOW);
      expect(c.retry).toBe(true);
      expect(await q('SELECT state, shown FROM followup_digests')).toEqual([{ state: 'claimed', shown: null }]);
    });

    test('(c) a DB error writing shown before the send: that row is failed (retried later), the tick goes on to the next person', async () => {
      await user(2, { fname: 'Blake' });
      await item({});
      await item({ party: 'email:two@example.com', owner: 2 });
      const real = pool.query.bind(pool);
      let thrown = 0;
      const spy = jest.spyOn(pool, 'query').mockImplementation((sql, p) => {
        if (!thrown && /^UPDATE followup_digests SET `shown` = \? WHERE id = \? AND state = 'claimed'/.test(String(sql))) {
          thrown++;
          return Promise.reject(Object.assign(new Error('connection lost'), { code: 'PROTOCOL_CONNECTION_LOST' }));
        }
        return real(sql, p);
      });
      let r;
      try { r = await svc.runTick(pool, { now: NOW }); } finally { spy.mockRestore(); }
      expect(thrown).toBe(1);
      expect(r).toMatchObject({ sent: 1, failed: 1 });
      expect(sendSpy).toHaveBeenCalledTimes(1);
      const rows = await q('SELECT user_id, state, attempts, error FROM followup_digests ORDER BY user_id');
      expect(rows.map((x) => x.state).sort()).toEqual(['failed', 'sent']);
      expect(rows.find((x) => x.state === 'failed').error).toBe('Error:PROTOCOL_CONNECTION_LOST');
      const again = await svc.runTick(pool, { now: new Date(NOW.getTime() + 5 * 60_000) });
      expect(again.sent).toBe(1);
      expect(await q("SELECT COUNT(*) n FROM followup_digests WHERE state = 'sent'")).toEqual([{ n: 2 }]);
    });

    test('(d) the digest\'s read of the inbound is required: a link frozen without it changes nothing', async () => {
      const a = await item({});
      const { digestId } = await mintFor([a]);
      const [l] = await q('SELECT id, options FROM cta_links');
      const freeze = async (v) => {   // the link's frozen params, rewritten (an older or hand-made mint)
        const opts = typeof l.options === 'string' ? JSON.parse(l.options) : JSON.parse(JSON.stringify(l.options));
        for (const o of opts) { if (v === undefined) delete o.plan[0].params.expect_last_inbound_at; else o.plan[0].params.expect_last_inbound_at = v; }
        await q('UPDATE cta_links SET options = ? WHERE id = ?', [JSON.stringify(opts), l.id]);
      };
      await freeze(undefined);
      const { params } = await armClick(a, digestId, 'done');
      expect(params.expect_last_inbound_at).toBeUndefined();
      expect(await call(params)).toEqual(INVALID);
      await freeze('not a date');
      expect(await call({ ...params, expect_last_inbound_at: 'not a date' })).toEqual(INVALID);
      expect((await row(a)).state).toBe('open');
    });

    test('(a) the recorded link\'s option must be ONE step of this function: a rewritten plan changes nothing', async () => {
      const a = await item({});
      const { digestId } = await mintFor([a]);
      const { ctaId, params } = await armClick(a, digestId, 'done');
      const [l] = await q('SELECT options FROM cta_links WHERE id = ?', [ctaId]);
      const orig = typeof l.options === 'string' ? JSON.parse(l.options) : l.options;
      const rewrite = async (plan) => {
        const opts = JSON.parse(JSON.stringify(orig));
        opts.find((o) => o.value === 'done').plan = plan;
        await q('UPDATE cta_links SET options = ? WHERE id = ?', [JSON.stringify(opts), ctaId]);
      };
      await rewrite([{ fn: 'followup_digest_action', params }, { fn: 'followup_digest_action', params }]);
      expect(await call(params)).toEqual(INVALID);                                   // two steps
      await rewrite([{ fn: 'lookup_contact', params }]);
      expect(await call(params)).toEqual(INVALID);                                   // another function's step
      expect((await row(a)).state).toBe('open');
      await rewrite([{ fn: 'followup_digest_action', params }]);
      expect((await call(params)).output.changed).toBe(true);
    });

    test('(iii) the recipient must still be active staff who may act on follow-ups', async () => {
      const a = await item({});
      const { digestId, links } = await mintFor([a]);
      await q("UPDATE users SET user_auth = 'unauthorized' WHERE user = 1");
      expect((await click(links.get(a).done)).html).toContain('Nothing changed: this link is no longer valid.');
      expect((await row(a)).state).toBe('open');
      await q("UPDATE users SET user_auth = 'authorized', roles = 'automation' WHERE user = 1");
      const { params } = await armClick(a, digestId, 'not_needed');
      expect(await call(params)).toEqual(INVALID);
      await q("UPDATE users SET roles = 'form_dev' WHERE user = 1");                // a role without followups.manage
      expect(await call(params)).toEqual(INVALID);
      expect((await row(a)).state).toBe('open');
      await q("UPDATE users SET roles = 'attorney' WHERE user = 1");
      expect((await call(params)).output.changed).toBe(true);
    });
  });

  test('the audience: someone who cannot open the Follow-ups page gets no digest and no ledger row', async () => {
    await item({});
    await q("UPDATE users SET roles = 'form_dev' WHERE user = 1");
    const r = await svc.runTick(pool, { now: NOW });
    expect(r.due).toBe(0);
    expect(sendSpy).not.toHaveBeenCalled();
    expect(await q('SELECT COUNT(*) n FROM followup_digests')).toEqual([{ n: 0 }]);
    await q("UPDATE users SET roles = 'staff,form_dev' WHERE user = 1");
    expect((await svc.runTick(pool, { now: NOW })).sent).toBe(1);
  });

  // ── A button close is a person's close ─────────────────────────────────────
  test('a cta close is never in the dropped view and is never re-opened by --retriage', async () => {
    const a = await item({});
    const { links } = await mintFor([a]);
    expect((await click(links.get(a).not_needed)).html).toContain('Closed: no reply needed.');
    const dropped = await list.listFollowups(pool, { owner: 'all', dropped: true, days: 30, now: new Date() });
    expect(dropped.rows.map((r) => r.id)).not.toContain(a);
    const closed = await list.listFollowups(pool, { owner: 'all', state: 'closed', days: 30, now: new Date() });
    expect(closed.rows.map((r) => r.id)).toContain(a);
    const { retriage } = require('../scripts/followupsF2Eval');
    const out = await retriage(pool, '2026-01-01', { apply: true, log: () => {} });
    expect(out.reopened).toBe(0);
    expect(await row(a)).toMatchObject({ state: 'done', close_reason: 'no_reply_needed', closed_by: 1 });
  });

  test('the F4 routes cannot claim the cta actor: a body carrying actor / as / cta / detail is ignored', async () => {
    const a = await item({});
    // act()'s cta option itself: only the three button actions, only a real digest id.
    await expect(actions.act(pool, a, 'reassign', { owner_user_id: null }, { userId: 1, cta: { digest_id: 1 } })).rejects.toMatchObject({ status: 400, code: 'bad_input' });
    for (const bad of [0, 'x', -1, null]) {
      await expect(actions.act(pool, a, 'done', {}, { userId: 1, cta: { digest_id: bad } })).rejects.toMatchObject({ status: 400, code: 'bad_input' });
    }
    expect(await row(a)).toMatchObject({ state: 'open', owner_user_id: 1 });
    expect(await evs(a)).toEqual([]);
    const r = await req(`/api/followups/${a}/done`, { method: 'POST', headers: staffTok(1),
      json: { actor: 'cta', as: { detail: { for_user: 9 } }, cta: { digest_id: 5 }, detail: { via: 'digest' } } });
    expect(r.status).toBe(200);
    expect(await evs(a)).toEqual([{ actor: 'user:1', action: 'done', detail: { from_state: 'open' } }]);
  });

  // ── Failures, the switch, the dry render, the ledger ───────────────────────
  test('no active superuser: the digest still goes out, without buttons; ONE warning that day, error when it repeats within 7 days', async () => {
    const a = await item({});
    await q("UPDATE users SET roles = 'it,admin' WHERE user = 6");
    const mintSpy = jest.spyOn(ctaService, 'mintCta');
    const r = await svc.runTick(pool, { now: NOW });
    expect(r.sent).toBe(1);
    expect(buttonsIn(mailOf().html, a)).toBeNull();
    expect(mailOf().html).toContain(`?open=tabFollowups~item-${a}`);
    expect(await nCta()).toBe(0);
    const al = alerting.alert.mock.calls.filter((c) => c[1].kind === 'followup_digest_buttons').map((c) => c[1]);
    expect(al).toHaveLength(1);
    expect(al[0]).toMatchObject({ severity: 'warning', ref_table: 'users', ref_id: 1, dedup_key: 'followup_digest_buttons:1:2026-12-10' });
    expect(al[0].message).toMatch(/^User 1, 2026-12-10: 1 of 1 item\(s\) went out without/);
    expect(al[0].message).toContain('(Error:no_superuser)');
    expect(mintSpy).not.toHaveBeenCalled();        // no SU: nothing is even attempted
    mintSpy.mockRestore();
    // The alert sink is mocked: record the first one as the real alerting would, then a later day repeats.
    await q("INSERT INTO system_alerts (id, source, kind, group_key, severity, title, ref_table, ref_id, created_at) VALUES (1, 'followups', 'followup_digest_buttons', 'followup_digest_buttons', 'warning', 't', 'users', 1, ?)", [NOW]);
    alerting.alert.mockClear();
    await q("UPDATE users SET followup_digest_days = 'Sunday' WHERE user = 1");
    const sunday = new Date('2026-12-13T23:00:00Z');
    await svc.runTick(pool, { now: sunday });
    const al2 = alerting.alert.mock.calls.filter((c) => c[1].kind === 'followup_digest_buttons').map((c) => c[1]);
    expect(al2.map((x) => x.severity)).toEqual(['error']);
  });

  test('one mint fails: that line goes out without buttons, the others keep theirs; the digest is "sent"', async () => {
    const a = await item({});
    const b = await item({ party: 'email:w@example.com' });
    const spy = jest.spyOn(ctaService, 'mintCta');
    spy.mockRejectedValueOnce(Object.assign(new Error('boom'), { code: 'ER_LOCK_WAIT_TIMEOUT' }));
    const r = await svc.runTick(pool, { now: NOW });
    spy.mockRestore();
    expect(r.sent).toBe(1);
    expect(await q('SELECT state FROM followup_digests')).toEqual([{ state: 'sent' }]);
    const html = mailOf().html;
    const withButtons = [a, b].filter((id) => buttonsIn(html, id));
    expect(withButtons).toHaveLength(1);
    expect(await nCta()).toBe(1);
    expect(alerting.alert.mock.calls.filter((c) => c[1].kind === 'followup_digest_buttons').map((c) => c[1].message))
      .toEqual([expect.stringMatching(/1 of 2 item\(s\).*\(Error:ER_LOCK_WAIT_TIMEOUT\)/)]);
  });

  test('the switch "0": no buttons and no mint; the digest goes out as before', async () => {
    await reset({ followup_digest_buttons: '0' });
    const a = await item({});
    expect((await svc.runTick(pool, { now: NOW })).sent).toBe(1);
    expect(buttonsIn(mailOf().html, a)).toBeNull();
    expect(await nCta()).toBe(0);
    expect(alerting.alert.mock.calls.filter((c) => c[1].kind === 'followup_digest_buttons')).toHaveLength(0);
  });

  test('an item with no last_inbound_at gets no buttons (the action requires the digest\'s read of it); the others keep theirs', async () => {
    const a = await item({});
    const b = await item({ party: 'email:n@example.com' });
    await q('UPDATE followup_items SET last_inbound_at = NULL WHERE id = ?', [b]);
    expect((await svc.runTick(pool, { now: NOW })).sent).toBe(1);
    expect(buttonsIn(mailOf().html, a).all).toHaveLength(3);
    expect(buttonsIn(mailOf().html, b)).toBeNull();
    expect(await nCta()).toBe(1);
    expect(alerting.alert.mock.calls.filter((c) => c[1].kind === 'followup_digest_buttons')).toHaveLength(0);
  });

  // ── F3c: Still open is short ───────────────────────────────────────────────
  describe('Still open folds the older items (followup_digest_open_days)', () => {
    async function world() {
      return {
        d3: await item({ party: 'phone:2025550131', category: 'vendor', opened: '2026-12-07 15:00:00', want: 'Three days.' }),
        d4: await item({ party: 'phone:2025550132', category: 'vendor', opened: '2026-12-06 15:00:00', want: 'Four days.' }),
        old: await item({ party: 'phone:2025550133', category: 'unknown', opened: '2026-11-20 15:00:00', want: 'Weeks.' }),
        client: await item({ party: 'phone:2025550134', category: 'client', opened: '2026-11-20 15:00:00', want: 'Old client.' }),
        lead: await item({ party: 'phone:2025550135', category: 'lead', opened: '2026-11-20 15:00:00', want: 'Old lead.' }),
        court: await item({ party: 'phone:2025550138', category: 'court_trustee', opened: '2026-11-20 15:00:00', want: 'Old court.' }),
        counsel: await item({ party: 'phone:2025550139', category: 'counsel', opened: '2026-11-20 15:00:00', want: 'Old counsel.' }),
      };
    }
    const shownNow = async () => { const [r] = await q('SELECT id, shown FROM followup_digests WHERE user_id = 1'); return r; };

    test('default 3: day 3 listed, day 4 folded; a client, lead, court / trustee or counsel of any age listed; ONE counted line to the page, in HTML and text; folded items get no buttons and sit under open_folded', async () => {
      const w = await world();
      await svc.runTick(pool, { now: NOW });
      const m = mailOf();
      for (const id of [w.d3, w.client, w.lead, w.court, w.counsel]) expect([id, buttonsIn(m.html, id).all.length]).toEqual([id, 3]);
      for (const id of [w.d4, w.old]) expect([id, m.html.includes(`data-item="${id}"`)]).toEqual([id, false]);
      expect(m.html).toContain('<h3 style="font-size:15px;margin:20px 0 8px;padding-bottom:4px;border-bottom:1px solid #ddd">Still open (7)</h3>');
      expect(m.html).toContain('<p data-folded style="margin:0 0 12px">2 older follow-ups are still open — <a href="https://app.example.com/?open=tabFollowups" style="color:#1a5fb4">see them on the Follow-ups page</a>.</p>');
      expect(m.html.indexOf('data-folded')).toBeGreaterThan(m.html.lastIndexOf('data-item='));
      expect(m.text).toContain('STILL OPEN (7)');
      expect(m.text).toContain('2 older follow-ups are still open — see them on the Follow-ups page: https://app.example.com/?open=tabFollowups');
      for (const x of ['Four days.', 'Weeks.']) expect([x, m.html.includes(x) || m.text.includes(x)]).toEqual([x, false]);
      expect(m.text).toMatch(/^Hi Avery, 7 people are waiting on the office\./);
      const dg = await shownNow();
      expect([dg.shown.open_folded.count, [...dg.shown.open_folded.ids].sort((a, b) => a - b)]).toEqual([2, [w.d4, w.old].sort((a, b) => a - b)]);
      const listed = [w.d3, w.client, w.lead, w.court, w.counsel].sort((a, b) => a - b);
      expect([...dg.shown.open].sort((a, b) => a - b)).toEqual(listed);
      expect(Object.keys(dg.shown.buttons).map(Number).sort((a, b) => a - b)).toEqual(listed);
      expect((await q('SELECT name FROM cta_links ORDER BY id')).map((r) => r.name).sort())
        .toEqual(listed.map((id) => svc.buttonName(id, dg.id)).sort());
    });

    test('one folded: "1 older follow-up is still open"; nothing but folded items still sends', async () => {
      const id = await item({ party: 'phone:2025550136', category: 'staff', opened: '2026-11-20 15:00:00' });
      const r = await svc.runTick(pool, { now: NOW });
      expect(r.sent).toBe(1);
      const m = mailOf();
      expect(m.html).toContain('1 older follow-up is still open — ');
      expect(m.text).toMatch(/^Hi Avery, one person is waiting on the office\./);
      expect(await nCta()).toBe(0);
      expect((await shownNow()).shown.open_folded).toEqual({ count: 1, ids: [id] });
    });

    test('the setting: 0 lists every one (no line); 4 lists day 4; blank is 3; a bad value stops the digest', async () => {
      await reset({ followup_digest_open_days: '0' });
      let w = await world();
      await svc.runTick(pool, { now: NOW });
      expect(mailOf().html).not.toContain('data-folded');
      for (const id of Object.values(w)) expect([id, mailOf().html.includes(`data-item="${id}"`)]).toEqual([id, true]);
      expect((await shownNow()).shown.open_folded).toEqual({ count: 0, ids: [] });
      await reset({ followup_digest_open_days: '4' });
      w = await world();
      await svc.runTick(pool, { now: NOW });
      expect(mailOf().html).toContain(`data-item="${w.d4}"`);
      expect((await shownNow()).shown.open_folded).toEqual({ count: 1, ids: [w.old] });
      await reset({ followup_digest_open_days: '  ' });
      w = await world();
      await svc.runTick(pool, { now: NOW });
      const of = (await shownNow()).shown.open_folded;
      expect([of.count, [...of.ids].sort((a, b) => a - b)]).toEqual([2, [w.d4, w.old].sort((a, b) => a - b)]);
      await reset({ followup_digest_open_days: '-1' });
      await world();
      const r = await svc.runTick(pool, { now: NOW });
      expect(sendSpy).not.toHaveBeenCalled();
      expect(r).toMatchObject({ sent: 0 });
      expect(alerting.alert.mock.calls.some((c) => c[1].kind === 'followup_digest_config' && /followup_digest_open_days/.test(c[1].message))).toBe(true);
    });

    test('Due soon and New never fold: an old non-client that is due soon, and one opened since the last digest, are listed', async () => {
      const newer = await item({ party: 'phone:2025550137', category: 'vendor', opened: '2026-12-10 20:00:00' });
      await svc.runTick(pool, { now: NOW });
      expect(mailOf().html).toContain(`data-item="${newer}"`);
      expect(mailOf().html).not.toContain('data-folded');
      const g = svc.group([{ id: 9, category: 'vendor', state: 'open', group: 'main', effective_priority: 'high', days_open: 40, opened_at: '2026-10-01T00:00:00Z' }],
        { since: NOW, openDays: 3 });
      expect([g.due_soon.length, g.folded.count]).toEqual([1, 0]);
    });

    test('a forged click for a folded item changes nothing: open_folded is not a list the action accepts, even with a link id recorded for it', async () => {
      const w = await world();
      await svc.runTick(pool, { now: NOW });
      const dg = await shownNow();
      await nudge();
      // An SU mints the button the tick never made, and the DB records its id as if the tick had.
      const foldedRow = await list.rowById(pool, w.d4);
      const receipt = await ctaService.mintCta(pool, { name: svc.buttonName(w.d4, dg.id), prompt: 'x', options: svc.buttonOptions(foldedRow, { digestId: dg.id, userId: 1 }),
        mode: 'once', timeout: '1d', protection: 'none', mint_source: 'su', minted_by: 6, attributed_user_id: 1 }, { now: new Date() });
      const forged = { ...dg.shown, buttons: { ...dg.shown.buttons, [String(w.d4)]: Number(receipt.id) } };
      await q('UPDATE followup_digests SET shown = ? WHERE id = ?', [JSON.stringify(forged), dg.id]);
      const before = await nEvents();
      const res = await click(`${firmConfig.publicUrl()}/c/${receipt.token}/done`);
      expect(res.html).toContain('Nothing changed: this link is no longer valid.');
      expect((await row(w.d4)).state).toBe('open');
      expect(await nEvents()).toBe(before);
      // Control: the same forgery with the item moved into `open` acts — the list is what refused it.
      const again = await ctaService.mintCta(pool, { name: svc.buttonName(w.d4, dg.id), prompt: 'x', options: svc.buttonOptions(foldedRow, { digestId: dg.id, userId: 1 }),
        mode: 'once', timeout: '1d', protection: 'none', mint_source: 'su', minted_by: 6, attributed_user_id: 1 }, { now: new Date() });
      await q('UPDATE followup_digests SET shown = ? WHERE id = ?',
        [JSON.stringify({ ...forged, open: [...forged.open, w.d4], buttons: { ...forged.buttons, [String(w.d4)]: Number(again.id) } }), dg.id]);
      expect((await click(`${firmConfig.publicUrl()}/c/${again.token}/done`)).html).toContain('Marked done.');
      expect((await row(w.d4)).state).toBe('done');
    });

    test('which categories fold: every triage category but the four always listed; personal is never shown; an untriaged item (NULL) is listed', () => {
      const CATS = require('../services/followupTriageService').CATEGORIES;
      const row = (id, category) => ({ id, category, state: 'open', group: 'main', effective_priority: 'normal', days_open: 30, opened_at: '2026-10-01T00:00:00Z' });
      const rows = [...CATS.map((c, i) => row(i + 1, c)), row(99, null)];
      const g = svc.group(rows, { since: NOW, openDays: 3 });
      const cat = (ids) => ids.map((id) => (id === 99 ? null : CATS[id - 1])).sort((a, b) => String(a).localeCompare(String(b)));
      expect(cat(g.open.map((r) => r.id))).toEqual(['client', 'counsel', 'court_trustee', 'lead', null].sort((a, b) => String(a).localeCompare(String(b))));
      expect(cat(g.folded.ids)).toEqual(CATS.filter((c) => !['client', 'counsel', 'court_trustee', 'lead', 'personal'].includes(c)).sort());
      expect(cat(g.folded.ids)).toEqual(['automated_notice', 'spam', 'staff', 'unknown', 'vendor', 'vendor_pitch']);
    });

    test('the dry render folds the same way and mints nothing', async () => {
      const w = await world();
      const files = {};
      const { dryRender } = require('../scripts/followupsF3DryRender');
      const r = await dryRender(pool, { user: '1', at: NOW.toISOString(), out: '/x/out' }, { log: () => {}, writeFile: (f, c) => { files[f] = c; } });
      expect(r.built.buttons).toBe(5);
      expect(files['/x/out.html']).toContain('2 older follow-ups are still open');
      expect(files['/x/out.html']).not.toContain(`data-item="${w.d4}"`);
      expect(await nCta()).toBe(0);
    });
  });

  describe('what expiry closed since the last digest (T5 part 2)', () => {
    let seq = 0;
    /** An item expiry closed (or one that was, and is now something else), with its 'expired' event at `at`. */
    async function expired({ owner = 1, at = '2026-12-10 20:00:00', days = 7, state = 'dismissed', reason = 'expired' } = {}) {
      const id = await item({ party: `phone:20255502${String(++seq).padStart(2, '0')}`, category: 'unknown', want: null, owner, state,
        closeReason: state === 'open' ? null : reason, opened: '2026-11-25 15:00:00' });
      await q("INSERT INTO followup_events (item_id, actor, action, detail, at) VALUES (?, 'system', 'expired', ?, ?)",
        [id, JSON.stringify({ days, kept: 'no_message', last_inbound_at: '2026-11-25T15:00:00.000Z', folded_at: '2026-11-25T16:00:00.000Z' }), at]);
      return id;
    }
    const shownNow = async () => { const [r] = await q("SELECT id, state, shown FROM followup_digests WHERE user_id = 1 AND digest_date = '2026-12-10'"); return r; };
    const LINE2 = '2 unknown callers who left no message were closed after 7 days without calling again';

    test('counted: theirs and unowned, closed since the last sent digest and still closed by expiry — not another person\'s, not earlier, not restored, not another close; ONE line in HTML and text, no buttons, under shown.expired', async () => {
      await q("INSERT INTO followup_digests (user_id, digest_date, state, claimed_at, sent_at, as_of) VALUES (1, '2026-12-09', 'sent', '2026-12-09 23:00:00', '2026-12-09 23:00:00', '2026-12-10 05:00:00')");
      const client = await item({ party: 'phone:2025550140', category: 'client', opened: '2026-12-10 15:00:00' });
      const mine = await expired({ at: '2026-12-10 06:00:00' });
      const unowned = await expired({ owner: null, at: '2026-12-10 22:00:00' });
      await expired({ owner: 6 });                                     // another person's
      await expired({ at: '2026-12-10 04:00:00' });                    // before the last digest read its list (inside a first digest's 24 h)
      await expired({ state: 'open' });                                // restored: back on the list
      await expired({ reason: 'dismissed' });                          // closed again by something else
      expect((await svc.runTick(pool, { now: NOW })).sent).toBe(1);
      const m = mailOf();
      expect(m.html).toContain(`<p data-expired style="margin-top:20px">${LINE2} — <a href="https://app.example.com/?open=tabFollowups" style="color:#1a5fb4">they are in the Dropped view of the Follow-ups page</a>.</p>`);
      expect(m.text).toContain(`${LINE2} — they are in the Dropped view of the Follow-ups page: https://app.example.com/?open=tabFollowups`);
      expect(m.html.match(/data-expired/g)).toHaveLength(1);
      expect(m.html.indexOf('data-expired')).toBeGreaterThan(m.html.lastIndexOf('data-item='));
      for (const id of [mine, unowned]) expect([id, m.html.includes(`data-item="${id}"`)]).toEqual([id, false]);
      expect(m.text).toMatch(/^Hi Avery, 2 people are waiting on the office\./);   // the client, and the restored item (folded: old, unknown)
      const dg = await shownNow();
      expect(dg.shown.expired).toEqual({ count: 2, ids: [mine, unowned].sort((a, b) => a - b) });
      expect(Object.keys(dg.shown.buttons).map(Number)).toEqual([client]);
      expect(await nCta()).toBe(1);
    });

    test('a digest whose only line it is still goes out: "nobody is waiting", no intro, the singular line; with nothing at all, no mail', async () => {
      const id = await expired({});
      const r = await svc.runTick(pool, { now: NOW });
      expect([r.sent, r.empty]).toEqual([1, 0]);
      const m = mailOf();
      expect(m.text).toMatch(/^Hi Avery, nobody is waiting on the office\.\n/);
      expect(m.html).not.toContain('data-intro');
      expect(m.text).not.toContain('These are the people waiting');
      expect(m.html).toContain('1 unknown caller who left no message was closed after 7 days without calling again — ');
      expect(m.html).not.toContain('<h3');
      const dg = await shownNow();
      expect([dg.state, dg.shown.expired]).toEqual(['sent', { count: 1, ids: [id] }]);
      expect(await nCta()).toBe(0);

      await reset();
      await expired({ at: '2026-12-09 20:00:00' });                    // before a first digest's 24 h
      const r2 = await svc.runTick(pool, { now: NOW });
      expect([r2.sent, r2.empty]).toEqual([0, 1]);
      expect(sendSpy).not.toHaveBeenCalled();
    });

    test('the days named only when every close used the same number', async () => {
      await expired({ days: 7 });
      await expired({ days: 10 });
      await svc.runTick(pool, { now: NOW });
      const m = mailOf();
      expect(m.html).toContain('2 unknown callers who left no message were closed without calling again — ');
      expect(m.text).toContain('2 unknown callers who left no message were closed without calling again — ');
      await reset();
      await expired({ days: 1 });
      await svc.runTick(pool, { now: NOW });
      expect(mailOf().text).toContain('1 unknown caller who left no message was closed after 1 day without calling again');
    });

    test('expiredSince: a since or until that is not a Date is refused', async () => {
      await expect(list.expiredSince(pool, { owner: 1, includeUnowned: true, since: '2026-12-10', until: NOW })).rejects.toThrow(/since must be a Date/);
      await expect(list.expiredSince(pool, { owner: 1, includeUnowned: true, since: NOW })).rejects.toThrow(/until must be a Date/);
    });

    test('L2: each close is counted in exactly one digest — up to this digest\'s stored as_of (rounded to the second), the next one from there', async () => {
      const at = new Date('2026-12-10T23:00:00.600Z');                 // stored as as_of 23:00:01 (DATETIME(0) rounds)
      const onIt = await expired({ at: '2026-12-10 23:00:01' });
      const after = await expired({ at: '2026-12-10 23:00:02' });
      expect((await svc.runTick(pool, { now: at })).sent).toBe(1);
      const dg = await shownNow();
      expect(dg.shown.expired).toEqual({ count: 1, ids: [onIt] });
      const [{ as_of: asOf }] = await q("SELECT as_of FROM followup_digests WHERE id = ?", [dg.id]);
      expect(asOf.toISOString()).toBe('2026-12-10T23:00:01.000Z');
      // the next digest's window starts at that stored as_of: the second close, never the first again
      const next = await list.expiredSince(pool, { owner: 1, includeUnowned: true, since: asOf, until: new Date('2026-12-11T23:00:00Z') });
      expect(next).toMatchObject({ count: 1, ids: [after] });
    });

    test('L8: a Restore folded into the party\'s open item leaves the row dismissed / expired, and it is not counted', async () => {
      const id = await expired({});
      const [{ party_key: party }] = await q('SELECT party_key FROM followup_items WHERE id = ?', [id]);
      const open = await item({ party, category: 'unknown', want: null, opened: '2026-12-10 21:00:00' });
      const r = await require('../services/followupActionService').act(pool, id, 'restore', {}, { userId: 6 });
      expect(r).toMatchObject({ changed: true });
      expect(await row(id)).toMatchObject({ state: 'dismissed', close_reason: 'expired' });   // the merged path: this row stays closed
      expect((await row(open)).state).toBe('open');
      expect(await list.expiredSince(pool, { owner: 1, includeUnowned: true, since: new Date('2026-12-09T00:00:00Z'), until: NOW })).toMatchObject({ count: 0, ids: [] });
      await svc.runTick(pool, { now: NOW });
      expect((await shownNow()).shown.expired).toEqual({ count: 0, ids: [] });
      expect(mailOf().html).not.toContain('data-expired');
    });

    test('the dry render carries the line', async () => {
      await expired({});
      await expired({});
      const files = {};
      const { dryRender } = require('../scripts/followupsF3DryRender');
      await dryRender(pool, { user: '1', at: NOW.toISOString(), out: '/x/out' }, { log: () => {}, writeFile: (f, c) => { files[f] = c; } });
      expect(files['/x/out.html']).toContain(LINE2);
      expect(await nCta()).toBe(0);
    });
  });

  test('the dry render mints nothing: its buttons carry the placeholder token on the real host', async () => {
    const a = await item({});
    const files = {};
    const { dryRender } = require('../scripts/followupsF3DryRender');
    const r = await dryRender(pool, { user: '1', at: NOW.toISOString(), out: '/x/out' }, { log: () => {}, writeFile: (f, c) => { files[f] = c; } });
    expect(r.built.buttons).toBe(1);
    const btn = buttonsIn(files['/x/out.html'], a);
    expect(btn.all).toEqual(['done', 'snooze', 'not_needed'].map((v) => `${firmConfig.publicUrl()}/c/&lt;token&gt;/${v}`));
    expect(await nCta()).toBe(0);
    expect(await q('SELECT COUNT(*) n FROM followup_digests')).toEqual([{ n: 0 }]);
    expect(sendSpy).not.toHaveBeenCalled();
  });

  test('the ledger is unchanged with buttons on: overlapping and repeated ticks send once and mint once', async () => {
    await item({});
    await item({ party: 'email:v@example.com' });
    const rs = await Promise.all([svc.runTick(pool, { now: NOW }), svc.runTick(pool, { now: NOW }), svc.runTick(pool, { now: NOW })]);
    await svc.runTick(pool, { now: new Date(NOW.getTime() + 5 * 60_000) });
    expect(rs.reduce((n, r) => n + r.sent, 0)).toBe(1);
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(await nCta()).toBe(2);
    expect(await q('SELECT state, attempts FROM followup_digests')).toEqual([{ state: 'sent', attempts: 1 }]);
  });

  test('mint cost: 37 items (Stuart\'s render) — measured, and bounded', async () => {
    const ids = [];
    for (let i = 0; i < 37; i++) ids.push(await item({ party: `email:p${i}@example.com` }));
    const t0 = Date.now();
    const { links } = await mintFor(ids);
    const ms = Date.now() - t0;
    expect(links.size).toBe(37);
    expect(await nCta()).toBe(37);
    process.stdout.write(`\n[F3b mint cost] 37 items minted in ${ms} ms (local MySQL 8.4)\n`);
    expect(ms).toBeLessThan(15_000);
  });
});
