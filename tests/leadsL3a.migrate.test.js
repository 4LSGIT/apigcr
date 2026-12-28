/**
 * Leads L3a — scripts/leadsL3aMigrate.js, against a scripted connection.
 *
 * What a mock CAN show: the statements the script would run and in what
 * order, that CHECK sends no CREATE, that --apply creates only what is absent
 * and resumes where a failed run stopped, that a table of another shape stops
 * the run before the first write, the arguments it takes, and that the
 * migration file holds the script's own statements. The stand-in "creates" a
 * table by READING the CREATE text it was sent (its own small reader, below —
 * not the script's shape list), so a statement that does not say what the
 * script then expects to read back fails here. That MySQL accepts the
 * statements and reads them back as written is the twin's:
 * tests/leadsL3a.mysql.test.js.
 *
 * Run:  npx jest tests/leadsL3a.migrate.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const M = require('../scripts/leadsL3aMigrate');

const GC = 'utf8mb4_general_ci';
const unq = (s) => s.replace(/''/g, "'");

/** One CREATE TABLE statement of the script's shape → what information_schema would say of the table. */
function readCreate(sql) {
  const lines = sql.split('\n');
  const head = /^CREATE TABLE (\w+) \($/.exec(lines[0]);
  const tail = /^\) ENGINE=InnoDB COMMENT='(.*)'$/.exec(lines[lines.length - 1]);
  if (!head || !tail) throw new Error('not a CREATE TABLE of the expected shape');
  const t = { name: head[1], coll: GC, engine: 'InnoDB', comment: unq(tail[1]), columns: [], indexes: [] };
  for (const raw of lines.slice(1, -1)) {
    const line = raw.replace(/,$/, '');
    let m;
    if ((m = /^  PRIMARY KEY \((.+)\)$/.exec(line))) { m[1].split(', ').forEach((col) => t.indexes.push({ name: 'PRIMARY', col, nonUnique: 0 })); continue; }
    if ((m = /^  (UNIQUE KEY|KEY) (\w+) \((.+)\)$/.exec(line))) { m[3].split(', ').forEach((col) => t.indexes.push({ name: m[2], col, nonUnique: m[1] === 'KEY' ? 1 : 0 })); continue; }
    m = /^  (\w+) ((?:bigint|int) unsigned|\w+(?:\(\d+\))?)( CHARACTER SET utf8mb4 COLLATE (\w+))?( NOT NULL)?( AUTO_INCREMENT| DEFAULT NULL| DEFAULT CURRENT_TIMESTAMP)?(?: COMMENT '(.*)')?$/.exec(line);
    if (!m) throw new Error('unread column line: ' + line);
    const textual = /^(varchar|char)\b/.test(m[2]);
    t.columns.push({
      name: m[1], type: m[2], nullable: m[5] ? 'NO' : 'YES',
      dflt: m[6] === ' DEFAULT CURRENT_TIMESTAMP' ? 'CURRENT_TIMESTAMP' : null,
      coll: m[4] || (textual ? GC : null),
      extra: m[6] === ' AUTO_INCREMENT' ? 'auto_increment' : m[6] === ' DEFAULT CURRENT_TIMESTAMP' ? 'DEFAULT_GENERATED' : '',
      comment: m[7] ? unq(m[7]) : '',
    });
  }
  return t;
}
const BUILT = () => Object.fromEntries(M.CREATES.map((s) => { const t = readCreate(s); return [t.name, t]; }));

