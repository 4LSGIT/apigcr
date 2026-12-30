// tests/tenantNoticeReadiness.test.js
//
/**
 * Tenancy R3, without a database: the rules of scripts/tenantNoticeReadiness.js
 * (can this tenant send the operator's notices?) on a connection that is a
 * small world of rows. It is the gate before env OPERATOR_NOTICES=platform.
 *
 * WHAT IS LOCKED
 *   - GO only when every required check holds: the tables, a recipient
 *     (email_it), the automations sender named / usable / last send accepted,
 *     the alert sender too when it is another address, the time zone, and the
 *     texts of a critical alert;
 *   - TEXTS MISSING IS A NO-GO, named in the last line, never a note: no
 *     number, a number that is not one, no line, a line that is not this
 *     tenant's, an inactive line, a line with no credential or with one the
 *     tenant does not hold;
 *   - one ✗ per missing prerequisite, in words; the note never decides;
 *   - every statement is a SELECT with a time limit; the password column and
 *     a credential's contents are never selected; no whole address, no whole
 *     number and nothing of a secret is printed;
 *   - the migration runner refuses it (no --apply, by design), and it loads
 *     no app module.
 *
 * Every address and number is invented. Mutation-checked by jest exit code.
 *
 * Run: npx jest tests/tenantNoticeReadiness.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');

const notices = require('../scripts/tenantNoticeReadiness');
const alertReadiness = require('../scripts/tenantAlertReadiness');

const ROOT = path.join(__dirname, '..');
const SRC = fs.readFileSync(path.join(ROOT, 'scripts', 'tenantNoticeReadiness.js'), 'utf8');
const AUTO = 'robot@sender.example.test';
const ALERTS = 'alerts@sender.example.test';
const TO = 'ops-one@inbox.example.test';
const smtp = (email, id) => ({ email, id, provider: 'smtp', bulk_ok: 0, smtp_host: 'smtp.relay.example.test', smtp_port: 465, smtp_user: email, from_name: 'Robot', has_pass: 1, pass_encrypted: 1 });
const accepted = (from_email) => ({ from_email, message_id: '<a@relay.example.test>', to_email: TO, processed_at: new Date('2026-12-30T11:30:00Z') });

/** A connection over a world of rows. Every statement is recorded with its time limit. */
function world(over = {}) {
  const w = {
    db: 'plat_db', tables: [...notices.TABLES], registry: [{ id: 1, slug: 'platform' }], registryThrows: null, sent: [],
    settings: { email_it: TO, email_automations: AUTO, firm_timezone: 'America/Chicago', alert_critical_sms_to: '+1 (555) 555-0111, 5555550112', sms_staff_from: '+15555550113', ...(over.settings || {}) },
    senders: [smtp(AUTO, 3)],
    log: [accepted(AUTO)],
    lines: [{ phone_number: '5555550113', id: 2, provider: 'quo', active: 1, credential_id: 9 }],
    credentials: [9],
    ...Object.fromEntries(Object.entries(over).filter(([k]) => k !== 'settings')),
  };
  w.conn = {
    async query(arg) {
      const sql = String(arg.sql).replace(/\s+/g, ' ').trim();
      const v = arg.values || [];
      w.sent.push({ sql, timeout: arg.timeout, values: v });
      if (/^SELECT CURRENT_USER\(\)/.test(sql)) return [[{ cu: 'root@localhost', db: w.db, v: '8.4.0' }]];
      if (/FROM information_schema\.tables .* table_name IN \(\?\)/.test(sql)) return [w.tables.filter((t) => v[1].includes(t)).map((t) => ({ t }))];
      if (/^SELECT id, slug FROM `[a-z_]+`\.`tenants` WHERE db_name = \?/.test(sql)) { if (w.registryThrows) throw Object.assign(new Error('denied'), { code: w.registryThrows }); return [w.registry]; }
      if (/^SELECT `key` AS k, `value` AS v FROM app_settings WHERE `key` IN \(\?\)$/.test(sql)) return [Object.entries(w.settings).filter(([k]) => v[0].includes(k)).map(([k, val]) => ({ k, v: val }))];
      if (/FROM email_credentials WHERE email = \?$/.test(sql)) return [w.senders.filter((s) => s.email === v[2]).map(({ email, ...s }) => s)];   // eslint-disable-line no-unused-vars
      if (/^SELECT message_id, to_email, processed_at FROM email_log WHERE source = 'outbound-smtp' AND from_email = \? ORDER BY id DESC LIMIT 1$/.test(sql)) return [w.log.filter((l) => l.from_email === v[0]).slice(-1)];
      if (/^SELECT l\.id, l\.provider, l\.active, l\.credential_id, \(c\.id IS NOT NULL\) AS has_credential FROM phone_lines l LEFT JOIN credentials c ON c\.id = l\.credential_id WHERE l\.phone_number = \?$/.test(sql)) {
        return [w.lines.filter((l) => l.phone_number === v[0]).map(({ phone_number, ...l }) => ({ ...l, has_credential: w.credentials.includes(l.credential_id) ? 1 : 0 }))];   // eslint-disable-line no-unused-vars
      }
      throw new Error(`unscripted: ${sql}`);
    },
  };
  return w;
}
const run = async (w, opts = {}) => { const lines = []; return { ...(await notices.run(w.conn, { say: (l) => lines.push(l), ...opts })), lines, sentSql: w.sent.map((q) => q.sql) }; };
const failed = (r) => r.checks.filter((c) => c.required && !c.ok).map((c) => c.name);
const textOf = (r, name) => r.checks.find((c) => c.name === name).text;
const NO_TEXTS = ' TEXTS: a critical alert texts today and would NOT once this tenant is the operator.';

