/**
 * Billing B1a — scripts/billingB1aSchema.js and the ledger's rules on the real engine.
 *
 * What a mock cannot show: the six tables and seven triggers are accepted by
 * MySQL 8.4 exactly as the migration file writes them and come out with the
 * shape recorded in scripts/billingB1aSchema.expected.json, whatever the
 * schema's default collation; the script's CHECK, --apply, re-run, resume and
 * NO-GO paths, and its command line as the tenant runner starts it; and the
 * rules themselves under production's relaxed sql_mode — the ledger refuses
 * UPDATE and DELETE and every malformed entry, a reversal mirrors what it
 * reverses, a charge is posted once and then fixed, an attempt keeps its
 * amount, and what is owed is the sum of the receivable entries.
 *
 * ── GATED ON YC_BILLING_B1A_MYSQL_URL — SKIPPED OTHERWISE ───────────────────
 * Its OWN local *_test DB: it drops and rebuilds every billing_* table.
 *   YC_BILLING_B1A_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_billing_b1a_test npx jest tests/billingB1aSchema.mysql.test.js
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const mysql = require('mysql2/promise');

const migrate = require('../scripts/billingB1aSchema');
const { checkTwinUrl } = require('./helpers/twinUrl');

// The URL is judged ONCE, here, by tests/helpers/twinUrl.js checkTwinUrl()
// (an explicit port that is not 3306, no socket path, a *_test database);
// refused, the suite is skipped — no hook runs, nothing connects. Every
// connection is built from TWIN.config, never from the URL.
const TWIN = checkTwinUrl(process.env.YC_BILLING_B1A_MYSQL_URL);
if (!TWIN.ok && process.env.YC_BILLING_B1A_MYSQL_URL) {
  console.warn(`[billingB1aSchema.mysql] YC_BILLING_B1A_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
// This twin's own rule, in addition: a local host only.
const suite = TWIN.ok && ['127.0.0.1', 'localhost'].includes(TWIN.config.host) ? describe : describe.skip;
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';

const ALL = [...migrate.TABLES, ...migrate.TRIGGERS];
const N = ALL.length;

// twin: db-free — runs with no URL; it builds no connection
test('the migration file holds exactly the six tables and seven triggers, tables first and parents before children', () => {
  const stmts = migrate.statements();
  expect(stmts.map((s) => s.name)).toEqual(ALL);
  expect(stmts.map((s) => s.kind)).toEqual([...migrate.TABLES.map(() => 'table'), ...migrate.TRIGGERS.map(() => 'trigger')]);
  expect([migrate.TABLES.length, migrate.TRIGGERS.length]).toEqual([6, 7]);
  // every trigger is BEGIN … END: the schema dump's readers expect a body that ends in END
  for (const s of stmts.filter((x) => x.kind === 'trigger')) expect([s.name, /\nBEGIN\n[\s\S]*\nEND$/.test(s.sql)]).toEqual([s.name, true]);
});

// twin: db-free — runs with no URL; it builds no connection
test('the recorded shape names the same objects, and every table names its charset WITH its collation', () => {
  const want = migrate.expected();
  expect(Object.keys(want.tables).sort()).toEqual([...migrate.TABLES].sort());
  expect(Object.keys(want.triggers).sort()).toEqual([...migrate.TRIGGERS].sort());
  for (const t of migrate.TABLES) expect([t, want.tables[t].collation]).toEqual([t, 'utf8mb4_general_ci']);
  const tables = migrate.statements().filter((s) => s.kind === 'table');
  for (const s of tables) expect([s.name, /\) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='/.test(s.sql)]).toEqual([s.name, true]);
});

// twin: db-free — runs with no URL; it builds no connection
test('no billing column can hold a card number: the only method columns are kind, brand, last four and holder', () => {
  const want = migrate.expected();
  const cols = migrate.TABLES.flatMap((t) => want.tables[t].columns.map((c) => `${t}.${c.name}`));
  expect(cols.filter((c) => /card|cvv|cvc|pan|routing|account_number|expir/i.test(c))).toEqual([]);
  expect(cols.filter((c) => /\.method_/.test(c))).toEqual(['billing_payments.method_kind', 'billing_payments.method_brand', 'billing_payments.method_last4', 'billing_payments.method_holder']);
  expect(want.tables.billing_payments.columns.find((c) => c.name === 'method_last4').type).toBe('char(4)');
});

// twin: db-free — runs with no URL; it builds no connection
test('a CHECK clause is compared without the charset introducers and quote escapes of the connection that made it', () => {
  expect(migrate.checkText("(`kind` in (_utf8mb4\\'a\\',_utf8mb4\\'b\\'))")).toBe("(`kind` in ('a','b'))");
  expect(migrate.checkText("regexp_like(`currency`,_utf8mb4'^[A-Z]{3}$',_utf8mb4'c')")).toBe("regexp_like(`currency`,'^[A-Z]{3}$','c')");
  expect(migrate.checkText('(`amount_minor`  <>\n 0)')).toBe('(`amount_minor` <> 0)');
});

suite('billing B1a schema on the real engine', () => {
  let conn;
  const lines = [];
  const say = (l) => lines.push(l);
  const q = (sql, params) => conn.query(sql, params);
  const refused = async (sql, params) => {
    try { await q(sql, params); } catch (err) { return err.code; }
    return 'NOT REFUSED';
  };

  async function dropAll() {
    await q('SET FOREIGN_KEY_CHECKS = 0');
    for (const t of [...migrate.TABLES].reverse()) await q(`DROP TABLE IF EXISTS \`${t}\``);
    await q('SET FOREIGN_KEY_CHECKS = 1');
  }

  beforeAll(async () => {
    conn = await mysql.createConnection({ ...TWIN.config, timezone: 'Z' });
    await q('SET SESSION sql_mode = ?', [PROD_SQL_MODE]);
  });
  afterAll(async () => {
    if (!conn) return;
    await q(`ALTER DATABASE \`${TWIN.config.database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci`);
    await conn.end();
  });
  beforeEach(async () => { lines.length = 0; await dropAll(); });

  describe('the script', () => {
    test('CHECK on an empty schema is GO with everything to create, creates nothing, and caps the lock wait', async () => {
      const r = await migrate.run(conn, { say });
      expect(r).toMatchObject({ ok: true, applied: [] });
      expect(r.line).toBe(`CHECK OK — GO (${N} to create). Next: the same command with --apply`);
      const live = await migrate.shape(conn);
      expect(Object.keys(live.tables)).toEqual([]);
      expect(Object.keys(live.triggers)).toEqual([]);
      const [[v]] = await q('SELECT @@SESSION.lock_wait_timeout AS w, @@SESSION.time_zone AS tz');
      expect([Number(v.w), v.tz]).toEqual([10, '+00:00']);
    });

    test.each([['utf8mb4_general_ci'], ['utf8mb4_0900_ai_ci']])('--apply on a schema whose default collation is %s creates everything in the recorded shape', async (coll) => {
      await q(`ALTER DATABASE \`${TWIN.config.database}\` CHARACTER SET utf8mb4 COLLATE ${coll}`);
      const r = await migrate.run(conn, { apply: true, say });
      expect(r.ok).toBe(true);
      expect(r.applied).toEqual(ALL);
      expect(r.line).toMatch(/^APPLIED — /);
      const live = await migrate.shape(conn);
      const want = migrate.expected();
      expect(live.tables).toEqual(want.tables);
      expect(live.triggers).toEqual(want.triggers);
      expect(live.unknownTriggers).toEqual([]);
    });

    test('a second --apply changes nothing and says so', async () => {
      await migrate.run(conn, { apply: true, say });
      const r = await migrate.run(conn, { apply: true, say });
      expect(r).toMatchObject({ ok: true, applied: [] });
      expect(r.line).toMatch(/^ALREADY IN PLACE — /);
    });

    test('a half state resumes: only what is missing is created', async () => {
      await migrate.run(conn, { apply: true, say });
      await q('DROP TRIGGER billing_funds_used_update');   // it reads billing_ledger
      await q('DROP TABLE billing_ledger');                // takes its three triggers with it
      await q('DROP TRIGGER billing_charges_posted_no_delete');
      const check = await migrate.run(conn, { say });
      expect(check.line).toMatch(/^CHECK OK — GO \(6 to create\)/);
      const r = await migrate.run(conn, { apply: true, say });
      expect(r.ok).toBe(true);
      expect(r.applied).toEqual(['billing_ledger', 'billing_ledger_no_update', 'billing_ledger_no_delete', 'billing_ledger_reversal_insert', 'billing_charges_posted_no_delete', 'billing_funds_used_update']);
    });

    test.each([
      ['a changed column type', 'ALTER TABLE billing_ledger MODIFY amount_minor int NOT NULL', /billing_ledger\.amount_minor: type/],
      ['a changed comment', "ALTER TABLE billing_funds MODIFY code varchar(40) NOT NULL COMMENT 'x'", /billing_funds\.code: comment/],
      ['a column made nullable', "ALTER TABLE billing_funds MODIFY label varchar(120) NULL COMMENT 'What staff see'", /billing_funds\.label: nullable/],
      ['a changed default', "ALTER TABLE billing_funds ALTER active SET DEFAULT 0", /billing_funds\.active: default/],
      ['a changed column collation', "ALTER TABLE billing_payments MODIFY idempotency_key varchar(64) DEFAULT NULL", /billing_payments\.idempotency_key: collation/],
      ['a changed table comment', "ALTER TABLE billing_items COMMENT = 'x'", /billing_items: comment is/],
      ['a dropped index', 'ALTER TABLE billing_ledger DROP INDEX uk_billing_ledger_posts, ADD INDEX ix_tmp (posts_charge_id)', /uk_billing_ledger_posts is missing/],
      ['an added index', 'ALTER TABLE billing_ledger ADD INDEX ix_extra (memo)', /unexpected indexes ix_extra/],
      ['a prefix in a unique key', 'ALTER TABLE billing_ledger DROP INDEX uk_billing_ledger_ext, ADD UNIQUE KEY uk_billing_ledger_ext (source, external_id(10), external_rev)', /indexes uk_billing_ledger_ext is/],
      ['an invisible index', 'ALTER TABLE billing_ledger ALTER INDEX ix_billing_ledger_group INVISIBLE', /indexes ix_billing_ledger_group is/],
      ['a dropped check', 'ALTER TABLE billing_ledger DROP CHECK ck_billing_ledger_amount', /checks ck_billing_ledger_amount is missing/],
      ['a check no longer enforced', 'ALTER TABLE billing_ledger ALTER CHECK ck_billing_ledger_amount NOT ENFORCED', /checks ck_billing_ledger_amount is/],
      ['a dropped foreign key', 'ALTER TABLE billing_ledger DROP FOREIGN KEY fk_billing_ledger_fund', /foreignKeys fk_billing_ledger_fund is missing/],
      ['a dropped column', 'ALTER TABLE billing_payments DROP COLUMN method_holder', /billing_payments: columns are/],
      ['a foreign trigger', 'CREATE TRIGGER billing_extra BEFORE INSERT ON billing_funds FOR EACH ROW SET NEW.active = 1', /unexpected trigger billing_extra/],
      ['a trigger with another body', null, /trigger billing_ledger_no_update is/],
    ])('%s is NO-GO in CHECK and in --apply, and nothing is changed', async (_name, sql, expectLine) => {
      await migrate.run(conn, { apply: true, say });
      if (sql) await q(sql);
      else {
        await q('DROP TRIGGER billing_ledger_no_update');
        await q('CREATE TRIGGER billing_ledger_no_update BEFORE UPDATE ON billing_ledger FOR EACH ROW BEGIN SET NEW.memo = OLD.memo; END');
      }
      const before = await migrate.shape(conn);
      for (const apply of [false, true]) {
        lines.length = 0;
        const r = await migrate.run(conn, { apply, say });
        expect(r).toMatchObject({ ok: false, applied: [] });
        expect(r.line).toMatch(/^NO-GO — the database is not in a state this script expects/);
        expect(lines.join('\n')).toMatch(expectLine);
      }
      expect(await migrate.shape(conn)).toEqual(before);
    });

    /** The real connection, with one statement made to fail or to do nothing. */
    const tampered = (match, how) => ({
      query: (sql, params) => {
        if (match.test(String(sql))) {
          if (how === 'throw') return Promise.reject(Object.assign(new Error('scripted failure'), { code: 'ER_SCRIPTED' }));
          return Promise.resolve([{ affectedRows: 0 }]);
        }
        return conn.query(sql, params);
      },
    });

    test('a statement that fails stops the run as NO-GO, names what was created, and the next run resumes', async () => {
      const r = await migrate.run(tampered(/^CREATE TABLE IF NOT EXISTS billing_charges /, 'throw'), { apply: true, say });
      expect(r.ok).toBe(false);
      expect(r.applied).toEqual(['billing_funds', 'billing_items', 'billing_invoices']);
      expect(r.line).toMatch(/^NO-GO — table billing_charges failed: ER_SCRIPTED scripted failure\. Re-run --apply/);
      const again = await migrate.run(conn, { apply: true, say });
      expect(again.ok).toBe(true);
      expect(again.applied).toEqual(ALL.slice(3));
    });

    test('an object that is still absent after --apply is NO-GO, never GO', async () => {
      const r = await migrate.run(tampered(/^CREATE TRIGGER billing_funds_used_update /, 'skip'), { apply: true, say });
      expect(r.ok).toBe(false);
      expect(r.line).toMatch(/^NO-GO — the result does not verify/);
      expect(lines.join('\n')).toMatch(/trigger billing_funds_used_update still absent/);
    });

    test('a shape that is wrong after --apply is NO-GO, never GO', async () => {
      // the table is created without its CHECKs: present, and not as recorded
      const bare = {
        query: (sql, params) => conn.query(/^CREATE TABLE IF NOT EXISTS billing_funds /.test(String(sql))
          ? String(sql).replace(/,\n {2}CONSTRAINT ck_billing_funds_code[\s\S]*?\n\) ENGINE/, '\n) ENGINE') : sql, params),
      };
      const r = await migrate.run(bare, { apply: true, say });
      expect(r.ok).toBe(false);
      expect(r.line).toMatch(/^NO-GO — the result does not verify/);
      expect(lines.join('\n')).toMatch(/billing_funds: checks ck_billing_funds_kind is missing/);
    });

    test('a migration file that lacks a statement, or holds a foreign one, is NO-GO before anything is read or written', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'b1a-'));
      const text = fs.readFileSync(migrate.MIGRATION, 'utf8');
      const cut = path.join(dir, 'cut.sql');
      fs.writeFileSync(cut, text.split(/^-- ;;$/m).slice(0, -1).join('-- ;;'));
      const r = await migrate.run(conn, { apply: true, say, file: cut });
      expect(r).toMatchObject({ ok: false, applied: [] });
      expect(r.line).toMatch(/^NO-GO — the migration file's statements are /);
      const odd = path.join(dir, 'odd.sql');
      fs.writeFileSync(odd, `${text}\n-- ;;\nDROP TABLE billing_ledger\n`);
      const r2 = await migrate.run(conn, { apply: true, say, file: odd });
      expect(r2).toMatchObject({ ok: false, applied: [] });
      expect(r2.line).toMatch(/neither CREATE TABLE IF NOT EXISTS nor CREATE TRIGGER/);
      expect(Object.keys((await migrate.shape(conn)).tables)).toEqual([]);
      fs.rmSync(dir, { recursive: true, force: true });
    });
  });

  describe('the command line, as the tenant runner starts it', () => {
    const SCRIPT = path.join(__dirname, '..', 'scripts', 'billingB1aSchema.js');
    // host, port, user, password, database: the names scripts/tenants.js gives its child. The database exists on the
    // scratch server only, so a command line that lost the port could reach nothing.
    const cli = (args, over = {}) => spawnSync(process.execPath, [SCRIPT, ...args], {
      env: { PATH: process.env.PATH, host: TWIN.config.host, port: String(TWIN.config.port), user: TWIN.config.user, password: TWIN.config.password, database: TWIN.config.database, ...over },
      encoding: 'utf8', timeout: 60_000,
    });
    const tablesNow = async () => Object.keys((await migrate.shape(conn)).tables).length;

    test('with no flag it is the read-only CHECK: exit 0, a GO line, nothing created', async () => {
      const r = cli([]);
      expect([r.status, /CHECK OK — GO \(13 to create\)/.test(r.stdout)]).toEqual([0, true]);
      expect(await tablesNow()).toBe(0);
    });

    test('--apply creates the schema on the server and schema the environment names: exit 0', async () => {
      const r = cli(['--apply']);
      expect([r.status, /APPLIED — billing B1a schema verified\. GO\./.test(r.stdout)]).toEqual([0, true]);
      expect(await tablesNow()).toBe(6);
    });

    test('a NO-GO is exit 1', async () => {
      await migrate.run(conn, { apply: true, say });
      await q('ALTER TABLE billing_ledger DROP CHECK ck_billing_ledger_amount');
      const r = cli([]);
      expect([r.status, /NO-GO — the database is not in a state this script expects/.test(r.stdout)]).toEqual([1, true]);
    });

    test('a server it cannot reach, or a missing variable, is exit 1 with a NO-GO line', () => {
      const closed = cli([], { port: '1' });
      expect([closed.status, /ECONNREFUSED[\s\S]*NO-GO — could not /.test(closed.stdout)]).toEqual([1, true]);
      const noDb = cli([], { database: '' });
      expect([noDb.status, /missing env var "database"/.test(noDb.stdout)]).toEqual([1, true]);
    });
  });

  describe('the rules the tables enforce', () => {
    const SIG = 'ER_SIGNAL_EXCEPTION';
    const CHK = 'ER_CHECK_CONSTRAINT_VIOLATED';
    /** One ledger row; `over` replaces columns of a valid posted-charge entry for charge 1. */
    const entrySql = (over = {}) => {
      const row = { entry_type: 'charge', account: 'receivable', payer_contact_id: 7, case_id: 'C1', charge_id: 1, posts_charge_id: 1, amount_minor: 5000, currency: 'USD', effective_date: '2026-01-01', ...over };
      const keys = Object.keys(row);
      return [`INSERT INTO billing_ledger (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`, keys.map((k) => row[k])];
    };
    const entry = (over) => q(...entrySql(over));
    const entryRefused = (over) => refused(...entrySql(over));
    const pay = { entry_type: 'payment', charge_id: null, posts_charge_id: null, payment_id: 1, fund_id: 1, amount_minor: -2000, effective_date: '2026-01-05' };
    const sum = async (where) => Number((await q(`SELECT COALESCE(SUM(amount_minor), 0) AS s FROM billing_ledger WHERE ${where}`))[0][0].s);

    beforeEach(async () => {
      await migrate.run(conn, { apply: true, say });
      await q("INSERT INTO billing_funds (code, label, kind, currency) VALUES ('op', 'Operating', 'operating', 'USD'), ('trust', 'Trust', 'trust', 'USD'), ('spare', 'Spare', 'other', 'USD')");
      await q("INSERT INTO billing_charges (case_id, payer_contact_id, kind, amount_minor, currency, charge_date) VALUES ('C1', 7, 'fee', 5000, 'USD', '2026-01-01')");
      await q("INSERT INTO billing_payments (payer_contact_id, case_id, fund_id, amount_minor, currency, state, driver) VALUES (7, 'C1', 1, 2000, 'USD', 'succeeded', 'manual')");
      await q("INSERT INTO billing_invoices (case_id, payer_contact_id, number, state, currency) VALUES ('C1', 7, 'INV-1', 'issued', 'USD')");
    });

    test('a draft charge is edited and deleted freely; once posted only its invoice may change', async () => {
      await q('UPDATE billing_charges SET amount_minor = 6000 WHERE charge_id = 1');
      await q('UPDATE billing_charges SET posted_at = UTC_TIMESTAMP() WHERE charge_id = 1');
      for (const set of ['amount_minor = 1', 'posted_at = NULL', "case_id = 'C2'", 'payer_contact_id = 8', "kind = 'tax'", "description = 'x'", "currency = 'EUR'",
        "charge_date = '2026-02-02'", 'quantity = 2', 'unit_amount_minor = 5', "attributes = '{\"a\":1}'", "external_id = 'z'", 'external_rev = 1', 'staff_user = 3', 'created_by = 3', 'item_id = NULL, duration_minutes = 9']) {
        expect([set, await refused(`UPDATE billing_charges SET ${set} WHERE charge_id = 1`)]).toEqual([set, SIG]);
      }
      expect(await refused('DELETE FROM billing_charges WHERE charge_id = 1')).toBe(SIG);
      await q('UPDATE billing_charges SET invoice_id = 1 WHERE charge_id = 1');   // put on an invoice after posting
      await q('UPDATE billing_charges SET invoice_id = NULL WHERE charge_id = 1');
      const [[row]] = await q('SELECT amount_minor, posted_at IS NOT NULL AS posted, invoice_id FROM billing_charges WHERE charge_id = 1');
      expect([Number(row.amount_minor), Number(row.posted), row.invoice_id]).toEqual([6000, 1, null]);

      await q("INSERT INTO billing_charges (payer_contact_id, kind, amount_minor, currency, charge_date) VALUES (7, 'service', 100, 'USD', '2026-01-02')");
      await q('DELETE FROM billing_charges WHERE charge_id = 2');
      expect(Number((await q('SELECT COUNT(*) AS n FROM billing_charges'))[0][0].n)).toBe(1);
    });

    test('the ledger refuses UPDATE and DELETE of any column', async () => {
      await entry();
      expect(await refused('UPDATE billing_ledger SET amount_minor = 1 WHERE entry_id = 1')).toBe(SIG);
      expect(await refused("UPDATE billing_ledger SET memo = 'x' WHERE entry_id = 1")).toBe(SIG);
      expect(await refused("UPDATE billing_ledger SET case_id = 'C2' WHERE entry_id = 1")).toBe(SIG);
      expect(await refused('DELETE FROM billing_ledger WHERE entry_id = 1')).toBe(SIG);
      expect(await sum('1 = 1')).toBe(5000);
    });

    test('under the relaxed sql_mode a malformed entry is refused, not coerced and kept', async () => {
      expect(await refused('INSERT INTO billing_ledger (amount_minor) VALUES (5)')).toBe(CHK);   // every other column would default to '' / 0 / 0000-00-00
      for (const [what, over] of [
        ['zero', { amount_minor: 0 }], ['no payer', { payer_contact_id: 0 }], ['blank case', { case_id: '' }],
        ['blank currency', { currency: '' }], ['lower-case currency', { currency: 'usd' }], ['a word for a currency', { currency: 'dollars' }],
        ['an impossible date', { effective_date: '2026-13-45' }], ['a zero date', { effective_date: '0000-00-00' }],
        ['an unknown type', { entry_type: 'gift' }], ['a blank type', { entry_type: '' }], ['an unknown account', { account: 'misc' }],
        ['a negative charge', { amount_minor: -5000 }], ['a charge that posts nothing', { posts_charge_id: null }],
        ['a charge on held', { account: 'held', fund_id: 2 }], ['posting another charge than its own', { posts_charge_id: 2 }],
        ['a positive receivable payment', { ...pay, amount_minor: 2000 }], ['a negative held payment', { ...pay, account: 'held' }],
        ['a payment without its attempt', { ...pay, payment_id: null }], ['a payment without a fund', { ...pay, fund_id: null }],
        ['a held entry without a fund', { entry_type: 'transfer', account: 'held', charge_id: null, posts_charge_id: null, amount_minor: 100 }],
        ['a payment that posts a charge', { ...pay, charge_id: 1, posts_charge_id: 1 }],
        ['a reversal that names nothing', { entry_type: 'reversal', posts_charge_id: null, amount_minor: -5000 }],
      ]) expect([what, await entryRefused(over)]).toEqual([what, CHK]);
      expect(Number((await q('SELECT COUNT(*) AS n FROM billing_ledger'))[0][0].n)).toBe(0);
    });

    test('a charge is posted once; a negative line posts as a credit', async () => {
      await entry();
      expect(await entryRefused({ external_id: 'again' })).toBe('ER_DUP_ENTRY');
      expect(await entryRefused({ entry_type: 'credit', amount_minor: -5000 })).toBe('ER_DUP_ENTRY');
      await q("INSERT INTO billing_charges (case_id, payer_contact_id, kind, amount_minor, currency, charge_date) VALUES ('C1', 7, 'adjustment', -500, 'USD', '2026-01-01')");
      await entry({ entry_type: 'credit', charge_id: 2, posts_charge_id: 2, amount_minor: -500 });
      expect(await sum("case_id = 'C1' AND account = 'receivable'")).toBe(4500);
    });

    test('a reversal mirrors the entry it names, once, and is not itself reversed', async () => {
      await entry();
      const rev = { entry_type: 'reversal', posts_charge_id: null, amount_minor: -5000, effective_date: '2026-01-03', reverses_entry_id: 1 };
      for (const [what, over] of [
        ['the same sign', { amount_minor: 5000 }], ['another amount', { amount_minor: -4000 }], ['another payer', { payer_contact_id: 8 }],
        ['another case', { case_id: 'C2' }], ['no case', { case_id: null }], ['another currency', { currency: 'EUR' }],
        ['another account', { account: 'held', fund_id: 1 }], ['a fund the entry has not', { fund_id: 1 }],
        ['an entry that does not exist', { reverses_entry_id: 999 }], ['itself', { entry_id: 50, reverses_entry_id: 50 }],
      ]) expect([what, await entryRefused({ ...rev, ...over })]).toEqual([what, SIG]);
      expect(await entryRefused({ ...rev, entry_type: 'credit' })).toBe(CHK);   // it mirrors entry 1, and only a reversal may name one
      await entry(rev);
      expect(await entryRefused(rev)).toBe('ER_DUP_ENTRY');
      expect(await entryRefused({ ...rev, amount_minor: 5000, reverses_entry_id: 2 })).toBe(SIG);   // a reversal is not reversed
      expect([Number((await q('SELECT COUNT(*) AS n FROM billing_ledger'))[0][0].n), await sum('1 = 1')]).toEqual([2, 0]);
    });

    test('a payment attempt keeps its kind, payer, fund, amount and currency; its status and the rest may change', async () => {
      for (const set of ['amount_minor = 1', 'payer_contact_id = 8', 'fund_id = 2', "currency = 'EUR'", "kind = 'refund', refunds_payment_id = 1"]) {
        expect([set, await refused(`UPDATE billing_payments SET ${set} WHERE payment_id = 1`)]).toEqual([set, SIG]);
      }
      await q("UPDATE billing_payments SET state = 'failed', failure_category = 'bank_return', case_id = NULL WHERE payment_id = 1");
      const [[p]] = await q('SELECT state, amount_minor FROM billing_payments WHERE payment_id = 1');
      expect([p.state, Number(p.amount_minor)]).toEqual(['failed', 2000]);
    });

    test('a payment needs an existing fund, a positive amount, a real payer, currency and state; a refund names what it gives back', async () => {
      const ins = (over = {}) => {
        const row = { payer_contact_id: 7, fund_id: 1, amount_minor: 500, currency: 'USD', state: 'succeeded', driver: 'manual', ...over };
        const keys = Object.keys(row);
        return [`INSERT INTO billing_payments (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`, keys.map((k) => row[k])];
      };
      expect(await refused(...ins({ fund_id: 99 }))).toBe('ER_NO_REFERENCED_ROW_2');
      for (const [what, over] of [['zero', { amount_minor: 0 }], ['negative', { amount_minor: -5 }], ['no payer', { payer_contact_id: 0 }], ['currency', { currency: 'us' }],
        ['state', { state: 'done' }], ['driver', { driver: '' }], ['kind', { kind: 'gift' }], ['a refund of nothing', { kind: 'refund' }], ['a payment that refunds', { refunds_payment_id: 1 }], ['blank case', { case_id: '' }]]) {
        expect([what, await refused(...ins(over))]).toEqual([what, CHK]);
      }
      expect(await refused("INSERT INTO billing_payments (payer_contact_id, amount_minor, currency, state, driver) VALUES (7, 500, 'USD', 'succeeded', 'manual')")).not.toBe('NOT REFUSED');   // no fund
      await q(...ins({ kind: 'refund', refunds_payment_id: 1, source: 'x', external_id: 'Abc' }));
      expect(await refused(...ins({ source: 'x', external_id: 'Abc' }))).toBe('ER_DUP_ENTRY');
      await q(...ins({ source: 'x', external_id: 'abc' }));                    // utf8mb4_bin: an id differing only in case is another payment
      await q(...ins({ source: 'x', external_id: 'Abc', external_rev: 1 }));   // the replacement of a voided import
      await q(...ins({ idempotency_key: 'K1' }));
      expect(await refused(...ins({ idempotency_key: 'K1' }))).toBe('ER_DUP_ENTRY');
      expect(Number((await q('SELECT COUNT(*) AS n FROM billing_payments'))[0][0].n)).toBe(5);
    });

    test('a fund keeps its kind and currency once money history names it; an unused fund may change', async () => {
      await q("UPDATE billing_funds SET kind = 'operating', currency = 'CAD' WHERE code = 'spare'");
      expect(await refused("UPDATE billing_funds SET kind = 'trust' WHERE code = 'op'")).toBe(SIG);      // payment 1 names it
      expect(await refused("UPDATE billing_funds SET currency = 'EUR' WHERE code = 'op'")).toBe(SIG);
      await q("UPDATE billing_funds SET label = 'Main', active = 0 WHERE code = 'op'");
      await entry({ entry_type: 'transfer', account: 'held', charge_id: null, posts_charge_id: null, fund_id: 2, amount_minor: 100 });
      expect(await refused("UPDATE billing_funds SET kind = 'operating' WHERE code = 'trust'")).toBe(SIG);   // a ledger entry names it
      for (const [what, sql] of [['kind', "INSERT INTO billing_funds (code, label, kind, currency) VALUES ('x', 'X', 'petty', 'USD')"],
        ['currency', "INSERT INTO billing_funds (code, label, kind, currency) VALUES ('x', 'X', 'other', 'usd')"],
        ['code', "INSERT INTO billing_funds (code, label, kind, currency) VALUES ('', 'X', 'other', 'USD')"],
        ['item kind', "INSERT INTO billing_items (code, label, kind, pricing, currency) VALUES ('i', 'I', 'thing', 'flat', 'USD')"],
        ['item pricing', "INSERT INTO billing_items (code, label, kind, pricing, currency) VALUES ('i', 'I', 'fee', 'weekly', 'USD')"],
        ['invoice state', "INSERT INTO billing_invoices (payer_contact_id, state, currency) VALUES (7, 'paid', 'USD')"],
        ['invoice payer', "INSERT INTO billing_invoices (payer_contact_id, state, currency) VALUES (0, 'draft', 'USD')"],
        ['charge kind', "INSERT INTO billing_charges (payer_contact_id, kind, amount_minor, currency, charge_date) VALUES (7, '', 1, 'USD', '2026-01-01')"],
        ['charge date', "INSERT INTO billing_charges (payer_contact_id, kind, amount_minor, currency, charge_date) VALUES (7, 'fee', 1, 'USD', '2026-99-99')"],
        ['charge currency', "INSERT INTO billing_charges (payer_contact_id, kind, amount_minor, currency, charge_date) VALUES (7, 'fee', 1, '', '2026-01-01')"]]) {
        expect([what, await refused(sql)]).toEqual([what, CHK]);
      }
      expect(await refused("INSERT INTO billing_invoices (payer_contact_id, number, state, currency) VALUES (7, 'INV-1', 'draft', 'USD')")).toBe('ER_DUP_ENTRY');
    });

    test('each rule holds by itself: an entry no other rule would catch, every reference, every external id', async () => {
      const FK = 'ER_NO_REFERENCED_ROW_2';
      const DUP = 'ER_DUP_ENTRY';
      const credit = { entry_type: 'credit', charge_id: null, posts_charge_id: null, amount_minor: -100 };
      for (const [what, over, code] of [
        ['a transfer of zero', { ...credit, entry_type: 'transfer', amount_minor: 0 }, CHK], ['an unknown type that posts nothing', { ...credit, entry_type: 'gift' }, CHK],
        ['an unknown account', { ...credit, account: 'misc' }, CHK], ['a posting credit on held', { entry_type: 'credit', account: 'held', fund_id: 2, amount_minor: -100 }, CHK],
        ['an invoice that does not exist', { ...credit, invoice_id: 99 }, FK], ['a charge that does not exist', { ...credit, charge_id: 99 }, FK],
        ['a payment that does not exist', { ...pay, payment_id: 99 }, FK], ['a fund that does not exist', { ...pay, fund_id: 99 }, FK],
      ]) expect([what, await entryRefused(over)]).toEqual([what, code]);
      await entry({ ...credit, source: 'x', external_id: 'E1' });
      expect(await entryRefused({ ...credit, source: 'x', external_id: 'E1' })).toBe(DUP);
      await entry({ ...credit, source: 'x', external_id: 'E1', external_rev: 1 });

      // a reversal on the other account, alike in everything else (fund included)
      await entry(pay);   // -2000, receivable, fund 1
      const [[paid]] = await q("SELECT entry_id FROM billing_ledger WHERE entry_type = 'payment'");
      const back = { ...pay, entry_type: 'reversal', amount_minor: 2000, reverses_entry_id: paid.entry_id };
      expect(await entryRefused({ ...back, account: 'held' })).toBe(SIG);
      await entry(back);

      for (const [what, sql, code] of [
        ['fund code twice', "INSERT INTO billing_funds (code, label, kind, currency) VALUES ('op', 'Again', 'other', 'USD')", DUP],
        ['item fund', "INSERT INTO billing_items (code, label, kind, pricing, currency, default_fund_id) VALUES ('i', 'I', 'fee', 'flat', 'USD', 99)", FK],
        ['item code', "INSERT INTO billing_items (code, label, kind, pricing, currency) VALUES ('', 'I', 'fee', 'flat', 'USD')", CHK],
        ['item currency', "INSERT INTO billing_items (code, label, kind, pricing, currency) VALUES ('i', 'I', 'fee', 'flat', 'usd')", CHK],
        ['invoice case', "INSERT INTO billing_invoices (case_id, payer_contact_id, state, currency) VALUES ('', 7, 'draft', 'USD')", CHK],
        ['invoice currency', "INSERT INTO billing_invoices (payer_contact_id, state, currency) VALUES (7, 'draft', 'US')", CHK],
        ['charge invoice', "INSERT INTO billing_charges (payer_contact_id, invoice_id, kind, amount_minor, currency, charge_date) VALUES (7, 99, 'fee', 1, 'USD', '2026-01-01')", FK],
        ['charge item', "INSERT INTO billing_charges (payer_contact_id, item_id, kind, amount_minor, currency, charge_date) VALUES (7, 99, 'fee', 1, 'USD', '2026-01-01')", FK],
        ['charge payer', "INSERT INTO billing_charges (payer_contact_id, kind, amount_minor, currency, charge_date) VALUES (0, 'fee', 1, 'USD', '2026-01-01')", CHK],
        ['charge case', "INSERT INTO billing_charges (case_id, payer_contact_id, kind, amount_minor, currency, charge_date) VALUES ('', 7, 'fee', 1, 'USD', '2026-01-01')", CHK],
        ['refund of a payment that does not exist', "INSERT INTO billing_payments (kind, refunds_payment_id, payer_contact_id, fund_id, amount_minor, currency, state, driver) VALUES ('refund', 99, 7, 1, 5, 'USD', 'succeeded', 'manual')", FK],
      ]) expect([what, await refused(sql)]).toEqual([what, code]);

      await q("INSERT INTO billing_items (code, label, kind, pricing, currency) VALUES ('fee', 'Fee', 'fee', 'flat', 'USD')");
      expect(await refused("INSERT INTO billing_items (code, label, kind, pricing, currency) VALUES ('fee', 'Fee again', 'fee', 'flat', 'USD')")).toBe(DUP);
      await q("INSERT INTO billing_invoices (payer_contact_id, state, currency, source, external_id) VALUES (7, 'draft', 'USD', 'x', 'B1')");
      expect(await refused("INSERT INTO billing_invoices (payer_contact_id, state, currency, source, external_id) VALUES (7, 'draft', 'USD', 'x', 'B1')")).toBe(DUP);
      await q("INSERT INTO billing_charges (payer_contact_id, kind, amount_minor, currency, charge_date, source, external_id) VALUES (7, 'fee', 1, 'USD', '2026-01-01', 'x', 'L1')");
      expect(await refused("INSERT INTO billing_charges (payer_contact_id, kind, amount_minor, currency, charge_date, source, external_id) VALUES (7, 'fee', 1, 'USD', '2026-01-01', 'x', 'L1')")).toBe(DUP);

      // the fixed columns the other tests do not reach
      await q('UPDATE billing_charges SET posted_at = UTC_TIMESTAMP() WHERE charge_id = 1');
      for (const set of ['item_id = 1', "source = 'x'", "created_at = '2020-01-01 00:00:00'"]) {
        expect([set, await refused(`UPDATE billing_charges SET ${set} WHERE charge_id = 1`)]).toEqual([set, SIG]);
      }
      for (const set of ['payment_id = 77', "kind = 'refund'", 'refunds_payment_id = 1']) {   // the trigger answers before the CHECK is read
        expect([set, await refused(`UPDATE billing_payments SET ${set} WHERE payment_id = 1`)]).toEqual([set, SIG]);
      }
    });

    test('a reversal names the same charge, invoice and payment as the entry it undoes', async () => {
      await q("INSERT INTO billing_charges (case_id, payer_contact_id, kind, amount_minor, currency, charge_date) VALUES ('C1', 7, 'fee', 5000, 'USD', '2026-01-01')");
      await q("INSERT INTO billing_payments (payer_contact_id, case_id, fund_id, amount_minor, currency, state, driver) VALUES (7, 'C1', 1, 2000, 'USD', 'succeeded', 'manual')");
      await q("INSERT INTO billing_invoices (case_id, payer_contact_id, number, state, currency) VALUES ('C1', 7, 'INV-2', 'issued', 'USD')");
      await entry({ ...pay, charge_id: 1, invoice_id: 1 });   // entry 1: payment 1 applied to charge 1 on invoice 1
      const back = { ...pay, entry_type: 'reversal', charge_id: 1, invoice_id: 1, amount_minor: 2000, reverses_entry_id: 1 };
      for (const [what, over] of [['another charge', { charge_id: 2 }], ['no charge', { charge_id: null }], ['another invoice', { invoice_id: 2 }], ['no invoice', { invoice_id: null }],
        ['another payment', { payment_id: 2 }], ['no payment', { payment_id: null }]]) {
        expect([what, await entryRefused({ ...back, ...over })]).toEqual([what, SIG]);
      }
      await entry(back);
      expect(await sum('charge_id = 1')).toBe(0);
    });

    test('each entry type has its sign and account; a refund or chargeback names its payment and fund', async () => {
      const plain = { charge_id: null, posts_charge_id: null };
      for (const [what, over] of [
        ['a credit that raises the debt', { ...plain, entry_type: 'credit', amount_minor: 900 }], ['a positive credit posting a charge', { entry_type: 'credit', amount_minor: 900 }],
        ['a credit on held', { ...plain, entry_type: 'credit', account: 'held', fund_id: 2, amount_minor: -900 }],
        ['a write-off that raises the debt', { ...plain, entry_type: 'writeoff', amount_minor: 900 }], ['a write-off on held', { ...plain, entry_type: 'writeoff', account: 'held', fund_id: 2, amount_minor: -900 }],
        ['a refund without its attempt', { ...pay, entry_type: 'refund', payment_id: null, amount_minor: 900 }], ['a refund without a fund', { ...pay, entry_type: 'refund', fund_id: null, amount_minor: 900 }],
        ['a refund that lowers the debt', { ...pay, entry_type: 'refund', amount_minor: -900 }], ['a refund that raises what is held', { ...pay, entry_type: 'refund', account: 'held', amount_minor: 900 }],
        ['a chargeback without its attempt', { ...pay, entry_type: 'chargeback', payment_id: null, amount_minor: 900 }], ['a chargeback that lowers the debt', { ...pay, entry_type: 'chargeback', amount_minor: -900 }],
        ['a type in capitals', { ...plain, entry_type: 'CREDIT', amount_minor: -900 }], ['a type with a trailing space', { ...plain, entry_type: 'credit ', amount_minor: -900 }],
        ['an account in capitals', { ...plain, entry_type: 'credit', account: 'Receivable', amount_minor: -900 }],
      ]) expect([what, await entryRefused(over)]).toEqual([what, CHK]);
      for (const over of [
        { ...plain, entry_type: 'credit', amount_minor: -900 }, { ...plain, entry_type: 'writeoff', amount_minor: -900 },
        { ...pay, entry_type: 'refund', amount_minor: 900 }, { ...pay, entry_type: 'refund', account: 'held', amount_minor: -900 },
        { ...pay, entry_type: 'chargeback', amount_minor: 900 }, { ...pay, entry_type: 'chargeback', account: 'held', amount_minor: -900 },
      ]) await entry(over);
      expect(Number((await q('SELECT COUNT(*) AS n FROM billing_ledger'))[0][0].n)).toBe(6);
    });

    test('a word differing only in case or a trailing space is another word; a date the mode would zero is refused', async () => {
      for (const [what, sql] of [
        ['fund kind', "INSERT INTO billing_funds (code, label, kind, currency) VALUES ('x', 'X', 'Trust', 'USD')"],
        ['item kind', "INSERT INTO billing_items (code, label, kind, pricing, currency) VALUES ('i', 'I', 'FEE', 'flat', 'USD')"],
        ['item pricing', "INSERT INTO billing_items (code, label, kind, pricing, currency) VALUES ('i', 'I', 'fee', 'flat ', 'USD')"],
        ['invoice state', "INSERT INTO billing_invoices (payer_contact_id, state, currency) VALUES (7, 'Draft', 'USD')"],
        ['charge kind', "INSERT INTO billing_charges (payer_contact_id, kind, amount_minor, currency, charge_date) VALUES (7, 'Fee', 1, 'USD', '2026-01-01')"],
        ['payment kind', "INSERT INTO billing_payments (kind, payer_contact_id, fund_id, amount_minor, currency, state, driver) VALUES ('Payment', 7, 1, 5, 'USD', 'succeeded', 'manual')"],
        ['payment state', "INSERT INTO billing_payments (payer_contact_id, fund_id, amount_minor, currency, state, driver) VALUES (7, 1, 5, 'USD', 'SUCCEEDED', 'manual')"],
        ['invoice issued date', "INSERT INTO billing_invoices (payer_contact_id, state, currency, issued_date) VALUES (7, 'draft', 'USD', '2026-13-45')"],
        ['invoice due date', "INSERT INTO billing_invoices (payer_contact_id, state, currency, due_date) VALUES (7, 'draft', 'USD', '2026-13-45')"],
        ['charge posted_at', "INSERT INTO billing_charges (payer_contact_id, kind, amount_minor, currency, charge_date, posted_at) VALUES (7, 'fee', 1, 'USD', '2026-01-01', 'nope')"],
        ['payment received_at', "INSERT INTO billing_payments (payer_contact_id, fund_id, amount_minor, currency, state, driver, received_at) VALUES (7, 1, 5, 'USD', 'succeeded', 'manual', 'nope')"],
      ]) expect([what, await refused(sql)]).toEqual([what, CHK]);
      expect(await refused("UPDATE billing_charges SET posted_at = 'nope' WHERE charge_id = 1")).toBe(CHK);

      await q("UPDATE billing_charges SET description = 'Filing fee', source = 'native', posted_at = UTC_TIMESTAMP() WHERE charge_id = 1");
      for (const set of ["description = 'FILING FEE'", "description = 'Filing fee '", "source = 'NATIVE'", "case_id = 'c1'"]) {
        expect([set, await refused(`UPDATE billing_charges SET ${set} WHERE charge_id = 1`)]).toEqual([set, SIG]);
      }
      // a fixed word may not change even to a spelling its CHECK would then refuse: the trigger answers first
      expect(await refused("UPDATE billing_charges SET kind = 'FEE' WHERE charge_id = 1")).toBe(SIG);
      expect(await refused("UPDATE billing_charges SET currency = 'usd' WHERE charge_id = 1")).toBe(SIG);
      expect(await refused("UPDATE billing_payments SET kind = 'PAYMENT' WHERE payment_id = 1")).toBe(SIG);
      expect(await refused("UPDATE billing_payments SET currency = 'usd' WHERE payment_id = 1")).toBe(SIG);
      expect(await refused("UPDATE billing_funds SET kind = 'OPERATING' WHERE code = 'op'")).toBe(SIG);
      expect(await refused("UPDATE billing_funds SET currency = 'usd' WHERE code = 'op'")).toBe(SIG);
    });

    test('what a case owes is the sum of its receivable entries: money held in trust does not pay a charge until it is applied', async () => {
      await q('UPDATE billing_charges SET posted_at = UTC_TIMESTAMP() WHERE charge_id = 1');
      await q("INSERT INTO billing_payments (payer_contact_id, case_id, fund_id, amount_minor, currency, state, driver) VALUES (7, 'C1', 2, 5000, 'USD', 'succeeded', 'manual')");
      const owed = () => sum("case_id = 'C1' AND account = 'receivable' AND currency = 'USD'");
      const held = () => sum("payer_contact_id = 7 AND account = 'held' AND currency = 'USD'");
      await entry();                                   // charge 5000
      await entry(pay);                                // 2000 paid to operating
      expect([await owed(), await held()]).toEqual([3000, 0]);
      await entry({ ...pay, account: 'held', payment_id: 2, fund_id: 2, amount_minor: 5000 });   // a 5000 trust deposit
      expect([await owed(), await held()]).toEqual([3000, 5000]);                                 // still owed: the money is the client's
      const legs = { entry_type: 'transfer', charge_id: null, posts_charge_id: null, group_key: 'apply-1', effective_date: '2026-01-20' };
      await entry({ ...legs, account: 'held', fund_id: 2, amount_minor: -3000 });                 // applied: out of what is held …
      await entry({ ...legs, account: 'receivable', charge_id: 1, fund_id: 1, amount_minor: -3000 });   // … and off what is owed
      expect([await owed(), await held()]).toEqual([0, 2000]);
      await entry({ entry_type: 'reversal', charge_id: null, posts_charge_id: null, payment_id: 1, fund_id: 1, amount_minor: 2000, effective_date: '2026-01-25', reverses_entry_id: 2 });   // the first payment bounced
      expect([await owed(), await held()]).toEqual([2000, 2000]);
      expect(Number((await q("SELECT COUNT(*) AS n FROM billing_ledger WHERE group_key = 'apply-1'"))[0][0].n)).toBe(2);
      expect(await sum("case_id = 'C2' AND account = 'receivable'")).toBe(0);
    });
  });
});