/** A connection over a set of present tables; a CREATE adds exactly what its text says. */
function fakeConn({ present = {}, dbColl = GC, failOn = null, mangle = null } = {}) {
  const tables = JSON.parse(JSON.stringify(present));
  const sent = [];
  return {
    tables, sent,
    query: async (sql, params = []) => {
      const flat = String(sql).replace(/\s+/g, ' ').trim();
      sent.push(flat);
      if (/^SET SESSION /.test(flat)) return [{}];
      if (/^SELECT CURRENT_USER\(\)/.test(flat)) return [[{ cu: 'root@localhost', db: 'x_test', v: '8.4.0' }]];
      if (/^SELECT @@collation_database/.test(flat)) return [[{ coll: dbColl }]];
      const t = tables[params[0]];
      if (/FROM information_schema\.TABLES/.test(flat)) return [t ? [{ coll: t.coll, comment: t.comment, engine: t.engine }] : []];
      if (/FROM information_schema\.COLUMNS/.test(flat)) return [t ? t.columns : []];
      if (/FROM information_schema\.STATISTICS/.test(flat)) return [t ? t.indexes : []];
      if (/FROM information_schema\.KEY_COLUMN_USAGE|REFERENTIAL_CONSTRAINTS/.test(flat)) return [t && t.fks ? t.fks : []];
      if (/^CREATE TABLE /.test(flat)) {
        const made = readCreate(String(sql));
        if (failOn === made.name) { const e = new Error('CREATE command denied to user'); e.code = 'ER_TABLEACCESS_DENIED_ERROR'; throw e; }
        if (tables[made.name]) throw new Error(`Table '${made.name}' already exists`);
        if (mangle === made.name) made.columns[1].comment = '';          // a server that took the CREATE and stored something else
        tables[made.name] = made;
        return [{}];
      }
      throw new Error('unscripted statement: ' + flat);
    },
  };
}
const run = async (conn, apply, self) => { const out = []; const r = await M.run(conn, { apply, say: (l) => out.push(l), ...(self ? { self } : {}) }); return { ...r, out: out.join('\n') }; };
const creates = (conn) => conn.sent.filter((s) => /^CREATE/.test(s)).map((s) => /^CREATE TABLE (\w+)/.exec(s)[1]);
const SELF = 'node scripts/leadsL3aMigrate.js';

describe('the two statements', () => {
  test('what they are: page_visits and page_visit_salts, column by column', () => {
    expect(M.TABLES.map((t) => t.table)).toEqual(['page_visits', 'page_visit_salts']);
    const [visits, salts] = M.TABLES;
    expect(visits.columns.map((c) => [c.name, c.type, !!c.notNull])).toEqual([
      ['id', 'bigint unsigned', true],
      ['token', 'char(22)', true],
      ['kind', 'varchar(20)', true],
      ['target_id', 'int unsigned', true],
      ['host', 'varchar(255)', false],
      ['visited_at', 'datetime', true],
      ['src', 'varchar(30)', false],
      ['utm_source', 'varchar(64)', false],
      ['utm_medium', 'varchar(64)', false],
      ['utm_campaign', 'varchar(64)', false],
      ['ref_host', 'varchar(255)', false],
      ['ad', 'varchar(20)', false],
      ['visitor_day_hash', 'char(16)', false],
      ['appt_id', 'int', false],
    ]);
    expect(salts.columns.map((c) => [c.name, c.type, !!c.notNull])).toEqual([
      ['day', 'date', true], ['salt', 'binary(32)', true], ['created_at', 'datetime', true],
    ]);
    expect(visits.primary).toEqual(['id']);
    expect(salts.primary).toEqual(['day']);
    expect(visits.keys).toEqual([
      { name: 'uk_page_visits_token', cols: ['token'], unique: true },
      { name: 'idx_page_visits_target', cols: ['kind', 'target_id', 'visited_at'], unique: false },
      { name: 'idx_page_visits_visited', cols: ['visited_at'], unique: false },
    ]);
    expect(M.CREATES).toEqual(M.TABLES.map(M.createSql));
  });

  test('ONE column is utf8mb4_bin — the token — and no statement names a default charset or a foreign key', () => {
    const bin = M.TABLES.flatMap((t) => t.columns.filter((c) => c.coll).map((c) => [t.table, c.name, c.coll]));
    expect(bin).toEqual([['page_visits', 'token', 'utf8mb4_bin']]);
    for (const s of M.CREATES) {
      expect(s).not.toMatch(/DEFAULT CHARSET|FOREIGN KEY|REFERENCES/);
      expect((s.match(/COLLATE/g) || []).length).toBe(s.includes('page_visits (') ? 1 : 0);
    }
    expect(M.CREATES[0]).toContain("token char(22) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL COMMENT '");
  });

  test('the privacy contract is in the schema: no column for an address, a user agent or a URL, and the comments say so', () => {
    const names = M.TABLES[0].columns.map((c) => c.name);
    for (const n of names) expect([n, /ip|addr|agent|ua|url|query|gclid|fbclid|contact|referrer$/i.test(n)]).toEqual([n, false]);
    expect(M.TABLES[0].comment).toContain('PRIVACY CONTRACT: no IP address, no user agent, no full URL, no query string, no click id, no contact');
    const col = (n) => M.TABLES[0].columns.find((c) => c.name === n).comment;
    expect(col('ref_host')).toContain('never its path or query');
    expect(col('ad')).toContain('the click id itself is never sent or stored');
    expect(col('visitor_day_hash')).toContain('Neither input is stored');
    expect(col('token')).toContain('_bin: case-sensitive');
    expect(M.TABLES[1].comment).toContain('Sensitive tier (lib/sqlGuard.js)');
    expect(require('../lib/sqlGuard').SENSITIVE_TABLES).toContain('page_visit_salts');
    expect(require('../lib/sqlGuard').SECRET_TABLES).not.toContain('page_visit_salts');
  });

  test('the widths are the code\'s: every value the code may store fits its column', () => {
    const PV = require('../lib/pageVisit');
    const svc = require('../services/pageVisitService');
    const type = (n) => M.TABLES[0].columns.find((c) => c.name === n).type;
    for (const k of PV.KINDS) expect(k.length).toBeLessThanOrEqual(20);
    for (const n of ['utm_source', 'utm_medium', 'utm_campaign']) expect(type(n)).toBe(`varchar(${PV.UTM_MAX})`);
    expect(PV.HOST_MAX).toBeLessThanOrEqual(255);
    expect(type('visitor_day_hash')).toBe(`char(${svc.HASH_CHARS})`);
    expect(type('token')).toBe(`char(${require('../lib/token').generateToken().length})`);
    expect(type('src')).toBe('varchar(30)');
    expect(require('../lib/bookingSrc').normalizeSrcTag('a' + 'b'.repeat(29))).toHaveLength(30);
    expect(require('../lib/bookingSrc').normalizeSrcTag('a' + 'b'.repeat(30))).toBeNull();
    for (const a of ['google', 'facebook']) expect(a.length).toBeLessThanOrEqual(20);
  });

  test('every comment fits MySQL\'s limits', () => {
    for (const t of M.TABLES) {
      expect(t.comment.length).toBeLessThanOrEqual(2048);
      for (const c of t.columns) expect([c.name, (c.comment || '').length <= 1024]).toEqual([c.name, true]);
    }
  });

  test('ref/migrations/2026-12-28_leads_l3a_page_visits.sql holds the script\'s statements, byte for byte, and nothing else that runs', () => {
    const body = fs.readFileSync(path.join(__dirname, '..', 'ref', 'migrations', '2026-12-28_leads_l3a_page_visits.sql'), 'utf8');
    const live = body.split('\n').filter((l) => !/^\s*--/.test(l)).join('\n');
    expect(live).toBe(M.CREATES.map((s) => s + ';').join('\n') + '\n');
  });
});