test('everything in place: GO, seven required checks, two notes — reads only, each with a time limit, never a password or a credential\'s contents', async () => {
  const w = world();
  const r = await run(w);
  expect(r).toMatchObject({ ok: true, line: 'GO — tenant 1 (platform) can send the operator\'s notices, mail and texts: 7 of 7 required checks hold. Nothing was changed.' });
  expect(r.checks.filter((c) => c.required).map((c) => [c.name, c.ok])).toEqual([
    ['the tables', true], ['the recipient', true], ['the sender is named', true], ['the sender can send', true], ['the sender: a send was accepted', true], ['the time zone', true], ['texts for a critical alert', true]]);
  expect(r.checks.filter((c) => !c.required).map((c) => c.name)).toEqual(['the alert sender', 'a notice that waits']);
  expect(r.lines).toEqual(expect.arrayContaining([
    '  ✓ the tables: 5 of 5 a notice reads are there',
    '  ✓ the recipient: 1: o***@inbox.example.test (setting email_it)',
    '  ✓ the sender is named: r***@sender.example.test (setting email_automations)',
    '  ✓ the sender can send: sender 3: plain SMTP, host, port, user and display name set, password stored encrypted',
    '  ✓ the sender: a send was accepted: the relay accepted the latest send from r***@sender.example.test (to o***@inbox.example.test)',
    '  note — the alert sender: alert_from_email is blank — an alert is sent from email_automations, like every other notice',
    '  ✓ the time zone: America/Chicago',
    '  ✓ texts for a critical alert: 2 number(s) to text (…11, …12), from line 2 (quo, …13, setting sms_staff_from), active, its credential is there',
  ]));
  expect(w.sent.filter((s) => !/^SELECT /.test(s.sql))).toEqual([]);
  expect(w.sent.filter((s) => s.timeout !== 30000)).toEqual([]);
  expect(w.sent).toHaveLength(7);
  // the password: two yes/no answers; a credential: whether its row exists, nothing of it
  expect(w.sent.find((s) => /FROM email_credentials/.test(s.sql)).sql).toContain("(smtp_pass IS NOT NULL AND smtp_pass <> '') AS has_pass, (LEFT(smtp_pass, ?) = ?) AS pass_encrypted");
  expect(w.sent.find((s) => /FROM phone_lines/.test(s.sql)).sql).toBe('SELECT l.id, l.provider, l.active, l.credential_id, (c.id IS NOT NULL) AS has_credential FROM phone_lines l LEFT JOIN credentials c ON c.id = l.credential_id WHERE l.phone_number = ?');
  expect(w.sent.filter((s) => /\bcredentials\b/.test(s.sql))).toHaveLength(1);
  expect(w.sent.find((s) => /FROM phone_lines/.test(s.sql)).values).toEqual(['5555550113']);
  // nothing printed holds a whole address or a whole number
  const text = r.lines.join('\n');
  for (const whole of [AUTO, TO, 'ops-one@', '5555550111', '5555550112', '5555550113', '555-0111']) expect(text).not.toContain(whole);
});

