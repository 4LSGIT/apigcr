/**
 * AI user A1 on real MySQL — the migration script, lib/userKind.js's SQL
 * fragments on real rows, and the number-to-boolean mapping of the flags.
 *
 * Gated: YC_TEST_MYSQL_URL names a scratch `*_test` database (never the
 * production proxy port). Give it its OWN database (yc_ai_user_a1_test): it
 * drops and rebuilds `users` and `user_secrets`, which many sibling twins
 * build too. Both tables are lifted from ref/database.sql with their key
 * blocks (tests/helpers/commsArchiveSchema.js); ai_as_staff is dropped first
 * when the dump already holds it, so the script is always proven from
 * "absent". It changes no server global.
 *
 * Real lib/userKind, lib/userSecrets, services/taskService.findAssignableStaff
 * and scripts/aiUserA1AddColumn.js on a real pool.
 *
 * What it pins on the engine (a mocked query cannot):
 *   - the script: CHECK writes nothing; --apply adds the column with
 *     ALGORITHM=INSTANT as tinyint(1) NOT NULL DEFAULT 0 with its comment;
 *     every existing row reads 0; a second run changes nothing; a column of
 *     another shape is refused with nothing altered;
 *   - the four fragments, with and without a table alias, over a person, the
 *     automations user, an AI user hidden, an AI user shown as staff, a
 *     disabled AI user and a row of a legacy kind — and that each agrees with
 *     its JavaScript twin (isPerson / shownAsStaff / isAi / isHiddenAi) row
 *     by row;
 *   - none of the fragments is ever NULL (user_type and ai_as_staff are NOT
 *     NULL), so NOT (fragment) is its exact complement;
 *   - mysql2 hands ai_as_staff, user_type and a SQL boolean back as NUMBERS
 *     (1 / 0), and flagsOf turns them into true / false;
 *   - findAssignableStaff: a person and an AI user shown as staff, not a
 *     hidden one, not a disabled one, not the automations user;
 *   - lib/userSecrets: an AI user's stored hash is read as none and a person's
 *     as stored; a reset link held by an AI user finds nobody and sets
 *     nothing; no password is stored for one, and clearing still works.
 *
 * Run (three ways — the URL unset, a URL the gate refuses, the scratch server):
 *   npx jest --runTestsByPath tests/userKind.mysql.test.js --runInBand
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3999/yc_ai_user_a1 npx jest --runTestsByPath tests/userKind.mysql.test.js --runInBand
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_ai_user_a1_test npx jest --runTestsByPath tests/userKind.mysql.test.js --runInBand
 */
'use strict';

const mysql = require('mysql2/promise');

const { build } = require('./helpers/commsArchiveSchema');
const { checkTwinUrl } = require('./helpers/twinUrl');
const K = require('../lib/userKind');
const M = require('../scripts/aiUserA1AddColumn');

// The URL is judged ONCE, here; refused, the suite is skipped — no hook runs,
// nothing connects. Every connection is built from TWIN.config.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[userKind.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const TABLES = ['users', 'user_secrets', 'channel_grants', 'app_settings'];

// id, kind, ai_as_staff, user_auth — the rows every test reads
const PERSON = 1, AUTOMATION = 0, AI_HIDDEN = 10, AI_SHOWN = 11, AI_SHOWN_OFF = 12, PERSON_OFF = 13, LEGACY = 14, AI_HIDDEN_OFF = 15;
const ROWS = [
  [AUTOMATION, 0, 0, 'authorized', 'automation'],
  [PERSON, 1, 0, 'authorized', 'staff'],
  [AI_HIDDEN, 2, 0, 'authorized', 'staff'],
  [AI_SHOWN, 2, 1, 'authorized', 'staff'],
  [AI_SHOWN_OFF, 2, 1, 'disabled', 'staff'],
  [PERSON_OFF, 1, 0, 'disabled', 'staff'],
  [LEGACY, 3, 0, 'authorized', 'staff'],
  [AI_HIDDEN_OFF, 2, 0, 'disabled', 'staff'],
];
const ALL = ROWS.map((r) => r[0]).sort((a, b) => a - b);