describe('CHECK (no --apply)', () => {
  test('neither table there: the plan of two is printed, GO, and no CREATE was sent', async () => {
    const conn = fakeConn();
    const r = await run(conn, false);
    expect([r.ok, r.created, r.line]).toEqual([true, [], `GO — CHECK passed, nothing written. Next: ${SELF} --apply`]);
    expect(r.out).toContain('Plan (2 statements):');
    for (const s of M.CREATES) expect(r.out).toContain(s + ';');
    expect(r.out).toContain('page_visits: absent — to do: create');
    expect(r.out).toContain('page_visit_salts: absent — to do: create');
    expect(creates(conn)).toEqual([]);
    expect(conn.tables).toEqual({});
  });

  test('both there as written: GO, nothing to apply — with and without --apply, and no CREATE either way', async () => {
    for (const apply of [false, true]) {
      const conn = fakeConn({ present: BUILT() });
      const r = await run(conn, apply);
      expect([r.ok, r.created]).toEqual([true, []]);
      expect(r.line).toBe('GO — both tables are in place as expected; nothing to apply. Next: the same on every other tenant schema (--database <schema>), then land + deploy leads L3a.');
      expect(creates(conn)).toEqual([]);
    }
  });

  test('one there: the plan is the other one alone', async () => {
    const conn = fakeConn({ present: { page_visits: BUILT().page_visits } });
    const r = await run(conn, false);
    expect(r.ok).toBe(true);
    expect(r.out).toContain('Plan (1 statement):');
    expect(r.out).toContain(M.CREATES[1] + ';');
    expect(r.out).not.toContain(M.CREATES[0] + ';');
  });

  test('a database on another default collation is a NO-GO while a table is still to be made', async () => {
    const conn = fakeConn({ dbColl: 'utf8mb4_0900_ai_ci' });
    const r = await run(conn, true);
    expect([r.ok, r.created]).toEqual([false, []]);
    expect(r.out).toContain("this database's default collation is utf8mb4_0900_ai_ci, not utf8mb4_general_ci");
    expect(r.line).toBe('NO-GO — the database is not in a state this script expects (above). Nothing was changed.');
    expect(creates(conn)).toEqual([]);
  });

  test('--database: the next command names the schema', async () => {
    const r = await run(fakeConn(), false, `${SELF} --database firm_b`);
    expect(r.line).toBe(`GO — CHECK passed, nothing written. Next: ${SELF} --database firm_b --apply`);
  });
});

