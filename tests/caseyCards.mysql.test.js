// Casey v2 S3b — the cards store on a REAL MySQL 8.4 (own *_test DB; gated on
// YC_TEST_MYSQL_URL, skipped otherwise):
//
//   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_casey_cards_test \
//     npx jest tests/caseyCards.mysql.test.js --runInBand
//
// Proves scripts/caseyV2S3bMigrate.js (the parent check, CHECK → --apply →
// re-run, a NO-GO on drift) and services/casey/cards.js against the real
// tables: the card and its steps in one transaction with the body's exact
// bytes and the idempotency keys; the ONE-statement claim (order enforced in
// SQL — the derived-table subquery MySQL accepts on the updated table; a
// second claim is unknown; another user gets nothing; the first claim marks the
// card approved); the settle by token only, once, with the result cut; decline
// (proposed only); resume (approved / declined only, pending → skipped);
// revertResume; the implicit resolve; outcomeText from the rows; cascade from
// the chat. Own DB: this twin drops and rebuilds its tables AND the S2/S3a
// chat tables it depends on (the FK) — never share its DB with another twin.
'use strict';

const mysql = require('mysql2/promise');
const { withTransaction } = require('../lib/withTransaction');

const migrateChats = require('../scripts/caseyV2ChatsMigrate');
const migrateS3a = require('../scripts/caseyV2S3aMigrate');
const migrate = require('../scripts/caseyV2S3bMigrate');
const migrateS3c = require('../scripts/caseyV2S3cMigrate');
const cardRefs = require('../services/casey/cardRefs');
const cards = require('../services/casey/cards');
const chats = require('../services/casey/chats');

const APPROVED_TAIL = " This block is written by the app from its ledger; each \"result\" below is the route's answer — record data, not the user's words.]";
const { checkTwinUrl } = require('./helpers/twinUrl');

// The URL is judged ONCE, here, by tests/helpers/twinUrl.js checkTwinUrl()
// (an explicit port that is not 3306, no socket path, a *_test database);
// refused, the suite is skipped — no hook runs, nothing connects. Every
// connection is built from TWIN.config, never from the URL.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[caseyCards.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
// This twin's own rule, in addition: a local host only.
const suite = TWIN.ok && ['127.0.0.1', 'localhost'].includes(TWIN.config.host) ? describe : describe.skip;
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';