describe('texts for a critical alert — missing is a NO-GO named in the last line, never a note', () => {
  const CASES = [
    ['no number to text', { settings: { alert_critical_sms_to: '' } }, 'alert_critical_sms_to is blank — nobody to text'],
    ['an entry that is not a number', { settings: { alert_critical_sms_to: '+15555550111, call the office' } }, '1 of 2 entries of alert_critical_sms_to is not shaped like a number'],
    ['no line to text from', { settings: { sms_staff_from: '' } }, 'neither sms_staff_from nor sms_default_from is set — no line to text from'],
    ['a line setting that is not a number', { settings: { sms_staff_from: '555-0113' } }, 'sms_staff_from is not a ten-digit number'],
    ['a line that is not this tenant\'s', { lines: [] }, 'sms_staff_from (…13) is not a phone line of this tenant (Admin → Channels → Phone lines) — a text fails with "No phone line found"'],
    ['an inactive line', { lines: [{ phone_number: '5555550113', id: 2, provider: 'quo', active: 0, credential_id: 9 }] }, 'phone line 2 is inactive'],
    ['a line with no credential', { lines: [{ phone_number: '5555550113', id: 2, provider: 'quo', active: 1, credential_id: 0 }] }, 'phone line 2 has no credential'],
    ['a line whose credential the tenant does not hold', { credentials: [] }, 'phone line 2 names credential 9, which this tenant does not hold'],
    ['two lines under the number', { lines: [{ phone_number: '5555550113', id: 2, provider: 'quo', active: 1, credential_id: 9 }, { phone_number: '5555550113', id: 4, provider: 'quo', active: 1, credential_id: 9 }] }, '2 phone lines are stored under …13'],
  ];

  test.each(CASES)('%s', async (_n, over, said) => {
    const r = await run(world(over));
    expect(failed(r)).toEqual(['texts for a critical alert']);
    expect(textOf(r, 'texts for a critical alert')).toBe(`${said}. Today a critical alert is mailed AND texted; sent as this tenant it would be mailed only`);
    expect(r.checks.find((c) => c.name === 'texts for a critical alert').required).toBe(true);
    expect(r).toMatchObject({ ok: false, line: `NO-GO — tenant 1 (platform) cannot send the operator's notices yet: 1 of 7 required checks fail (texts for a critical alert).${NO_TEXTS} Do not set OPERATOR_NOTICES. Nothing was changed.` });
    expect(r.lines.join('\n')).not.toMatch(/555555011[0-9]/);
  });

  test('nothing set for texts at all: both faults in one line', async () => {
    const r = await run(world({ settings: { alert_critical_sms_to: '', sms_staff_from: '' } }));
    expect(textOf(r, 'texts for a critical alert')).toBe('alert_critical_sms_to is blank — nobody to text; neither sms_staff_from nor sms_default_from is set — no line to text from. Today a critical alert is mailed AND texted; sent as this tenant it would be mailed only');
    expect(r.ok).toBe(false);
  });

  test('sms_default_from stands in when sms_staff_from is blank, as the route reads them', async () => {
    const r = await run(world({ settings: { sms_staff_from: '', sms_default_from: '(555) 555-0113' } }));
    expect(r.ok).toBe(true);
    expect(textOf(r, 'texts for a critical alert')).toContain('setting sms_default_from');
  });

  test('a row of blank characters is the line the alert takes: NO-GO, though the other row would pass', async () => {
    const r = await run(world({ settings: { sms_staff_from: ' \t', sms_default_from: '5555550113' } }));
    expect(failed(r)).toEqual(['texts for a critical alert']);
    expect(textOf(r, 'texts for a critical alert')).toBe('sms_staff_from holds blank characters only — the alert takes that row as its line (it does not go on to sms_default_from) and the text fails; clear it or set a number. Today a critical alert is mailed AND texted; sent as this tenant it would be mailed only');
    expect(r.line).toContain('TEXTS: a critical alert texts today and would NOT once this tenant is the operator.');
    expect(r.sentSql.filter((q) => /FROM phone_lines/.test(q))).toEqual([]);
    const second = await run(world({ settings: { sms_staff_from: '', sms_default_from: '  ' } }));
    expect(textOf(second, 'texts for a critical alert')).toMatch(/^sms_default_from holds blank characters only — the alert takes that row as its line and the text fails; clear it or set a number\. /);
    const padded = await run(world({ settings: { sms_staff_from: ' +1 555 555 0113 ' } }));
    expect(padded.ok).toBe(true);
  });

  test('with both set the staff line is the one asked about: a client line that would pass does not hide a staff line that is not this tenant\'s', async () => {
    const r = await run(world({ settings: { sms_staff_from: '5555550199', sms_default_from: '5555550113' } }));
    expect(failed(r)).toEqual(['texts for a critical alert']);
    expect(textOf(r, 'texts for a critical alert')).toContain('sms_staff_from (…99) is not a phone line of this tenant');
  });

  test('a NO-GO for another reason does not carry the texts sentence', async () => {
    const r = await run(world({ settings: { firm_timezone: '' } }));
    expect(r.line).toBe('NO-GO — tenant 1 (platform) cannot send the operator\'s notices yet: 1 of 7 required checks fail (the time zone). Do not set OPERATOR_NOTICES. Nothing was changed.');
  });
});