describe('a table of another shape stops the run before the first write', () => {
  const cases = [
    ['the token on the table\'s collation', (t) => { t.page_visits.columns[1].coll = GC; }, 'page_visits.token collation utf8mb4_general_ci, expected utf8mb4_bin'],
    ['a column missing', (t) => { t.page_visits.columns.pop(); }, 'page_visits columns are ('],
    ['a column of another type', (t) => { t.page_visits.columns[12].type = 'char(64)'; }, 'page_visits.visitor_day_hash is char(64), expected char(16)'],
    ['a nullable column made NOT NULL', (t) => { t.page_visits.columns[4].nullable = 'NO'; }, 'page_visits.host IS_NULLABLE NO, expected YES'],
    ['another comment', (t) => { t.page_visits.columns[10].comment = 'the referrer'; }, 'page_visits.ref_host comment differs'],
    ['another table comment', (t) => { t.page_visits.comment = ''; }, 'page_visits table comment differs'],
    ['the unique key not unique', (t) => { t.page_visits.indexes.find((i) => i.name === 'uk_page_visits_token').nonUnique = 1; }, 'index uk_page_visits_token is not unique, expected unique'],
    ['an index missing', (t) => { t.page_visits.indexes = t.page_visits.indexes.filter((i) => i.name !== 'idx_page_visits_visited'); }, 'index idx_page_visits_visited is missing'],
    ['an index over other columns', (t) => { t.page_visits.indexes = t.page_visits.indexes.filter((i) => !(i.name === 'idx_page_visits_target' && i.col === 'visited_at')); }, 'index idx_page_visits_target is (kind, target_id), expected (kind, target_id, visited_at)'],
    ['an extra index', (t) => { t.page_visits.indexes.push({ name: 'idx_extra', col: 'host', nonUnique: 1 }); }, 'unexpected index idx_extra'],
    ['a foreign key', (t) => { t.page_visits.fks = [{ name: 'fk_x', col: 'appt_id', refTable: 'appts', refCol: 'appt_id' }]; }, 'foreign keys are'],
    ['the salt as text', (t) => { t.page_visit_salts.columns[1].type = 'char(64)'; t.page_visit_salts.columns[1].coll = GC; }, 'page_visit_salts.salt is char(64), expected binary(32)'],
    ['another engine', (t) => { t.page_visit_salts.engine = 'MyISAM'; }, 'page_visit_salts engine MyISAM, expected InnoDB'],
  ];
  test.each(cases)('%s', async (_name, change, says) => {
    for (const only of [false, true]) {
      const present = BUILT();
      change(present);
      // `only`: the OTHER table is absent — a wrong table still stops the run before the absent one is made
      const wrong = says.startsWith('page_visit_salts') ? 'page_visit_salts' : 'page_visits';
      if (only) delete present[wrong === 'page_visits' ? 'page_visit_salts' : 'page_visits'];
      const conn = fakeConn({ present });
      const r = await run(conn, true);
      expect([r.ok, r.created]).toEqual([false, []]);
      expect(r.out).toContain(says);
      expect(r.line).toBe('NO-GO — a table is there with another shape (above); this script never alters a table. Nothing was changed.');
      expect(creates(conn)).toEqual([]);
      expect(conn.sent.some((s) => /^(ALTER|DROP)/.test(s))).toBe(false);
    }
  });
});

