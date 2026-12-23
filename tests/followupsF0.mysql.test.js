/**
 * Follow-ups F0 on real MySQL — the website acknowledgement (wf 27 v13).
 *
 * Gated: YC_TEST_MYSQL_URL names a scratch `*_test` database (never the
 * production proxy port). Give it its OWN database: it drops and rebuilds
 * every table it touches. Tables and their keys are lifted from
 * ref/database.sql (CREATE TABLE plus its trailing ALTER … ADD KEY / MODIFY …
 * AUTO_INCREMENT blocks; foreign keys left out). wf 27 v12 is the fixture
 * tests/fixtures/wf27_v12_steps.json — the 50 step rows as read live on
 * 2026-12-09 (definitions only, no run data).
 *
 * Real: routes/workflows.js and routes/api.appSettings.js behind a real signed
 * JWT, the workflow engine (executeSingleStep: settings prefetch, firm tokens,
 * resolvePlaceholders, the safe-mode QuickJS child, error policies), the
 * internal-function registry, scripts/followupsF0AckSettings.js. Stubbed: the
 * two send functions (so nothing is sent), the domain-event emit and the Cloud
 * Tasks doorbell.
 *
 * What it pins:
 *   A. the seed script — CHECK writes nothing; --apply inserts the missing
 *      rows only, keeps the firm's own, refuses a differently-spelled or
 *      secret row and a missing fallback sender; rerunnable.
 *   B. snippet 1 (the draft) run whole, as Fred pastes it, against the real
 *      routes on MySQL-stored JSON: GO, and the draft the server holds is v13
 *      as built (lib/versionDiff.draftFingerprint of the stored rows = the
 *      fingerprint the publish states); a rerun writes nothing; a base that
 *      differs, or a foreign draft, is a NO-GO with nothing written; a run
 *      broken part-way resumes.
 *   C. snippet 2 (the publish): NO-GO until the settings exist; GO publishes
 *      v13 with v12 untouched; a draft edited after the draft snippet is a NO-GO.
 *   D. steps 51–57 through the engine, on v13 as published: who is
 *      acknowledged by which channel, and that intake always reaches step 8 —
 *      re-entry, suspicious, a missing setting, an opted-out number, a failed
 *      send, a name typed with tokens.
 *   E. (optional) the replay: F0_REPLAY_FILE names a local JSON dump of stored
 *      wf 27 run variables (never committed — they are live leads); every run
 *      is walked from 51 and the counts are printed and asserted.
 */
'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-followups-f0';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const mysql = require('mysql2/promise');
const express = require('express');
const jwt = require('jsonwebtoken');

jest.mock('../lib/domainEvents', () => ({ ...jest.requireActual('../lib/domainEvents'), emit: jest.fn() }));
jest.mock('../lib/taskQueue', () => ({ ...jest.requireActual('../lib/taskQueue'), enqueueJobDispatch: jest.fn(async () => {}) }));

const { primeFirm, resetFirm } = require('./helpers/brandsBr2World');
const { withTransaction } = require('../lib/withTransaction');
const engine = require('../lib/workflow_engine');
const fns = require('../lib/internal_functions');
const { OptOutRefusal } = require('../services/optoutService');
const { draftFingerprint, stepFingerprint } = require('../lib/versionDiff');
const builder = require('../scripts/followupsF0Wf27V13');
const seed = require('../scripts/followupsF0AckSettings');
const V12_ROWS = require('./fixtures/wf27_v12_steps.json');

const { checkTwinUrl } = require('./helpers/twinUrl');

// The URL is judged ONCE, here, by tests/helpers/twinUrl.js checkTwinUrl()
// (an explicit port that is not 3306, no socket path, a *_test database);
// refused, the suite is skipped — no hook runs, nothing connects. Every
// connection is built from TWIN.config, never from the URL.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[followupsF0.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;
const ROOT = path.join(__dirname, '..');
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const TABLES = ['workflows', 'workflow_versions', 'workflow_steps', 'workflow_executions', 'workflow_execution_steps',
  'app_settings', 'app_settings_versions', 'scheduled_jobs', 'brands', 'cases', 'appts', 'users', 'contacts', 'case_relate',
  'field_defs', 'entity_folders'];
const LSG = Object.freeze({ firm_closed_days: '[]', firm_name: 'Legal Solutions Group', 'fe-firm_phone': '2484179800', firm_address: '["1 Main St","Southfield, MI 48075"]' });
const PLAN = builder.plan();
const O = '{' + '{';
const C = '}' + '}';

