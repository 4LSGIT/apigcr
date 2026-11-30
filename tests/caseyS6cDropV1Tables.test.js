/**
 * scripts/caseyS6cDropV1Tables.js — every path of run() over a scripted
 * connection (the script's own module is real; only the DB is a stand-in; the
 * archive is written to a real temp directory). The real-engine run is
 * tests/caseyS6c.mysql.test.js (gated) and the manager's CHECK.
 *
 * WHAT IS LOCKED
 *   - CHECK sends no SET / DROP / DELETE and says GO on a clean state;
 *   - --apply archives BEFORE dropping (every row of the three tables with
 *     each CREATE TABLE, the settings rows; mode 600; a timestamped name; an
 *     existing file is never overwritten — 'wx'), refuses an archive path
 *     inside the repo outside local/, refuses a short archive against a FRESH
 *     live count, then drops every standing table in ONE statement, deletes
 *     exactly the present keys, verifies, and a second run is a no-op GO;
 *   - a foreign key from outside, a trigger / view / routine / event naming a
 *     table or with an unreadable body, a stored definition naming one, a
 *     registry that did not load, a frozen key live in the registry, an
 *     unexpected settings key → NO-GO, nothing written;
 *   - a state change between CHECK and apply → NO-GO, nothing written;
 *   - every post-apply verification refuses (users count, a schema object,
 *     a table still standing, a short DELETE, the smoke's UPDATE);
 *   - the default archive home is the MAIN checkout's local/archive/ (git's
 *     common dir), even from a worktree — and when git cannot name it,
 *     --apply without --archive is a NO-GO, never a fallback to the worktree;
 *   - the GO line names the archive DIRECTORY and says to keep every file;
 *   - the frozen key list is exactly the 24 the registry retired at S6.
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const S = require('../scripts/caseyS6cDropV1Tables');

const ROOT = path.join(__dirname, '..');
const quiet = { log: () => {} };
const RETIRED = () => ({ kinds: Object.fromEntries(S.RETIRED_KEYS.map((k) => [k, 'retired'])), error: null });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 's6c-'));
const NOW = () => new Date('2026-11-30T15:00:00Z');

const rowsOf = (t, n) => Array.from({ length: n }, (_, i) => (t === 'assistant_action_ledger'
  ? { user_id: 6, draft_id: `d${i}`, kind: 'task.create.v1', status: 'applied', created_at: `2026-10-22T00:00:0${i}Z` }
  : { id: i + 1, chat_id: 1, role: 'user', message_text: `m${i}`, title: `t${i}` }));

/** A stand-in DB that behaves like the real one for the statements the script sends. */
function db(over = {}) {
  const st = {
    tables: { assistant_chat_messages: 95, assistant_action_ledger: 10, assistant_chats: 32 },
    settings: S.RETIRED_KEYS.map((k) => ({ key: k, value: k === 'casey_v2_enabled' ? '1' : '0', is_secret: 0, is_editable: 0, category: null,
      label: null, description: null, type: null, sort_order: null, updated_at: new Date(0) })),
    extraFks: [], triggers: [], views: [], routines: [], events: [], stored: {}, users: 9, createDdl: true, smokeMatches: 1,
    ...over,
  };
  const calls = [];
  const txn = [];
  const writes = () => calls.filter(([sql]) => /^(SET|DROP|DELETE)/.test(sql) || /s6c:delete/.test(sql)).map(([sql]) => sql);
  const conn = {
    st, calls, txn, writes,
    async beginTransaction() { txn.push('begin'); },
    async rollback() { txn.push('rollback'); },
    async commit() { txn.push('commit'); },
    async query(q, params) {
      const sql = typeof q === 'string' ? q : q.sql;
      calls.push([sql, params]);
      if (st.onQuery) st.onQuery(sql, st, params);
      const m = sql.match(/^\/\* s6c:(\w+) \*\//);
      const tag = m ? m[1] : (sql.startsWith('SET SESSION lock_wait_timeout') ? 'lockWait' : sql.startsWith('DROP TABLE') ? 'drop' : null);
      const tbl = (sql.match(/`(assistant_[a-z_]+)`/) || [])[1];
      switch (tag) {
        case 'who': return [[{ cu: 'yc_app@%', db: 'yc', v: '8.4.11-google' }]];
        case 'tables': return [Object.keys(st.tables).filter((t) => st.tables[t] != null && params.includes(t)).map((t) => ({ name: t }))];
        case 'count': return [[{ n: String(st.tables[tbl]) }]];
        case 'rows': return [rowsOf(tbl, st.tables[tbl])];
        case 'create': return [[{ Table: tbl, 'Create Table': st.createDdl ? `CREATE TABLE \`${tbl}\` (\n  \`x\` int\n)` : '' }]];
        case 'fks': {
          const own = [];
          if (st.tables.assistant_action_ledger != null) own.push({ name: 'fk_assistant_action_ledger_user', tbl: 'assistant_action_ledger', ref: 'users' });
          if (st.tables.assistant_chats != null) own.push({ name: 'fk_assistant_chats_user', tbl: 'assistant_chats', ref: 'users' });
          if (st.tables.assistant_chat_messages != null) own.push({ name: 'fk_assistant_chat_messages_chat', tbl: 'assistant_chat_messages', ref: 'assistant_chats' });
          return [own.concat(st.extraFks)];
        }
        case 'triggers': return [st.triggers];
        case 'views': return [st.views];
        case 'routines': return [st.routines];
        case 'events': return [st.events];
        case 'stored': { const t = sql.match(/FROM `([a-z_]+)`/)[1]; return [[{ n: String(st.stored[t] || 0) }]]; }
        case 'settings': return [st.settings.filter((r) => params.includes(r.key) || r.force).map((r) => ({ ...r }))];
        case 'users': return [[{ n: st.users }]];
        case 'lockWait': return [{}];
        case 'drop': {
          const named = [...sql.matchAll(/`(assistant_[a-z_]+)`/g)].map((x) => x[1]);
          if (st.dropWorks !== false) for (const t of named) st.tables[t] = null;
          return [{}];
        }
        case 'delete': { const n = st.settings.filter((r) => params.includes(r.key)).length; st.settings = st.settings.filter((r) => !params.includes(r.key)); return [{ affectedRows: st.deleteMatches == null ? n : st.deleteMatches }]; }
        case 'smoke': return sql.startsWith('/* s6c:smoke */ SELECT') ? [[{ user: 1 }]] : [{ affectedRows: st.smokeMatches }];
        default: throw new Error('unexpected SQL: ' + sql);
      }
    },
  };
  return conn;
}

describe('the frozen list and the registry cross-check', () => {
  test('is exactly the 24 keys lib/settingsRegistry.js retired at S6, every one kind retired', () => {
    const { SETTINGS } = require('../lib/settingsRegistry');
    const caseySwitches = Object.keys(SETTINGS).filter((k) => /^casey_.*_enabled$/.test(k) && SETTINGS[k].kind === 'retired');
    expect([...S.RETIRED_KEYS].sort()).toEqual(caseySwitches.sort());
    expect(S.RETIRED_KEYS).toHaveLength(24);
    expect(S.registryKinds()).toEqual(RETIRED());
  });
  test('a key a LOADED registry no longer has reads null; a live kind reads as itself', () => {
    const r = S.registryKinds(() => ({ SETTINGS: { casey_v2_enabled: { kind: 'system' } } }));
    expect(r.error).toBeNull();
    expect(r.kinds).toMatchObject({ casey_v2_enabled: 'system', casey_send_enabled: null });
  });
  test('a registry that throws, or has no SETTINGS, is an ERROR (fail closed), never "all gone"', () => {
    expect(S.registryKinds(() => { throw new Error('boom'); })).toEqual({ kinds: null, error: expect.stringMatching(/did not load: boom/) });
    expect(S.registryKinds(() => ({}))).toEqual({ kinds: null, error: expect.stringMatching(/no SETTINGS export/) });
    expect(S.registryKinds(() => null)).toEqual({ kinds: null, error: expect.stringMatching(/no SETTINGS export/) });
  });
  test('children before parents; the three own foreign keys are expected', () => {
    expect(S.TABLES).toEqual(['assistant_chat_messages', 'assistant_action_ledger', 'assistant_chats']);
    expect(S.OWN_FKS).toEqual(['fk_assistant_action_ledger_user', 'fk_assistant_chats_user', 'fk_assistant_chat_messages_chat']);
    expect(S.SQL.drop(S.TABLES)).toBe('DROP TABLE `assistant_chat_messages`, `assistant_action_ledger`, `assistant_chats`');
  });
});

describe('plan()', () => {
  const base = () => ({ present: [...S.TABLES], counts: {}, refs: [], unreadable: [], stored: [], settings: [], ...RETIRED(), registryError: null });
  test('clean → present, no problems', () => expect(S.plan(base())).toEqual({ present: true, problems: [] }));
  test('nothing left → not present', () => expect(S.plan({ ...base(), present: [] }).present).toBe(false));
  test('settings rows left with the tables gone → still present', () => {
    expect(S.plan({ ...base(), present: [], settings: [{ key: 'casey_v2_enabled' }] }).present).toBe(true);
  });
  test('a schema object, an unreadable body or a stored definition → a problem each', () => {
    const p = S.plan({ ...base(), refs: ['trigger trg_x (on assistant_chats)'], unreadable: ['view v_hidden'], stored: ['report_definitions: 1 row(s)'] });
    expect(p.problems).toHaveLength(3);
    expect(p.problems[0]).toMatch(/trigger trg_x/);
    expect(p.problems[1]).toMatch(/could not read the body of view v_hidden/);
    expect(p.problems[2]).toMatch(/report_definitions/);
  });
  test('a frozen key live in the registry → a problem; a key the registry lost is fine', () => {
    const kinds = { ...RETIRED().kinds, casey_send_enabled: 'system', casey_forms_enabled: null };
    const p = S.plan({ ...base(), kinds });
    expect(p.problems).toEqual([expect.stringMatching(/casey_send_enabled is kind 'system'/)]);
  });
  test('a registry error → one problem, and the per-key check is skipped (kinds null)', () => {
    const p = S.plan({ ...base(), kinds: null, registryError: 'lib/settingsRegistry.js did not load: boom' });
    expect(p.problems).toEqual([expect.stringMatching(/registry cross-check cannot run: .*did not load: boom/)]);
  });
  test('a settings key outside the frozen list → a problem', () => {
    expect(S.plan({ ...base(), settings: [{ key: 'Casey_V2_Enabled ' }] }).problems).toEqual([expect.stringMatching(/outside the frozen list/)]);
  });
});

describe('the archive path', () => {
  test('archivePathProblem: under a root\'s local/ is fine; outside every root is fine; inside ANY root elsewhere is refused', () => {
    expect(S.archivePathProblem(path.join(ROOT, 'local', 'archive', 'x.json'), ROOT)).toBeNull();
    expect(S.archivePathProblem(path.join(os.tmpdir(), 'x.json'), ROOT)).toBeNull();
    expect(S.archivePathProblem(path.join(ROOT, 'ref', 'archive', 'x.json'), ROOT)).toMatch(/not under its local\//);
    expect(S.archivePathProblem(path.join(ROOT, 'x.json'), ROOT)).toMatch(/public repo/);
    expect(S.archivePathProblem(path.join(ROOT, 'localx', 'x.json'), ROOT)).toMatch(/not under its local\//);
    // two roots: the main checkout and the worktree running the script — a path in the worktree's ref/ is refused too
    expect(S.archivePathProblem('/wt/apigcr-x/ref/x.json', ['/Users/FRED/apigcr', '/wt/apigcr-x'])).toMatch(/inside the repo \(\/wt\/apigcr-x\)/);
    expect(S.archivePathProblem('/wt/apigcr-x/local/archive/x.json', ['/Users/FRED/apigcr', '/wt/apigcr-x'])).toBeNull();
    expect(S.archivePathProblem('/elsewhere/x.json', [null, '/wt/apigcr-x'])).toBeNull();
  });
  test('defaultArchive: local/archive/casey_v1_tables_<full timestamp>.json under the given root — two runs a second apart never share a name', () => {
    expect(S.defaultArchive('/r', new Date('2026-11-30T15:00:00.123Z'))).toBe('/r/local/archive/casey_v1_tables_2026-11-30T150000Z.json');
    expect(S.defaultArchive('/r', new Date('2026-11-30T15:00:01Z'))).not.toBe(S.defaultArchive('/r', new Date('2026-11-30T15:00:00Z')));
  });
  test('mainRoot: the MAIN checkout from a worktree (git common dir); NULL when git cannot tell — never the worktree', () => {
    expect(S.mainRoot('/wt/apigcr-x', () => '/Users/FRED/apigcr/.git')).toBe('/Users/FRED/apigcr');
    expect(S.mainRoot('/Users/FRED/apigcr', () => '.git')).toBe('/Users/FRED/apigcr');
    expect(S.mainRoot('/wt/apigcr-x', () => { throw new Error('no git'); })).toBeNull();
    expect(S.mainRoot('/wt/apigcr-x', () => '')).toBeNull();
    // this checkout, for real: a worktree resolves to the main checkout, the main checkout to itself; DEFAULT_ROOT is that
    expect(S.mainRoot(ROOT)).toBe(S.DEFAULT_ROOT);
    expect(S.SCRIPT_ROOT).toBe(ROOT);
    expect(fs.existsSync(path.join(S.DEFAULT_ROOT, 'package.json'))).toBe(true);
    expect(fs.statSync(path.join(S.DEFAULT_ROOT, '.git')).isDirectory()).toBe(true);
    // the CLI passes no root: run()'s default IS the main checkout
    const src = fs.readFileSync(path.join(ROOT, 'scripts', 'caseyS6cDropV1Tables.js'), 'utf8');
    expect(src).toMatch(/await run\(conn, \{ apply, archiveFile \}\);/);
  });
  test('run() --apply logs the archive home under the MAIN checkout by default; with no root and no --archive it is a NO-GO', async () => {
    const dir = tmp();
    const c = db();
    const log = [];
    await S.run(c, { log: (x) => log.push(x), registry: RETIRED(), apply: true, archiveFile: path.join(dir, 'x.json') });
    expect(log.join('\n')).toContain(`archive home: ${path.join(S.DEFAULT_ROOT, 'local', 'archive')}`);
    const c2 = db();
    const log2 = [];
    const r = await S.run(c2, { log: (x) => log2.push(x), registry: RETIRED(), apply: true, root: null });
    expect(r).toMatchObject({ ok: false, state: 'blocked' });
    expect(log2.join('\n')).toMatch(/no archive path: git could not name the main checkout, so pass --archive/);
    expect(c2.writes()).toEqual([]);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('NAMES_RE and the stored sweep', () => {
  test('matches each table as a whole identifier only, in any case', () => {
    for (const t of S.TABLES) expect(S.NAMES_RE.test(`SELECT * FROM ${t} WHERE 1`)).toBe(true);
    expect(S.NAMES_RE.test('SELECT * FROM `assistant_chats`')).toBe(true);
    expect(S.NAMES_RE.test('select 1 from (ASSISTANT_CHATS) x')).toBe(true);
    expect(S.NAMES_RE.test('xassistant_chats')).toBe(false);
    expect(S.NAMES_RE.test('assistant_chats_backup')).toBe(false);
    expect(S.NAMES_RE.test('assistant_notes')).toBe(false);
  });
  test('the stored sweep names the definition stores, every column CAST to CHAR, the LIKE with an escaped underscore', () => {
    expect(S.STORED.map(([t]) => t)).toEqual(['report_definitions', 'report_definition_versions', 'admin_saved_queries', 'trigger_rules',
      'trigger_rule_actions', 'email_ingest_rule_actions', 'phone_ingest_rule_actions', 'hooks', 'hook_targets', 'scheduled_jobs',
      'workflow_steps', 'sequence_steps', 'campaign_segments', 'tools']);
    const sql = S.storedSql('hook_targets', ['headers', 'config']);
    expect(sql).toBe("/* s6c:stored */ SELECT COUNT(*) AS n FROM `hook_targets` WHERE CAST(`headers` AS CHAR) LIKE '%assistant\\_%' OR CAST(`config` AS CHAR) LIKE '%assistant\\_%'");
  });
  test('every swept column exists in ref/database.sql', () => {
    const dump = fs.readFileSync(path.join(ROOT, 'ref', 'database.sql'), 'utf8');
    for (const [t, cols] of S.STORED) {
      const i = dump.indexOf('CREATE TABLE `' + t + '` (');
      expect(i).toBeGreaterThan(-1);
      const body = dump.slice(i, dump.indexOf('\n) ENGINE=', i));
      for (const c of cols) expect(body).toMatch(new RegExp('\\n  `' + c + '` '));
    }
  });
});

describe('run() CHECK', () => {
  test('clean state → GO, nothing written, no transaction', async () => {
    const c = db();
    const r = await S.run(c, { ...quiet, registry: RETIRED() });
    expect(r).toMatchObject({ ok: true, state: 'check' });
    expect(r.line).toMatch(/^CHECK OK — GO\. Next: node scripts\/caseyS6cDropV1Tables\.js --apply$/);
    expect(c.writes()).toEqual([]);
    expect(c.txn).toEqual([]);
    expect(c.calls.filter(([s]) => /s6c:stored/.test(s))).toHaveLength(S.STORED.length);
  });
  test.each([
    ['a foreign key from outside', { extraFks: [{ name: 'fk_x', tbl: 'tasks', ref: 'assistant_chats' }] }, /foreign key fk_x on tasks/],
    ['a trigger on a table', { triggers: [{ name: 'trg', tbl: 'assistant_chats', body: 'BEGIN END' }] }, /trigger trg \(on assistant_chats\)/],
    ['a trigger elsewhere naming a table', { triggers: [{ name: 'trg2', tbl: 'tasks', body: 'INSERT INTO assistant_action_ledger VALUES (1)' }] }, /trigger trg2/],
    ['a view naming a table', { views: [{ name: 'v', body: 'select id from assistant_chat_messages' }] }, /view v/],
    ['a view whose body is unreadable (NULL)', { views: [{ name: 'v_hidden', body: null }] }, /could not read the body of view v_hidden/],
    ['a routine whose body is empty', { routines: [{ name: 'p_hidden', body: '' }] }, /could not read the body of routine p_hidden/],
    ['a routine naming a table', { routines: [{ name: 'p', body: 'DELETE FROM `assistant_chats`' }] }, /routine p/],
    ['an event naming a table', { events: [{ name: 'e', body: 'TRUNCATE assistant_chats' }] }, /event e/],
    ['a stored definition naming a table', { stored: { trigger_rule_actions: 2 } }, /trigger_rule_actions: 2 row/],
    ['an unexpected settings key', { settings: [{ key: 'casey_v2_enabled', value: '1' }, { key: 'casey_other', value: '1', force: true }] }, /outside the frozen list: casey_other/],
  ])('%s → NO-GO, nothing written', async (_n, over, re) => {
    const c = db(over);
    const log = [];
    const r = await S.run(c, { log: (x) => log.push(x), registry: RETIRED() });
    expect(r).toMatchObject({ ok: false, state: 'blocked' });
    expect(r.line).toMatch(/^NO-GO — 1 problem\(s\) above\. Nothing was changed\.$/);
    expect(log.join('\n')).toMatch(re);
    expect(c.writes()).toEqual([]);
  });
  test('a frozen key live in the registry → NO-GO; a registry that did not load → NO-GO', async () => {
    const c = db();
    expect((await S.run(c, { ...quiet, registry: { kinds: { ...RETIRED().kinds, casey_send_enabled: 'system' }, error: null } })).state).toBe('blocked');
    const c2 = db();
    const log = [];
    const r = await S.run(c2, { log: (x) => log.push(x), registry: { kinds: null, error: 'lib/settingsRegistry.js did not load: boom' }, apply: true, archiveFile: path.join(os.tmpdir(), 'never.json') });
    expect(r.state).toBe('blocked');
    expect(log.join('\n')).toMatch(/registry cross-check cannot run/);
    expect(c2.writes()).toEqual([]);
  });
  test('everything already gone → ALREADY APPLIED, GO', async () => {
    const c = db({ tables: { assistant_chat_messages: null, assistant_action_ledger: null, assistant_chats: null }, settings: [] });
    const r = await S.run(c, { ...quiet, registry: RETIRED() });
    expect(r).toMatchObject({ ok: true, state: 'applied' });
    expect(r.line).toMatch(/^ALREADY APPLIED — GO\./);
  });
  test('everything gone but a view still names a table → NO-GO dropped-dirty', async () => {
    const c = db({ tables: { assistant_chat_messages: null, assistant_action_ledger: null, assistant_chats: null }, settings: [],
      views: [{ name: 'v', body: 'select 1 from assistant_chats' }] });
    const r = await S.run(c, { ...quiet, registry: RETIRED() });
    expect(r).toMatchObject({ ok: false, state: 'dropped-dirty' });
  });
  test('an archive path inside the repo is not checked on CHECK (read-only), only on apply', async () => {
    const c = db();
    const r = await S.run(c, { ...quiet, registry: RETIRED(), archiveFile: path.join(ROOT, 'ref', 'archive', 'x.json') });
    expect(r.state).toBe('check');
  });
});

describe('run() --apply', () => {
  test('archives, drops in ONE statement, deletes exactly the present keys, verifies; a second run is a no-op GO', async () => {
    const dir = tmp();
    const file = path.join(dir, 'a', 'casey_v1.json');
    const c = db();
    const r = await S.run(c, { ...quiet, registry: RETIRED(), apply: true, archiveFile: file, now: NOW });
    expect(r).toMatchObject({ ok: true, state: 'applied-now', archive: file });
    expect(r.line).toMatch(/^APPLIED — GO\. v1's tables and settings rows are gone\. KEEP every casey_v1_tables_\* file in .*\/a \(gitignored; the only copies\)\./);
    expect(r.line).not.toMatch(/earlier file/);
    // the archive, written before the drop
    const w = c.writes();
    expect(w).toEqual([
      'SET SESSION lock_wait_timeout = 5',
      'DROP TABLE `assistant_chat_messages`, `assistant_action_ledger`, `assistant_chats`',
      expect.stringMatching(/^\/\* s6c:delete \*\/ DELETE FROM `app_settings` WHERE `key` IN \((\?,){23}\?\)$/),
    ]);
    const idx = (re) => c.calls.findIndex(([s]) => re.test(s));
    expect(idx(/s6c:rows/)).toBeLessThan(idx(/^DROP TABLE/));
    expect(idx(/s6c:create/)).toBeLessThan(idx(/^DROP TABLE/));
    // a fresh live count AFTER the file was written and BEFORE the drop
    const counts = c.calls.map(([s], i) => [s, i]).filter(([s]) => /s6c:count/.test(s)).map(([, i]) => i);
    expect(counts.filter((i) => i > idx(/s6c:rows/) && i < idx(/^DROP TABLE/))).toHaveLength(3);
    const del = c.calls.find(([s]) => /s6c:delete/.test(s));
    expect([...del[1]].sort()).toEqual([...S.RETIRED_KEYS].sort());
    const a = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(a.archived_at).toBe('2026-11-30T15:00:00.000Z');
    expect(a.database).toBe('yc');
    expect(Object.keys(a.tables).sort()).toEqual([...S.TABLES].sort());
    expect(a.tables.assistant_chat_messages.rows).toHaveLength(95);
    expect(a.tables.assistant_action_ledger.rows).toHaveLength(10);
    expect(a.tables.assistant_chats.rows).toHaveLength(32);
    expect(a.tables.assistant_chats.create).toMatch(/^CREATE TABLE `assistant_chats`/);
    expect(a.app_settings).toHaveLength(24);
    expect(a.app_settings.find((x) => x.key === 'casey_v2_enabled')).toMatchObject({ value: '1', is_secret: 0, is_editable: 0 });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    // the smoke ran in a rolled-back transaction
    expect(c.txn).toEqual(['begin', 'rollback']);
    // the end state
    expect(Object.values(c.st.tables).every((v) => v === null)).toBe(true);
    expect(c.st.settings).toEqual([]);
    // second run
    const c2 = db({ tables: { ...c.st.tables }, settings: [] });
    const r2 = await S.run(c2, { ...quiet, registry: RETIRED(), apply: true, archiveFile: path.join(dir, 'second.json') });
    expect(r2).toMatchObject({ ok: true, state: 'applied' });
    expect(c2.writes()).toEqual([]);
    expect(fs.existsSync(path.join(dir, 'second.json'))).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  test('the default archive path is local/archive/casey_v1_tables_<timestamp>.json under root', async () => {
    const root = tmp();
    const c = db();
    const r = await S.run(c, { ...quiet, registry: RETIRED(), apply: true, root, now: () => new Date('2026-11-30T23:59:07Z') });
    expect(r.archive).toBe(path.join(root, 'local', 'archive', 'casey_v1_tables_2026-11-30T235907Z.json'));
    expect(fs.existsSync(r.archive)).toBe(true);
    fs.rmSync(root, { recursive: true, force: true });
  });
  test('an existing archive is NEVER overwritten: the run throws before any write and the file is untouched', async () => {
    const dir = tmp();
    const file = path.join(dir, 'casey_v1.json');
    fs.writeFileSync(file, '{"earlier":"run"}');
    const c = db();
    await expect(S.run(c, { ...quiet, registry: RETIRED(), apply: true, archiveFile: file })).rejects.toThrow(/EEXIST/);
    expect(fs.readFileSync(file, 'utf8')).toBe('{"earlier":"run"}');
    expect(c.writes()).toEqual(['SET SESSION lock_wait_timeout = 5']);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  test('an archive path inside the repo outside local/ → NO-GO before any write', async () => {
    const c = db();
    const r = await S.run(c, { ...quiet, registry: RETIRED(), apply: true, archiveFile: path.join(ROOT, 'ref', 'archive', 'x.json') });
    expect(r).toMatchObject({ ok: false, state: 'blocked' });
    expect(c.writes()).toEqual([]);
    expect(fs.existsSync(path.join(ROOT, 'ref', 'archive', 'x.json'))).toBe(false);
    // the SCRIPT's own checkout is refused even when the archive home (root) is elsewhere
    const c2 = db();
    const r2 = await S.run(c2, { ...quiet, registry: RETIRED(), apply: true, root: os.tmpdir(), archiveFile: path.join(ROOT, 'ref', 'archive', 'y.json') });
    expect(r2.state).toBe('blocked');
    expect(c2.writes()).toEqual([]);
  });
  test.each([
    ['a table row lost between the read and the re-count', (sql, st) => { if (/s6c:rows/.test(sql) && /assistant_chats`/.test(sql)) st.tables.assistant_chat_messages = 94; }, /holds 95 assistant_chat_messages row\(s\), the table 94/],
    ['a settings row that arrived while the archive was written', (sql, st) => { if (/s6c:rows/.test(sql) && /assistant_chats`/.test(sql)) st.settings.push({ key: 'casey_send_enabled', force: false }); }, /holds 24 settings row\(s\), the table 25/],
    ['a table whose SHOW CREATE TABLE came back empty', (sql, st) => { if (/s6c:create/.test(sql)) st.createDdl = false; }, /no CREATE TABLE for assistant_chat_messages/],
  ])('%s → NO-GO archive-failed, nothing dropped or deleted, the file kept', async (_n, onQuery, re) => {
    const dir = tmp();
    const c = db();
    c.st.onQuery = onQuery;
    const log = [];
    const r = await S.run(c, { log: (x) => log.push(x), registry: RETIRED(), apply: true, archiveFile: path.join(dir, 'x.json') });
    expect(r).toMatchObject({ ok: false, state: 'archive-failed' });
    expect(r.line).toMatch(/does not match the live rows\. Nothing was dropped or deleted; the file stays \(never reused\)\.$/);
    expect(log.join('\n')).toMatch(re);
    expect(c.writes()).toEqual(['SET SESSION lock_wait_timeout = 5']);
    expect(fs.existsSync(path.join(dir, 'x.json'))).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  test('the state changing between CHECK and apply → NO-GO, nothing written', async () => {
    const dir = tmp();
    const c = db();
    let reads = 0;
    c.st.onQuery = (sql, st) => { if (/s6c:who/.test(sql) && ++reads === 2) st.views = [{ name: 'v', body: 'select 1 from assistant_chats' }]; };
    const r = await S.run(c, { ...quiet, registry: RETIRED(), apply: true, archiveFile: path.join(dir, 'x.json') });
    expect(r).toMatchObject({ ok: false, state: 'changed' });
    expect(c.writes()).toEqual(['SET SESSION lock_wait_timeout = 5']);
    expect(fs.existsSync(path.join(dir, 'x.json'))).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  test('tables already gone, rows left → deletes the rows only, archives them (no DROP at all)', async () => {
    const dir = tmp();
    const file = path.join(dir, 'x.json');
    const c = db({ tables: { assistant_chat_messages: null, assistant_action_ledger: null, assistant_chats: null },
      settings: [{ key: 'casey_v2_enabled', value: '1' }, { key: 'casey_send_enabled', value: '0' }] });
    const r = await S.run(c, { ...quiet, registry: RETIRED(), apply: true, archiveFile: file });
    expect(r).toMatchObject({ ok: true, state: 'applied-now' });
    expect(r.line).toMatch(/the only copies — this run archived only the settings rows; the tables' rows are in an earlier file there\)/);
    const w = c.writes();
    expect(w).toHaveLength(2);
    expect(w[1]).toMatch(/IN \(\?,\?\)$/);
    const a = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(a.tables).toEqual({});
    expect(a.app_settings.map((x) => x.key)).toEqual(['casey_v2_enabled', 'casey_send_enabled']);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  test.each([
    ['a DELETE that matches fewer rows than were present', { deleteMatches: 23 }, null, /the DELETE matched 23 rows, 24 were present/, null],
    ['a table still standing after the DROP', { dropWorks: false }, null, /does not verify/, /assistant_chat_messages is still there/],
    ['the users row count changed', {}, (sql, st) => { if (sql.startsWith('DROP TABLE')) st.users = 8; }, /does not verify/, /users went from 9 to 8 rows/],
    ['a schema object naming a table appeared after the drop', {}, (sql, st) => { if (sql.startsWith('DROP TABLE')) st.views = [{ name: 'v_late', body: 'select 1 from assistant_chats' }]; }, /does not verify/, /still names a v1 table: view v_late/],
    ['the smoke UPDATE matched no row', { smokeMatches: 0 }, null, /does not verify/, /one-row UPDATE on users matched 0 rows/],
  ])('%s → NO-GO verify-failed naming the archive', async (_n, over, onQuery, re, detail) => {
    const dir = tmp();
    const c = db(over);
    if (onQuery) c.st.onQuery = onQuery;
    const log = [];
    const r = await S.run(c, { log: (x) => log.push(x), registry: RETIRED(), apply: true, archiveFile: path.join(dir, 'x.json') });
    expect(r).toMatchObject({ ok: false, state: 'verify-failed', archive: path.join(dir, 'x.json') });
    expect(r.line).toMatch(re);
    expect(r.line).toMatch(/the archive is /);
    if (detail) expect(log.join('\n')).toMatch(detail);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