describe('--apply', () => {
  test('creates both, in order, verifies, and says what comes next; the session is set up first', async () => {
    const conn = fakeConn();
    const r = await run(conn, true);
    expect([r.ok, r.created]).toEqual([true, ['page_visits', 'page_visit_salts']]);
    expect(r.line).toBe('GO — migration applied. Next: the same on every other tenant schema (--database <schema>), then land + deploy leads L3a (any commit regenerates ref/database.sql).');
    expect(creates(conn)).toEqual(['page_visits', 'page_visit_salts']);
    expect(conn.sent.slice(0, 2)).toEqual(["SET SESSION time_zone = '+00:00'", 'SET SESSION lock_wait_timeout = 5']);
    expect(conn.tables).toEqual(BUILT());
    expect(r.out).toContain('✓ verified: both tables read back exactly as written');
  });

  test('run again: nothing to do, no CREATE', async () => {
    const conn = fakeConn();
    await run(conn, true);
    const before = conn.sent.length;
    const r = await run(conn, true);
    expect([r.ok, r.created]).toEqual([true, []]);
    expect(conn.sent.slice(before).some((s) => /^CREATE/.test(s))).toBe(false);
  });

  test('the first CREATE fails: NO-GO, nothing made; the second fails: the first is named, and the next run makes only the second', async () => {
    const a = fakeConn({ failOn: 'page_visits' });
    const ra = await run(a, true);
    expect([ra.ok, ra.created]).toEqual([false, []]);
    expect(ra.line).toBe(`NO-GO — CREATE TABLE page_visits failed: ER_TABLEACCESS_DENIED_ERROR CREATE command denied to user. A failed CREATE leaves nothing behind. Re-run ${SELF} (CHECK), then --apply: it creates only what is absent.`);
    expect(a.tables).toEqual({});

    const b = fakeConn({ failOn: 'page_visit_salts' });
    const rb = await run(b, true);
    expect([rb.ok, rb.created]).toEqual([false, ['page_visits']]);
    expect(rb.line).toContain('CREATE TABLE page_visit_salts failed');
    expect(rb.line).toContain('; already created: page_visits.');
    const c = fakeConn({ present: b.tables });
    const rc = await run(c, true);
    expect([rc.ok, rc.created]).toEqual([true, ['page_visit_salts']]);
    expect(creates(c)).toEqual(['page_visit_salts']);
  });

  test('a server that took the CREATE and stored something else: NO-GO, do not deploy', async () => {
    const conn = fakeConn({ mangle: 'page_visits' });
    const r = await run(conn, true);
    expect(r.ok).toBe(false);
    expect(r.out).toContain('page_visits.token comment differs');
    expect(r.line).toBe('NO-GO — the result does not verify (above). Paste this output to Claude; do not deploy.');
  });
});

describe('the script file', () => {
  test('parseArgs: nothing, --apply, --database <schema>, in either order; anything else is an error', () => {
    expect(M.parseArgs([])).toEqual({ apply: false, database: null });
    expect(M.parseArgs(['--apply'])).toEqual({ apply: true, database: null });
    expect(M.parseArgs(['--database', 'firm_b'])).toEqual({ apply: false, database: 'firm_b' });
    expect(M.parseArgs(['--apply', '--database', 'firm_b'])).toEqual({ apply: true, database: 'firm_b' });
    expect(M.parseArgs(['--database', 'firm_b', '--apply'])).toEqual({ apply: true, database: 'firm_b' });
    for (const bad of [['--aply'], ['--apply', '--apply'], ['--database'], ['--database', 'a b'], ['--database', 'a;b'], ['--database', 'a', '--database', 'b'], ['x'], ['--database', 'a`b']]) {
      expect([bad, typeof M.parseArgs(bad).error]).toEqual([bad, 'string']);
    }
  });

  test('an unknown flag is a NO-GO before anything connects', () => {
    for (const args of [['--aply'], ['--apply', '--apply'], ['--database']]) {
      const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'leadsL3aMigrate.js'), ...args],
        { encoding: 'utf8', timeout: 20000, env: { PATH: process.env.PATH } });
      expect([args, r.status]).toEqual([args, 1]);
      expect(r.stdout).toContain('NO-GO — pass nothing (CHECK), --apply, and optionally --database <schema>. Nothing was changed.');
    }
  });

  test('its header says what happens when the code deploys first — and that claim is the code\'s', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'leadsL3aMigrate.js'), 'utf8');
    expect(src).toContain('DEPLOY ORDER (SQL first)');
    expect(src).toContain('goes uncounted, and ONE warning alert a day (page_visit_write_failed)');
    const route = fs.readFileSync(path.join(__dirname, '..', 'routes', 'booking.js'), 'utf8');
    expect(route).toContain("kind: 'page_visit_write_failed', severity: 'warning'");
    expect(route).toContain('dedup_key: `page_visit_write_failed:${day}`');
  });
});