/** CREATE TABLE + its trailing key / auto-increment ALTERs, from ref/database.sql (no foreign keys). */
function ddl(tables) {
  const lines = fs.readFileSync(path.join(ROOT, 'ref', 'database.sql'), 'utf8').split('\n');
  const out = [];
  for (const t of tables) {
    const i = lines.findIndex((l) => l.startsWith(`CREATE TABLE \`${t}\` (`));
    if (i < 0) throw new Error(`${t} missing from ref/database.sql`);
    const buf = [];
    for (let j = i; j < lines.length; j++) { buf.push(lines[j]); if (/^\) ENGINE=.*;$/.test(lines[j])) break; }
    out.push(buf.join('\n').replace(/;$/, ''));
    for (let j = 0; j < lines.length; j++) {
      if (lines[j] !== `ALTER TABLE \`${t}\``) continue;
      const blk = [lines[j]];
      for (let k = j + 1; k < lines.length; k++) { blk.push(lines[k]); if (/;$/.test(lines[k])) break; }
      if (!blk.some((l) => /ADD CONSTRAINT|FOREIGN KEY/.test(l))) out.push(blk.join('\n').replace(/;$/, ''));
    }
  }
  return out;
}

d('Follow-ups F0 — wf 27 v13 on real MySQL', () => {
  jest.setTimeout(120000);
  let pool; let server; let base;
  const q = async (sql, p) => (await pool.query(sql, p))[0];
  const token = jwt.sign({ sub: 6, username: 'fred', user_type: 'staff', user_auth: 'authorized - su', aud: 'staff', roles: ['su'] },
    process.env.JWT_SECRET, { expiresIn: '1h' });

  /** The shell's apiSend as the snippets see it: root-relative, JSON, throws an ApiError on !ok. */
  const calls = [];
  let failOn = null;   // (method, endpoint, nth) => true to answer 500 instead
  async function apiSend(endpoint, method = 'GET', payload = null) {
    calls.push({ method, endpoint, payload });
    if (failOn && failOn(method, endpoint, calls.filter((c) => c.method === method && c.endpoint === endpoint).length)) {
      const err = new Error('simulated 500'); err.name = 'ApiError'; err.status = 500; err.body = { error: 'simulated' }; throw err;
    }
    const res = await fetch(base + endpoint, {
      method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: payload == null || method === 'GET' ? undefined : JSON.stringify(payload),
    });
    const text = await res.text();
    let data; try { data = text ? JSON.parse(text) : null; } catch (_) { data = text; }
    if (!res.ok) {
      const err = new Error((data && (data.message || data.error)) || `HTTP ${res.status}`);
      err.name = 'ApiError'; err.status = res.status; err.body = data; throw err;
    }
    return data;
  }

  /** Paste a snippet file whole, as Fred does: its own realm, apiSend + crypto + console. → printed lines. */
  async function paste(file) {
    const lines = [];
    const ctx = vm.createContext({ apiSend, crypto: require('crypto').webcrypto, TextEncoder, console: { log: (s) => lines.push(String(s)) } });
    await vm.runInContext(fs.readFileSync(path.join(ROOT, file), 'utf8'), ctx);
    return lines;
  }
  const last = (lines) => lines[lines.length - 1] || '';
  const writes = () => calls.filter((c) => c.method !== 'GET').length;

  async function seedV12(rows = V12_ROWS) {
    await q('DELETE FROM workflow_steps'); await q('DELETE FROM workflow_versions'); await q('DELETE FROM workflows');
    await q('DELETE FROM workflow_executions'); await q('DELETE FROM workflow_execution_steps');
    await q("INSERT INTO workflows (id, name, description, active, current_version, draft_version) VALUES (27, 'static site hit', '', 1, 12, NULL)");
    for (const v of [11, 12]) await q("INSERT INTO workflow_versions (workflow_id, version, name, description, published_at, published_by) VALUES (27, ?, 'static site hit', '', NOW(), 'fred')", [v]);
    for (const r of rows) {
      await q('INSERT INTO workflow_steps (workflow_id, version, step_number, label, note, type, config, error_policy) VALUES (27, 12, ?, ?, ?, ?, ?, ?)',
        [r.step_number, r.label, r.note, r.type, JSON.stringify(r.config), r.error_policy == null ? null : JSON.stringify(r.error_policy)]);
    }
  }
  const stepsOf = (v) => q('SELECT * FROM workflow_steps WHERE workflow_id = 27 AND version = ? ORDER BY step_number', [v]);
  const wf = async () => (await q('SELECT current_version, draft_version FROM workflows WHERE id = 27'))[0];
  async function seedSettings() {
    const conn = await pool.getConnection();
    try { await seed.run(conn, { apply: true, log: () => {} }); } finally { conn.release(); }
  }
  const setSetting = (k, v) => q('UPDATE app_settings SET `value` = ? WHERE `key` = ?', [v, k]);

  beforeAll(async () => {
    pool = mysql.createPool({ ...TWIN.config, connectionLimit: 5, timezone: 'Z' });
    pool.on('connection', (conn) => conn.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`));
    pool.withTransaction = (fn, opts) => withTransaction(pool, fn, opts);
    await q('SET FOREIGN_KEY_CHECKS = 0');
    for (const t of TABLES) await q(`DROP TABLE IF EXISTS \`${t}\``);
    for (const sql of ddl(TABLES)) await q(sql);
    const app = express();
    app.use(express.json({ limit: '5mb' }));
    app.use((req, res, next) => { req.db = pool; next(); });
    app.use(require('../routes/workflows'));
    app.use(require('../routes/api.appSettings'));
    await new Promise((r) => { server = app.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}`; r(); }); });
  });

  beforeEach(async () => {
    calls.length = 0; failOn = null;
    await q('DELETE FROM app_settings');
    await q("INSERT INTO app_settings (`key`, `value`) VALUES ('email_automations', 'automations@4lsg.example'), ('sms_default_from', '2484179800')");
    await primeFirm(LSG);
  });

  afterAll(async () => {
    resetFirm();
    if (server) { if (server.closeAllConnections) server.closeAllConnections(); await new Promise((r) => server.close(r)); }
    if (!pool) return;
    await q('SET FOREIGN_KEY_CHECKS = 0');
    for (const t of TABLES) await q(`DROP TABLE IF EXISTS \`${t}\``);
    await pool.end();
  });

  // ── A. the seed script ───────────────────────────────────────────────────
  describe('A. scripts/followupsF0AckSettings.js', () => {
    const runSeed = async (apply) => {
      const conn = await pool.getConnection(); const log = [];
      try { return { r: await seed.run(conn, { apply, log: (s) => log.push(s) }), log }; } finally { conn.release(); }
    };
    const ackRows = () => q("SELECT `key`, `value` FROM app_settings WHERE `key` LIKE 'web\\_ack\\_%' ORDER BY `key`");

    test('CHECK writes nothing; --apply inserts the nine defaults; a rerun inserts none', async () => {
      const c = await runSeed(false);
      expect(c.r.missing).toHaveLength(9);
      expect(last(c.log)).toMatch(/^\nGO — CHECK passed, nothing written\. --apply inserts 9 row/);
      expect(await ackRows()).toEqual([]);
      const a = await runSeed(true);
      expect(a.r.missing).toHaveLength(9);
      const rows = await ackRows();
      expect(Object.fromEntries(rows.map((r) => [r.key, r.value]))).toEqual({ ...seed.SEED });
      expect((await runSeed(true)).r.missing).toEqual([]);
      expect(await ackRows()).toEqual(rows);
    });

    test('a row the firm already set is kept', async () => {
      await q("INSERT INTO app_settings (`key`, `value`) VALUES ('web_ack_sites', 'LSG')");
      const a = await runSeed(true);
      expect(a.r.missing).toHaveLength(8);
      expect((await q("SELECT `value` FROM app_settings WHERE `key` = 'web_ack_sites'"))[0].value).toBe('LSG');
      expect(a.log.join('\n')).toMatch(/web_ack_sites: present, the firm's own value \(kept\): "LSG"/);
    });

    test('refused, nothing written: a differently-spelled row, a secret row, a missing fallback sender', async () => {
      await q("INSERT INTO app_settings (`key`, `value`) VALUES ('Web_Ack_Sites', 'LSG')");
      await expect(runSeed(true)).rejects.toThrow(/"Web_Ack_Sites", which is the row of web_ack_sites/);
      expect(await q("SELECT COUNT(*) n FROM app_settings WHERE `key` LIKE 'web_ack%'")).toEqual([{ n: 1 }]);
      await q("DELETE FROM app_settings WHERE `key` = 'Web_Ack_Sites'");
      await q("INSERT INTO app_settings (`key`, `value`, is_secret) VALUES ('web_ack_sms_body', 'x', 1)");
      await expect(runSeed(true)).rejects.toThrow(/web_ack_sms_body is flagged is_secret/);
      await q("DELETE FROM app_settings WHERE `key` = 'web_ack_sms_body'");
      await q("DELETE FROM app_settings WHERE `key` = 'sms_default_from'");
      await expect(runSeed(true)).rejects.toThrow(/missing sms_default_from/);
      expect(await ackRows()).toEqual([]);
    });
  });

  // ── B. snippet 1 — the draft ─────────────────────────────────────────────
  describe('B. scripts/followupsF0Wf27V13Draft.snippet.js', () => {
    test('GO: the draft the server stores is v13 as built, the fingerprint the publish states', async () => {
      await seedV12();
      const out = await paste(builder.FILES.draft);
      expect(last(out)).toMatch(/^GO — wf 27 draft v13 holds v13 as built \(57 steps/);
      expect(await wf()).toEqual({ current_version: 12, draft_version: 13 });
      const rows = await stepsOf(13);
      expect(rows).toHaveLength(57);
      expect(draftFingerprint(rows)).toBe(PLAN.draft);
      const steps = builder.v13Steps();
      for (const n of [7, 51, 52, 53, 54, 55, 56, 57]) expect([n, stepFingerprint(rows[n - 1])]).toEqual([n, PLAN.v13[n]]);
      expect(rows[51].config.code).toBe(steps[52].config.code);   // stored byte for byte
      expect(rows[6].config.params.branches.map((b) => b.then)).toEqual([51, 51]);
      expect((await stepsOf(12)).map(stepFingerprint)).toEqual(builder.V12.map((r) => r[4]));   // v12 untouched
      expect(calls.filter((c) => c.method === 'POST')).toHaveLength(7);
      expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(1);
      // every write carried expected_base
      for (const c of calls.filter((x) => x.method !== 'GET')) expect(c.payload.expected_base).toBeDefined();
    });

    test('a rerun after GO writes nothing and says GO again', async () => {
      await seedV12();
      await paste(builder.FILES.draft);
      calls.length = 0;
      expect(last(await paste(builder.FILES.draft))).toMatch(/^GO — wf 27 draft v13 holds v13 as built/);
      expect(writes()).toBe(0);
    });

    test('a base that is not the v12 it was built on: NO-GO naming the step, nothing written', async () => {
      const rows = JSON.parse(JSON.stringify(V12_ROWS));
      rows[24].config.params.subject = 'Potential spam!! - ' + O + 'lead_subject' + C;
      await seedV12(rows);
      const out = last(await paste(builder.FILES.draft));
      expect(out).toMatch(/^NO-GO — paste this to Claude: wf 27 v12 is not the base .*25 \(spam alert -> lead follow-up\)/);
      expect(writes()).toBe(0);
      expect(await wf()).toEqual({ current_version: 12, draft_version: null });
    });

    test('a draft that is not this change: NO-GO, nothing written', async () => {
      await seedV12();
      await apiSend('/workflows/27/steps', 'POST', { type: 'internal_function', config: { function_name: 'noop', params: {} }, label: 'someone else' });
      calls.length = 0;
      expect(last(await paste(builder.FILES.draft))).toMatch(/^NO-GO — paste this to Claude: wf 27 has a draft \(v13, 51 steps\) that is not this change in progress: 51 \(someone else\)/);
      expect(writes()).toBe(0);
    });

    test('broken part-way (the 4th insert fails): NO-GO; a rerun resumes to exactly v13', async () => {
      await seedV12();
      failOn = (method, endpoint, nth) => method === 'POST' && endpoint === '/workflows/27/steps' && nth === 4;
      expect(last(await paste(builder.FILES.draft))).toMatch(/^NO-GO — paste this to Claude: 500 simulated 500/);
      expect(await stepsOf(13)).toHaveLength(53);
      failOn = null; calls.length = 0;
      expect(last(await paste(builder.FILES.draft))).toMatch(/^GO — wf 27 draft v13/);
      expect(calls.filter((c) => c.method === 'POST')).toHaveLength(4);
      expect(draftFingerprint(await stepsOf(13))).toBe(PLAN.draft);
    });
  });

  // ── C. snippet 2 — the publish ───────────────────────────────────────────
  describe('C. scripts/followupsF0Wf27V13Publish.snippet.js', () => {
    test('NO-GO until the settings exist; then GO: v13 live, v12 untouched', async () => {
      await seedV12();
      await paste(builder.FILES.draft);
      calls.length = 0;
      const no = last(await paste(builder.FILES.publish));
      expect(no).toMatch(/^NO-GO — paste this to Claude: settings missing or not registered: web_ack_email_on, web_ack_sms_on, web_ack_sites/);
      expect(writes()).toBe(0);
      expect(await wf()).toEqual({ current_version: 12, draft_version: 13 });
      await seedSettings();
      const out = await paste(builder.FILES.publish);
      expect(last(out)).toMatch(/^GO — wf 27 v13 is live \(57 steps/);
      expect(out.join('\n')).toMatch(/settings: email on, text on, sites "LSG,MDBL", promise "one business day", email from automations@4lsg\.example \(default\), text from 2484179800 \(default\)/);
      expect(await wf()).toEqual({ current_version: 13, draft_version: null });
      expect(draftFingerprint(await stepsOf(13))).toBe(PLAN.draft);
      expect(await stepsOf(12)).toHaveLength(50);
      const pub = calls.find((c) => c.endpoint === '/workflows/27/publish');
      expect(pub.payload).toEqual({ expected_base: { draft_version: 13, step_count: 57, draft_fingerprint: PLAN.draft } });
    });

    test('a rerun once v13 is live: GO — already published, nothing written; a live v13 that differs, or a draft over it: NO-GO', async () => {
      await seedV12();
      await paste(builder.FILES.draft);
      await seedSettings();
      expect(last(await paste(builder.FILES.publish))).toMatch(/^GO — wf 27 v13 is live/);
      calls.length = 0;
      expect(last(await paste(builder.FILES.publish))).toBe(`GO — already published, nothing to do: wf 27 v13 is v13 as built (fingerprint ${PLAN.draft.slice(0, 12)}…).`);
      expect(writes()).toBe(0);
      // the live version changed by hand afterwards: not v13 as built
      await q("UPDATE workflow_steps SET note = 'edited live' WHERE workflow_id = 27 AND version = 13 AND step_number = 53");
      calls.length = 0;
      expect(last(await paste(builder.FILES.publish))).toMatch(/^NO-GO — paste this to Claude: wf 27 is published at v13, expected v12 with the v13 draft, or v13 as built already live\. Nothing was published\.$/);
      expect(writes()).toBe(0);
      // put it back, then open a draft over it
      await q('UPDATE workflow_steps SET note = ? WHERE workflow_id = 27 AND version = 13 AND step_number = 53', [builder.v13Steps()[53].note]);
      expect(last(await paste(builder.FILES.publish))).toMatch(/^GO — already published/);
      // a draft over v13 that is still v13 as built: the GET reads the DRAFT's steps, not
      // the live ones, so it proves nothing about what is live — NO-GO
      await apiSend('/workflows/27/steps/53', 'PUT', { ...builder.v13Steps()[53] });
      expect((await wf()).draft_version).toBe(14);
      calls.length = 0;
      expect(last(await paste(builder.FILES.publish))).toMatch(/^NO-GO — paste this to Claude: wf 27 is published at v13 with draft v14, expected v12/);
      expect(writes()).toBe(0);
      await apiSend('/workflows/27/steps/53', 'PUT', { ...builder.v13Steps()[53], note: 'a later draft' });
      expect((await wf()).draft_version).toBe(14);
      calls.length = 0;
      expect(last(await paste(builder.FILES.publish))).toMatch(/^NO-GO — paste this to Claude: wf 27 is published at v13 with draft v14, expected v12/);
      expect(writes()).toBe(0);
    });

    test('a draft edited after the draft snippet: NO-GO, nothing published', async () => {
      await seedV12();
      await paste(builder.FILES.draft);
      await seedSettings();
      const s = builder.v13Steps()[53];
      await apiSend('/workflows/27/steps/53', 'PUT', { ...s, note: 'edited later' });
      calls.length = 0;
      expect(last(await paste(builder.FILES.publish))).toMatch(/^NO-GO — paste this to Claude: draft v13 is not v13 as built — steps differ from v13 as built: 53 \(ack: email\?\)/);
      expect(writes()).toBe(0);
      expect(await wf()).toEqual({ current_version: 12, draft_version: 13 });
    });
  });

  // ── D. steps 51–57 through the engine ────────────────────────────────────
  describe('D. the acknowledgement steps through the engine (v13 as published)', () => {
    let sent;
    let intake;   // step 8's intake_case calls; the stub stops the run there (see advanceFrom7)
    beforeAll(() => {
      jest.spyOn(fns, 'intake_case').mockImplementation(async (p) => {
        intake.push(p._execution_id);
        await q("UPDATE workflow_executions SET status = 'cancelled' WHERE id = ?", [p._execution_id]);
        return { success: true, output: { action: 'stub' } };
      });
      jest.spyOn(fns, 'send_email').mockImplementation(async (p) => { if (sent.failEmail) throw new Error('relay down'); sent.push({ ch: 'email', ...p }); return { success: true, output: { stub: true } }; });
      jest.spyOn(fns, 'send_sms').mockImplementation(async (p) => { if (sent.optedOut) throw new OptOutRefusal('sms', [p.to]); sent.push({ ch: 'sms', ...p }); return { success: true, output: { stub: true } }; });
    });
    afterAll(() => jest.restoreAllMocks());
    beforeEach(async () => {
      sent = []; intake = [];
      await seedV12();
      await paste(builder.FILES.draft);
      await seedSettings();
      await paste(builder.FILES.publish);
      expect((await wf()).current_version).toBe(13);
    });

    const LEAD = Object.freeze({
      lead_name: 'Jane Public', lead_email: 'jane@example.test', lead_phone_raw: '2485550123', lead_site_short: 'LSG',
      spam_final: 'no', contact_action: 'created', contact_id: '901', body: { payload: { preferred_contact: 'either' } },
    });

    /** A run on v13 holding `vars`, walked from 51 the way the engine navigates, until it reaches 8. */
    async function walk(vars) {
      const [r] = await pool.query("INSERT INTO workflow_executions (workflow_id, status, init_data, variables, workflow_version) VALUES (27, 'active', '{}', ?, 13)", [JSON.stringify(vars)]);
      const steps = builder.v13Steps();
      const pathTaken = []; let n = 51;
      for (let guard = 0; n !== 8; guard++) {
        if (guard > 12) throw new Error(`no way back to 8: ${pathTaken.join(' ')}`);
        pathTaken.push(n);
        const out = await engine.executeSingleStep(r.insertId, n, pool);
        const fn = steps[n].config.function_name;
        n = (fn === 'evaluate_condition' || fn === 'set_next') ? Number(out.output.next_step) : n + 1;
      }
      const st = await q('SELECT step_number, status, error_message FROM workflow_execution_steps WHERE workflow_execution_id = ? ORDER BY id', [r.insertId]);
      const [{ variables }] = await q('SELECT variables FROM workflow_executions WHERE id = ?', [r.insertId]);
      return { path: pathTaken, status: Object.fromEntries(st.map((s) => [s.step_number, s.status])), errors: Object.fromEntries(st.map((s) => [s.step_number, s.error_message])), vars: variables };
    }

    /**
     * A run on v13 parked at step 7 (as step 6 leaves it), advanced by the ENGINE
     * ITSELF — advanceWorkflow: its own navigation, control targets, policies and
     * pointer writes — until step 8, whose intake_case is stubbed to cancel the
     * run so the engine halts at the next step boundary. Bounded: one call, the
     * engine's own 20-step cap.
     */
    async function advanceFrom7(vars) {
      const [r] = await pool.query(
        "INSERT INTO workflow_executions (workflow_id, status, init_data, variables, workflow_version, current_step_number, steps_executed_count) VALUES (27, 'active', '{}', ?, 13, 7, 6)",
        [JSON.stringify(vars)]);
      const res = await engine.advanceWorkflow(r.insertId, pool);
      const st = await q('SELECT step_number, status FROM workflow_execution_steps WHERE workflow_execution_id = ? ORDER BY id', [r.insertId]);
      return { id: r.insertId, res, path: st.map((x) => x.step_number), status: Object.fromEntries(st.map((x) => [x.step_number, x.status])) };
    }

    test('the real engine from step 7: a cleared lead goes 7 → 51 … 57 → 8, each send once', async () => {
      const a = await advanceFrom7(LEAD);
      expect(a.path).toEqual([7, 51, 52, 53, 54, 55, 56, 57, 8]);
      expect(a.res.status).toBe('halted');
      expect(Object.values(a.status).every((x) => x === 'success')).toBe(true);
      expect(sent.map((x) => [x.ch, x._step_number, x.to])).toEqual([['email', 54, 'jane@example.test'], ['sms', 56, '2485550123']]);
      expect(intake).toEqual([a.id]);
    });

    test('the real engine from step 7: a "Not spam" re-entry goes 7 → 51 → 8, nothing sent', async () => {
      const a = await advanceFrom7({ ...LEAD, spam_override: 1 });
      expect(a.path).toEqual([7, 51, 8]);
      expect(sent.length).toBe(0);
      expect(intake).toEqual([a.id]);
    });

    test('the real engine from step 7: an unresolved contact still goes to 27, untouched by v13', async () => {
      const a = await advanceFrom7({ ...LEAD, contact_action: 'conflict' });
      expect(a.path.slice(0, 2)).toEqual([7, 27]);
      expect(a.path).not.toContain(51);
      expect(sent.length).toBe(0);
    });

    test('a cleared lead with both addresses: the email and the text, in the default wording, then 8', async () => {
      const w = await walk(LEAD);
      expect(w.path).toEqual([51, 52, 53, 54, 55, 56, 57]);
      expect(sent).toEqual([
        { ch: 'email', from: 'automations@4lsg.example', to: 'jane@example.test', subject: 'We received your message',
          text: 'Hello Jane,\n\nThank you for contacting Legal Solutions Group. This is an automated message to confirm that your inquiry reached us.\n\n' +
            'Someone from our office will contact you within one business day. If it is urgent, please call us at (248) 417-9800.\n\n' +
            'Please do not reply with confidential details. This message is not legal advice and does not make us your attorneys.\n\nLegal Solutions Group',
          _variables: expect.any(Object), _step_number: 54, _execution_id: expect.anything() },
        { ch: 'sms', from: '2484179800', to: '2485550123',
          message: 'Legal Solutions Group: we received your inquiry and will contact you within one business day. Urgent? Call (248) 417-9800. This is an automated message. Reply STOP to opt out.',
          _variables: expect.any(Object), _step_number: 56, _execution_id: expect.anything() },
      ]);
    });

    test('a "Not spam" re-entry, a suspicious verdict, no verdict: no acknowledgement, straight on to 8', async () => {
      for (const v of [{ spam_override: 1, spam_final: undefined }, { spam_override: 1 }, { spam_final: 'suspicious' }, { spam_final: undefined }, { spam_final: 'yes' }]) {
        const w = await walk({ ...LEAD, ...v });
        expect([v, w.path]).toEqual([v, [51]]);
      }
      expect(sent).toEqual([]);
    });

    test('MDBL is on the list, the product site is not; the form asking for email skips only the text', async () => {
      expect((await walk({ ...LEAD, lead_site_short: 'MDBL' })).path).toEqual([51, 52, 53, 54, 55, 56, 57]);
      expect((await walk({ ...LEAD, lead_site_short: 'yisracase.com' })).path).toEqual([51, 52, 53, 55, 57]);
      expect((await walk({ ...LEAD, body: { payload: { preferred_contact: 'email' } } })).path).toEqual([51, 52, 53, 54, 55, 57]);
      expect(sent.map((s) => s.ch)).toEqual(['email', 'sms', 'email']);
    });

    test('the switches and the texts are settings: a change applies to the next run, no publish', async () => {
      await setSetting('web_ack_sms_on', '0');
      await setSetting('web_ack_response_time', 'two hours');
      await setSetting('web_ack_email_from', 'intake@4lsg.example');
      const w = await walk(LEAD);
      expect(w.path).toEqual([51, 52, 53, 54, 55, 57]);
      expect(sent[0].from).toBe('intake@4lsg.example');
      expect(sent[0].text).toMatch(/within two hours\./);
      expect(w.vars.ack_note).toBe('text: switched off');
    });

    test('a name typed with tokens and HTML is not a name: "Hello,", nothing expanded, the run not disturbed', async () => {
      const name = `${O}setting.web_ack_sms_body${C}<img/src=x>&amp;`;   // one word: first_name is the first word
      const w = await walk({ ...LEAD, lead_name: name });
      expect(w.path).toEqual([51, 52, 53, 54, 55, 56, 57]);
      expect(sent[0].text.startsWith('Hello,\n\nThank you for contacting Legal Solutions Group.')).toBe(true);
      expect(sent.map((x) => x.text || x.message).join('')).not.toMatch(/img|&amp;|Reply STOP to opt out\..*Reply STOP/);
    });

    test('an empty value the texts use turns the channels off, named in the note; the run reaches 8', async () => {
      await setSetting('web_ack_response_time', '');
      const w = await walk(LEAD);
      expect(w.path).toEqual([51, 52, 53, 55, 57]);
      expect(w.vars.ack_note).toBe(`email: ${O}response_time${C} has no value; text: ${O}response_time${C} has no value`);
      expect(sent.length).toBe(0);
    });

    test('a missing setting fails the compose step: no send, the run still reaches 8', async () => {
      await q("DELETE FROM app_settings WHERE `key` = 'web_ack_sites'");
      const w = await walk(LEAD);
      expect(w.path).toEqual([51, 52, 53, 55, 57]);
      expect(w.status[52]).toBe('failed');
      expect(w.errors[52]).toMatch(/web_ack_sites/);
      expect(sent).toEqual([]);
    });

    test('an opted-out number is a skip, a failed email a failure — neither stops the run', async () => {
      sent.optedOut = true; sent.failEmail = true;
      const w = await walk(LEAD);
      expect(w.path).toEqual([51, 52, 53, 54, 55, 56, 57]);
      expect([w.status[54], w.status[56]]).toEqual(['failed', 'skipped']);
      expect(sent.length).toBe(0);
    });

    test('a text stored with another placeholder (written past the editor) turns that channel off', async () => {
      await setSetting('web_ack_sms_body', `Hi ${O}contacts.contact_fname${C}`);
      const w = await walk(LEAD);
      expect(w.path).toEqual([51, 52, 53, 54, 55, 57]);
      expect(w.vars.ack_note).toBe(`text: unknown placeholder ${O}contacts.contact_fname${C}`);
    });

    // ── E. the replay over stored submissions (local only) ──────────────────
    const replay = process.env.F0_REPLAY_FILE ? test : test.skip;
    replay('E. replay: every stored wf 27 run walked from 51 (F0_REPLAY_FILE)', async () => {
      // [{ tag, id, variables }] — the run's stored variables; `tag` groups the tally
      // (e.g. stored verdicts vs. runs from before spam_final existed, verdict mapped).
      const runs = JSON.parse(fs.readFileSync(process.env.F0_REPLAY_FILE, 'utf8'));
      const tallies = {};
      for (const run of runs) {
        const v = run.variables || {};
        const T = (tallies[run.tag || 'all'] ||= { runs: 0, reached51: 0, acked: 0, email: 0, sms: 0, none: 0, spamAcked: 0, reentryAcked: 0, bySite: {}, byPref: {}, notAcked: {} });
        T.runs++;
        // A spam-dropped run never reaches step 7 (step 3 → 47). It is walked from 51
        // anyway, as if it had, so the gate at 51 is shown to stop it too.
        const dropped = v.spam_final === 'yes' && !v.contact_action;
        if (!dropped && !['created', 'updated'].includes(v.contact_action)) { T.notAcked['step 7 → 27 (contact not resolved)'] = (T.notAcked['step 7 → 27 (contact not resolved)'] || 0) + 1; continue; }
        if (dropped) T.spamDroppedWalked = (T.spamDroppedWalked || 0) + 1; else T.reached51++;
        const before = sent.length;
        const w = await walk(v);
        const chans = sent.slice(before).map((x) => x.ch);
        const site = v.lead_site_short || '(none)';
        const pref = (v.body && v.body.payload && v.body.payload.preferred_contact) || '(none)';
        const k = (T.bySite[site] ||= { runs: 0, email: 0, sms: 0 }); k.runs++;
        const p = (T.byPref[pref] ||= { runs: 0, email: 0, sms: 0 }); p.runs++;
        if (chans.length) T.acked++;
        else {
          T.none++;
          const why = w.path.length === 1 ? (v.spam_override ? 'a "Not spam" re-entry' : `spam_final = ${v.spam_final}`) : (w.vars.ack_note || '?');
          T.notAcked[why] = (T.notAcked[why] || 0) + 1;
        }
        if (chans.length && chans.length < 2 && w.vars.ack_note !== 'email and text') T.notAcked['one channel only: ' + w.vars.ack_note] = (T.notAcked['one channel only: ' + w.vars.ack_note] || 0) + 1;
        for (const ch of chans) { T[ch]++; k[ch]++; p[ch]++; }
        if (chans.length && v.spam_final !== 'no') T.spamAcked++;
        if (chans.length && v.spam_override) T.reentryAcked++;
        expect(w.path[w.path.length - 1] === 57 || w.path.length === 1).toBe(true);
      }
      console.log('[F0 replay]\n' + JSON.stringify(tallies, null, 1));
      for (const T of Object.values(tallies)) { expect(T.spamAcked).toBe(0); expect(T.reentryAcked).toBe(0); }
    });
  });
});
