// tests/senderUsage.mysql.test.js
//
/**
 * What names a sender and can still send from it, on the REAL ENGINE
 * (services/senderUsageService.js): one test per source, each with rows that must
 * not count: an address that contains the sender's, one contained in it, a thing
 * that can no longer send. The definitions are stored as JSON, as MySQL keeps them.
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 * A scratch MySQL 8.4 and a `*_test` database of this twin's own. It builds the
 * TABLES below from ref/database.sql (dropping them first) and drops them when
 * done.
 *
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/<name>_test npx jest --runInBand tests/senderUsage.mysql.test.js
 */
'use strict';

const { checkTwinUrl } = require('./helpers/twinUrl');

const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[senderUsage.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const maybe = TWIN.ok ? describe : describe.skip;

const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const TABLES = ['email_credentials', 'mailboxes', 'workflows', 'workflow_steps', 'workflow_executions', 'sequence_templates', 'sequence_steps', 'sequence_enrollments',
  'scheduled_jobs', 'trigger_rules', 'trigger_rule_actions', 'email_ingest_rules', 'email_ingest_rule_actions', 'phone_ingest_rules', 'phone_ingest_rule_actions',
  'hooks', 'hook_targets', 'cta_links', 'campaigns', 'brands', 'users', 'app_settings'];

maybe('what names a sender, on real MySQL', () => {
  const fs = require('fs');
  const path = require('path');
  const mysql = require('mysql2/promise');
  const { senderUsage, PER_SOURCE } = require('../services/senderUsageService');

  const ME = 'front@firm.test';
  const NEAR = ['afront@firm.test', 'front@firm.test.example', 'front@firm.tes', 'front', 'front+x@firm.test', 'Front Desk <front@firm.test>'];
  let pool;
  const q = async (sql, p) => (await pool.query(sql, p))[0];
  const put = (table, row) => q(`INSERT INTO \`${table}\` SET ?`, [Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v && typeof v === 'object' && !(v instanceof Date) ? JSON.stringify(v) : v]))]);
  const labels = async (ids = [1], opts) => (await senderUsage(pool, ids, opts)).map((s) => s.uses.map((u) => u.label));
  const send = (from, over = {}) => ({ function_name: 'send_email', params: { to: '{{contacts.contact_email}}', from, ...over } });

  function ddl(table) {
    const dump = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8');
    const create = new RegExp('CREATE TABLE `' + table + '` \\([\\s\\S]*?\\n\\) ENGINE[^\\n]*;').exec(dump);
    if (!create) throw new Error(`senderUsage.mysql: no CREATE TABLE for ${table} in ref/database.sql`);
    const alters = [...dump.matchAll(new RegExp('ALTER TABLE `' + table + '`\\n[\\s\\S]*?;\\n', 'g'))].map((m) => m[0]).filter((a) => !/ADD CONSTRAINT/.test(a));
    return [create[0], ...alters].map((s) => s.trim().replace(/;$/, ''));
  }

  beforeAll(async () => {
    pool = mysql.createPool({ ...TWIN.config, timezone: 'Z', connectTimeout: 8000, connectionLimit: 4 });
    pool.pool.on('connection', (c) => { c.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}', time_zone = '+00:00'`); });
    for (const t of TABLES) await q(`DROP TABLE IF EXISTS \`${t}\``);
    for (const t of TABLES) for (const s of ddl(t)) await q(s);
  }, 60000);
  afterAll(async () => {
    if (!pool) return;
    try { for (const t of TABLES) await q(`DROP TABLE IF EXISTS \`${t}\``); } finally { await pool.end(); }
  }, 60000);

  beforeEach(async () => {
    for (const t of TABLES) await q(`DELETE FROM \`${t}\``);
    for (const [id, email] of [[1, 'Front@firm.test'], [2, 'other@firm.test']]) await put('email_credentials', { id, email, smtp_host: 'h', smtp_port: 465, smtp_user: 'u', smtp_pass: 'p', from_name: '' });
  });

  test('nothing names it: one entry per sender, empty; none asked, none answered', async () => {
    expect(await senderUsage(pool, [2, 1, 9])).toEqual([{ sender_id: 1, address: 'Front@firm.test', marketing: false, uses: [], more: [] }, { sender_id: 2, address: 'other@firm.test', marketing: false, uses: [], more: [] }]);
    expect(await senderUsage(pool, [])).toEqual([]);
  });

  const wf = (id, over = {}) => put('workflows', { id, name: `Flow ${id}`, active: 1, current_version: 2, ...over });
  let steps = 0;
  const wfStep = (workflow_id, step_number, config, version = 2) => put('workflow_steps', { id: ++steps, workflow_id, step_number, version, type: 'internal_function', config });

  test('a workflow: the published version of an active one, any key a From is read from, at any depth, in any case', async () => {
    await wf(27);
    await wfStep(27, 1, send(ME));
    await wfStep(27, 2, send('FRONT@Firm.Test'));
    await wfStep(27, 3, { function_name: 'x', params: { nested: [{ email_from: ME }] } });
    await wfStep(27, 4, { function_name: 'x', params: { debug_email_from: ME } });
    await wfStep(27, 5, { function_name: 'x', params: { marketing_sender: ME } });
    await wfStep(27, 6, { function_name: 'send_email', params: { to: ME, reply_to: ME, from: 'other@firm.test' } });
    await wfStep(27, 7, { function_name: 'create_log', params: { from: ME } });
    await wfStep(27, 8, { function_name: 'phone_log', params: { from: ME } });
    await wfStep(27, 9, send(ME), 3);                                                    // a draft
    let n = 10;
    for (const near of NEAR) await wfStep(27, n++, send(near));
    await wfStep(27, n, { url: 'https://x.test', body: { note: ME } });
    expect(await labels([1, 2])).toEqual([[1, 2, 3, 4, 5].map((s) => `Workflow 27 (Flow 27), step ${s}`), ['Workflow 27 (Flow 27), step 6']]);
  });
  test('a workflow: an old version or a switched-off one counts only while a run on it is not finished', async () => {
    await wf(1); await wf(2, { active: 0 }); await wf(3, { active: 0 });
    await wfStep(1, 1, send(ME), 1); await wfStep(2, 1, send(ME)); await wfStep(3, 1, send(ME));
    expect(await labels()).toEqual([[]]);
    let id = 0;
    const run = (workflow_id, workflow_version, status) => put('workflow_executions', { id: ++id, workflow_id, workflow_version, status });
    for (const s of ['completed', 'completed_with_errors', 'failed', 'cancelled']) { await run(1, 1, s); await run(2, 2, s); }
    await run(3, 1, 'delayed');                                                          // another version of 3
    expect(await labels()).toEqual([[]]);
    await run(1, 1, 'delayed'); await run(1, 1, 'pending'); await run(2, 2, 'held');
    expect(await labels()).toEqual([['Workflow 1 (Flow 1), step 1, in version 1, which has runs not finished', 'Workflow 2 (Flow 2), step 1, in version 2, which has runs not finished']]);
    for (const s of ['pending', 'active', 'processing', 'delayed', 'held']) {
      await q('DELETE FROM workflow_executions'); await run(2, 2, s);
      expect([s, (await labels())[0].length]).toEqual([s, 1]);
    }
  });

  test('a sequence: the published version of an active one, and one with people still in it', async () => {
    let id = 0;
    const step = (template_id, step_number, action_config, version = 2) => put('sequence_steps', { id: ++id, template_id, step_number, version, action_type: 'email', action_config, timing: {} });
    await put('sequence_templates', { id: 5, name: 'Nudge', active: 1, current_version: 2 });
    await put('sequence_templates', { id: 6, name: 'Off', active: 0, current_version: 2 });
    await step(5, 1, { from: ME, subject: 's' }); await step(5, 2, { from: NEAR[0] }); await step(5, 3, { from: ME }, 3); await step(5, 1, { from: ME }, 1);
    await step(6, 1, { from: ME }); await step(5, 4, { function_name: 'create_log', from: ME });
    await put('sequence_enrollments', { id: 1, template_id: 5, template_version: 1, contact_id: 1, status: 'completed' });
    await put('sequence_enrollments', { id: 2, template_id: 6, template_version: 2, contact_id: 1, status: 'cancelled' });
    await put('sequence_enrollments', { id: 3, template_id: 5, template_version: 2, contact_id: 1, status: 'completed' });   // one on the published version adds no second line
    expect(await labels()).toEqual([['Sequence 5 (Nudge), step 1']]);
    await q("UPDATE sequence_enrollments SET status = 'active'");
    expect(await labels()).toEqual([['Sequence 5 (Nudge), step 1', 'Sequence 5 (Nudge), step 1, in version 1, which has people still in it', 'Sequence 6 (Off), step 1, in version 2, which has people still in it']]);
  });

  test('a job: one waiting, running or recurring; not one that is over, off, or an engine\'s own', async () => {
    const job = (id, over = {}, from = ME) => put('scheduled_jobs', { id, type: 'one_time', status: 'pending', scheduled_time: '2027-01-01', name: `J${id}`, data: { type: 'internal_function', ...send(from) }, ...over });
    await job(1); await job(2, { type: 'recurring', expires_at: '2099-01-01' }); await job(3, { status: 'running', name: null });
    await job(4, { status: 'completed' }); await job(5, { status: 'failed' }); await job(6, { active: 0 }); await job(7, { expires_at: '2020-01-01' }); await job(8, { type: 'workflow_resume' }); await job(9, {}, NEAR[0]);
    await job(10, { data: { type: 'internal_function', function_name: 'create_log', params: { from: ME } } });
    expect(await labels()).toEqual([['Scheduled job 1 (J1)', 'Recurring job 2 (J2)', 'Scheduled job 3']]);
  });

  test.each([
    ['trigger_rules', 'trigger_rule_actions', 'Trigger rule', { event_type: 'x' }],
    ['email_ingest_rules', 'email_ingest_rule_actions', 'Email rule', {}],
    ['phone_ingest_rules', 'phone_ingest_rule_actions', 'Phone rule', {}],
  ])('%s: an active action of an active rule, the address as a quoted literal', async (rules, actions, word, more) => {
    await put(rules, { id: 24, name: 'Docs', active: 1, ...more });
    await put(rules, { id: 25, name: 'Off', active: 0, ...more });
    const map = (from, fn = 'send_email') => ({ function_name: fn, params_mapping: { from, to: "'x@firm.test'" } });
    const act = (id, rule_id, config, over = {}) => put(actions, { id, rule_id, position: id, active: 1, action_type: 'internal_function', config, ...over });
    await act(1, 24, map(`'${ME}'`), { name: 'Tell the client' }); await act(2, 24, map(`'FRONT@firm.test'`));
    await act(3, 24, map(ME)); await act(4, 24, map(`'${NEAR[0]}'`)); await act(5, 24, map(`'${ME}'`), { active: 0 }); await act(6, 25, map(`'${ME}'`)); await act(7, 24, map(`'${ME}'`, 'create_log'));
    expect(await labels()).toEqual([[`${word} 24 (Docs), action Tell the client`, `${word} 24 (Docs), action #2`]]);
  });

  test('a hook target, active on an active hook', async () => {
    for (const [id, active] of [[1, 1], [2, 0]]) await put('hooks', { id, slug: `s${id}`, name: `Hook${id}`, active });
    const target = (id, hook_id, from, over = {}) => put('hook_targets', { id, hook_id, name: `T${id}`, target_type: 'internal_function', active: 1, config: { function_name: 'send_email', params_mapping: { from } }, ...over });
    await target(1, 1, `'${ME}'`); await target(2, 1, ME); await target(3, 1, `'${ME}'`, { active: 0 }); await target(4, 2, `'${ME}'`); await target(5, 1, `'${NEAR[1]}'`); await target(6, 1, '', { config: null });
    expect(await labels()).toEqual([['Hook 1 (Hook1), target T1']]);
  });

  test('an action link still open, by the plan of any of its options, as ctaService stores it', async () => {
    const { validateMint } = require('../services/ctaService');
    const step = (from, fn = 'send_email') => ({ fn, params: fn === 'send_email' ? { to: 'x@firm.test', from, subject: 's', text: 't' } : { from } });
    const option = (value, ...plan) => ({ value, label: value, plan });
    const link = (id, options, over = {}) => put('cta_links', { id, token: `t${id}`, name: `L${id}`, prompt: 'p', minted_by: 1, expires_at: '2099-01-01', status: 'active', options, ...over });
    // What a mint stores for that plan is what these rows hold.
    const minted = (await validateMint(pool, { name: 'n', prompt: 'p', minted_by: 1, options: [option('yes', step(ME))] })).row;
    expect(minted.options).toEqual([option('yes', step(ME))]);
    await link(1, minted.options);
    await link(2, [option('no', step(ME))], { status: 'used' }); await link(3, [option('no', step(ME))], { expires_at: '2020-01-01' }); await link(4, [option('no', step(NEAR[0]))]);
    await link(5, [option('note', step(ME, 'create_log')), option('call', step(ME, 'phone_log'))]);                  // a record's from
    await link(6, [option('note', step(ME, 'create_log')), option('both', step(ME, 'create_log'), step('FRONT@firm.test'))]);
    await link(7, [option('mix', step(ME, 'create_log'), step('other@firm.test'))]);
    expect(await labels([1, 2])).toEqual([['Action link 1 (L1)', 'Action link 6 (L6)'], ['Action link 7 (L7)']]);
  });

  test("a marketing sender is said to be one: the brand whose marketing sender it is, and its unfinished campaign", async () => {
    await q('UPDATE email_credentials SET bulk_ok = 1 WHERE id = 1');
    await put('brands', { id: 1, slug: 'b', name: 'B', active: 1, marketing_sender: ME });
    await put('campaigns', { campaign_id: 7, type: 'email', sender: ME, subject: 'News', body: '', status: 'scheduled' });
    expect((await senderUsage(pool, [1, 2])).map((s) => [s.marketing, s.uses.map((u) => u.label)])).toEqual([[true, ['Campaign 7 (News), scheduled', 'Brand B']], [false, []]]);
  });

  test('a campaign not finished, by email', async () => {
    const all = ['draft', 'scheduled', 'sending', 'sent', 'failed', 'partial_fail', 'canceled', 'paused'];
    for (const [i, status] of all.entries()) await put('campaigns', { campaign_id: i + 1, type: 'email', sender: ME, subject: `S${i + 1}`, body: '', status });
    await put('campaigns', { campaign_id: 20, type: 'sms', sender: ME, body: '', status: 'draft' });
    await put('campaigns', { campaign_id: 21, type: 'email', sender: NEAR[0], body: '', status: 'draft' });
    expect(await labels()).toEqual([['Campaign 1 (S1), draft', 'Campaign 2 (S2), scheduled', 'Campaign 3 (S3), sending', 'Campaign 8 (S8), paused']]);
  });

  test('a brand, a retired one marked; a person\'s default, not a disabled person\'s', async () => {
    const brand = (id, over) => put('brands', { id, slug: `b${id}`, name: `B${id}`, active: 1, ...over });
    await brand(1, { email_from: ME }); await brand(2, { marketing_sender: 'FRONT@firm.test', active: 0 }); await brand(3, { email_from: NEAR[0], email: ME, docs_email: ME, marketing_reply_to: ME });
    const person = (user, over) => put('users', { user, username: `u${user}`, user_name: `P${user}`, user_fname: '', user_lname: '', user_initials: '', user_auth: 'authorized', ringcentral: 0, default_email: ME, ...over });
    await person(3, {}); await person(4, { user_auth: 'disabled' }); await person(5, { default_email: NEAR[0], email: ME }); await person(6, { user_auth: 'authorized - SU' });
    expect(await labels()).toEqual([['Brand B1', 'Brand B2 (retired)', "P3's default sender", "P6's default sender"]]);
  });

  test('another active mailbox linked to it; not one that only has the address, nor the ones left out', async () => {
    const box = (id, over) => put('mailboxes', { id, address: `b${id}@firm.test`, domain: 'firm.test', imap_host: 'h', imap_user: 'u', active: 1, send_credential_id: 1, ...over });
    await box(1, { address: ME }); await box(2, {}); await box(3, { active: 0 }); await box(4, { send_credential_id: 2 }); await box(5, { address: 'x@firm.test', send_credential_id: null });
    expect(await labels([1], { exceptMailboxes: [1] })).toEqual([['Mailbox b2@firm.test']]);
    expect(await labels([1], { exceptMailboxes: [1, 2] })).toEqual([[]]);
    expect(await labels([1])).toEqual([[`Mailbox ${ME}`, 'Mailbox b2@firm.test']]);
  });

  test('a setting an email is sent from, by its label and never its value; not one it is sent to', async () => {
    const set = (key, value) => put('app_settings', { key, value });
    await set('email_default_from', ' FRONT@firm.test '); await set('alert_from_email', ME); await set('portal_email_from', NEAR[0]);
    await set('email_it', ME); await set('firm_email', ME); await set('email_default_to', ME);
    const [mine] = await senderUsage(pool, [1]);
    const { SETTINGS } = require('../lib/settingsRegistry');
    expect(mine.uses).toEqual(['email_default_from', 'alert_from_email'].map((k) => ({ kind: 'setting', label: `Setting: ${SETTINGS[k].label}` })));
    expect(JSON.stringify(mine.uses)).not.toMatch(/firm\.test/i);
  });

  test('the automations address left blank: the one of the environment is what is sent from; a stored one wins over it', async () => {
    const was = process.env.AUTO_EMAIL;
    const label = `Setting: ${require('../lib/settingsRegistry').SETTINGS.email_automations.label}`;
    try {
      process.env.AUTO_EMAIL = 'FRONT@firm.test';
      expect(await labels([1, 2])).toEqual([[label], []]);
      await put('app_settings', { key: 'email_automations', value: ' ' });
      expect(await labels([1, 2])).toEqual([[label], []]);
      await q("UPDATE app_settings SET value = 'other@firm.test'");
      expect(await labels([1, 2])).toEqual([[], [label]]);
    } finally { if (was === undefined) delete process.env.AUTO_EMAIL; else process.env.AUTO_EMAIL = was; }
  });

  test('more than fit: the first of them, in order, and how many are left out, per sender', async () => {
    await wf(1); await wf(2);
    for (let i = 1; i <= PER_SOURCE + 3; i++) await wfStep(1, i, send(ME));
    for (let i = 1; i <= PER_SOURCE; i++) await wfStep(2, i, send('other@firm.test'));
    const [a, b] = await senderUsage(pool, [1, 2]);
    expect(a.uses.map((u) => u.label)).toEqual(Array.from({ length: PER_SOURCE }, (_, i) => `Workflow 1 (Flow 1), step ${i + 1}`));
    expect([a.more, b.uses.length, b.more]).toEqual([[{ kind: 'workflow', n: 3 }], PER_SOURCE, []]);
  });

  test('a source that cannot be read fails the whole answer', async () => {
    await q('RENAME TABLE cta_links TO cta_links_away');
    try { await expect(senderUsage(pool, [1])).rejects.toMatchObject({ code: 'ER_NO_SUCH_TABLE' }); } finally { await q('RENAME TABLE cta_links_away TO cta_links'); }
  });
});
