// tests/leadsL2c.mysql.test.js
//
/**
 * Leads L2c on a REAL engine: an intake answer saved to a custom field, and
 * the writers' fill-empty mode it goes through.
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_leads_l2c_test \
 *     npx jest tests/leadsL2c.mysql.test.js --runInBand
 * The database name must end in _test (never point it at 3306 — on a dev
 * machine that IS production). The suite DROPs and recreates its tables FROM
 * ref/database.sql — live types, the JSON `custom` bags, the virtual cf_
 * columns, the real contacts and cases triggers (the contacts trigger needs
 * the server's named time zones) — and runs the real fieldDefService,
 * contactService.updateContact, caseService.updateCase, logService and
 * bookingFieldService on that engine. Stubbed: only the outbound edges (alert,
 * Google Contacts push, the domain-event bus, the custom-field reconciler).
 *
 * WHAT ONLY AN ENGINE CAN SHOW
 *   - FILL-EMPTY IS THE ENGINE'S DECISION UNDER THE ROW LOCK. A staff save
 *     held open in another session: the fill WAITS on the row, and when the
 *     staff save commits it reports the staff value as kept and writes nothing.
 *     Without the lock it would report a write that JSON_INSERT never made.
 *   - JSON_INSERT never replaces a key the bag holds; a key held as JSON null
 *     is filled (it holds nothing).
 *   - The types that reach `custom`: a boolean stays a JSON boolean, a select
 *     stores the option's value, and mysql2 hands `custom` back parsed.
 *   - The writers' own records: the contact's log row by user 0 and
 *     contact_updated only when something was written; case.updated named
 *     with the filled keys, source booking_page.
 *   - bookingFieldService.fill and checkMappings against real field_defs rows.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

const mockAlerts = [];
jest.mock('../lib/alerting', () => ({ ...jest.requireActual('../lib/alerting'), alert: jest.fn(async (_db, a) => { mockAlerts.push(a); }) }));
jest.mock('../services/gContactsService', () => ({ pushContact: jest.fn(async () => {}) }));
jest.mock('../lib/domainEvents', () => {
  const actual = jest.requireActual('../lib/domainEvents');
  return { ...actual, emit: jest.fn() };   // the bus is an outbound edge; its helpers stay real
});
jest.mock('../services/fieldDefReconciler', () => {
  const actual = jest.requireActual('../services/fieldDefReconciler');
  return { ...actual, scheduleReconcile: jest.fn(), reconcile: jest.fn() };
});

const { checkTwinUrl } = require('./helpers/twinUrl');
const { primeFirm, resetFirm } = require('./helpers/brandsBr2World');

// The URL is judged ONCE, here, by tests/helpers/twinUrl.js checkTwinUrl()
// (an explicit port that is not 3306, no socket path, a *_test database);
// refused, the suite is skipped — no hook runs, nothing connects. Every
// connection is built from TWIN.config, never from the URL.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[leadsL2c.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;
const REPO = path.join(__dirname, '..');
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const TABLES = ['users', 'app_settings', 'contacts', 'contact_phones', 'contact_emails',
  'contact_addresses', 'field_defs', 'log', 'cases', 'entity_folders'];
const TRIGGER_TABLES = ['contacts', 'cases'];

// CREATE TABLE + its ALTER blocks, line-based (COMMENTs contain ';').
function tableBlocks(lines, table) {
  const out = [];
  let cur = null;
  const start = new RegExp(`^(?:CREATE TABLE|ALTER TABLE) \`${table}\`[ (]*$`);
  for (const line of lines) {
    if (cur == null) { if (start.test(line)) cur = [line]; continue; }
    cur.push(line);
    if (/;\s*$/.test(line)) { out.push(cur.join('\n').replace(/;\s*$/, '')); cur = null; }
  }
  return out;
}
// DELIMITER $$ … DELIMITER ; blocks whose CREATE TRIGGER is ON `table`.
function triggerBlocks(lines, table) {
  const out = [];
  let cur = null;
  for (const line of lines) {
    if (line.trim() === 'DELIMITER $$') { cur = []; continue; }
    if (cur && line.trim() === 'DELIMITER ;') {
      const sql = cur.join('\n').replace(/\$\$\s*$/, '').trim();
      if (new RegExp(`^CREATE TRIGGER \`\\w+\` (BEFORE|AFTER) (INSERT|UPDATE|DELETE) ON \`${table}\``).test(sql)) out.push(sql);
      cur = null; continue;
    }
    if (cur) cur.push(line);
  }
  return out;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Every wait is bounded: a promise that never settles fails the test, it does not hang the run.
const within = (p, ms, what) => {
  let timer;
  const limit = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`${what} did not settle within ${ms} ms`)), ms); });
  return Promise.race([p, limit]).finally(() => clearTimeout(timer));
};

const CASE = 'L2CCASE1';
const VIEW = { id: 7, slug: 'consult' };

d('leads L2c: an answer saved to a custom field (real engine)', () => {
  let pool;
  let fieldDefs;
  let contactService;
  let caseService;
  let bookingFields;
  let bookingQuestions;
  let domainEvents;
  let contactId;
  const q = async (sql, p) => (await pool.query(sql, p))[0];
  const customOf = async (entity, id) => (entity === 'contact'
    ? (await q('SELECT custom FROM contacts WHERE contact_id = ?', [id]))[0].custom
    : (await q('SELECT custom FROM cases WHERE case_id = ?', [id]))[0].custom);
  const emitted = (name) => domainEvents.emit.mock.calls.filter((c) => c[1] === name).map((c) => c[2]);
  const def = (entity, key, label, type, extra = {}) => q(
    `INSERT INTO field_defs (entity, field_key, label, field_type, options, validation, default_value, active)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [entity, key, label, type,
      extra.options ? JSON.stringify(extra.options) : null,
      extra.validation ? JSON.stringify(extra.validation) : null,
      extra.default_value !== undefined ? JSON.stringify(extra.default_value) : null,
      extra.active === false ? 0 : 1]);

  beforeAll(async () => {
    pool = mysql.createPool({ ...TWIN.config, timezone: 'Z', connectionLimit: 5 });
    pool.on('connection', (conn) => conn.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`));
    // As startup/db.js decorates the production pool.
    const { withTransaction } = require('../lib/withTransaction');
    pool.withTransaction = (fn, opts) => withTransaction(pool, fn, opts);

    const lines = fs.readFileSync(path.join(REPO, 'ref/database.sql'), 'utf8').split('\n');
    await q('SET FOREIGN_KEY_CHECKS = 0');
    for (const t of TABLES) await q(`DROP TABLE IF EXISTS \`${t}\``);
    for (const t of TABLES) {
      const blocks = tableBlocks(lines, t);
      if (!blocks.length) throw new Error(`no DDL for ${t}`);
      for (const b of blocks) await q(b);
    }
    await q('SET FOREIGN_KEY_CHECKS = 1');
    for (const t of TRIGGER_TABLES) {
      const trg = triggerBlocks(lines, t);
      if (!trg.length) throw new Error(`no triggers for ${t}`);
      for (const b of trg) await q(b);
    }

    fieldDefs = require('../services/fieldDefService');
    contactService = require('../services/contactService');
    caseService = require('../services/caseService');
    bookingFields = require('../services/bookingFieldService');
    bookingQuestions = require('../lib/bookingQuestions');
    domainEvents = require('../lib/domainEvents');
  }, 60000);

  beforeEach(async () => {
    await q('SET FOREIGN_KEY_CHECKS = 0');
    for (const t of TABLES) await q(`DELETE FROM \`${t}\``);
    await q('SET FOREIGN_KEY_CHECKS = 1');
    fieldDefs.bump();
    await primeFirm();
    mockAlerts.length = 0;
    domainEvents.emit.mockClear();

    await def('contact', 'cf_referred_by', 'Referred by', 'text', { validation: { max_len: 40 } });
    await def('contact', 'cf_veteran', 'Veteran', 'boolean');
    await def('contact', 'cf_old_note', 'Old note', 'text', { active: false });
    await def('contact', 'cf_stage', 'Stage', 'text', { default_value: 'new' });
    await def('case', 'cf_court', 'Court', 'select', { options: [
      { value: 'edmi', label: 'Eastern District' },
      { value: 'wdmi', label: 'Western District' },
      { value: 'gone', label: 'Closed court', active: false },
    ] });
    await def('case', 'cf_intake_channel', 'Intake channel', 'text');
    await def('case', 'cf_homeowner', 'Homeowner', 'boolean');

    const [r] = await pool.query(
      `INSERT INTO contacts (contact_fname, contact_lname, contact_name, custom) VALUES ('Dana', 'Visitor', 'Dana Visitor', '{}')`);
    contactId = r.insertId;
    await q(`INSERT INTO cases (case_id, case_type, custom) VALUES (?, 'Bankruptcy', '{}')`, [CASE]);
    // The INSERT's own log rows (the contacts trigger) are not this suite's subject.
    await q('DELETE FROM log');
  });

  afterAll(async () => {
    resetFirm();
    if (!pool) return;
    await q('SET FOREIGN_KEY_CHECKS = 0');
    for (const t of TABLES) await q(`DROP TABLE IF EXISTS \`${t}\``);
    await q('SET FOREIGN_KEY_CHECKS = 1');
    await pool.end();
  });

  // ── the writers ──────────────────────────────────────────────────────────

  describe('updateContact { customFillOnly }', () => {
    test('fills a field that holds nothing: typed JSON in the bag, one log row by user 0, contact.updated', async () => {
      const res = await contactService.updateContact(pool, contactId,
        { cf_referred_by: 'A neighbour', cf_veteran: true }, { userId: 0, customFillOnly: true });
      expect(res.filled.sort()).toEqual(['cf_referred_by', 'cf_veteran']);
      expect(res.kept).toEqual({});
      expect(await customOf('contact', contactId)).toEqual({ cf_referred_by: 'A neighbour', cf_veteran: true });
      // A JSON boolean, not 1 and not "true".
      expect((await q(`SELECT JSON_TYPE(JSON_EXTRACT(custom, '$.cf_veteran')) AS t FROM contacts WHERE contact_id = ?`, [contactId]))[0].t).toBe('BOOLEAN');

      const logs = await q(`SELECT log_type, log_link_type, log_link_id, log_by, log_data FROM log WHERE log_link_type = 'contact' AND log_by = 0`);
      expect(logs).toHaveLength(1);
      expect(logs[0].log_type).toBe('update');
      expect(logs[0].log_link_id).toBe(String(contactId));
      expect(logs[0].log_data).toContain('new_cf_referred_by');
      expect(logs[0].log_data).toContain('A neighbour');

      const ev = emitted('contact.updated');
      expect(ev).toHaveLength(1);
      expect(ev[0].changes).toEqual({
        cf_referred_by: { from: null, to: 'A neighbour' },
        cf_veteran: { from: null, to: true },
      });
      expect(require('../services/gContactsService').pushContact).toHaveBeenCalled();
    });

    test('a value on file is kept, whatever is offered — nothing written, no log row, contact_updated not touched, no event', async () => {
      await q(`UPDATE contacts SET custom = JSON_OBJECT('cf_referred_by', 'Staff wrote this'), contact_updated = '2026-01-02 03:04:05' WHERE contact_id = ?`, [contactId]);
      await q('DELETE FROM log');
      require('../services/gContactsService').pushContact.mockClear();

      const res = await contactService.updateContact(pool, contactId,
        { cf_referred_by: 'A visitor says otherwise' }, { userId: 0, customFillOnly: true });
      expect(res.filled).toEqual([]);
      expect(res.kept).toEqual({ cf_referred_by: 'Staff wrote this' });
      expect(res.updated_fields).toEqual([]);
      expect(res.changes).toEqual({});
      expect(await customOf('contact', contactId)).toEqual({ cf_referred_by: 'Staff wrote this' });
      expect(await q('SELECT log_id FROM log')).toHaveLength(0);
      const [row] = await q(`SELECT DATE_FORMAT(contact_updated, '%Y-%m-%d %H:%i:%s') AS u FROM contacts WHERE contact_id = ?`, [contactId]);
      expect(row.u).toBe('2026-01-02 03:04:05');
      expect(emitted('contact.updated')).toHaveLength(0);
      expect(require('../services/gContactsService').pushContact).not.toHaveBeenCalled();
    });

    test('a mixed payload: the empty field is filled, the held one kept, and only the filled one is logged', async () => {
      await q(`UPDATE contacts SET custom = JSON_OBJECT('cf_veteran', false) WHERE contact_id = ?`, [contactId]);
      await q('DELETE FROM log');
      const res = await contactService.updateContact(pool, contactId,
        { cf_referred_by: 'Radio', cf_veteran: true }, { userId: 0, customFillOnly: true });
      expect(res.filled).toEqual(['cf_referred_by']);
      expect(res.kept).toEqual({ cf_veteran: false });   // false is a value on file
      expect(await customOf('contact', contactId)).toEqual({ cf_referred_by: 'Radio', cf_veteran: false });
      const logs = await q('SELECT log_data FROM log WHERE log_by = 0');
      expect(logs).toHaveLength(1);
      expect(logs[0].log_data).not.toContain('cf_veteran');
    });

    test('a key held as JSON null holds nothing: it is filled', async () => {
      await q(`UPDATE contacts SET custom = CAST('{"cf_referred_by": null}' AS JSON) WHERE contact_id = ?`, [contactId]);
      const res = await contactService.updateContact(pool, contactId, { cf_referred_by: 'Radio' }, { userId: 0, customFillOnly: true });
      expect(res.filled).toEqual(['cf_referred_by']);
      expect(await customOf('contact', contactId)).toEqual({ cf_referred_by: 'Radio' });
    });

    test('refused as an argument error: a core column, a blank value, an unknown or retired field', async () => {
      const status = async (fields) => {
        try { await contactService.updateContact(pool, contactId, fields, { userId: 0, customFillOnly: true }); return 'no error'; } catch (e) { return e.status; }
      };
      expect(await status({ contact_fname: 'Mallory', cf_referred_by: 'x' })).toBe(400);
      expect(await status({ cf_referred_by: '' })).toBe(400);
      expect(await status({ cf_nope: 'x' })).toBe(400);
      expect(await status({ cf_old_note: 'x' })).toBe(400);
      const [row] = await q('SELECT contact_fname, custom FROM contacts WHERE contact_id = ?', [contactId]);
      expect(row).toEqual({ contact_fname: 'Dana', custom: {} });
    });

    test('without the option the writer is as before: it replaces the value', async () => {
      await q(`UPDATE contacts SET custom = JSON_OBJECT('cf_referred_by', 'Old') WHERE contact_id = ?`, [contactId]);
      const res = await contactService.updateContact(pool, contactId, { cf_referred_by: 'New' }, { userId: 6 });
      expect(res.filled).toBeUndefined();
      expect(res.kept).toBeUndefined();
      expect(await customOf('contact', contactId)).toEqual({ cf_referred_by: 'New' });
    });

    test('THE RACE: a staff save open in another session — the fill waits on the row, then keeps the staff value', async () => {
      const staff = await pool.getConnection();
      let settled = false;
      try {
        await staff.query('START TRANSACTION');
        await staff.query(`UPDATE contacts SET custom = JSON_SET(custom, '$.cf_referred_by', 'Staff, a moment ago') WHERE contact_id = ?`, [contactId]);

        const fill = contactService.updateContact(pool, contactId, { cf_referred_by: 'Visitor' }, { userId: 0, customFillOnly: true })
          .finally(() => { settled = true; });
        fill.catch(() => {});
        await sleep(400);
        expect(settled).toBe(false);   // it is waiting on the row lock, it decided nothing yet

        await staff.query('COMMIT');
        const res = await within(fill, 8000, 'the fill');
        expect(res.filled).toEqual([]);
        expect(res.kept).toEqual({ cf_referred_by: 'Staff, a moment ago' });
      } finally {
        try { await staff.query('ROLLBACK'); } catch (_) { /* already committed */ }
        staff.release();
      }
      expect(await customOf('contact', contactId)).toEqual({ cf_referred_by: 'Staff, a moment ago' });
      expect(await q('SELECT log_id FROM log WHERE log_by = 0')).toHaveLength(0);
    }, 20000);

    test('THE RACE, staff rolled back: the fill then finds nothing on file and writes', async () => {
      const staff = await pool.getConnection();
      try {
        await staff.query('START TRANSACTION');
        await staff.query(`UPDATE contacts SET custom = JSON_SET(custom, '$.cf_referred_by', 'Never saved') WHERE contact_id = ?`, [contactId]);
        const fill = contactService.updateContact(pool, contactId, { cf_referred_by: 'Visitor' }, { userId: 0, customFillOnly: true });
        fill.catch(() => {});
        await sleep(300);
        await staff.query('ROLLBACK');
        const res = await within(fill, 8000, 'the fill');
        expect(res.filled).toEqual(['cf_referred_by']);
      } finally {
        staff.release();
      }
      expect(await customOf('contact', contactId)).toEqual({ cf_referred_by: 'Visitor' });
    }, 20000);
  });

  describe('updateCase { customFillOnly }', () => {
    test('fills what the case lacks and keeps what it holds; case.updated names the filled keys only', async () => {
      await q(`UPDATE cases SET custom = JSON_OBJECT('cf_intake_channel', 'Phone') WHERE case_id = ?`, [CASE]);
      const res = await caseService.updateCase(pool, CASE,
        { cf_court: 'edmi', cf_intake_channel: 'Website', cf_homeowner: false },
        { userId: 0, source: 'booking_page', customFillOnly: true });
      expect(res.filled.sort()).toEqual(['cf_court', 'cf_homeowner']);
      expect(res.kept).toEqual({ cf_intake_channel: 'Phone' });
      expect(res.updated_fields.sort()).toEqual(['cf_court', 'cf_homeowner']);
      expect(await customOf('case', CASE)).toEqual({ cf_intake_channel: 'Phone', cf_court: 'edmi', cf_homeowner: false });
      // The virtual column reads the value just written.
      expect((await q('SELECT cf_court FROM cases WHERE case_id = ?', [CASE]))[0].cf_court).toBe('edmi');

      const ev = emitted('case.updated');
      expect(ev).toHaveLength(1);
      expect(ev[0].case_id).toBe(CASE);
      expect(ev[0].actor).toEqual({ user_id: 0 });
      expect(ev[0].source).toBe('booking_page');
      expect(ev[0].changes).toEqual({ cf_court: { from: null, to: 'edmi' }, cf_homeowner: { from: null, to: false } });
      expect(ev[0].extra.updated_fields.sort()).toEqual(['cf_court', 'cf_homeowner']);
      expect(ev[0].data.cf_court).toBe('edmi');
    });

    test('everything on file: nothing written, no event', async () => {
      await q(`UPDATE cases SET custom = JSON_OBJECT('cf_court', 'wdmi') WHERE case_id = ?`, [CASE]);
      const res = await caseService.updateCase(pool, CASE, { cf_court: 'edmi' }, { userId: 0, customFillOnly: true });
      expect(res.filled).toEqual([]);
      expect(res.kept).toEqual({ cf_court: 'wdmi' });
      expect(await customOf('case', CASE)).toEqual({ cf_court: 'wdmi' });
      expect(emitted('case.updated')).toHaveLength(0);
    });

    test('a key held as JSON null is filled', async () => {
      await q(`UPDATE cases SET custom = CAST('{"cf_court": null}' AS JSON) WHERE case_id = ?`, [CASE]);
      const res = await caseService.updateCase(pool, CASE, { cf_court: 'edmi' }, { userId: 0, customFillOnly: true });
      expect(res.filled).toEqual(['cf_court']);
      expect(await customOf('case', CASE)).toEqual({ cf_court: 'edmi' });
    });

    test('refused: a core column, a blank, a value that is no option, a case that does not exist', async () => {
      const outcome = async (id, fields) => {
        try { await caseService.updateCase(pool, id, fields, { userId: 0, customFillOnly: true }); return 'no error'; } catch (e) { return e.status || e.message; }
      };
      expect(await outcome(CASE, { case_type: 'Other', cf_court: 'edmi' })).toBe(400);
      expect(await outcome(CASE, { cf_court: '' })).toBe(400);
      expect(await outcome(CASE, { cf_court: 'nowhere' })).toBe(400);
      expect(await outcome('NOSUCH', { cf_court: 'edmi' })).toMatch(/not found/);
      const [row] = await q('SELECT case_type, custom FROM cases WHERE case_id = ?', [CASE]);
      expect(row).toEqual({ case_type: 'Bankruptcy', custom: {} });
    });

    test('without the option the writer is as before: it replaces the value', async () => {
      await q(`UPDATE cases SET custom = JSON_OBJECT('cf_court', 'wdmi') WHERE case_id = ?`, [CASE]);
      const res = await caseService.updateCase(pool, CASE, { cf_court: 'edmi' }, { userId: 6 });
      expect(res.filled).toBeUndefined();
      expect(await customOf('case', CASE)).toEqual({ cf_court: 'edmi' });
    });

    test('THE RACE: a staff save open in another session — the fill waits, then keeps the staff value', async () => {
      const staff = await pool.getConnection();
      let settled = false;
      try {
        await staff.query('START TRANSACTION');
        await staff.query(`UPDATE cases SET custom = JSON_SET(custom, '$.cf_court', 'wdmi') WHERE case_id = ?`, [CASE]);
        const fill = caseService.updateCase(pool, CASE, { cf_court: 'edmi' }, { userId: 0, source: 'booking_page', customFillOnly: true })
          .finally(() => { settled = true; });
        fill.catch(() => {});
        await sleep(400);
        expect(settled).toBe(false);
        await staff.query('COMMIT');
        const res = await within(fill, 8000, 'the fill');
        expect(res.filled).toEqual([]);
        expect(res.kept).toEqual({ cf_court: 'wdmi' });
      } finally {
        try { await staff.query('ROLLBACK'); } catch (_) { /* already committed */ }
        staff.release();
      }
      expect(await customOf('case', CASE)).toEqual({ cf_court: 'wdmi' });
      expect(emitted('case.updated')).toHaveLength(0);
    }, 20000);
  });

  describe('customAssignment { insertOnly } — the statement itself', () => {
    test('JSON_INSERT leaves a held key exactly as it is and adds the absent one', async () => {
      await q(`UPDATE cases SET custom = JSON_OBJECT('cf_court', 'wdmi') WHERE case_id = ?`, [CASE]);
      const a = fieldDefs.customAssignment({ cf_court: 'edmi', cf_homeowner: true }, [], { insertOnly: true });
      await q(`UPDATE cases SET ${a.sql} WHERE case_id = ?`, [...a.params, CASE]);
      expect(await customOf('case', CASE)).toEqual({ cf_court: 'wdmi', cf_homeowner: true });
    });

    test('nullKeys: only a key named there is cleared first; a key not named keeps its null', async () => {
      await q(`UPDATE cases SET custom = CAST('{"cf_court": null, "cf_intake_channel": null}' AS JSON) WHERE case_id = ?`, [CASE]);
      const a = fieldDefs.customAssignment({ cf_court: 'edmi', cf_intake_channel: 'Web' }, [], { insertOnly: true, nullKeys: ['cf_court'] });
      await q(`UPDATE cases SET ${a.sql} WHERE case_id = ?`, [...a.params, CASE]);
      expect(await customOf('case', CASE)).toEqual({ cf_court: 'edmi', cf_intake_channel: null });
    });

    test('nullKeys does nothing outside insertOnly, and insertOnly refuses a removal', () => {
      const plain = fieldDefs.customAssignment({ cf_court: 'edmi' }, [], { nullKeys: ['cf_court'] });
      expect(plain.sql).toBe('`custom` = JSON_SET(`custom`, ?, CAST(? AS JSON))');
      expect(() => fieldDefs.customAssignment({ cf_court: 'edmi' }, ['cf_homeowner'], { insertOnly: true })).toThrow(/never removes/);
    });

    test('splitFillOnly reads the bag as mysql2 hands it over (parsed) and as text', () => {
      const sets = { cf_a: 'x', cf_b: true, cf_c: 'y' };
      const want = { fill: { cf_b: true, cf_c: 'y' }, kept: { cf_a: 'held' }, nulls: ['cf_c'] };
      expect(fieldDefs.splitFillOnly({ cf_a: 'held', cf_c: null }, sets)).toEqual(want);
      expect(fieldDefs.splitFillOnly('{"cf_a":"held","cf_c":null}', sets)).toEqual(want);
      expect(fieldDefs.splitFillOnly(null, { cf_a: 'x' })).toEqual({ fill: { cf_a: 'x' }, kept: {}, nulls: [] });
    });
  });

  // ── the booking's own service over the real registry and writers ─────────

  describe('bookingFieldService on real rows', () => {
    const QUESTIONS = [
      { id: 'ref', label: 'Who referred you?', type: 'short_text', field_entity: 'contact', field_key: 'cf_referred_by' },
      { id: 'vet', label: 'Are you a veteran?', type: 'yes_no', field_entity: 'contact', field_key: 'cf_veteran' },
      { id: 'court', label: 'Which court?', type: 'choice', options: ['Eastern District', 'wdmi'], field_entity: 'case', field_key: 'cf_court' },
      { id: 'free', label: 'Anything else?', type: 'long_text' },
    ];
    const snap = (answers, list = QUESTIONS) => {
      const n = bookingQuestions.normalizeQuestions(list);
      if (!n.ok) throw new Error(n.reason);
      return bookingQuestions.snapshot(VIEW, n.value, answers);
    };
    const byId = (outcomes) => Object.fromEntries(outcomes.map((o) => [o.id, o.reason ? `${o.outcome}:${o.reason}` : o.outcome]));

    test('a new visitor: every answer lands in its field, typed; the snapshot says so; no alert', async () => {
      const r = await bookingFields.fill(pool, {
        view: VIEW, intake: snap({ ref: 'A neighbour', vet: 'yes', court: 'Eastern District', free: 'Nothing' }),
        contactId, caseRef: { case_id: CASE, created: true }, matchedBy: 'created',
      });
      expect(byId(r.outcomes)).toEqual({ ref: 'filled', vet: 'filled', court: 'filled' });
      expect(await customOf('contact', contactId)).toEqual({ cf_referred_by: 'A neighbour', cf_veteran: true });
      expect(await customOf('case', CASE)).toEqual({ cf_court: 'edmi' });   // the option's STORED value, found by its label
      expect(r.intake.questions.map((x) => x.field || null)).toEqual([
        { entity: 'contact', key: 'cf_referred_by', label: 'Referred by', outcome: 'filled' },
        { entity: 'contact', key: 'cf_veteran', label: 'Veteran', outcome: 'filled' },
        { entity: 'case', key: 'cf_court', label: 'Court', outcome: 'filled' },
        null,
      ]);
      expect(mockAlerts).toEqual([]);
      expect(bookingFields.review(pool, { view: VIEW, apptId: 1, contactId, caseId: CASE, outcomes: r.outcomes })).toEqual([]);
      expect(await q('SELECT log_id FROM log WHERE log_by = 0')).toHaveLength(1);   // ONE row for the contact's two fields
      expect(emitted('case.updated')[0].source).toBe('booking_page');
    });

    test('the same visitor again: same → nothing; another answer → differs, the record untouched, one review alert', async () => {
      const first = { ref: 'A neighbour', vet: 'yes', court: 'wdmi' };
      await bookingFields.fill(pool, { view: VIEW, intake: snap(first), contactId, caseRef: { case_id: CASE, created: true }, matchedBy: 'created' });
      await q('DELETE FROM log');
      domainEvents.emit.mockClear();

      const again = await bookingFields.fill(pool, { view: VIEW, intake: snap(first), contactId, caseRef: { case_id: CASE, created: false }, matchedBy: 'phone' });
      expect(byId(again.outcomes)).toEqual({ ref: 'same', vet: 'same', court: 'same' });
      expect(bookingFields.review(pool, { view: VIEW, apptId: 2, contactId, caseId: CASE, outcomes: again.outcomes })).toEqual([]);

      const other = await bookingFields.fill(pool, {
        view: VIEW, intake: snap({ ref: 'The radio', vet: 'no', court: 'Eastern District' }),
        contactId, caseRef: { case_id: CASE, created: false }, matchedBy: 'token',
      });
      expect(byId(other.outcomes)).toEqual({ ref: 'differs', vet: 'differs', court: 'differs' });
      expect(await customOf('contact', contactId)).toEqual({ cf_referred_by: 'A neighbour', cf_veteran: true });
      expect(await customOf('case', CASE)).toEqual({ cf_court: 'wdmi' });
      expect(await q('SELECT log_id FROM log')).toHaveLength(0);
      expect(domainEvents.emit).not.toHaveBeenCalled();

      expect(mockAlerts).toEqual([]);
      const named = bookingFields.review(pool, { view: VIEW, apptId: 3, contactId, caseId: CASE, outcomes: other.outcomes });
      expect(named).toHaveLength(3);
      expect(mockAlerts).toHaveLength(1);
      expect(mockAlerts[0].kind).toBe('booking_field_review');
      expect(mockAlerts[0].severity).toBe('warning');
      expect(mockAlerts[0].message).toContain('Referred by (contact field)');
      expect(mockAlerts[0].message).not.toContain('The radio');
    });

    test('matched by email only: nothing is written to the contact or to a lead that was already there', async () => {
      const r = await bookingFields.fill(pool, {
        view: VIEW, intake: snap({ ref: 'Somebody', vet: 'yes', court: 'wdmi' }),
        contactId, caseRef: { case_id: CASE, created: false }, matchedBy: 'email',
      });
      expect(byId(r.outcomes)).toEqual({
        ref: 'not_written:matched_by_email', vet: 'not_written:matched_by_email', court: 'not_written:matched_by_email',
      });
      expect(await customOf('contact', contactId)).toEqual({});
      expect(await customOf('case', CASE)).toEqual({});
      expect(await q('SELECT log_id FROM log')).toHaveLength(0);
    });

    test('an answer the field refuses (its max length) is not written; the others are', async () => {
      const r = await bookingFields.fill(pool, {
        view: VIEW, intake: snap({ ref: 'x'.repeat(41), vet: 'no' }),
        contactId, caseRef: { case_id: CASE, created: true }, matchedBy: 'phone',
      });
      expect(byId(r.outcomes)).toEqual({ ref: 'not_written:invalid', vet: 'filled', court: 'no_answer' });
      expect(await customOf('contact', contactId)).toEqual({ cf_veteran: false });
      expect(await customOf('case', CASE)).toEqual({});
    });

    test('a field retired after the view was saved: nothing written to it, one error alert, the rest still filled', async () => {
      await q(`UPDATE field_defs SET active = 0 WHERE field_key = 'cf_referred_by'`);
      await q(`UPDATE field_defs SET options = ? WHERE field_key = 'cf_court'`, [JSON.stringify([{ value: 'edmi', label: 'Eastern District' }])]);
      fieldDefs.bump();
      const r = await bookingFields.fill(pool, {
        view: VIEW, intake: snap({ ref: 'A neighbour', vet: 'yes', court: 'wdmi' }),
        contactId, caseRef: { case_id: CASE, created: true }, matchedBy: 'created',
      });
      // cf_court lost the option "wdmi" the question still offers: stale too.
      expect(byId(r.outcomes)).toEqual({ ref: 'not_written:stale', vet: 'filled', court: 'not_written:stale' });
      expect(await customOf('contact', contactId)).toEqual({ cf_veteran: true });
      expect(await customOf('case', CASE)).toEqual({});
      expect(mockAlerts).toHaveLength(1);
      expect(mockAlerts[0].kind).toBe('booking_view_field_stale');
      expect(mockAlerts[0].message).toContain('cf_referred_by');
      expect(mockAlerts[0].message).toContain('cf_court');
    });

    test('a contact that is gone: the writer throws, fill does not — failed, one error alert', async () => {
      const r = await bookingFields.fill(pool, {
        view: VIEW, intake: snap({ ref: 'A neighbour' }),
        contactId: contactId + 999, caseRef: null, matchedBy: 'created',
      });
      // No case on this booking: the case question is stale; the contact write failed.
      expect(byId(r.outcomes)).toEqual({ ref: 'not_written:failed', vet: 'no_answer', court: 'not_written:stale' });
      expect(mockAlerts.map((a) => a.kind).sort()).toEqual(['booking_field_write_failed', 'booking_view_field_stale']);
    });

    test('checkMappings against the real registry, read fresh', async () => {
      const check = async (list, opts) => {
        const n = bookingQuestions.normalizeQuestions(list);
        if (!n.ok) throw new Error(n.reason);
        return bookingFields.checkMappings(pool, n.value, opts);
      };
      expect(await check(QUESTIONS, { createCaseType: 'Bankruptcy' })).toEqual({ ok: true });
      expect((await check(QUESTIONS, { createCaseType: null })).reason).toMatch(/^Question 3 saves its answer to a case field, but this view creates no case/);

      const one = (extra) => [{ id: 'a', label: 'A?', type: 'short_text', field_entity: 'contact', field_key: 'cf_referred_by', ...extra }];
      expect((await check(one({ field_key: 'cf_old_note' }))).reason).toBe('Question 1: the field "Old note" is retired.');
      expect((await check(one({ field_key: 'cf_missing' }))).reason).toBe('Question 1: the field its answer is saved to does not exist.');
      expect((await check(one({ field_key: 'cf_veteran' }))).reason).toMatch(/^Question 1: a short text answer cannot be saved to the boolean field "Veteran"/);
      expect((await check(one({ field_key: 'cf_stage' }))).reason).toMatch(/^Question 1: the field "Stage" has a default value/);
      expect((await check([{ id: 'c', label: 'C?', type: 'choice', options: ['edmi', 'Closed court'], field_entity: 'case', field_key: 'cf_court' }],
        { createCaseType: 'Bankruptcy' })).reason).toBe('Question 1: the option "Closed court" is not one of the active options of the field "Court".');

      // A field made a moment ago, with a warm cache that does not know it: the save still sees it.
      await fieldDefs.getByKey(pool, 'contact', 'cf_referred_by');
      await def('contact', 'cf_fresh', 'Fresh', 'text');
      expect(await check(one({ field_key: 'cf_fresh' }))).toEqual({ ok: true });

      // The stored, unchanged mapping to a field retired since is kept.
      const stored = one({ field_key: 'cf_old_note' });
      expect(await check(stored, { stored })).toEqual({ ok: true });
    });
  });
});
