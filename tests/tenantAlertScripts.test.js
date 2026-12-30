// tests/tenantAlertScripts.test.js
//
/**
 * Tenancy R2b, without a database: the rules of scripts/tenantAlertSweepSeed.js
 * (the alert sweep's scheduled job for a tenant that has none) and of
 * scripts/tenantAlertReadiness.js (can this tenant deliver alert mail?), each
 * on a connection that is a small world of rows. The real engine — the INSERT
 * against the real table, the job pass's claim, the real alert path over the
 * rows the check reads — is tests/tenantAlertMail.mysql.test.js.
 *
 * WHAT IS LOCKED
 *   the seed    its frozen row, and that the code still has the function and
 *               the cron parser still reads the schedule; CHECK sends reads
 *               only; --apply writes ONE row, under a lock named for the
 *               schema, after reading again; a tenant's own sweep is never
 *               written beside, whatever its shape; a recurring row that names
 *               the sweep and is not it refuses; a row that appears meanwhile,
 *               a lock not got, an INSERT that throws, a row that does not read
 *               back are each a NO-GO that says what is true
 *   the runner  takes the seed (schema and port from the environment, an
 *               --apply mode, no app module) and refuses the readiness check,
 *               which has no --apply by design
 *   the check   one ✗ per missing prerequisite, in words; GO only when all
 *               eight hold; notes never decide; every statement is a SELECT
 *               with a time limit; the password column is never selected; no
 *               whole address and nothing of a stored password is printed
 *
 * Every address is invented (*.example.test). Mutation-checked by jest exit code.
 *
 * Run: npx jest tests/tenantAlertScripts.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');

const seed = require('../scripts/tenantAlertSweepSeed');
const readiness = require('../scripts/tenantAlertReadiness');
const M = require('../services/platform/migrateTenants');

const ROOT = path.join(__dirname, '..');
const SEED_SRC = fs.readFileSync(path.join(ROOT, 'scripts', 'tenantAlertSweepSeed.js'), 'utf8');
const READY_SRC = fs.readFileSync(path.join(ROOT, 'scripts', 'tenantAlertReadiness.js'), 'utf8');
const NOW = new Date('2026-12-30T12:00:00Z');
const SWEEP_DATA = { type: 'internal_function', params: {}, function_name: 'run_error_sweep' };

const job = (id, over = {}) => ({
  id, type: 'recurring', status: 'pending', active: 1, name: 'Error Alert Sweep', recurrence_rule: '*/15 * * * *', max_attempts: 1, backoff_seconds: 300,
  idempotency_key: null, scheduled_time: new Date(NOW.getTime() + 5 * 60000), data: SWEEP_DATA, ...over,
});