describe('mail', () => {
  test('no recipient: the environment and the first firm\'s literal are not counted', async () => {
    const r = await run(world({ settings: { email_it: '  ' } }));
    expect(failed(r)).toEqual(['the recipient']);
    expect(textOf(r, 'the recipient')).toMatch(/^email_it is blank — the environment's IT_EMAIL and the first firm's own address answer the environment-wired tenant only/);
    const bad = await run(world({ settings: { email_it: `${TO}, not an address` } }));
    expect(textOf(bad, 'the recipient')).toBe('1 of 2 entries of email_it is not shaped like an address');
    const two = await run(world({ settings: { email_it: `${TO}, second.person@other.example.test` } }));
    expect(textOf(two, 'the recipient')).toBe('2: o***@inbox.example.test, s***@other.example.test (setting email_it)');
  });

  test('no automations sender: three ✗, and alert_from_email does not stand in for it', async () => {
    const r = await run(world({ settings: { email_automations: '', alert_from_email: ALERTS }, senders: [smtp(ALERTS, 5)], log: [accepted(ALERTS)] }));
    expect(failed(r)).toEqual(['the sender is named', 'the sender can send', 'the sender: a send was accepted']);
    expect(textOf(r, 'the sender is named')).toMatch(/^there is no email_automations row — the environment's AUTO_EMAIL answers for the environment-wired tenant only/);
    expect(r.checks.filter((c) => /alert sender/.test(c.name)).map((c) => [c.name, c.ok, c.required])).toEqual([
      ['the alert sender is named', true, true], ['the alert sender can send', true, true], ['the alert sender: a send was accepted', true, true]]);
    expect(r.ok).toBe(false);
  });

  test('a sender that cannot send, and one whose latest send failed', async () => {
    const none = await run(world({ senders: [] }));
    expect(failed(none)).toEqual(['the sender can send', 'the sender: a send was accepted']);
    expect(textOf(none, 'the sender: a send was accepted')).toBe('not asked — the sender cannot send');
    const plain = await run(world({ senders: [{ ...smtp(AUTO, 3), pass_encrypted: 0 }] }));
    expect(textOf(plain, 'the sender can send')).toBe('sender 3: its password is not stored encrypted (the sender refuses to send)');
    const never = await run(world({ log: [] }));
    expect(failed(never)).toEqual(['the sender: a send was accepted']);
    const bad = await run(world({ log: [{ ...accepted(AUTO), message_id: 'FAILED-1' }] }));
    expect(textOf(bad, 'the sender: a send was accepted')).toMatch(/FAILED/);
    expect(textOf(await run(world({ settings: { email_automations: 'two words' } })), 'the sender is named')).toBe('email_automations is not shaped like one address');
  });

  test('alert_from_email set to another address is asked the same three questions; the same address is a note', async () => {
    const both = await run(world({ settings: { alert_from_email: ALERTS }, senders: [smtp(AUTO, 3), smtp(ALERTS, 5)], log: [accepted(AUTO), accepted(ALERTS)] }));
    expect(both).toMatchObject({ ok: true, line: 'GO — tenant 1 (platform) can send the operator\'s notices, mail and texts: 10 of 10 required checks hold. Nothing was changed.' });
    const missing = await run(world({ settings: { alert_from_email: ALERTS } }));
    expect(failed(missing)).toEqual(['the alert sender can send', 'the alert sender: a send was accepted']);
    const same = await run(world({ settings: { alert_from_email: AUTO.toUpperCase() } }));
    expect(same.ok).toBe(true);
    expect(textOf(same, 'the alert sender')).toBe('alert_from_email is the same address as email_automations');
  });

  test('the time zone: blank or unknown', async () => {
    expect(textOf(await run(world({ settings: { firm_timezone: '' } })), 'the time zone')).toMatch(/^firm_timezone is blank — a notice that can wait asks whether this tenant is open/);
    expect(textOf(await run(world({ settings: { firm_timezone: 'Nowhere/None' } })), 'the time zone')).toBe('firm_timezone is not a zone this runtime knows');
  });
});

describe('the frame', () => {
  test('a missing table stops the check there', async () => {
    const w = world({ tables: notices.TABLES.filter((t) => t !== 'phone_lines') });
    const r = await run(w);
    expect(r).toMatchObject({ ok: false, line: 'NO-GO — tenant 1 (platform) cannot send the operator\'s notices: its schema lacks a table a notice reads (above) — a missed migration. Nothing else was read.' });
    expect(textOf(r, 'the tables')).toBe('this schema has no `phone_lines`');
    expect(w.sent.some((s) => /app_settings/.test(s.sql))).toBe(false);
  });

  test('no database selected; a registry that cannot be read names the tenant by its schema and decides nothing', async () => {
    expect((await run(world({ db: null }))).line).toBe('NO-GO — no database is selected (--database <schema>, or env `database`). Nothing was read.');
    const r = await run(world({ registryThrows: 'ER_TABLEACCESS_DENIED_ERROR' }));
    expect(r.line).toBe('GO — the tenant of schema plat_db can send the operator\'s notices, mail and texts: 7 of 7 required checks hold. Nothing was changed.');
    expect(r.lines).toContain('the registry yc_master could not be read (ER_TABLEACCESS_DENIED_ERROR) — the tenant is named by its schema below');
    const odd = await run(world(), { masterDb: 'bad name' });
    expect(odd.line).toMatch(/^GO — the tenant of schema plat_db/);
    const two = await run(world({ registry: [{ id: 1, slug: 'platform' }, { id: 4, slug: 'other' }] }));
    expect(two.line).toMatch(/^GO — the tenant of schema plat_db/);
    expect(two.lines).toContain('the registry yc_master holds 2 tenants for this schema, not one — it is named by its schema below');
  });

  test('maskNumber and numberShaped', () => {
    expect([notices.maskNumber('+15555550111'), notices.maskNumber('(555) 555-0112'), notices.maskNumber('office'), notices.maskNumber(null)]).toEqual(['…11', '…12', '(6 characters, not a number)', '(0 characters, not a number)']);
    expect(['+15555550111', '5555550111', '1 555 555 0111', '(555) 555-0111', '+442071838750'].map(notices.numberShaped)).toEqual([true, true, true, true, true]);
    expect(['', null, '555-0111', 'call the office', '25555550111', '555555011a'].map(notices.numberShaped)).toEqual([false, false, false, false, false, false]);
  });

  test('it reads only, has no --apply, loads no app module, and asks the sender questions with the alert script\'s own functions', () => {
    expect(SRC).not.toMatch(/require\(\s*['"`]\.\.\/(lib|services|routes|startup)\//);
    expect(SRC).not.toMatch(/\b(?:INSERT|UPDATE|DELETE|ALTER|DROP|CREATE|REPLACE|TRUNCATE|GRANT|SET SESSION)\b/);
    expect(SRC.match(/--apply/g)).toHaveLength(2);     // both in sentences that say there is none
    expect(SRC).toContain("const { mask, zoneKnown, senderState, acceptedState, ADDRESS_RE, NAME_RE, STATEMENT_MS, DEFAULT_MASTER } = require('./tenantAlertReadiness');");
    expect(typeof alertReadiness.senderState).toBe('function');
    expect(typeof alertReadiness.acceptedState).toBe('function');
    expect(notices.TEXTS).toBe('texts for a critical alert');
    // the migration runner takes scripts that have an --apply mode: this one is refused, by design
    const M = require('../services/platform/migrateTenants');
    expect([M.hasApplyMode(SRC), M.usesAppModules(SRC), M.readsPortFromEnv(SRC)]).toEqual([false, false, true]);
  });
});