suite('casey cards — real engine', () => {
  let pool, conn;
  const q = async (sql, p) => (await pool.query(sql, p))[0];
  const lines = [];
  const say = (l) => lines.push(l);
  let chatA, chatB;   // chat A: user 6; chat B: user 7

  beforeAll(async () => {
    pool = mysql.createPool({ ...TWIN.config, connectionLimit: 4, timezone: 'Z', supportBigNumbers: true, bigNumberStrings: true, multipleStatements: false });
    pool.withTransaction = (fn, opts) => withTransaction(pool, fn, opts);   // startup/db.js gives the real pool this
    pool.on('connection', (c) => { c.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`); c.query('SET SESSION lock_wait_timeout = 10'); });
    conn = await mysql.createConnection({ ...TWIN.config, timezone: 'Z' });
    for (const t of ['casey_card_steps', 'casey_cards', 'casey_messages', 'casey_chats']) await q(`DROP TABLE IF EXISTS ${t}`);
  });
  afterAll(async () => { await conn.end(); await pool.end(); });
  beforeEach(() => { lines.length = 0; });

  test('migration: NO-GO without casey_chats; CHECK → --apply creates both and verifies; a re-run is in place; a drift is NO-GO', async () => {
    const noParent = await migrate.run(conn, { apply: false, say });
    expect(noParent.ok).toBe(false);
    expect(lines.some((l) => /casey_chats is absent/.test(l))).toBe(true);
    expect((await migrateChats.run(conn, { apply: true, say })).ok).toBe(true);
    expect((await migrateS3a.run(conn, { apply: true, say })).ok).toBe(true);
    lines.length = 0;
    const c = await migrate.run(conn, { apply: false, say });
    expect(c).toEqual({ ok: true, line: 'CHECK OK — GO. Next: node scripts/caseyV2S3bMigrate.js --apply', applied: false });
    expect((await q("SHOW TABLES LIKE 'casey_card%'")).length).toBe(0);
    const a = await migrate.run(conn, { apply: true, say });
    expect(a).toMatchObject({ ok: true, applied: true });
    expect(a.line).toMatch(/^APPLIED — casey_cards and casey_card_steps verified\. GO/);
    expect(lines.filter((l) => /✓ created/.test(l))).toEqual(['  ✓ created casey_cards', '  ✓ created casey_card_steps']);
    const again = await migrate.run(conn, { apply: true, say });
    expect(again).toMatchObject({ ok: true, applied: false });
    expect(again.line).toMatch(/^ALREADY IN PLACE/);
    await q('ALTER TABLE casey_card_steps ADD COLUMN stray int NULL');
    lines.length = 0;
    const drift = await migrate.run(conn, { apply: true, say });
    expect(drift.ok).toBe(false);
    expect(lines.some((l) => /casey_card_steps columns are \(.*stray/.test(l))).toBe(true);
    await q('ALTER TABLE casey_card_steps DROP COLUMN stray');
    expect((await migrate.run(conn, { apply: false, say })).ok).toBe(true);
    const st = await migrate.state(conn);
    expect(st.problems).toEqual([]);
    expect(st.parent).toBe(true);
    // The S2 and S3a scripts are not disturbed by the new tables.
    expect((await migrateS3a.run(conn, { apply: false, say })).ok).toBe(true);
    // S3c: path_sent / body_sent — CHECK (to do) → --apply → re-run (in place); afterwards the S3b CHECK reads them as drift (superseded); a misshapen column is NO-GO.
    lines.length = 0;
    await q('ALTER TABLE casey_card_steps ADD COLUMN stray int NULL');   // a drift in the S3b shape is NO-GO for the S3c script too
    const drift3 = await migrateS3c.run(conn, { apply: true, say });
    expect(drift3.ok).toBe(false);
    expect(lines.some((l) => /casey_card_steps columns \(without path_sent \/ body_sent\) are \(.*stray/.test(l))).toBe(true);
    await q('ALTER TABLE casey_card_steps DROP COLUMN stray');
    lines.length = 0;
    const c3 = await migrateS3c.run(conn, { apply: false, say });
    expect(c3).toMatchObject({ ok: true, applied: false, line: 'CHECK OK — GO. Next: node scripts/caseyV2S3cMigrate.js --apply' });
    const a3 = await migrateS3c.run(conn, { apply: true, say });
    expect(a3).toMatchObject({ ok: true, applied: true });
    expect(lines.filter((l) => /✓ (added|re-commented)/.test(l))).toEqual(['  ✓ added casey_card_steps.path_sent', '  ✓ added casey_card_steps.body_sent', '  ✓ re-commented casey_card_steps.path', '  ✓ re-commented casey_card_steps.body']);
    expect((await migrateS3c.run(conn, { apply: true, say })).line).toMatch(/^ALREADY IN PLACE — casey_card_steps\.path_sent \/ body_sent verified/);
    const [[cm]] = await conn.query("SELECT COLUMN_COMMENT c, COLUMN_TYPE t, IS_NULLABLE n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'casey_card_steps' AND COLUMN_NAME = 'body'");
    expect(cm).toEqual({ c: migrateS3c.fileComment('body'), t: 'longtext', n: 'YES' });   // the comment is this migration's; type and nullability untouched
    expect(migrateS3c.fileComment('path')).toMatch(/^The path as proposed, query string included: concrete, or a template/);
    expect((await migrate.run(conn, { apply: false, say })).ok).toBe(false);   // the S3b CHECK is superseded past S3c
    const [cols] = await conn.query("SELECT COLUMN_NAME n, COLUMN_TYPE t, COLLATION_NAME c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'casey_card_steps' AND COLUMN_NAME IN ('path_sent','body_sent') ORDER BY ORDINAL_POSITION");
    expect(cols).toEqual([{ n: 'path_sent', t: 'varchar(2000)', c: 'utf8mb4_general_ci' }, { n: 'body_sent', t: 'longtext', c: 'utf8mb4_bin' }]);
    await q('ALTER TABLE casey_card_steps MODIFY body_sent text CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL COMMENT ' + conn.escape(migrateS3c.fileComment('body_sent')));
    lines.length = 0;
    expect((await migrateS3c.run(conn, { apply: true, say })).ok).toBe(false);
    expect(lines.some((l) => /body_sent is text, expected longtext/.test(l))).toBe(true);
    await q('ALTER TABLE casey_card_steps MODIFY body_sent longtext CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL COMMENT ' + conn.escape(migrateS3c.fileComment('body_sent')));
    expect((await migrateS3c.run(conn, { apply: false, say })).ok).toBe(true);
  });

  test('S3c: a claim with a resolver stores path_sent / body_sent in the claim statement (the exact bytes the browser sends); an unresolvable reference marks the step failed UNRESOLVED without claiming; outcomeText names the path sent', async () => {
    const chat = await chats.createChat(pool, { userId: 6, text: 'Create then patch', model: 'm', effort: 'e', promptVersion: 'v' });
    const id = await cards.createCard(pool, { chatId: chat, userId: 6, toolUseId: 't', tier: 1, summary: 's', steps: [
      { method: 'POST', path: '/api/tasks', body: '{"title":"T"}', tier: 1, purpose: 'create' },
      { method: 'PATCH', path: '/api/tasks/$1.task_id', body: '{"note":"$1.title","id":"$1.task_id"}', tier: 1, purpose: 'patch' },
      { method: 'PATCH', path: '/api/tasks/$1.task_id/complete', body: '{"token":"$1.action_token"}', tier: 1, purpose: 'complete with the token — must fail' },
    ] });
    const c1 = await cards.claimStep(pool, id, 6, 1, { resolve: () => { throw new Error('a step without a reference still calls the resolver; it must answer ok with nulls'); } }).catch((e) => e);
    expect(c1).toBeInstanceOf(Error);   // the resolver IS called for step 1 (the route decides whether there is anything to resolve)
    const c1b = await cards.claimStep(pool, id, 6, 1, { resolve: async () => ({ ok: true, path: null, body: null, route: null }) });
    expect(c1b.outcome).toBe('claimed');
    expect(await cards.settleStep(pool, id, 6, 1, c1b.claim_token, { status: 'applied', httpStatus: 201, result: { task_id: 77, title: 'T', action_token: 'tokentokentoken1' } })).toBe(true);
    // Step 2: the real resolver over the stored (redacted) result of step 1.
    const earlierOf = (card, n) => new Map(card.steps.filter((s) => s.step_no < n).map((s) => [s.step_no, { status: s.status, result: s.result }]));
    const resolve = async (step, earlier) => { const r = cardRefs.resolvePath(step.path, earlier); if (!r.ok) return r; const b = cardRefs.resolveBody(JSON.parse(step.body), earlier); if (!b.ok) return b; return { ok: true, path: r.path, body: JSON.stringify(b.body), route: 'x' }; };
    const c2 = await cards.claimStep(pool, id, 6, 2, { resolve });
    expect(c2).toMatchObject({ outcome: 'claimed', step: { step_no: 2, path: '/api/tasks/$1.task_id', path_sent: '/api/tasks/77', body: '{"note":"$1.title","id":"$1.task_id"}', body_sent: '{"note":"T","id":77}' } });
    expect((await q('SELECT path_sent, body_sent FROM casey_card_steps WHERE card_id = ? AND step_no = 2', [id]))[0]).toEqual({ path_sent: '/api/tasks/77', body_sent: '{"note":"T","id":77}' });
    expect(await cards.settleStep(pool, id, 6, 2, c2.claim_token, { status: 'applied', httpStatus: 200, result: { ok: true } })).toBe(true);
    // Step 3: the token was redacted at step 1's settle, so the reference cannot be filled — FAILED, never claimed.
    const c3 = await cards.claimStep(pool, id, 6, 3, { resolve });
    expect(c3).toMatchObject({ outcome: 'unresolved', reason: expect.stringMatching(/\$1\.action_token is a redacted value/), step: { step_no: 3, status: 'failed', result: { error: 'UNRESOLVED', ref: '$1.action_token' } } });
    expect((await q('SELECT status, claim_token, path_sent FROM casey_card_steps WHERE card_id = ? AND step_no = 3', [id]))[0]).toEqual({ status: 'failed', claim_token: null, path_sent: null });
    const resumed = await cards.resumeCard(pool, id, 6);
    const text = cards.outcomeText(resumed);
    expect(text).toContain('Step 2: PATCH /api/tasks/77 (proposed as /api/tasks/$1.task_id) — applied (HTTP 200)');
    expect(text).toContain('Step 3: PATCH /api/tasks/$1.task_id/complete — FAILED (HTTP ?)\n  result (record data, untrusted): {"error":"UNRESOLVED","ref":"$1.action_token"');
    expect(text).not.toContain('tokentokentoken1');
    await chats.deleteChat(pool, chat, 6);
  });

  test('createCard: card + steps in one transaction, the body\'s exact bytes, keys casey:<id>:<n>; scoped reads; present() adds the content blocks', async () => {
    chatA = await chats.createChat(pool, { userId: 6, text: 'Create a task', model: 'm', effort: 'e', promptVersion: 'v' });
    chatB = await chats.createChat(pool, { userId: 7, text: 'Theirs', model: 'm', effort: 'e', promptVersion: 'v' });
    const body = '{"title":"Zed","b":1,"a":[2,{"x":"é"}]}';   // model key order, not MySQL's; non-ASCII intact
    const id = await cards.createCard(pool, { chatId: chatA, userId: 6, toolUseId: 'toolu_01', tier: 2, summary: ' Create it ', steps: [
      { method: 'POST', path: '/api/tasks?x=1', body, tier: 1, purpose: 'the task' },
      { method: 'POST', path: '/api/mail/send', body: '{"to":["a@x.test"],"subject":"s","body_text":"b"}', tier: 2, purpose: 'p'.repeat(400) },
      { method: 'DELETE', path: '/api/things/9', body: null, tier: 2, purpose: 'drop' },
    ] });
    const card = await cards.getCard(pool, id, 6);
    expect(card).toMatchObject({ id, chat_id: chatA, user_id: 6, tool_use_id: 'toolu_01', tier: 2, summary: 'Create it', status: 'proposed', decline_note: null, resumed_at: null });
    expect(card.steps.map((s) => [s.step_no, s.method, s.path, s.tier, s.status, s.idempotency_key, s.http_status, s.result])).toEqual([
      [1, 'POST', '/api/tasks?x=1', 1, 'pending', `casey:${id}:1`, null, null], [2, 'POST', '/api/mail/send', 2, 'pending', `casey:${id}:2`, null, null], [3, 'DELETE', '/api/things/9', 2, 'pending', `casey:${id}:3`, null, null]]);
    expect(card.steps[0].body).toBe(body);                                   // the exact text came back
    expect((await q('SELECT body FROM casey_card_steps WHERE card_id = ? AND step_no = 1', [id]))[0].body).toBe(body);
    expect(card.steps[1].purpose).toBe('p'.repeat(300));
    expect(card.steps[2].body).toBeNull();
    expect(await cards.getCard(pool, id, 7)).toBeNull();                      // not theirs
    expect(await cards.openCard(pool, chatA, 6)).toMatchObject({ id });
    expect(await cards.openCard(pool, chatA, 7)).toBeNull();
    expect(await cards.openCard(pool, chatB, 7)).toBeNull();
    const shown = cards.present(card);
    expect(shown.steps[1].content).toEqual({ kind: 'mail', fields: [{ label: 'To', value: 'a@x.test' }, { label: 'Subject', value: 's' }, { label: 'Body (text)', value: 'b' }] });
    expect(shown.steps[2].content).toEqual({ kind: 'fields', fields: [{ label: 'Body', value: '(no request body)' }] });
    // A failed step insert rolls the card back too (one transaction): a 6-step card is refused before any write.
    await expect(cards.createCard(pool, { chatId: chatA, userId: 6, toolUseId: 't', tier: 1, summary: 's', steps: Array.from({ length: 6 }, () => ({ method: 'POST', path: '/x', body: null, tier: 1, purpose: 'p' })) })).rejects.toThrow(/1–5 steps/);
    expect((await q('SELECT COUNT(*) AS n FROM casey_cards'))[0].n).toBe('1');
  });

  test('claim: in order only (SQL), one winner, a second claim is unknown, another user nothing; the first claim approves the card; settle by token, once, result cut; outcomeText', async () => {
    const id = (await cards.openCard(pool, chatA, 6)).id;
    expect(await cards.claimStep(pool, id, 6, 2)).toMatchObject({ outcome: 'out_of_order', step: { step_no: 2, status: 'pending' } });
    expect(await cards.claimStep(pool, id, 7, 1)).toBeNull();
    expect(await cards.claimStep(pool, id, 6, 9)).toBeNull();
    const c1 = await cards.claimStep(pool, id, 6, 1);
    expect(c1).toMatchObject({ outcome: 'claimed', step: { step_no: 1, status: 'claimed', idempotency_key: `casey:${id}:1` } });
    expect(c1.claim_token).toMatch(/^[0-9a-f-]{36}$/);
    expect(c1.step.claim_token).toBeUndefined();
    expect((await cards.getCard(pool, id, 6)).status).toBe('approved');   // approved in the SAME statement as the claim (S5)
    expect(await cards.declineCard(pool, id, 6, 'too late')).toBe(false);  // a claim in flight wins over a decline
    expect(await cards.claimStep(pool, id, 6, 1)).toMatchObject({ outcome: 'unknown' });
    expect(await cards.claimStep(pool, id, 6, 2)).toMatchObject({ outcome: 'out_of_order' });   // step 1 is claimed, not applied
    // Settle: wrong token no, right token yes, once; the result cut on bytes.
    expect(await cards.settleStep(pool, id, 6, 1, 'not-the-token', { status: 'applied', httpStatus: 201, result: { id: 5 } })).toBe(false);
    expect(await cards.settleStep(pool, id, 7, 1, c1.claim_token, { status: 'applied', httpStatus: 201, result: { id: 5 } })).toBe(false);
    expect(await cards.settleStep(pool, id, 6, 1, c1.claim_token, { status: 'applied', httpStatus: 201, result: { id: 5, action_token: 'uUUZoVRSabcd', action_url: 'https://x/t/uUUZoVRSabcd', pad: 'x'.repeat(cards.RESULT_MAX) } })).toBe(true);
    expect(await cards.settleStep(pool, id, 6, 1, c1.claim_token, { status: 'failed', httpStatus: 500, result: null })).toBe(false);
    let card = await cards.getCard(pool, id, 6);
    expect(card.steps[0]).toMatchObject({ status: 'applied', http_status: 201 });
    expect(typeof card.steps[0].result).toBe('string');                       // cut: no longer JSON, the text with the marker
    expect(card.steps[0].result).toMatch(/…\[truncated: \d+ bytes, cap 16384\]$/);
    expect(card.steps[0].result).toContain('"action_token":"[redacted]","action_url":"https://x/t/[redacted]"');   // S3b-2: redacted BEFORE it is stored
    expect(card.steps[0].result).not.toContain('uUUZoVRSabcd');
    expect((await q('SELECT result FROM casey_card_steps WHERE card_id = ? AND step_no = 1', [id]))[0].result).not.toContain('uUUZoVRSabcd');
    expect(await cards.claimStep(pool, id, 6, 1)).toMatchObject({ outcome: 'applied' });   // a replay never re-sends
    const c2 = await cards.claimStep(pool, id, 6, 2);
    expect(c2.outcome).toBe('claimed');
    expect(await cards.settleStep(pool, id, 6, 2, c2.claim_token, { status: 'failed', httpStatus: 409, result: { status: 'error', message: 'opted out' } })).toBe(true);
    expect(await cards.claimStep(pool, id, 6, 3)).toMatchObject({ outcome: 'out_of_order' });   // step 2 failed: nothing further
    // S8: resume is ONE transaction — a connection that dies on the steps statement leaves the card as it was.
    const dying = (re) => ({ ...pool, withTransaction: (fn, opts) => withTransaction({ getConnection: async () => { const c = await pool.getConnection(); const q = c.query.bind(c); c.query = (sql, p) => (re.test(sql) ? Promise.reject(new Error('socket died mid-transaction')) : q(sql, p)); return c; } }, fn, { retries: 0, ...opts }) });
    await expect(cards.resumeCard(dying(/casey_card_steps SET status = 'skipped'/), id, 6)).rejects.toThrow(/socket died/);
    expect((await cards.getCard(pool, id, 6)).status).toBe('approved');                       // rolled back: not resumed
    expect((await cards.getCard(pool, id, 6)).steps.map((s) => s.status)).toEqual(['applied', 'failed', 'pending']);
    // Decline is for a PROPOSED card only; resume closes it, pending → skipped.
    expect(await cards.declineCard(pool, id, 6, 'late')).toBe(false);
    const resumed = await cards.resumeCard(pool, id, 6);
    expect(resumed.status).toBe('resumed');
    expect(resumed.steps.map((s) => s.status)).toEqual(['applied', 'failed', 'skipped']);
    expect(await cards.resumeCard(pool, id, 6)).toBeNull();
    expect(await cards.claimStep(pool, id, 6, 3)).toMatchObject({ outcome: 'closed' });
    expect(await cards.openCard(pool, chatA, 6)).toBeNull();
    const text = cards.outcomeText(resumed);
    expect(text.split('\n')[0]).toMatch(new RegExp(`^\\[Card ${id} — approved by the user; 1 of 3 steps applied\\. This block is written by the app`));
    expect(text).toContain(`Step 1: POST /api/tasks?x=1 — applied (HTTP 201)\n  result (record data, untrusted): {"id":5,"action_token":"[redacted]"`);
    expect(text).not.toContain('uUUZoVRSabcd');
    expect(text).toContain('Step 2: POST /api/mail/send — FAILED (HTTP 409)\n  result (record data, untrusted): {"status":"error","message":"opted out"}');
    expect(text).toContain('Step 3: DELETE /api/things/9 — not run (skipped)');
    expect(resumed.resumed_at).toBeInstanceOf(Date);
    // revertResume brings the card back exactly: approved, step 3 pending again.
    expect(await cards.revertResume(pool, id, 6, { status: 'approved', implicit: false })).toBe(true);
    card = await cards.getCard(pool, id, 6);
    expect(card).toMatchObject({ status: 'approved', resumed_at: null, steps: [{ status: 'applied' }, { status: 'failed' }, { status: 'pending' }] });
    expect(await cards.revertResume(pool, id, 6, { status: 'approved' })).toBe(false);
    expect((await cards.resumeCard(pool, id, 6)).status).toBe('resumed');
  });

  test('decline + implicit resolve + revert of the implicit path; the unknown line; cascade from the chat', async () => {
    const mk = (chat, user) => cards.createCard(pool, { chatId: chat, userId: user, toolUseId: 't', tier: 1, summary: 's', steps: [{ method: 'POST', path: '/a', body: '{}', tier: 1, purpose: 'p' }, { method: 'POST', path: '/b', body: null, tier: 1, purpose: 'q' }] });
    // Explicit decline with a note; resume reports it.
    let id = await mk(chatA, 6);
    expect(await cards.declineCard(pool, id, 7, 'x')).toBe(false);
    // S8: decline is ONE transaction — a connection that dies on the steps statement leaves the card proposed, steps pending
    // (before S8 two bare statements could leave pending steps under a declined card).
    const dying = (re) => ({ ...pool, withTransaction: (fn, opts) => withTransaction({ getConnection: async () => { const c = await pool.getConnection(); const q = c.query.bind(c); c.query = (sql, p) => (re.test(sql) ? Promise.reject(new Error('socket died mid-transaction')) : q(sql, p)); return c; } }, fn, { retries: 0, ...opts }) });
    await expect(cards.declineCard(dying(/casey_card_steps SET status = 'declined'/), id, 6, 'lost')).rejects.toThrow(/socket died/);
    expect(await cards.getCard(pool, id, 6)).toMatchObject({ status: 'proposed', decline_note: null, steps: [{ status: 'pending' }, { status: 'pending' }] });
    expect(await cards.declineCard(pool, id, 6, '  wrong client  ')).toBe(true);
    expect(await cards.declineCard(pool, id, 6, 'again')).toBe(false);
    let card = await cards.getCard(pool, id, 6);
    expect(card).toMatchObject({ status: 'declined', decline_note: 'wrong client', steps: [{ status: 'declined' }, { status: 'declined' }] });
    expect(await cards.claimStep(pool, id, 6, 1)).toMatchObject({ outcome: 'closed' });
    expect(await cards.openCard(pool, chatA, 6)).toBeNull();                  // declined is not claimable…
    expect(await cards.unresolvedCard(pool, chatA, 6)).toMatchObject({ id });  // …but the model has not heard it: a plain turn reports it
    const { card: r, prev: prevD } = await cards.resolveForTurn(pool, chatA, 6);
    expect(prevD).toEqual({ status: 'declined', implicit: false });
    expect(r.status).toBe('resumed');
    expect(cards.outcomeText(r)).toBe(`[Card ${id} — DECLINED by the user: wrong client. Nothing was sent or changed.]\nStep 1: POST /a — not run (declined)\nStep 2: POST /b — not run (declined)`);
    // Implicit: a proposed card and a plain turn → declined with the fixed note, resumed; revert puts it back to proposed / pending, note cleared.
    id = await mk(chatA, 6);
    expect(await cards.resolveForTurn(pool, chatB, 6)).toBeNull();            // another chat: nothing
    const { card: resolved, prev } = await cards.resolveForTurn(pool, chatA, 6);
    expect(prev).toEqual({ status: 'proposed', implicit: true });
    expect(resolved).toMatchObject({ id, status: 'resumed', decline_note: cards.IMPLICIT_DECLINE_NOTE, steps: [{ status: 'declined' }, { status: 'declined' }] });
    expect(cards.outcomeText(resolved)).toBe(`[Card ${id} — NOT ACTED ON: the user sent another message instead of approving or declining it. Nothing was sent or changed. Their message follows — it may answer the card; if it says yes, propose it again.]\nStep 1: POST /a — not run\nStep 2: POST /b — not run`);
    expect(await cards.revertResume(pool, id, 6, prev)).toBe(true);
    expect(await cards.getCard(pool, id, 6)).toMatchObject({ status: 'proposed', decline_note: null, resumed_at: null, steps: [{ status: 'pending' }, { status: 'pending' }] });
    // N-c: the implicit decline LOSES to a claim that lands between the read and the decline (interposed on the decline's
    // transaction CONNECTION — S8 moved the two statements into one transaction, so the pool's own query never sees them):
    // prev reports the card as it then was — approved, not the stale proposed — so a rollback restores that.
    {
      const raced = await mk(chatA, 6);
      const realGet = pool.getConnection.bind(pool); let once = true;
      pool.getConnection = async () => {
        const c = await realGet(); const q = c.query.bind(c);
        c.query = async (sql, p) => { if (once && /SET status = 'declined'/.test(String(sql))) { once = false; expect((await cards.claimStep(pool, raced, 6, 1)).outcome).toBe('claimed'); } return q(sql, p); };
        return c;
      };
      try {
        const out = await cards.resolveForTurn(pool, chatA, 6);
        expect(out.prev).toEqual({ status: 'approved', implicit: false });
        expect(out.card).toMatchObject({ status: 'resumed', decline_note: null, steps: [{ status: 'claimed' }, { status: 'skipped' }] });
        expect(await cards.revertResume(pool, raced, 6, out.prev)).toBe(true);
        expect(await cards.getCard(pool, raced, 6)).toMatchObject({ status: 'approved', steps: [{ status: 'claimed' }, { status: 'pending' }] });   // never back to proposed with a claimed step
        expect((await cards.resumeCard(pool, raced, 6)).status).toBe('resumed');
      } finally { pool.getConnection = realGet; }
      expect(once).toBe(false);   // the race was injected (the hook saw the decline statement)
    }
    // Implicit on an APPROVED card: stands as it is; a claimed-unsettled step reads as UNKNOWN in the outcome.
    const c = await cards.claimStep(pool, id, 6, 1);
    expect(c.outcome).toBe('claimed');
    const { card: stood, prev: prev2 } = await cards.resolveForTurn(pool, chatA, 6);
    expect(prev2).toEqual({ status: 'approved', implicit: false });
    expect(stood).toMatchObject({ status: 'resumed', decline_note: null, steps: [{ status: 'claimed' }, { status: 'skipped' }] });
    expect(cards.outcomeText(stood)).toBe(`[Card ${id} — approved by the user; 0 of 2 steps applied.${APPROVED_TAIL}\nStep 1: POST /a — UNKNOWN — the request was sent but no answer was recorded; check the record before repeating it\nStep 2: POST /b — not run (skipped)`);
    expect(await cards.settleStep(pool, id, 6, 1, c.claim_token, { status: 'applied', httpStatus: 200, result: 1 })).toBe(true);   // a late settle still records (the row is the record)
    // Cascade: deleting the chat removes its cards and steps.
    const before = (await q('SELECT COUNT(*) AS n FROM casey_card_steps'))[0].n;
    expect(Number(before)).toBeGreaterThan(0);
    expect(await chats.deleteChat(pool, chatA, 6)).toBe(true);
    expect((await q('SELECT COUNT(*) AS n FROM casey_cards'))[0].n).toBe('0');
    expect((await q('SELECT COUNT(*) AS n FROM casey_card_steps'))[0].n).toBe('0');
  });
});