/** A connection over a world of rows. Every statement is recorded with its time limit. */
function world(over = {}) {
  const w = {
    db: 'acme_db', hasJobs: true, jobs: [], lock: 1, nextId: 41, sent: [], held: [], released: [],
    onLock: null, onInsert: null, insertThrows: null,
    tables: [...readiness.TABLES], registry: [{ id: 7, slug: 'acme' }], registryThrows: null,
    settings: {}, senders: [], log: [], su: 1, open: { n: 0, oldest: null },
    ...over,
  };
  const names = (r) => {
    const d = typeof r.data === 'string' ? (() => { try { return JSON.parse(r.data); } catch (_) { return null; } })() : r.data;
    return (d && d.function_name === 'run_error_sweep') || r.idempotency_key === 'run_error_sweep' || r.name === 'Error Alert Sweep' || JSON.stringify(r.data).includes('run_error_sweep');
  };
  w.conn = {
    async query(arg) {
      const sql = String(arg.sql).replace(/\s+/g, ' ').trim();
      const v = arg.values || [];
      w.sent.push({ sql, timeout: arg.timeout, values: v });
      if (/^SET SESSION/.test(sql)) return [[]];
      if (/^SELECT CURRENT_USER\(\)/.test(sql)) return [[{ cu: 'root@localhost', db: w.db, v: '8.4.0' }]];
      if (/FROM information_schema\.tables .* table_name = 'scheduled_jobs'/.test(sql)) return [[{ n: w.hasJobs ? 1 : 0 }]];
      if (/FROM information_schema\.tables .* table_name IN \(\?\)/.test(sql)) return [w.tables.map((t) => ({ t }))];
      if (/^SELECT id, slug FROM `[a-z_]+`\.`tenants` WHERE db_name = \?/.test(sql)) { if (w.registryThrows) throw Object.assign(new Error('denied'), { code: w.registryThrows }); return [w.registry]; }
      if (/^SELECT id, type, status, active, name, recurrence_rule, max_attempts, backoff_seconds, idempotency_key, scheduled_time, data FROM scheduled_jobs WHERE/.test(sql)) return [w.jobs.filter(names)];
      if (/^SELECT GET_LOCK\(\?, \?\)/.test(sql)) { w.held.push(v[0]); if (w.onLock) w.onLock(w); return [[{ ok: w.lock }]]; }
      if (/^SELECT RELEASE_LOCK\(\?\)/.test(sql)) { w.released.push(v[0]); return [[{ ok: 1 }]]; }
      if (/^INSERT INTO scheduled_jobs \(scheduled_time, /.test(sql)) {
        if (w.insertThrows) throw Object.assign(new Error('Lock wait timeout exceeded; try restarting transaction'), { code: w.insertThrows });
        const cols = sql.match(/^INSERT INTO scheduled_jobs \(scheduled_time, ([^)]+)\) VALUES \(UTC_TIMESTAMP\(\), ([?, ]+)\)$/);
        if (!cols) throw new Error(`the INSERT is not the shape expected: ${sql}`);
        const row = { id: w.nextId, scheduled_time: NOW };
        cols[1].split(', ').forEach((c, i) => { row[c.replace(/`/g, '')] = v[i]; });
        w.nextId += 1;
        w.jobs.push(w.onInsert ? w.onInsert(row) : row);
        return [{ insertId: row.id, affectedRows: 1 }];
      }
      if (/^SELECT `key` AS k, `value` AS v FROM app_settings WHERE `key` IN \(\?\)$/.test(sql)) return [Object.entries(w.settings).filter(([k]) => v[0].includes(k)).map(([k, val]) => ({ k, v: val }))];
      if (/FROM email_credentials WHERE email = \?$/.test(sql)) return [w.senders.filter((s) => s.email === v[2]).map(({ email, ...s }) => s)];   // eslint-disable-line no-unused-vars
      if (/^SELECT message_id, to_email, processed_at FROM email_log WHERE source = 'outbound-smtp' AND from_email = \? ORDER BY id DESC LIMIT 1$/.test(sql)) return [w.log.filter((l) => l.from_email === v[0]).slice(-1)];
      if (/^SELECT COUNT\(\*\) AS n FROM users WHERE user_auth LIKE 'authorized%'/.test(sql)) return [[{ n: w.su }]];
      if (/^SELECT COUNT\(\*\) AS n, MIN\(created_at\) AS oldest FROM system_alerts WHERE digested_at IS NULL/.test(sql)) return [[w.open]];
      throw new Error(`unscripted: ${sql}`);
    },
  };
  return w;
}
const writes = (w) => w.sent.filter((s) => !/^(SELECT|SET SESSION (innodb_)?lock_wait_timeout = 5$)/.test(s.sql));

describe('scripts/tenantAlertSweepSeed.js — the row, frozen', () => {
  test('the frozen copy: the firm\'s shape, and nothing a tenant would have to choose', () => {
    expect(seed.JOB).toEqual({
      type: 'recurring', status: 'pending', active: 1, name: 'Error Alert Sweep',
      description: 'Scans the automation failure tables into system_alerts and mails one grouped digest of what is new; writes the heartbeat alert_last_sweep_at (lib/alerting.js runErrorSweep).',
      data: '{"type": "internal_function", "params": {}, "function_name": "run_error_sweep"}',
      recurrence_rule: '*/15 * * * *', max_attempts: 1, backoff_seconds: 300, idempotency_key: 'run_error_sweep',
    });
    expect(Object.isFrozen(seed.JOB)).toBe(true);
    expect(JSON.parse(seed.JOB.data)).toEqual(SWEEP_DATA);
    // no address, no host, no secret: the row is the same for every tenant
    expect(JSON.stringify(seed.JOB)).not.toMatch(/@|https?:|4lsg|password|recipient/i);
  });

  test('what it froze is still true of the code: the function is registered, the cron parser reads the schedule, and it loads no app module to know it', () => {
    expect(typeof require('../lib/internal_functions/system').run_error_sweep).toBe('function');
    const { CronExpressionParser } = require('cron-parser');
    const it = CronExpressionParser.parse(seed.JOB.recurrence_rule, { currentDate: new Date('2026-12-30T12:07:00Z'), tz: 'UTC' });
    expect(it.next().toDate().toISOString()).toBe('2026-12-30T12:15:00.000Z');
    expect(SEED_SRC).not.toMatch(/require\(\s*['"`]\.\.\/(lib|services|routes|startup)\//);
    // the reading of "the sweep's own job" is the one lib/alerting.js uses to keep it out of its scan
    expect(fs.readFileSync(path.join(ROOT, 'lib', 'alerting.js'), 'utf8')).toContain("COALESCE(JSON_UNQUOTE(JSON_EXTRACT(j.data, '$.function_name')), '') <> 'run_error_sweep'");
  });

  test('isSweep: a recurring row whose data is the internal function — as an object or as text — and nothing else', () => {
    expect(seed.isSweep(job(1))).toBe(true);
    expect(seed.isSweep(job(1, { data: JSON.stringify(SWEEP_DATA), name: 'anything', recurrence_rule: '0 * * * *', active: 0, status: 'failed' }))).toBe(true);
    for (const over of [{ type: 'one_time' }, { data: { ...SWEEP_DATA, type: 'webhook' } }, { data: { ...SWEEP_DATA, function_name: 'run_error_sweep2' } }, { data: '{not json' }, { data: null }, { data: [SWEEP_DATA] },
      { data: { type: 'custom_code', code: 'run_error_sweep' } }]) {
      expect([over, seed.isSweep(job(1, over))]).toEqual([over, false]);
    }
  });
});

describe('scripts/tenantAlertSweepSeed.js — run()', () => {
  const run = async (w, apply = false) => { const lines = []; return { ...(await seed.run(w.conn, { apply, say: (l) => lines.push(l) })), lines }; };

  test('CHECK on a tenant with no sweep: says the row, writes nothing, takes no lock', async () => {
    const w = world();
    const r = await run(w);
    expect(r).toMatchObject({ ok: true, changed: 0, line: 'GO — CHECK passed, nothing written: 1 row to write (the alert sweep\'s job). Next: node scripts/tenantAlertSweepSeed.js --apply' });
    expect(r.lines).toContain('  would write: scheduled job "Error Alert Sweep" — recurring, */15 * * * * (UTC), internal function run_error_sweep, max_attempts 1, idempotency_key run_error_sweep; first run at the next job pass');
    expect(r.lines).toContain('database acme_db on MySQL 8.4.0, connected as root@localhost');
    expect(writes(w)).toEqual([]);
    expect(w.held).toEqual([]);
    expect(w.jobs).toEqual([]);
    // every statement carries a time limit, and the session waits 5 s for a lock, not the server's year
    expect(w.sent.filter((s) => s.timeout !== 30000)).toEqual([]);
    expect(w.sent.slice(0, 2).map((s) => s.sql)).toEqual(['SET SESSION lock_wait_timeout = 5', 'SET SESSION innodb_lock_wait_timeout = 5']);
  });

  test('--apply: ONE row, exactly the frozen one, due now in UTC, under a lock named for the schema, read again first and read back after', async () => {
    const w = world();
    const r = await run(w, true);
    expect(r).toMatchObject({ ok: true, changed: 1, line: 'GO — applied and verified: 1 row written, scheduled job 41 — the alert sweep runs at the next job pass and then every 15 minutes.' });
    expect(r.lines).toContain('  ✓ scheduled job 41 "Error Alert Sweep" (*/15 * * * * UTC)');
    const ins = writes(w);
    expect(ins).toHaveLength(1);
    expect(ins[0].sql).toBe('INSERT INTO scheduled_jobs (scheduled_time, `type`, `status`, `active`, `name`, `description`, `data`, `recurrence_rule`, `max_attempts`, `backoff_seconds`, `idempotency_key`) VALUES (UTC_TIMESTAMP(), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    expect(ins[0].values).toEqual(Object.values(seed.JOB));
    expect(w.held).toEqual(['yc_alert_sweep_seed:acme_db']);
    expect(w.released).toEqual(w.held);
    // order: the state, the lock, the state again, the INSERT, the state once more, the release
    const order = w.sent.map((s) => (/FROM scheduled_jobs WHERE/.test(s.sql) ? 'state' : /GET_LOCK/.test(s.sql) ? 'lock' : /^INSERT/.test(s.sql) ? 'insert' : /RELEASE_LOCK/.test(s.sql) ? 'release' : null)).filter(Boolean);
    expect(order).toEqual(['state', 'lock', 'state', 'insert', 'state', 'release']);
    // a second run, either mode: nothing to do
    for (const apply of [true, false]) {
      const before = w.sent.length;
      expect(await run(w, apply)).toMatchObject({ ok: true, changed: 0, line: 'GO — nothing to do: this tenant has its alert sweep (job 41, */15 * * * *, active).' });
      expect(writes({ sent: w.sent.slice(before) })).toEqual([]);
    }
    expect(w.jobs).toHaveLength(1);
  });

  test('a lock name is never longer than the server takes, whatever the schema is called', async () => {
    const w = world({ db: 'a'.repeat(64) });
    await run(w, true);
    expect(w.held).toEqual([`yc_alert_sweep_seed:${'a'.repeat(44)}`]);
    expect(w.held[0]).toHaveLength(64);
  });

  test.each([
    ['another schedule', { recurrence_rule: '0 * * * *', name: 'Hourly (ours)' }, 'job 9: its schedule is 0 * * * *, not */15 * * * *'],
    ['paused', { active: 0 }, 'job 9: it is paused (active 0)'],
    ['finished', { status: 'completed' }, 'job 9: its status is completed'],
    ['failed and paused, hourly', { status: 'failed', active: 0, recurrence_rule: '5 * * * *' }, 'job 9: it is paused (active 0); its status is failed; its schedule is 5 * * * *, not */15 * * * *'],
  ])('a sweep of the tenant\'s own, %s: left exactly as it is, and said — in both modes', async (_, over, said) => {
    for (const apply of [false, true]) {
      const w = world({ jobs: [job(9, over)] });
      const before = JSON.stringify(w.jobs);
      const r = await run(w, apply);
      expect(r).toMatchObject({ ok: true, changed: 0 });
      expect(r.line).toBe(`GO — nothing to do, nothing changed: this tenant has an alert sweep of its own, which is NOT as this script would write it (${said}). It is left exactly as it is; whether it runs is node scripts/tenantAlertReadiness.js's question.`);
      expect(writes(w)).toEqual([]);
      expect(w.held).toEqual([]);
      expect(JSON.stringify(w.jobs)).toBe(before);
    }
  });

  test('two sweeps, and a running one: nothing is written beside either', async () => {
    const two = world({ jobs: [job(9), job(12, { active: 0 })] });
    expect((await run(two, true)).line).toBe('GO — nothing to do, nothing changed: this tenant has an alert sweep of its own, which is NOT as this script would write it (there are 2 of them (jobs 9, 12) | job 12: it is paused (active 0)). It is left exactly as it is; whether it runs is node scripts/tenantAlertReadiness.js\'s question.');
    expect(writes(two)).toEqual([]);
    // a sweep the job pass has claimed this minute is `running`: that is the seeded shape, not a difference
    const running = world({ jobs: [job(9, { status: 'running' })] });
    expect((await run(running, true)).line).toBe('GO — nothing to do: this tenant has its alert sweep (job 9, */15 * * * *, active).');
    expect(seed.LIVE_STATUS).toEqual(['pending', 'running']);
  });

  test.each([
    ['under the sweep\'s name', { name: 'Error Alert Sweep', data: { type: 'webhook', url: 'https://hook.example.test/x' } }],
    ['under this script\'s key', { name: 'x', idempotency_key: 'run_error_sweep', data: { type: 'internal_function', function_name: 'something_else' } }],
    ['naming the function inside other data', { name: 'x', data: { type: 'custom_code', code: "call('run_error_sweep')" } }],
  ])('a recurring row %s that is not the internal function: refused in both modes, nothing written', async (_, over) => {
    for (const apply of [false, true]) {
      const w = world({ jobs: [job(5, over)] });
      const r = await run(w, apply);
      expect(r).toMatchObject({ ok: false, changed: 0, line: 'NO-GO — 1 recurring job(s) name the alert sweep in a shape this script does not understand (job 5, above): writing a sweep beside it could mean two. Look at that row; nothing was changed.' });
      expect(writes(w)).toEqual([]);
    }
  });

  test('… and refused even when a real sweep stands beside it; a one-time run is said and not counted', async () => {
    const both = world({ jobs: [job(9), job(10, { data: { type: 'webhook' } }), job(11, { data: { type: 'webhook' } })] });
    expect((await run(both, true)).line).toBe('NO-GO — 2 recurring job(s) name the alert sweep in a shape this script does not understand (job 10, 11, above): writing a sweep beside them could mean two. Look at those rows; nothing was changed.');
    const once = world({ jobs: [job(3, { type: 'one_time', status: 'completed' })] });
    const r = await run(once, true);
    expect(r).toMatchObject({ ok: true, changed: 1 });
    expect(r.lines).toContain('  = job 3 names the sweep and is not recurring (type one_time, status completed) — a one-time run, not counted');
    expect(once.jobs.map((j) => [j.id, j.type])).toEqual([[3, 'one_time'], [41, 'recurring']]);
  });

  test('a sweep that appears between the CHECK and the lock is found by the second read: nothing is written beside it', async () => {
    const w = world({ onLock: (x) => { x.jobs.push(job(77)); } });
    const r = await run(w, true);
    expect(r).toMatchObject({ ok: false, changed: 0, line: 'NO-GO — a job that names the alert sweep appeared while this ran (job 77). Nothing was written; rerun node scripts/tenantAlertSweepSeed.js to read it.' });
    expect(writes(w)).toEqual([]);
    expect(w.released).toEqual(w.held);
  });

  test('the lock not got, the INSERT refused, the row not reading back: each a NO-GO that says what is true, the lock released', async () => {
    const busy = world({ lock: 0 });
    expect(await run(busy, true)).toMatchObject({ ok: false, changed: 0, line: 'NO-GO — another run holds this schema\'s seed lock. Nothing was changed; rerun node scripts/tenantAlertSweepSeed.js --apply.' });
    expect(writes(busy)).toEqual([]);
    expect(busy.released).toEqual([]);                             // never got: nothing of its own to release

    const refused = world({ insertThrows: 'ER_LOCK_WAIT_TIMEOUT' });
    expect(await run(refused, true)).toMatchObject({ ok: false, changed: 0, line: 'NO-GO — not written (ER_LOCK_WAIT_TIMEOUT: Lock wait timeout exceeded; try restarting transaction). Nothing was changed.' });
    expect(refused.released).toEqual(refused.held);

    for (const spoil of [(row) => ({ ...row, recurrence_rule: '*/15 * * *' }), (row) => ({ ...row, active: 0 }), (row) => ({ ...row, id: row.id + 1 }), (row) => ({ ...row, max_attempts: 3 }), (row) => ({ ...row, backoff_seconds: 30 }),
      (row) => ({ ...row, name: 'Error Alert Swee' }), (row) => ({ ...row, data: '{"type": "webhook", "x": "run_error_sweep"}' })]) {
      const w = world({ onInsert: spoil });
      const r = await run(w, true);
      expect([String(spoil), r.ok, r.changed]).toEqual([String(spoil), false, 1]);
      expect(r.line).toMatch(/^NO-GO — scheduled job 41 was written and does not read back as the one alert sweep of this schema \(\d sweep row\(s\), \d not understood\)\. Look at scheduled_jobs rows whose data names run_error_sweep; this script changes no row\.$/);
      expect(w.released).toEqual(w.held);
    }
  });

  test('no database selected, or no scheduled_jobs table: nothing is read further', async () => {
    const none = world({ db: null });
    expect(await run(none, true)).toMatchObject({ ok: false, line: 'NO-GO — no database is selected (env `database`). Nothing was changed.' });
    expect(none.sent.some((s) => /scheduled_jobs/.test(s.sql))).toBe(false);
    const bare = world({ hasJobs: false });
    expect(await run(bare, true)).toMatchObject({ ok: false, line: 'NO-GO — this schema has no `scheduled_jobs` table: a missed migration, which is the drift check\'s finding. Nothing was changed.' });
    expect(bare.sent.some((s) => /FROM scheduled_jobs/.test(s.sql))).toBe(false);
  });
});

describe('the tenant runner and the two scripts', () => {
  test('the seed is a migration script the runner takes; the readiness check is not one, by design', () => {
    expect([M.takesSchemaFromEnv(SEED_SRC), M.readsPortFromEnv(SEED_SRC), M.hasApplyMode(SEED_SRC), M.usesAppModules(SEED_SRC)]).toEqual([true, true, true, false]);
    expect(M.resolveScript('scripts/tenantAlertSweepSeed.js', { root: ROOT })).toMatchObject({ rel: 'scripts/tenantAlertSweepSeed.js' });
    // no --apply anywhere in the readiness check: the runner refuses a script without one, and nothing in it writes
    expect(M.hasApplyMode(READY_SRC)).toBe(false);
    expect(READY_SRC).not.toMatch(/\b(INSERT|UPDATE|DELETE|REPLACE|ALTER|DROP|CREATE|TRUNCATE|GRANT)\b\s+(INTO|FROM|TABLE|`|[a-z_]+ SET)/);
    expect(M.usesAppModules(READY_SRC)).toBe(false);
    expect(M.readsPortFromEnv(READY_SRC)).toBe(true);
  });
});

describe('scripts/tenantAlertReadiness.js', () => {
  const SENDER = 'alerts@sender.example.test';
  const TO = 'ops-one@inbox.example.test, second.person@other.example.test';
  const ago = (min) => new Date(NOW.getTime() - min * 60000);
  const ready = (over = {}) => world({
    jobs: [job(8)],
    settings: { alert_recipients: TO, alert_from_email: SENDER, alert_last_sweep_at: ago(7).toISOString(), firm_timezone: 'America/Chicago', app_url: 'https://acme.example.test', alert_critical_sms_to: '', ...(over.settings || {}) },
    senders: [{ email: SENDER, id: 3, provider: 'smtp', bulk_ok: 0, smtp_host: 'smtp.relay.example.test', smtp_port: 465, smtp_user: SENDER, from_name: 'Alerts', has_pass: 1, pass_encrypted: 1 }],
    log: [{ from_email: SENDER, message_id: '<a@relay.example.test>', to_email: 'ops-one@inbox.example.test', processed_at: ago(30) }],
    ...Object.fromEntries(Object.entries(over).filter(([k]) => k !== 'settings')),
  });
  const run = async (w, opts = {}) => { const lines = []; return { ...(await readiness.run(w.conn, { say: (l) => lines.push(l), now: NOW, ...opts })), lines }; };
  const failed = (r) => r.checks.filter((c) => c.required && !c.ok).map((c) => c.name);
  const textOf = (r, name) => r.checks.find((c) => c.name === name).text;

  test('everything in place: GO, eight required checks, four notes — reads only, each with a time limit, and never the password column', async () => {
    const w = ready();
    const r = await run(w);
    expect(r).toMatchObject({ ok: true, line: 'GO — tenant 7 (acme) can deliver alert mail: 8 of 8 required checks hold. Nothing was changed.' });
    expect(r.checks.filter((c) => c.required).map((c) => [c.name, c.ok])).toEqual([
      ['the tables', true], ['the sweep is scheduled', true], ['the sweep is healthy', true], ['recipients', true], ['the sender is named', true], ['the sender can send', true], ['a send was accepted', true], ['the time zone', true]]);
    expect(r.checks.filter((c) => !c.required).map((c) => c.name)).toEqual(['links', 'buttons', 'SMS fallback', 'waiting']);
    expect(r.lines).toEqual(expect.arrayContaining([
      '  ✓ the sweep is scheduled: job 8, */15 * * * *, active, next run ahead',
      '  ✓ the sweep is healthy: the last clean sweep was 7 minute(s) ago',
      '  ✓ recipients: 2: o***@inbox.example.test, s***@other.example.test',
      '  ✓ the sender is named: a***@sender.example.test (setting alert_from_email)',
      '  ✓ the sender can send: sender 3: plain SMTP, host, port, user and display name set, password stored encrypted',
      '  ✓ a send was accepted: the relay accepted the latest send from a***@sender.example.test (to o***@inbox.example.test)',
      '  ✓ the time zone: America/Chicago',
      '  note — SMS fallback: not set up — when the mail fails nothing texts; a critical goes to the last-resort webhook only',
      '  note — waiting: no error or critical alert is waiting to be mailed',
    ]));
    expect(w.sent.filter((s) => !/^SELECT /.test(s.sql))).toEqual([]);
    expect(w.sent.filter((s) => s.timeout !== 30000)).toEqual([]);
    // the password: asked of the engine as two yes/no answers, the column itself never brought back
    const senderSql = w.sent.find((s) => /FROM email_credentials/.test(s.sql)).sql;
    expect(senderSql.match(/smtp_pass/g)).toHaveLength(3);
    expect(senderSql).toContain("(smtp_pass IS NOT NULL AND smtp_pass <> '') AS has_pass, (LEFT(smtp_pass, ?) = ?) AS pass_encrypted");
    expect(w.sent.find((s) => /FROM email_credentials/.test(s.sql)).values).toEqual([6, 'ENCv1:', SENDER]);
    // nothing printed holds a whole address
    const text = r.lines.join('\n');
    for (const whole of [SENDER, 'ops-one@', 'second.person@']) expect(text).not.toContain(whole);
  });

  test('mask: the first letter and the domain, and never a guess about something that is not an address', () => {
    expect(readiness.mask('alerts@sender.example.test')).toBe('a***@sender.example.test');
    expect(readiness.mask('  X@y.example.test ')).toBe('X***@y.example.test');
    for (const [raw, n] of [['no-at-sign', 10], ['@lead.example.test', 18], ['trail@', 6], ['a b@c.example.test', 18], ['', 0], [null, 0], ['two@x.example.test,three@x.example.test', 39]]) {
      expect(readiness.mask(raw)).toBe(`(${n} characters, not an address)`);
    }
  });

  test.each([
    ['no sweep', { jobs: [] }, 'no recurring job runs run_error_sweep — seed it: node scripts/tenants.js migrate scripts/tenantAlertSweepSeed.js --apply'],
    ['two sweeps', { jobs: [job(8), job(9)] }, '2 recurring jobs run run_error_sweep (jobs 8, 9) — every digest would be built twice'],
    ['a row not understood', { jobs: [job(8), job(9, { data: { type: 'webhook' } })] }, '1 recurring job(s) name the sweep in a shape that is not understood (job 9)'],
    ['paused', { jobs: [job(8, { active: 0 })] }, 'job 8 is paused — it does not run'],
    ['finished', { jobs: [job(8, { status: 'completed' })] }, 'job 8 is status completed — it does not run'],
    ['overdue by more than the hour', { jobs: [job(8, { scheduled_time: new Date(NOW.getTime() - 61 * 60000) })] }, 'job 8 has been due for 61 minutes and nothing ran it — the job pass is not reaching this tenant (is it active?)'],
    ['a due time that is not one', { jobs: [job(8, { scheduled_time: 'never' })] }, 'job 8 has no readable due time'],
  ])('the sweep is scheduled — %s: ✗', async (_, over, text) => {
    const r = await run(ready(over));
    expect(failed(r)).toEqual(['the sweep is scheduled']);
    expect(textOf(r, 'the sweep is scheduled')).toBe(text);
    expect(r.line).toBe('NO-GO — tenant 7 (acme) cannot deliver alert mail yet: 1 of 8 required checks fail (the sweep is scheduled). Nothing was changed.');
  });

  test('the sweep is scheduled — due within the hour (the job pass is a minute away), also as the text a driver may hand back, and running', async () => {
    expect(textOf(await run(ready({ jobs: [job(8, { scheduled_time: new Date(NOW.getTime() - 60 * 60000) })] })), 'the sweep is scheduled')).toBe('job 8, */15 * * * *, active, due 60 min ago');
    expect(textOf(await run(ready({ jobs: [job(8, { scheduled_time: '2026-12-30 11:58:00', status: 'running' })] })), 'the sweep is scheduled')).toBe('job 8, */15 * * * *, active, due 2 min ago');
  });

  test.each([
    ['never written', undefined, 'alert_last_sweep_at was never written — no sweep has finished cleanly on this tenant yet'],
    ['blank', '  ', 'alert_last_sweep_at was never written — no sweep has finished cleanly on this tenant yet'],
    ['not a time', 'yesterday-ish', 'alert_last_sweep_at is not a time'],
    ['46 minutes old', new Date(NOW.getTime() - 46 * 60000).toISOString(), 'the last clean sweep was 46 minutes ago (more than 45) — it is not running, a scan fails, or a digest failed or is held'],
    ['from the future', new Date(NOW.getTime() + 6 * 60000).toISOString(), 'alert_last_sweep_at is 6 minutes in the future'],
  ])('the sweep is healthy — %s: ✗', async (_, value, text) => {
    const r = await run(ready({ settings: { alert_last_sweep_at: value } }));
    expect(failed(r)).toEqual(['the sweep is healthy']);
    expect(textOf(r, 'the sweep is healthy')).toBe(text);
  });

  test('the sweep is healthy — 45 minutes is still inside, and a clock a few minutes apart is not a fault', async () => {
    expect((await run(ready({ settings: { alert_last_sweep_at: ago(45).toISOString() } }))).ok).toBe(true);
    const r = await run(ready({ settings: { alert_last_sweep_at: ago(-5).toISOString() } }));
    expect([r.ok, textOf(r, 'the sweep is healthy')]).toEqual([true, 'the last clean sweep was 0 minute(s) ago']);
  });

  test.each([
    ['blank', '', 'alert_recipients is blank — alerts are recorded and nobody is mailed'],
    ['only commas', ' , ,', 'alert_recipients is blank — alerts are recorded and nobody is mailed'],
    ['one entry that is not an address', 'ops@inbox.example.test, the office', '1 of 2 entries of alert_recipients is not shaped like an address'],
    ['two that are not', 'a b@x.example.test,<c@x.example.test>,ok@x.example.test', '2 of 3 entries of alert_recipients are not shaped like an address'],
  ])('recipients — %s: ✗, and no entry is printed', async (_, value, text) => {
    const r = await run(ready({ settings: { alert_recipients: value } }));
    expect(failed(r)).toEqual(['recipients']);
    expect(textOf(r, 'recipients')).toBe(text);
    expect(r.lines.join('\n')).not.toMatch(/the office|a b@|<c@/);
  });

  test('the sender is named — by alert_from_email, else by the tenant\'s own email_automations ROW; the environment is not asked', async () => {
    const saved = process.env.AUTO_EMAIL;
    process.env.AUTO_EMAIL = SENDER;
    try {
      const none = await run(ready({ settings: { alert_from_email: '' } }));
      expect(failed(none)).toEqual(['the sender is named', 'the sender can send', 'a send was accepted']);
      expect(textOf(none, 'the sender is named')).toBe('alert_from_email is blank and there is no email_automations row — the environment\'s AUTO_EMAIL answers for the environment-wired tenant only');
      expect([textOf(none, 'the sender can send'), textOf(none, 'a send was accepted')]).toEqual(['not asked — no sender is named', 'not asked — the sender cannot send']);
      expect(none.line).toBe('NO-GO — tenant 7 (acme) cannot deliver alert mail yet: 3 of 8 required checks fail (the sender is named; the sender can send; a send was accepted). Nothing was changed.');
      // nothing was asked of the sender table or the log for a sender nobody named
      const w = ready({ settings: { alert_from_email: '' } });
      await run(w);
      expect(w.sent.filter((s) => /email_credentials|email_log/.test(s.sql))).toEqual([]);
    } finally { if (saved === undefined) delete process.env.AUTO_EMAIL; else process.env.AUTO_EMAIL = saved; }
    const auto = await run(ready({ settings: { alert_from_email: ' ', email_automations: SENDER } }));
    expect([auto.ok, textOf(auto, 'the sender is named')]).toEqual([true, 'a***@sender.example.test (setting email_automations)']);
    const both = await run(ready({ settings: { email_automations: 'other@sender.example.test' } }));
    expect(textOf(both, 'the sender is named')).toBe('a***@sender.example.test (setting alert_from_email)');
    const bad = await run(ready({ settings: { alert_from_email: 'Alerts <alerts@sender.example.test>' } }));
    expect([failed(bad)[0], textOf(bad, 'the sender is named')]).toEqual(['the sender is named', 'alert_from_email is not shaped like one address']);
  });

  const sender = (over) => [{ email: 'alerts@sender.example.test', id: 3, provider: 'smtp', bulk_ok: 0, smtp_host: 'smtp.relay.example.test', smtp_port: 465, smtp_user: 'alerts@sender.example.test', from_name: 'Alerts', has_pass: 1, pass_encrypted: 1, ...over }];
  test.each([
    ['no row', [], 'no sender is stored under a***@sender.example.test (Admin → Channels → Senders) — a send fails with "No credentials found for sender"'],
    ['two rows', [...sender({}), ...sender({ id: 4 })], '2 senders are stored under a***@sender.example.test'],
    ['a marketing sender', sender({ bulk_ok: 1 }), 'sender 3: it is a marketing (bulk) sender, which no alert may leave through'],
    ['a Gmail sender', sender({ provider: 'gmail', smtp_host: '', smtp_port: 0, smtp_user: '', has_pass: 0, pass_encrypted: 0 }), 'sender 3: its provider is gmail, not smtp — the alert path must not depend on Connections'],
    ['no host, port or user', sender({ smtp_host: ' ', smtp_port: 0, smtp_user: null }), 'sender 3: no SMTP host; no SMTP port; no SMTP user'],
    ['no password', sender({ has_pass: 0, pass_encrypted: 0 }), 'sender 3: no password is stored'],
    ['a password in plain text', sender({ pass_encrypted: 0 }), 'sender 3: its password is not stored encrypted (the sender refuses to send)'],
    ['no display name', sender({ from_name: '' }), 'sender 3: no display name'],
  ])('the sender can send — %s: ✗, and the log is not asked', async (_, senders, text) => {
    const w = ready({ senders });
    const r = await run(w);
    expect(failed(r)).toEqual(['the sender can send', 'a send was accepted']);
    expect(textOf(r, 'the sender can send')).toBe(text);
    expect(w.sent.filter((s) => /email_log/.test(s.sql))).toEqual([]);
  });

  test('a send was accepted — the LATEST row of that sender decides: none, a failed one after a good one, a good one after a failed one', async () => {
    const good = { from_email: SENDER, message_id: '<b@relay.example.test>', to_email: TO, processed_at: ago(3) };
    const bad = { from_email: SENDER, message_id: 'FAILED-1798600000000', to_email: TO, processed_at: ago(2) };
    const other = { from_email: 'someone@else.example.test', message_id: '<c@relay.example.test>', to_email: TO, processed_at: ago(1) };
    const never = await run(ready({ log: [other] }));
    expect([failed(never), textOf(never, 'a send was accepted')]).toEqual([['a send was accepted'], 'nothing has been sent from a***@sender.example.test yet — press Test on the sender (Admin → Channels → Senders)']);
    const lastFailed = await run(ready({ log: [good, bad, other] }));
    expect([failed(lastFailed), textOf(lastFailed, 'a send was accepted')]).toEqual([['a send was accepted'], 'the latest send from a***@sender.example.test FAILED — the reason is in that email_log row\'s delivery_info; press Test on the sender after fixing it']);
    const lastGood = await run(ready({ log: [bad, good] }));
    expect([lastGood.ok, textOf(lastGood, 'a send was accepted')]).toEqual([true, 'the relay accepted the latest send from a***@sender.example.test (to o***@inbox.example.test, s***@other.example.test)']);
  });

  test('the time zone — blank or unknown: ✗ (a tenant that is not the wired one has its digest held without it)', async () => {
    const blank = await run(ready({ settings: { firm_timezone: '' } }));
    expect([failed(blank), textOf(blank, 'the time zone')]).toEqual([['the time zone'], 'firm_timezone is blank — a tenant other than the environment-wired one has its digest HELD without it']);
    const odd = await run(ready({ settings: { firm_timezone: 'Mars/Olympus_Mons' } }));
    expect([failed(odd), textOf(odd, 'the time zone')]).toEqual([['the time zone'], 'firm_timezone is not a zone this runtime knows']);
    expect([readiness.zoneKnown('America/Detroit'), readiness.zoneKnown('UTC'), readiness.zoneKnown(''), readiness.zoneKnown(null), readiness.zoneKnown('Nowhere/None')]).toEqual([true, true, false, false, false]);
  });

  test('the notes say what they see and decide nothing', async () => {
    const r = await run(ready({
      su: 0, open: { n: 3, oldest: new Date('2026-12-29T08:00:00Z') },
      settings: { app_url: '', alert_critical_sms_to: '+12485550100', sms_default_from: '+12485550199' },
    }));
    expect(r.ok).toBe(true);
    expect(r.lines).toEqual(expect.arrayContaining([
      '  note — links: app_url is blank — the mail carries no link and no buttons',
      '  note — buttons: no enabled superuser — the mail goes without Acknowledge / Resolve buttons',
      '  note — SMS fallback: a number to text and a line to text from are set',
      '  note — waiting: 3 error/critical alert(s) not mailed yet, the oldest from 2026-12-29T08:00:00.000Z (a group mailed in the last hours waits out its cooldown)',
    ]));
    // a number to text with no line to text from is not a fallback
    const half = await run(ready({ settings: { alert_critical_sms_to: '+12485550100' } }));
    expect(half.lines).toContain('  note — SMS fallback: not set up — when the mail fails nothing texts; a critical goes to the last-resort webhook only');
    const good = await run(ready({ su: 2 }));
    expect(good.lines).toEqual(expect.arrayContaining(['  note — links: app_url is set — the mail links to the run and its buttons have a host', '  note — buttons: 2 enabled superuser(s) — Acknowledge / Resolve buttons can be minted']));
  });

  test('whose schema: the registry names the tenant; unreadable, unknown or doubled, the schema\'s name stands in and nothing else changes', async () => {
    const unread = await run(ready({ registryThrows: 'ER_TABLEACCESS_DENIED_ERROR' }));
    expect(unread).toMatchObject({ ok: true, line: 'GO — the tenant of schema acme_db can deliver alert mail: 8 of 8 required checks hold. Nothing was changed.' });
    expect(unread.lines).toContain('the registry yc_master could not be read (ER_TABLEACCESS_DENIED_ERROR) — the tenant is named by its schema below');
    const unknown = await run(ready({ registry: [] }));
    expect(unknown.line).toMatch(/^GO — the tenant of schema acme_db can deliver/);
    expect(unknown.lines).toContain('the registry yc_master holds 0 tenants for this schema, not one — it is named by its schema below');
    // a registry name that is not a plain identifier is never put into a statement
    const w = ready();
    const odd = await run(w, { masterDb: 'yc_master`; DROP' });
    expect(odd.line).toMatch(/^GO — the tenant of schema acme_db can deliver/);
    expect(w.sent.filter((s) => /tenants/.test(s.sql))).toEqual([]);
    const named = ready();
    await run(named, { masterDb: 'other_registry' });
    expect(named.sent.find((s) => /tenants/.test(s.sql)).sql).toBe('SELECT id, slug FROM `other_registry`.`tenants` WHERE db_name = ?');
  });

  test('no database, or a schema without the tables: answered at once, nothing else read', async () => {
    const none = await run(ready({ db: null }));
    expect(none).toMatchObject({ ok: false, line: 'NO-GO — no database is selected (--database <schema>, or env `database`). Nothing was read.' });
    const w = ready({ tables: readiness.TABLES.filter((t) => t !== 'email_log' && t !== 'alert_state') });
    const r = await run(w);
    expect(r).toMatchObject({ ok: false, line: 'NO-GO — tenant 7 (acme) cannot deliver alert mail: its schema lacks a table the alert path reads (above) — a missed migration. Nothing else was read.' });
    expect(textOf(r, 'the tables')).toBe('this schema has no `alert_state`, `email_log`');
    expect(w.sent.filter((s) => /app_settings|scheduled_jobs WHERE|email_credentials/.test(s.sql))).toEqual([]);
  });

  test('everything missing at once, as on a tenant just provisioned: six of eight, in order', async () => {
    const r = await run(world({ settings: { firm_timezone: 'America/Chicago', app_url: 'https://acme.example.test', alert_recipients: '', alert_from_email: '' } }));
    expect(r.line).toBe('NO-GO — tenant 7 (acme) cannot deliver alert mail yet: 6 of 8 required checks fail (the sweep is scheduled; the sweep is healthy; recipients; the sender is named; the sender can send; a send was accepted). Nothing was changed.');
  });
});