d('AI user A1 on real MySQL', () => {
  let pool;
  const q = async (sql, p) => (await pool.query(sql, p))[0];
  const withConn = async (fn) => { const c = await pool.getConnection(); try { return await fn(c); } finally { c.release(); } };
  const column = async () => (await q(
    `SELECT COLUMN_TYPE AS ty, IS_NULLABLE AS n, COLUMN_DEFAULT AS d, COLUMN_COMMENT AS cm, ORDINAL_POSITION AS pos
       FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'ai_as_staff'`))[0] || null;
  const run = async (apply) => { const said = []; const r = await withConn((c) => M.run(c, { apply, say: (x) => said.push(String(x)) })); return { ...r, said: said.join('\n') }; };
  const ids = async (where) => (await q(`SELECT user FROM users WHERE ${where} ORDER BY user`)).map((r) => Number(r.user));
  const idsU = async (where) => (await q(`SELECT u.user FROM users u WHERE ${where} ORDER BY u.user`)).map((r) => Number(r.user));
  // Before the column exists nobody is an AI user: the rows that will be are seeded as people (the script refuses otherwise).
  const seed = async (withSwitch) => {
    for (const [id, type, shown, auth, roles] of ROWS) {
      await q(`INSERT INTO users (user, username, user_type, user_name, user_fname, user_lname, user_initials, user_auth, ringcentral, roles${withSwitch ? ', ai_as_staff' : ''})
               VALUES (?, ?, ?, ?, 'F', 'L', 'FL', ?, 0, ?${withSwitch ? ', ?' : ''})`,
        [id === 0 ? 99 : id, `u${id}`, withSwitch || type !== 2 ? type : 1, `Name ${id}`, auth, roles, ...(withSwitch ? [shown] : [])]);
    }
    // users.user is AUTO_INCREMENT: a 0 in an INSERT is "the next id", so the automations user is moved to 0 afterwards
    await q('UPDATE users SET user = 0 WHERE user = 99');
  };

  beforeAll(async () => {
    const root = await mysql.createConnection({ host: TWIN.config.host, port: TWIN.config.port, user: TWIN.config.user, password: TWIN.config.password });
    await root.query(`CREATE DATABASE IF NOT EXISTS \`${TWIN.config.database}\``);
    await root.end();
    pool = mysql.createPool({ ...TWIN.config, connectionLimit: 4, timezone: 'Z' });
    pool.on('connection', (conn) => conn.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`));
    await build(pool, TABLES);
    await q('SET FOREIGN_KEY_CHECKS = 1');
    if (await column()) await q('ALTER TABLE users DROP COLUMN ai_as_staff');
  });

  afterAll(async () => {
    if (!pool) return;
    for (const t of TABLES) await pool.query(`DROP TABLE IF EXISTS \`${t}\``);
    await pool.end();
  });

  describe('scripts/aiUserA1AddColumn.js', () => {
    test('from absent, with rows already there: CHECK writes nothing and plans the one statement', async () => {
      expect(await column()).toBeNull();
      await seed(false);
      // a row that already reads 2 is a person the deployed code would lock out: refused, CHECK and --apply alike
      await q('UPDATE users SET user_type = 2 WHERE user IN (?, ?)', [AI_HIDDEN, PERSON_OFF]);
      for (const apply of [false, true]) {
        const no = await run(apply);
        expect([no.ok, no.added]).toEqual([false, false]);
        expect(no.line).toMatch(new RegExp(`^NO-GO — users row\\(s\\) ${AI_HIDDEN}, ${PERSON_OFF} already read user_type = 2\\.`));
        expect(await column()).toBeNull();
      }
      await q('UPDATE users SET user_type = 1 WHERE user IN (?, ?)', [AI_HIDDEN, PERSON_OFF]);
      const r = await run(false);
      expect([r.ok, r.added, r.line]).toEqual([true, false, 'GO — CHECK passed, nothing written. Next: node scripts/aiUserA1AddColumn.js --apply']);
      expect(r.said).toContain(M.ALTER + ';');
      expect(r.said).toContain('AI users (user_type = 2) today: 0');
      expect(await column()).toBeNull();
    });

    test('--apply: the engine takes ALGORITHM=INSTANT; the column reads back as written, last in the table, and every row is 0', async () => {
      const r = await run(true);
      expect([r.ok, r.added]).toEqual([true, true]);
      expect(r.line).toMatch(/^GO — migration applied\./);
      const c = await column();
      expect([c.ty, c.n, c.d, c.cm]).toEqual(['tinyint(1)', 'NO', '0', M.COLUMN.comment]);
      const [{ last }] = await q("SELECT MAX(ORDINAL_POSITION) AS last FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users'");
      expect(Number(c.pos)).toBe(Number(last));
      expect(await ids('ai_as_staff <> 0')).toEqual([]);
      expect((await ids('1 = 1'))).toEqual(ALL);
    });

    test('run again: GO, nothing to apply, nothing sent that alters', async () => {
      const before = await column();
      const r = await run(true);
      expect([r.ok, r.added]).toEqual([true, false]);
      expect(r.line).toMatch(/^GO — the column is in place as expected; nothing to apply\./);
      expect(await column()).toEqual(before);
    });

    test('the switch on for a row that is not an AI user: NO-GO, nothing changed', async () => {
      await q('UPDATE users SET ai_as_staff = 1 WHERE user = ?', [PERSON]);
      const r = await run(true);
      expect([r.ok, r.line]).toEqual([false, 'NO-GO — 1 row(s) that are not an AI user have ai_as_staff set. Nothing was changed. Paste this output to Claude.']);
      expect(await ids('ai_as_staff = 1')).toEqual([PERSON]);
      await q('UPDATE users SET ai_as_staff = 0 WHERE user = ?', [PERSON]);
    });

    test('a column of another shape is refused and left as it is', async () => {
      await q('ALTER TABLE users MODIFY COLUMN ai_as_staff tinyint(1) NULL DEFAULT NULL');
      const r = await run(true);
      expect([r.ok, r.added]).toEqual([false, false]);
      expect(r.line).toBe('NO-GO — the column is there with another shape (above); this script never alters a column. Nothing was changed.');
      expect((await column()).n).toBe('YES');
      // back to what the script adds, for the tests below
      await q('ALTER TABLE users DROP COLUMN ai_as_staff');
      expect((await run(true)).ok).toBe(true);
      await q('DELETE FROM users');
      await seed(true);
    });
  });

  describe('the fragments on real rows', () => {
    test('personSql: a person only — and a row of a legacy kind, read as a person as before', async () => {
      expect(await ids(K.personSql())).toEqual([PERSON, PERSON_OFF, LEGACY]);
      expect(await idsU(K.personSql('u'))).toEqual([PERSON, PERSON_OFF, LEGACY]);
    });

    test('staffSql: a person, or an AI user shown as staff; never the automations user, never a hidden AI user', async () => {
      expect(await ids(K.staffSql())).toEqual([PERSON, AI_SHOWN, AI_SHOWN_OFF, PERSON_OFF, LEGACY]);
      expect(await idsU(K.staffSql('u'))).toEqual([PERSON, AI_SHOWN, AI_SHOWN_OFF, PERSON_OFF, LEGACY]);
    });

    test('shownSql: everyone but a hidden AI user (the automations user is the statement\'s own to rule on)', async () => {
      expect(await ids(K.shownSql())).toEqual([AUTOMATION, PERSON, AI_SHOWN, AI_SHOWN_OFF, PERSON_OFF, LEGACY]);
      expect(await idsU(K.shownSql('u'))).toEqual([AUTOMATION, PERSON, AI_SHOWN, AI_SHOWN_OFF, PERSON_OFF, LEGACY]);
    });

    test('notAiSql: everyone but an AI user, whatever its switch', async () => {
      expect(await ids(K.notAiSql())).toEqual([AUTOMATION, PERSON, PERSON_OFF, LEGACY]);
      expect(await idsU(K.notAiSql('u'))).toEqual([AUTOMATION, PERSON, PERSON_OFF, LEGACY]);
    });

    test('with the login gate, as the sites write it: active staff is the person and the AI user shown as staff', async () => {
      expect(await ids(`user_auth LIKE 'authorized%' AND ${K.staffSql()}`)).toEqual([PERSON, AI_SHOWN, LEGACY]);
      expect(await ids(`user_auth LIKE 'authorized%' AND ${K.personSql()}`)).toEqual([PERSON, LEGACY]);
    });

    test('no fragment is ever NULL: NOT (fragment) is its exact complement', async () => {
      for (const frag of [K.personSql(), K.staffSql(), K.shownSql(), K.notAiSql()]) {
        const yes = await ids(frag);
        const no = await ids(`NOT ${frag}`);
        expect([frag, [...yes, ...no].sort((a, b) => a - b)]).toEqual([frag, ALL]);
        expect([frag, (await ids(`${frag} IS NULL`))]).toEqual([frag, []]);
      }
    });

    test('each fragment agrees with its JavaScript twin, row by row', async () => {
      const rows = await q('SELECT user, user_type, ai_as_staff FROM users ORDER BY user');
      const pick = (fn) => rows.filter(fn).map((r) => Number(r.user));
      expect(pick(K.isPerson)).toEqual(await ids(K.personSql()));
      expect(pick(K.shownAsStaff)).toEqual(await ids(K.staffSql()));
      expect(pick((r) => !K.isHiddenAi(r))).toEqual(await ids(K.shownSql()));
      expect(pick((r) => !K.isAi(r))).toEqual(await ids(K.notAiSql()));
    });
  });

  describe('numbers from the engine, booleans to the page', () => {
    test('mysql2 returns the two columns and a SQL boolean as 1 / 0; flagsOf answers true / false', async () => {
      const rows = await q("SELECT user, user_type, ai_as_staff, (user_auth LIKE 'authorized%') AS active FROM users ORDER BY user");
      const by = new Map(rows.map((r) => [Number(r.user), r]));
      expect([typeof by.get(AI_SHOWN).ai_as_staff, by.get(AI_SHOWN).ai_as_staff, typeof by.get(AI_SHOWN).active, by.get(AI_SHOWN).active]).toEqual(['number', 1, 'number', 1]);
      expect([by.get(AI_HIDDEN).ai_as_staff, by.get(AI_HIDDEN).user_type]).toEqual([0, 2]);
      expect(by.get(AI_HIDDEN).ai_as_staff !== false).toBe(true);     // why the raw column is never sent: 0 is not false
      expect(Object.fromEntries(rows.map((r) => [Number(r.user), K.flagsOf(r)]))).toEqual({
        [AUTOMATION]: { ai: false, as_staff: false },
        [PERSON]: { ai: false, as_staff: false },
        [AI_HIDDEN]: { ai: true, as_staff: false },
        [AI_SHOWN]: { ai: true, as_staff: true },
        [AI_SHOWN_OFF]: { ai: true, as_staff: true },
        [PERSON_OFF]: { ai: false, as_staff: false },
        [LEGACY]: { ai: false, as_staff: false },
        [AI_HIDDEN_OFF]: { ai: true, as_staff: false },
      });
    });

    test('a person whose switch is somehow on is still not "shown as staff" as an AI user: as_staff is false', async () => {
      await q('UPDATE users SET ai_as_staff = 1 WHERE user = ?', [PERSON]);
      const [row] = await q('SELECT user_type, ai_as_staff FROM users WHERE user = ?', [PERSON]);
      expect(K.flagsOf(row)).toEqual({ ai: false, as_staff: false });
      await q('UPDATE users SET ai_as_staff = 0 WHERE user = ?', [PERSON]);
    });
  });

  describe('the real code on the pool', () => {
    test('taskService.findAssignableStaff: the person and the AI user shown as staff; nobody else', async () => {
      const taskService = require('../services/taskService');
      const got = {};
      for (const id of ALL) got[id] = !!(await taskService.findAssignableStaff(pool, id));
      expect(got).toEqual({
        [AUTOMATION]: false, [PERSON]: true, [AI_HIDDEN]: false, [AI_SHOWN]: true,
        [AI_SHOWN_OFF]: false, [PERSON_OFF]: false, [LEGACY]: true, [AI_HIDDEN_OFF]: false,
      });
    });

    test('lib/userSecrets: an AI user\'s stored hash reads as none, a person\'s as stored; a link an AI user holds finds nobody', async () => {
      const S = require('../lib/userSecrets');
      await q('DELETE FROM user_secrets');
      // rows put there directly: "a hash somehow present"
      await q("INSERT INTO user_secrets (user, password_hash, reset_token, reset_expires) VALUES (?, 'HASHPERSON', 'TOKENPERSON', UTC_TIMESTAMP() + INTERVAL 1 HOUR), (?, 'HASHAI', 'TOKENAI', UTC_TIMESTAMP() + INTERVAL 1 HOUR)", [PERSON, AI_SHOWN]);
      await withConn(async (c) => {
        await c.query("SET SESSION time_zone = '+00:00'");
        expect((await S.personWithHash(c, { user: PERSON }, ['user', 'user_type'])).password_hash).toBe('HASHPERSON');
        const ai = await S.personWithHash(c, { user: AI_SHOWN }, ['user', 'user_type']);
        expect([Number(ai.user), ai.user_type, ai.password_hash]).toEqual([AI_SHOWN, 2, null]);
        expect((await S.personWithHash(c, { username: `u${AI_SHOWN}` }, ['user'])).password_hash).toBeNull();
        expect(Number((await S.personByResetToken(c, 'TOKENPERSON')).user)).toBe(PERSON);
        expect(await S.personByResetToken(c, 'TOKENAI')).toBeNull();
      });
    });

    test('lib/userSecrets: no password is stored for an AI user, with a link or without; a person\'s is; clearing an AI user\'s still works', async () => {
      const S = require('../lib/userSecrets');
      const { withTransaction } = require('../lib/withTransaction');
      const tx = (fn) => withTransaction(pool, fn);
      const row = async (id) => (await q('SELECT password_hash, reset_token FROM user_secrets WHERE user = ?', [id]))[0];
      const version = async (id) => Number((await q('SELECT password_version FROM users WHERE user = ?', [id]))[0].password_version);

      const v0 = await version(AI_SHOWN);
      expect(await tx((c) => S.setPasswordHash(c, AI_SHOWN, 'NEWHASH'))).toBe(false);
      expect(await row(AI_SHOWN)).toEqual({ password_hash: 'HASHAI', reset_token: 'TOKENAI' });
      expect(await version(AI_SHOWN)).toBe(v0);
      // the link an AI user holds sets nothing either: the write that would spend it is the same refused write
      expect(await tx((c) => S.setPasswordHash(c, AI_SHOWN, 'NEWHASH', { resetToken: 'TOKENAI' }))).toBe(false);
      expect(await row(AI_SHOWN)).toEqual({ password_hash: 'HASHAI', reset_token: 'TOKENAI' });
      await expect(tx((c) => S.createCredentials(c, AI_HIDDEN, 'HASH'))).rejects.toThrow('no such person');
      expect(await row(AI_HIDDEN)).toBeUndefined();

      expect(await tx((c) => S.setPasswordHash(c, PERSON, 'NEWHASH'))).toBe(true);
      expect((await row(PERSON)).password_hash).toBe('NEWHASH');

      // what an AI user somehow holds can be taken away, and a row with no hash can be made for one
      expect(await tx((c) => S.clearCredentials(c, AI_SHOWN))).toBe(true);
      expect(await row(AI_SHOWN)).toEqual({ password_hash: null, reset_token: null });
      await tx((c) => S.createCredentials(c, AI_HIDDEN, null));
      expect(await row(AI_HIDDEN)).toEqual({ password_hash: null, reset_token: null });
    });
  });

  describe('the sites, on rows that hold what the Users page would refuse an AI user', () => {
    // An AI user "somehow" a superuser with an address and a phone: put there directly, as no route would.
    beforeAll(async () => {
      await q("UPDATE users SET roles = 'staff,attorney,su', email = CONCAT('u', user, '@staff.example.test'), phone = CONCAT('2485550', LPAD(user, 3, '0')) WHERE user IN (?, ?, ?)", [PERSON, AI_HIDDEN, AI_SHOWN]);
    });
    const each = async (fn) => { const out = {}; for (const id of [PERSON, AI_HIDDEN, AI_SHOWN]) out[id] = await fn(id); return out; };

    test('never a superuser, whatever its roles and its switch: ctaService.isActiveSuperuser, mailboxService.isSuperuser and roleBypass', async () => {
      const cta = require('../services/ctaService');
      const mailbox = require('../services/mailboxService');
      expect(await each((id) => cta.isActiveSuperuser(pool, id))).toEqual({ [PERSON]: true, [AI_HIDDEN]: false, [AI_SHOWN]: false });
      expect(await each((id) => mailbox.isSuperuser(pool, id))).toEqual({ [PERSON]: true, [AI_HIDDEN]: false, [AI_SHOWN]: false });
      expect(await each((id) => mailbox.roleBypass(pool, id))).toEqual({ [PERSON]: 'attorney', [AI_HIDDEN]: null, [AI_SHOWN]: null });
    });

    test('sendGate.isStaff: an AI user\'s phone is not a staff address, whatever its switch; a person\'s is', async () => {
      const { isStaff } = require('../services/sendGate');
      expect(await each((id) => isStaff(pool, `2485550${String(id).padStart(3, '0')}`))).toEqual({ [PERSON]: true, [AI_HIDDEN]: false, [AI_SHOWN]: false });
    });

    test('mcpSnippets ACTIVE_STAFF and the review recipients\' statement: people only', async () => {
      const { ACTIVE_STAFF } = require('../services/mcpSnippets');
      expect(await idsU(ACTIVE_STAFF)).toEqual([PERSON, LEGACY]);
      const sent = [];
      await require('../services/mcp/actTools').recipientsFor({ db: { query: async (sql) => { sent.push(String(sql)); return [[]]; } } }).catch(() => {});
      expect(sent[0]).toMatch(/^SELECT email FROM users WHERE /);
      expect((await q(sent[0])).map((r) => r.email)).toEqual([`u${PERSON}@staff.example.test`]);
    });

    test('shown by the switch: both STAFF_WHERE constants, the unsubscribe assignee, staffRef.assignable', async () => {
      const shown = [PERSON, AI_SHOWN, LEGACY];
      expect(await ids(require('../services/commsSummarizeSweep').STAFF_WHERE + ' AND user <> 0')).toEqual(shown);
      expect(await ids(require('../services/followupDigestService').STAFF_WHERE)).toEqual(shown);
      const { UNSUB_SQL } = require('../services/unsubService');
      expect(await each(async (id) => (await q(UNSUB_SQL.assignee, [id])).length)).toEqual({ [PERSON]: 1, [AI_HIDDEN]: 0, [AI_SHOWN]: 1 });
      const staffRef = require('../lib/staffRef');
      expect(await staffRef.assignable(pool, PERSON)).toBe(PERSON);
      expect(await staffRef.assignable(pool, AI_SHOWN)).toBe(AI_SHOWN);
      await expect(staffRef.assignable(pool, AI_HIDDEN)).rejects.toThrow('That is an AI user not shown as staff — pick a staff member or nobody.');
    });

    test('list_users and lookup_user: a hidden AI user is not offered; asked for by id, or with include_ai, it is there', async () => {
      const fns = require('../lib/internal_functions/users');
      const listed = async (params) => (await fns.list_users({ fields: 'user', ...params }, pool)).output.users.map((u) => Number(u.user)).sort((a, b) => a - b);
      expect(await listed({})).toEqual([PERSON, AI_SHOWN, LEGACY]);
      expect(await listed({ include_ai: true })).toEqual([PERSON, AI_HIDDEN, AI_SHOWN, LEGACY]);
      await expect(fns.lookup_user({ user: `u${AI_HIDDEN}`, match: 'username' }, pool)).rejects.toThrow(/no user matched/);
      expect(Number((await fns.lookup_user({ user: `u${AI_SHOWN}`, match: 'username' }, pool)).output.user)).toBe(AI_SHOWN);
      // who did this: by id the row is always there
      expect(Number((await fns.lookup_user({ user: String(AI_HIDDEN), match: 'id' }, pool)).output.user)).toBe(AI_HIDDEN);
    });
  });

  // Each of these six statements adds lib/userKind's shownSql to conditions of its own. The cases hold the WHOLE
  // predicate, not the fragment's name in the source: a hidden AI user out, one shown as staff in, a disabled row
  // out whatever its kind, a person in.
  describe('the six by-the-switch statements, each as a whole', () => {
    const WHO = [PERSON, AI_HIDDEN, AI_SHOWN, AI_SHOWN_OFF, PERSON_OFF, AI_HIDDEN_OFF];
    const IN = { [PERSON]: true, [AI_HIDDEN]: false, [AI_SHOWN]: true, [AI_SHOWN_OFF]: false, [PERSON_OFF]: false, [AI_HIDDEN_OFF]: false };
    const over = async (fn) => { const out = {}; for (const id of WHO) out[id] = await fn(id); return out; };
    const setting = (key, value) => q('INSERT INTO app_settings (`key`, `value`) VALUES (?, ?) ON DUPLICATE KEY UPDATE `value` = VALUES(`value`)', [key, String(value)]);

    beforeAll(async () => {
      await q("UPDATE users SET roles = 'staff' WHERE user IN (?)", [WHO]);   // nobody here is a superuser or an attorney: no bypass answers for the statement
      await q('DELETE FROM app_settings');
      await q('DELETE FROM channel_grants');
    });

    test('followupActionService and followupFlagService activeStaff', async () => {
      for (const svc of ['../services/followupActionService', '../services/followupFlagService']) {
        const { activeStaff } = require(svc)._test;
        const got = await over(async (id) => { const u = await activeStaff(pool, id); return u ? Number(u.user) === id : false; });
        expect([svc, got]).toEqual([svc, IN]);
      }
    });

    test('followupTriageService staffBlock: the names listed as all staff', async () => {
      const block = await require('../services/followupTriageService').staffBlock(pool, { owners: {} });
      const names = /^all staff: (.*)$/m.exec(block)[1].split(', ');
      expect(names).toEqual([PERSON, AI_SHOWN, LEGACY].map((id) => `Name ${id}`));
    });

    test('intakeService resolveReviewAssignee: the setting\'s user only when it passes, else the next setting, else nobody', async () => {
      const { resolveReviewAssignee } = require('../services/intakeService')._test;
      await setting('default_task_assignee', '');
      const got = await over(async (id) => { await setting('intake_review_assignee', id); return await resolveReviewAssignee(pool); });
      expect(got).toEqual(Object.fromEntries(WHO.map((id) => [id, IN[id] ? id : null])));
      // a first setting that does not pass falls through to the second
      await setting('intake_review_assignee', AI_HIDDEN);
      await setting('default_task_assignee', AI_SHOWN);
      expect(await resolveReviewAssignee(pool)).toBe(AI_SHOWN);
      await q('DELETE FROM app_settings');
    });

    test('lib/staffRef resolveFor: the named staff member only when it passes, else nobody', async () => {
      const { resolveFor } = require('../lib/staffRef');
      const got = await over(async (id) => { const v = await resolveFor(pool, { staff_user: id }, null); return !!v; });
      expect(got).toEqual(IN);
      // the one found is the one asked for, never another row that passes
      const shown = await resolveFor(pool, { staff_user: AI_SHOWN }, null);
      expect(shown.id).toBe(AI_SHOWN);
      // a hidden AI user asked for first: the next candidate (the firm's default staff member) answers, never the hidden one
      await setting('firm_default_staff', PERSON);
      expect((await resolveFor(pool, { staff_user: AI_HIDDEN }, null)).id).toBe(PERSON);
      await q('DELETE FROM app_settings');
    });

    test('mailboxService EFFECTIVE_GRANTS: Everyone reaches an active person and an AI user shown as staff, nobody else; a grant by name reaches whoever holds it', async () => {
      const mailbox = require('../services/mailboxService');
      const EVERYONE = -1;
      const grant = (id, user, channel) => q("INSERT INTO channel_grants (id, user, channel_type, channel_id, can_read, can_send, can_manage, granted_by) VALUES (?, ?, 'mailbox', ?, 1, 1, 0, ?)", [id, user, channel, PERSON]);
      await grant(1, EVERYONE, 5);
      await grant(2, AI_HIDDEN, 6);           // by name, to a hidden AI user
      await grant(3, PERSON_OFF, 7);          // by name, to a disabled person: the statement asks nothing of a named grantee (sign-in is refused elsewhere)
      const sends = await over(async (id) => [...await mailbox.grantedSendIds(pool, id)].sort());
      expect(sends).toEqual({ [PERSON]: [5], [AI_HIDDEN]: [6], [AI_SHOWN]: [5], [AI_SHOWN_OFF]: [], [PERSON_OFF]: [7], [AI_HIDDEN_OFF]: [] });
      // the same through getAccess, which the routes ask
      const reads = await over(async (id) => (await mailbox.getAccess(pool, id, 'mailbox', 5)).can_read === true);
      expect(reads).toEqual(IN);
      expect((await mailbox.getAccess(pool, AI_HIDDEN, 'mailbox', 6)).can_read).toBe(true);
      // the automations user gets nothing through Everyone
      expect([...await mailbox.grantedSendIds(pool, AUTOMATION)]).toEqual([]);
    });
  });
});
