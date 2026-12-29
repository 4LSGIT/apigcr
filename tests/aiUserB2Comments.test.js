// tests/aiUserB2Comments.test.js
//
// scripts/aiUserB2Comments.js without a database: the seven comment texts
// (what stands, what changed, the length MySQL allows), the statements and
// the filed migration, the runner's contract (scripts/tenants.js migrate),
// and run() against a scripted connection — CHECK writes nothing, --apply
// writes only the comments that differ, a column of another shape or a
// comment nobody knows is a NO-GO before the first write, a second run sends
// nothing, lock_wait_timeout is set before any ALTER.
//
// The scripted connection is a small MODEL of the three tables: it answers
// the script's five information_schema reads from the model and applies an
// ALTER by READING THE STATEMENT'S OWN TEXT — a MODIFY COLUMN replaces the
// whole column with what the statement restates, as the engine does, so a
// statement that left out NOT NULL would make the column nullable here too.
// The engine itself is tests/aiUserB2Comments.mysql.test.js.
//
// ref/database.sql is the live schema as of its last commit: it holds the OLD
// comments until the migration has run and the NEW ones after. Every test
// here passes on either; none pins the dump to one side.
//
// Only `//` comments in this file.
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const M = require('../scripts/aiUserB2Comments');
const runner = require('../services/platform/migrateTenants');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'aiUserB2Comments.js');
const SQL_FILE = path.join(ROOT, 'ref', 'migrations', '2026-12-29_ai_user_b2_comments.sql');
const GC = 'utf8mb4_general_ci';
const [SNIP_USER, SNIP_TABLE, OPENERS_TABLE, GRANT_USER, WITHDRAWN, REVIEW_STARTED, OPENERS_OWNER] = M.TARGETS;
const LABELS = ['mcp_snippets.user_id', 'mcp_snippets (table)', 'mcp_snippet_openers (table)', 'mcp_grants.user_id',
  'mcp_snippets.withdrawn_at', 'mcp_snippets.review_started_at', 'mcp_snippet_openers.owner_user_id'];
const RUNNER = 'node scripts/tenants.js migrate scripts/aiUserB2Comments.js';

// ── the model ────────────────────────────────────────────────────────────────
const col = (name, type, nullable, extra = {}) => ({ name, type, nullable, dflt: null, extra: '', charset: null, collation: null, generated: '', key: '', comment: '', ...extra });
// Hand-written, from the tables as production holds them: enough columns of other kinds to show that nothing beside the target moves.
function model(which = 'old') {
  const c = (t) => t[which];
  return {
    mcp_snippets: {
      engine: 'InnoDB', collation: GC, rowFormat: 'Dynamic', options: '', comment: c(SNIP_TABLE),
      cols: [
        col('id', 'int', 'NO', { extra: 'auto_increment', key: 'PRI' }),
        col('user_id', 'tinyint', 'NO', { key: 'MUL', comment: c(SNIP_USER) }),
        col('grant_id', 'int', 'NO', { key: 'MUL', comment: 'mcp_grants.id of the connection that filed it' }),
        col('title', 'varchar(120)', 'NO', { charset: 'utf8mb4', collation: GC, comment: 'one line, written by the AI' }),
        col('created_at', 'datetime', 'NO', { dflt: 'CURRENT_TIMESTAMP', extra: 'DEFAULT_GENERATED', comment: 'when it was filed (UTC)' }),
        col('withdrawn_at', 'datetime', 'YES', { comment: c(WITHDRAWN) }),
        col('review_started_at', 'datetime', 'YES', { comment: c(REVIEW_STARTED) }),
      ],
      keys: [['PRIMARY', 0, 1, 'id'], ['idx_mcp_snippets_grant', 1, 1, 'grant_id'], ['idx_mcp_snippets_user', 1, 1, 'user_id'], ['idx_mcp_snippets_user', 1, 2, 'created_at']],
      fks: [['fk_mcp_snippets_grant', 1, 'grant_id', 'mcp_grants', 'id']],
      triggers: [],
    },
    mcp_snippet_openers: {
      engine: 'InnoDB', collation: GC, rowFormat: 'Dynamic', options: '', comment: c(OPENERS_TABLE),
      cols: [
        col('owner_user_id', 'int', 'NO', { key: 'PRI', comment: c(OPENERS_OWNER) }),
        col('opener_user_id', 'int', 'NO', { key: 'PRI', comment: 'users.user — the person named' }),
      ],
      keys: [['PRIMARY', 0, 1, 'owner_user_id'], ['PRIMARY', 0, 2, 'opener_user_id']],
      fks: [], triggers: [],
    },
    mcp_grants: {
      engine: 'InnoDB', collation: GC, rowFormat: 'Dynamic', options: '', comment: 'MCP OAuth: one row per connection a staff member approved (§8). Sensitive tier (lib/sqlGuard)',
      cols: [
        col('id', 'int', 'NO', { extra: 'auto_increment', key: 'PRI' }),
        col('user_id', 'tinyint', 'NO', { key: 'MUL', comment: c(GRANT_USER) }),
        col('mcp_client_id', 'int', 'NO', { key: 'MUL' }),
        col('approved_by', 'tinyint', 'YES', { comment: 'AI user B1: users.user of the superuser who approved a connection that acts as an AI user' }),
      ],
      keys: [['PRIMARY', 0, 1, 'id'], ['idx_mcp_grants_client', 1, 1, 'mcp_client_id'], ['idx_mcp_grants_user', 1, 1, 'user_id'], ['idx_mcp_grants_user', 1, 2, 'revoked_at']],
      fks: [['fk_mcp_grants_client', 1, 'mcp_client_id', 'mcp_clients', 'id']],
      triggers: [],
    },
  };
}
const copy = (x) => JSON.parse(JSON.stringify(x));
const unq = (s) => s.replace(/''/g, "'");

// A connection over a model. `failOn`: the label whose ALTER the server refuses. `after(db, label)`: what a faulty
// server does to the model once it has taken that ALTER. `deafAfter`: the label after whose ALTER every read of
// information_schema fails (the connection is lost once the statement was taken); `deafReads`: how many reads
// still answer first.
function fakeConn(db = model(), { failOn = null, after = null, deafAfter = null, deafReads = 0 } = {}) {
  const sent = [];
  let deaf = false; let answered = 0;
  const labelOf = (table, column) => (column ? `${table}.${column}` : `${table} (table)`);
  return {
    db, sent,
    query: async (sql, params = []) => {
      const flat = String(sql).replace(/\s+/g, ' ').trim();
      sent.push(flat);
      if (/^SET SESSION /.test(flat)) return [{}];
      if (/^SELECT CURRENT_USER\(\)/.test(flat)) return [[{ cu: 'root@localhost', db: 'x_test', v: '8.4.0' }]];
      const t = db[params[0]];
      if (deaf && /FROM information_schema\./.test(flat) && ++answered > deafReads) { const e = new Error('Connection lost: The server closed the connection.'); e.code = 'PROTOCOL_CONNECTION_LOST'; throw e; }
      if (/FROM information_schema\.TABLES /.test(flat)) return [t ? [{ engine: t.engine, collation: t.collation, rowFormat: t.rowFormat, options: t.options, comment: t.comment }] : []];
      if (/FROM information_schema\.COLUMNS /.test(flat)) return [t ? t.cols.map((c, i) => ({ ...c, pos: c.pos || i + 1 })) : []];
      if (/FROM information_schema\.STATISTICS /.test(flat)) return [t ? t.keys.map(([name, nonUnique, seq, c]) => ({ name, nonUnique, seq, col: c, part: null, type: 'BTREE' })) : []];
      if (/FROM information_schema\.KEY_COLUMN_USAGE /.test(flat)) return [t ? t.fks.map(([name, seq, c, refTable, refCol]) => ({ name, seq, col: c, refTable, refCol })) : []];
      if (/FROM information_schema\.TRIGGERS /.test(flat)) return [t ? t.triggers.map((name) => ({ name, timing: 'BEFORE', event: 'UPDATE' })) : []];
      const mc = flat.match(/^ALTER TABLE `(\w+)` MODIFY COLUMN `(\w+)` (.*?) COMMENT '((?:[^']|'')*)', ALGORITHM=INSTANT$/);
      const mt = flat.match(/^ALTER TABLE `(\w+)` COMMENT = '((?:[^']|'')*)', ALGORITHM=INPLACE, LOCK=NONE$/);
      if (mc || mt) {
        const table = (mc || mt)[1];
        const label = labelOf(table, mc ? mc[2] : null);
        if (failOn === label) { const e = new Error('Lock wait timeout exceeded'); e.code = 'ER_LOCK_WAIT_TIMEOUT'; throw e; }
        if (mt) db[table].comment = unq(mt[2]);
        else {
          // MODIFY COLUMN replaces the column with what the statement says, and nothing it does not say survives:
          // the type, NOT NULL or not, a DEFAULT or none. The key and the position are the table's, and stay.
          const c = db[table].cols.find((x) => x.name === mc[2]);
          const ddl = mc[3];
          const d = ddl.match(/\bDEFAULT (\S+)/);
          Object.assign(c, { type: ddl.split(' ')[0], nullable: /\bNOT NULL\b/.test(ddl) ? 'NO' : 'YES', dflt: d && d[1] !== 'NULL' ? unq(d[1].replace(/^'|'$/g, '')) : null,
            extra: /\bAUTO_INCREMENT\b/i.test(ddl) ? 'auto_increment' : '', charset: null, collation: null, generated: '', comment: unq(mc[4]) });
        }
        if (after) after(db, label);
        if (deafAfter === label) deaf = true;
        return [{}];
      }
      throw new Error('unscripted statement: ' + flat);
    },
  };
}
const run = async (conn, apply, extra = {}) => { const out = []; const r = await M.run(conn, { apply, say: (l) => out.push(l), ...extra }); return { ...r, out: out.join('\n') }; };
const alters = (conn) => conn.sent.filter((s) => /^ALTER/.test(s));
// Statements that change anything: everything but a SET SESSION and a SELECT.
const writes = (conn) => conn.sent.filter((s) => !/^(SET SESSION|SELECT) /.test(s));
const goLines = (out) => out.split('\n').filter((l) => /^(GO|NO-GO) — /.test(l));

describe('the seven texts (no database)', () => {
  test('which seven, in order: five columns and two table comments; each new text differs from its old one', () => {
    expect(M.TARGETS.map((t) => [t.table, t.column])).toEqual([['mcp_snippets', 'user_id'], ['mcp_snippets', null], ['mcp_snippet_openers', null], ['mcp_grants', 'user_id'],
      ['mcp_snippets', 'withdrawn_at'], ['mcp_snippets', 'review_started_at'], ['mcp_snippet_openers', 'owner_user_id']]);
    expect(M.TARGETS.map((t) => (t.column ? `${t.table}.${t.column}` : `${t.table} (table)`))).toEqual(LABELS);
    expect(M.TABLES).toEqual(['mcp_snippets', 'mcp_snippet_openers', 'mcp_grants']);
    for (const t of M.TARGETS) {
      expect(typeof t.old).toBe('string');
      expect(t.new).not.toBe(t.old);
      expect(t.new.trim()).toBe(t.new);
    }
  });

  test('within what MySQL holds (a column comment 1024 characters, a table comment 2048), and no backslash for the server to eat', () => {
    for (const t of M.TARGETS) {
      expect([...t.new].length).toBeGreaterThan(100);
      expect([...t.new].length).toBeLessThanOrEqual(t.column ? 1024 : 2048);
      expect(t.new).not.toMatch(/\\/);          // sql_mode has no NO_BACKSLASH_ESCAPES: a backslash in a literal is an escape
      expect(t.new).not.toMatch(/[\r\n\t]/);
      expect(t.new).not.toMatch(/20\d\d-\d\d/);  // no dates: git carries them
    }
  });

  test('mcp_snippets.user_id: the user the row is stored under, a person or an AI user; OWNER is said of a person only, as the route says it of the approver', () => {
    const n = SNIP_USER.new;
    expect(n.startsWith('users.user — the user the row is stored under: the user the filing connection acts as, a person or an AI user (users.user_type = 2). ')).toBe(true);
    expect(n).toContain('A person is the OWNER of the snippet: it opens for that person and for the people that person named (mcp_snippet_openers)');
    expect(n).toContain('An AI user never opens one');
    // the word owner is not given to the AI user: routes/api.codeBox.js calls the approver the owner of such a snippet
    expect(n).toContain('for its snippet the code and the routes take as owner the superuser who approved the filing connection (approved_by of the mcp_grants row that grant_id names, read at every read and never copied here)');
    expect(n.match(/OWNER/g)).toHaveLength(1);
    expect(fs.readFileSync(path.join(ROOT, 'routes', 'api.codeBox.js'), 'utf8')).toContain("// Discarding is the OWNER'S alone (ownSnippet) — for an AI user's snippet, the approver of its connection:");
    expect(n).toContain('it opens for that superuser and for the people on that superuser\'s own list');
    expect(n).toContain('opens for nobody (services/mcpSnippets.js openOwnerOf)');
    expect(n).not.toContain('Only this person may ever open or run the snippet');
  });

  test('mcp_snippets: what was filed never changes, as before; who it opens for, for both kinds of connection', () => {
    const n = SNIP_TABLE.new;
    // the two sentences about what is written stand word for word
    const kept = 'What was FILED never changes: an edit is a new row (replaces_id). After the INSERT only withdrawn_at and the review_* columns are written. ';
    expect(SNIP_TABLE.old).toContain(kept);
    expect(n).toContain(kept);
    expect(n.startsWith('Snippet box (ref/MCP_OAUTH_DESIGN.md §13, §14.12): ')).toBe(true);
    expect(n.endsWith(' Sensitive tier (lib/sqlGuard)')).toBe(true);
    expect(n).toContain('A snippet filed by a person\'s connection opens for that person (user_id) and the people that person named (mcp_snippet_openers)');
    expect(n).toContain('a connection that acts as an AI user (user_id is that AI user, users.user_type = 2) opens for the superuser who approved the connection (mcp_grants.approved_by) and the people that superuser named, never for the AI user');
    expect(n).not.toContain('Only the owner (user_id) may open or run one');
  });

  test('mcp_snippet_openers: every sentence of the old text stands; the owner is a person; the list also covers an approved AI user\'s code', () => {
    const n = OPENERS_TABLE.new;
    for (const s of ['one row per person an owner has named.',
      'A named person may open, read and run, as themselves, the code that the owner\'s AI connections filed (mcp_snippets.user_id = owner_user_id)',
      'A row counts only while the named person is active staff. Written by services/mcpSnippets.js setOpeners only, the owner\'s whole list at a time. Sensitive tier (lib/sqlGuard)']) {
      expect(OPENERS_TABLE.old).toContain(s);
      expect(n).toContain(s);
    }
    expect(n.startsWith('Snippet box S4 (ref/MCP_OAUTH_DESIGN.md §13.6, §14.12): ')).toBe(true);
    expect(n).toContain('The owner is always a person: rows held under an AI user\'s id name nobody.');
    expect(n).toContain('and the code filed by a connection the owner approved for an AI user (mcp_snippets.user_id is that AI user; mcp_grants.approved_by of the filing grant = owner_user_id)');
  });

  test('mcp_grants.user_id: both kinds of connection, by approved_by; the sentence about a disabled user stands', () => {
    const n = GRANT_USER.new;
    const kept = 'Every call re-reads that users row: a disabled user\'s grant is dead at once';
    expect(GRANT_USER.old.endsWith(kept)).toBe(true);
    expect(n.endsWith(kept)).toBe(true);
    expect(n.startsWith('users.user — who this connection acts as: ')).toBe(true);
    expect(n).toContain('the staff member who approved it (approved_by is NULL)');
    expect(n).toContain('an AI user (users.user_type = 2) for whom a superuser approved it (approved_by is that superuser)');
  });

  test('mcp_snippets.withdrawn_at: set once, never offered to run, as before; who may discard an AI user\'s snippet is the approver of its connection', () => {
    const n = WITHDRAWN.new;
    const kept = 'A withdrawn snippet is never offered to run. With the review_* columns, the only columns written after the INSERT';
    expect(WITHDRAWN.old.endsWith(kept)).toBe(true);
    expect(n.endsWith(kept)).toBe(true);
    expect(n.startsWith('set once, when the filing connection withdraws it or the person it opens for discards it (UTC): ')).toBe(true);
    expect(n).toContain('the owner of a person\'s snippet, or for an AI user\'s snippet the superuser who approved its connection; never a person named on a list');
    // the code: the route discards for openFor's owner or approver, never for a named person
    const route = fs.readFileSync(path.join(ROOT, 'routes', 'api.codeBox.js'), 'utf8');
    expect(route).toContain('const ownSnippet = (req, id) => snippetBy(req, id, (db, i, userId) => snippets.openFor(db, i, userId, { named: false }));');
    expect(route).toMatch(/const own = await ownSnippet\(req, paramId\(req\.params\.id\)\);/);
  });

  test('mcp_snippets.review_started_at: the claim and the two minutes, as before; the hourly limit is per person, and per approver for an AI user\'s code', () => {
    const n = REVIEW_STARTED.new;
    const kept = 'when the latest review attempt was claimed (UTC). A pending row older than two minutes may be claimed again; also what the ';
    expect(REVIEW_STARTED.old.startsWith(kept)).toBe(true);
    expect(n.startsWith(kept)).toBe(true);
    expect(n).toContain('hourly limit counts: per person (user_id) for a person\'s snippets');
    expect(n).toContain('for code an AI user\'s connection filed per the superuser who approved that connection (mcp_grants.approved_by), apart from that superuser\'s own snippets');
    const src = fs.readFileSync(path.join(ROOT, 'services', 'mcpSnippets.js'), 'utf8');
    expect(src).toContain('async function reviewsLastHourForApprover(db, approverId) {');
    expect(src).toContain('WHERE g.approved_by = ? AND s.review_started_at > UTC_TIMESTAMP() - INTERVAL 1 HOUR');
    expect(src).toContain('WHERE user_id = ? AND review_started_at > UTC_TIMESTAMP() - INTERVAL 1 HOUR');
  });

  test('mcp_snippet_openers.owner_user_id: who named, for both kinds of code; always a person; no foreign key, as before', () => {
    const n = OPENERS_OWNER.new;
    expect(OPENERS_OWNER.old.endsWith('. No foreign key')).toBe(true);
    expect(n.endsWith('. No foreign key')).toBe(true);
    expect(n.startsWith('users.user — the person who named opener_user_id: ')).toBe(true);
    expect(n).toContain('the person whose AI connections filed the code, or who approved the connection of an AI user that filed it');
    expect(n).toContain('Always a person, never an AI user.');
  });

  test('laterComment: the new text of a target, for the older scripts; a comment this file does not have throws', () => {
    for (const t of M.TARGETS) expect(M.laterComment(t.table, t.column)).toBe(t.new);
    expect(M.laterComment('mcp_snippets')).toBe(SNIP_TABLE.new);
    expect(() => M.laterComment('mcp_snippets', 'title')).toThrow(/has no comment for mcp_snippets\.title/);
    expect(() => M.laterComment('users')).toThrow(/has no comment for the table users/);
  });

  test('the code the new texts describe is there: an AI user is user_type 2, a list\'s owner must be a person, the approver is read off the grant', () => {
    const kind = require('../lib/userKind');
    expect(kind.isAi({ user_type: 2 })).toBe(true);
    expect(kind.isAi({ user_type: 1 })).toBe(false);
    const src = fs.readFileSync(path.join(ROOT, 'services', 'mcpSnippets.js'), 'utf8');
    expect(src).toContain("JOIN users ow ON ow.user = o.owner_user_id");
    expect(src).toContain("personSql('ow')");
    expect(src).toContain('const approverId = tokens.approverOf(g);');
    expect(src).toContain('if (!isId(approverId)) return { ownerId: null, ai: null, problem };');
    expect(src).toContain('return { ownerId: approverId, ai: { userId: Number(row.user_id), approverId }, problem };');
  });
});

describe('the statements, the filed migration and the dump (no database)', () => {
  test('one statement per target: a MODIFY that restates the column whole, instantly, or a table comment in place with no copy', () => {
    expect(M.ALTERS).toHaveLength(7);
    expect(M.ALTERS).toEqual(M.TARGETS.map(M.alterSql));
    expect(M.USER_ID).toEqual({ ddl: 'tinyint NOT NULL', type: 'tinyint', nullable: 'NO', dflt: null, extra: '', charset: null, collation: null, generated: '', key: 'MUL' });
    const lit = (s) => "'" + s.replace(/'/g, "''") + "'";
    expect(M.ALTERS[0]).toBe('ALTER TABLE `mcp_snippets` MODIFY COLUMN `user_id` tinyint NOT NULL COMMENT ' + lit(SNIP_USER.new) + ', ALGORITHM=INSTANT');
    expect(M.ALTERS[1]).toBe('ALTER TABLE `mcp_snippets` COMMENT = ' + lit(SNIP_TABLE.new) + ', ALGORITHM=INPLACE, LOCK=NONE');
    expect(M.ALTERS[2]).toBe('ALTER TABLE `mcp_snippet_openers` COMMENT = ' + lit(OPENERS_TABLE.new) + ', ALGORITHM=INPLACE, LOCK=NONE');
    expect(M.ALTERS[3]).toBe('ALTER TABLE `mcp_grants` MODIFY COLUMN `user_id` tinyint NOT NULL COMMENT ' + lit(GRANT_USER.new) + ', ALGORITHM=INSTANT');
    expect(M.NULL_DATETIME).toEqual({ ddl: 'datetime DEFAULT NULL', type: 'datetime', nullable: 'YES', dflt: null, extra: '', charset: null, collation: null, generated: '', key: '' });
    expect(M.OWNER_ID).toEqual({ ddl: 'int NOT NULL', type: 'int', nullable: 'NO', dflt: null, extra: '', charset: null, collation: null, generated: '', key: 'PRI' });
    expect(M.ALTERS[4]).toBe('ALTER TABLE `mcp_snippets` MODIFY COLUMN `withdrawn_at` datetime DEFAULT NULL COMMENT ' + lit(WITHDRAWN.new) + ', ALGORITHM=INSTANT');
    expect(M.ALTERS[5]).toBe('ALTER TABLE `mcp_snippets` MODIFY COLUMN `review_started_at` datetime DEFAULT NULL COMMENT ' + lit(REVIEW_STARTED.new) + ', ALGORITHM=INSTANT');
    expect(M.ALTERS[6]).toBe('ALTER TABLE `mcp_snippet_openers` MODIFY COLUMN `owner_user_id` int NOT NULL COMMENT ' + lit(OPENERS_OWNER.new) + ', ALGORITHM=INSTANT');
    // every quote inside a literal is doubled: the literal ends where the statement says it does
    for (const s of M.ALTERS) expect(s).toMatch(/^ALTER TABLE `\w+` (MODIFY COLUMN `\w+` (tinyint NOT NULL|datetime DEFAULT NULL|int NOT NULL) COMMENT|COMMENT =) '(?:[^']|'')*', ALGORITHM=(INSTANT|INPLACE, LOCK=NONE)$/);
  });

  test('ref/migrations/2026-12-29_ai_user_b2_comments.sql holds the script\'s statements, byte for byte, and nothing else that runs', () => {
    const body = fs.readFileSync(SQL_FILE, 'utf8');
    const statements = body.split('\n').filter((l) => l.trim() && !/^\s*--/.test(l));
    expect(statements).toEqual(M.ALTERS.map((s) => s + ';'));
  });

  test('no file of this slice writes a schema name: the script asks about DATABASE() and qualifies no table', () => {
    const src = fs.readFileSync(SCRIPT, 'utf8');
    expect(src.match(/(TABLE|TRIGGER)_SCHEMA = DATABASE\(\)/g)).toHaveLength(5);
    expect(src).not.toMatch(/(TABLE|TRIGGER)_SCHEMA\s*=\s*['"?]/);
    expect(src).not.toMatch(/`[A-Za-z0-9_]+`\.`?(mcp_grants|mcp_snippets|mcp_snippet_openers|users)/);
    expect(fs.readFileSync(SQL_FILE, 'utf8')).not.toMatch(/`\.`/);
  });

  test('scripts/tenants.js migrate takes it: it reads env database and env port, has an --apply mode, loads no app module, is not on the deny list', () => {
    const src = fs.readFileSync(SCRIPT, 'utf8');
    expect(runner.takesSchemaFromEnv(src)).toBe(true);
    expect(runner.readsPortFromEnv(src)).toBe(true);
    expect(runner.hasApplyMode(src)).toBe(true);
    expect(runner.usesAppModules(src)).toBe(false);
    const found = runner.resolveScript('scripts/aiUserB2Comments.js');
    expect(found.problem).toBeUndefined();
    expect(found.rel).toBe('scripts/aiUserB2Comments.js');
    // and it reads no test-database address of its own, so nothing can point it away from the tenant's schema
    expect(src).not.toMatch(/process\.env\.[A-Z0-9_]*(DB_URL|MYSQL_URL|TEST_URL)/);
  });

  test('ref/database.sql, before the migration or after it: each of the seven comments is the old text or the new one, on a column of the definition the statement restates', () => {
    const dump = fs.readFileSync(path.join(ROOT, 'ref', 'database.sql'), 'utf8');
    const lines = dump.split('\n');
    const tableOf = (name) => {
      const start = lines.findIndex((l) => l === 'CREATE TABLE `' + name + '` (');
      expect(start).toBeGreaterThan(-1);
      const end = lines.findIndex((l, i) => i > start && l.startsWith(') ENGINE='));
      return { cols: lines.slice(start + 1, end), tail: lines[end] };
    };
    const lit = (s) => "'" + s.replace(/'/g, "''") + "'";
    for (const t of M.TARGETS) {
      const def = tableOf(t.table);
      if (t.column) {
        const mine = def.cols.filter((l) => l.startsWith('  `' + t.column + '` '));
        expect(mine).toHaveLength(1);
        expect(['old', 'new'].map((k) => '  `' + t.column + '` ' + t.shape.ddl + ' COMMENT ' + lit(t[k]) + ',')).toContain(mine[0]);
      } else {
        const m = def.tail.match(/^\) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT=('(?:[^']|'')*');$/);
        expect(m).not.toBeNull();
        expect([lit(t.old), lit(t.new)]).toContain(m[1]);
      }
    }
    // USER_ID.key 'MUL': user_id leads a non-unique key on both tables
    expect(dump).toMatch(/ALTER TABLE `mcp_snippets`\n  ADD PRIMARY KEY \(`id`\),\n  ADD KEY `idx_mcp_snippets_user` \(`user_id`,`created_at`\)/);
    expect(dump).toMatch(/ALTER TABLE `mcp_grants`\n  ADD PRIMARY KEY \(`id`\),\n  ADD KEY `idx_mcp_grants_user` \(`user_id`,`revoked_at`\)/);
    // OWNER_ID.key 'PRI', and NULL_DATETIME.key '': neither datetime column is in any key of mcp_snippets
    expect(dump).toMatch(/ALTER TABLE `mcp_snippet_openers`\n  ADD PRIMARY KEY \(`owner_user_id`,`opener_user_id`\);/);
    const snippetKeys = dump.match(/ALTER TABLE `mcp_snippets`\n  ADD PRIMARY KEY[^;]*;/)[0];
    expect(snippetKeys).not.toMatch(/withdrawn_at|review_started_at/);
    for (const t of M.TABLES) expect(dump).not.toMatch(new RegExp('CREATE TRIGGER [^\\n]* ON `' + t + '`'));
  });
});

describe('CHECK (no --apply)', () => {
  test('all seven old: the plan is printed, ONE GO line that names the runner, and nothing but SET SESSION and SELECT was sent', async () => {
    const conn = fakeConn();
    const before = copy(conn.db);
    const r = await run(conn, false);
    // never a bare `node scripts/aiUserB2Comments.js --apply`: started by the runner for another tenant, that would reach the environment-wired one
    expect([r.ok, r.changed, r.line]).toEqual([true, [], `GO — CHECK passed, nothing written. Next: ${RUNNER} --apply`]);
    expect(r.out).not.toMatch(/Next: node scripts\/aiUserB2Comments\.js/);
    expect(r.out).toContain('Plan (7 statements, comments only):\n' + M.ALTERS.map((s) => s + ';').join('\n') + '\n');
    for (const l of LABELS) expect(r.out).toContain(`${l}: the old comment — to rewrite`);
    expect(writes(conn)).toEqual([]);
    expect(conn.db).toEqual(before);
    expect(goLines(r.out)).toEqual([r.line]);
    expect(r.out).toContain('=== AI user B2 — seven schema comments — CHECK (read-only) ===');
  });

  test('all seven new: GO, nothing to apply, no plan', async () => {
    const conn = fakeConn(model('new'));
    const r = await run(conn, false);
    expect([r.ok, r.changed, r.line]).toEqual([true, [], 'GO — the seven comments are the new ones; nothing to apply.']);
    for (const l of LABELS) expect(r.out).toContain(`${l}: the new comment — nothing to do`);
    expect(r.out).not.toContain('Plan (');
    expect(writes(conn)).toEqual([]);
  });

  test('two already new: the plan holds only the five that differ', async () => {
    const db = model();
    db.mcp_snippets.comment = SNIP_TABLE.new;
    db.mcp_grants.cols[1].comment = GRANT_USER.new;
    const conn = fakeConn(db);
    const r = await run(conn, false);
    expect(r.out).toContain('Plan (5 statements, comments only):\n' + M.ALTERS.filter((_s, i) => i !== 1 && i !== 3).map((s) => s + ';').join('\n') + '\n');
    expect(r.out).not.toContain(M.ALTERS[1]);
    expect(r.out).not.toContain(M.ALTERS[3]);
    expect(writes(conn)).toEqual([]);
  });

  test('started for one named schema, the next command names that schema', async () => {
    const r = await run(fakeConn(), false, { self: 'node scripts/aiUserB2Comments.js --database other_test' });
    expect(r.line).toBe('GO — CHECK passed, nothing written. Next: node scripts/aiUserB2Comments.js --database other_test --apply');
  });
});

describe('--apply', () => {
  test('lock_wait_timeout is set low first: before anything is read, and before every ALTER', async () => {
    const conn = fakeConn();
    await run(conn, true);
    expect(conn.sent[0]).toBe('SET SESSION lock_wait_timeout = 5');
    const firstAlter = conn.sent.findIndex((s) => /^ALTER/.test(s));
    expect(firstAlter).toBeGreaterThan(0);
    expect(conn.sent.indexOf('SET SESSION lock_wait_timeout = 5')).toBeLessThan(firstAlter);
    expect(conn.sent.filter((s) => /^SET /.test(s))).toEqual(['SET SESSION lock_wait_timeout = 5']);   // and nothing sets it back up
    const check = fakeConn();
    await run(check, false);
    expect(check.sent[0]).toBe('SET SESSION lock_wait_timeout = 5');
  });

  test('all seven old: the seven ALTERs in order and nothing else that writes; the comments are the new ones and NOTHING else moved', async () => {
    const conn = fakeConn();
    const expected = copy(model('new'));
    const r = await run(conn, true);
    expect(alters(conn)).toEqual(M.ALTERS);
    expect(writes(conn)).toEqual(M.ALTERS);
    expect([r.ok, r.changed]).toEqual([true, LABELS]);
    // the model after the run is the model with the seven new comments: every type, NOT NULL, default, key and other comment as it was
    expect(conn.db).toEqual(expected);
    expect(conn.db.mcp_snippets.cols[1]).toEqual(col('user_id', 'tinyint', 'NO', { key: 'MUL', comment: SNIP_USER.new }));
    expect(conn.db.mcp_grants.cols[1]).toEqual(col('user_id', 'tinyint', 'NO', { key: 'MUL', comment: GRANT_USER.new }));
    expect(conn.db.mcp_snippets.cols[5]).toEqual(col('withdrawn_at', 'datetime', 'YES', { comment: WITHDRAWN.new }));
    expect(conn.db.mcp_snippets.cols[6]).toEqual(col('review_started_at', 'datetime', 'YES', { comment: REVIEW_STARTED.new }));
    expect(conn.db.mcp_snippet_openers.cols[0]).toEqual(col('owner_user_id', 'int', 'NO', { key: 'PRI', comment: OPENERS_OWNER.new }));
    for (const l of LABELS) expect(r.out).toContain(`  ✓ ${l}`);
    expect(r.out).toContain('  ✓ verified: each comment reads back as written; every column definition, key, foreign key and trigger is as it was');
    expect(r.line).toBe('GO — comments rewritten: mcp_snippets.user_id, mcp_snippets (table), mcp_snippet_openers (table), mcp_grants.user_id, '
      + 'mcp_snippets.withdrawn_at, mcp_snippets.review_started_at, mcp_snippet_openers.owner_user_id; nothing else changed. '
      + 'Next: the same on every other tenant schema (node scripts/tenants.js migrate scripts/aiUserB2Comments.js --apply runs them all); any commit then regenerates ref/database.sql.');
    expect(goLines(r.out)).toEqual([r.line]);
  });

  test('only the comments that differ are written: four already new, three ALTERs', async () => {
    const db = model();
    db.mcp_snippets.cols[1].comment = SNIP_USER.new;
    db.mcp_snippet_openers.comment = OPENERS_TABLE.new;
    db.mcp_snippets.cols[6].comment = REVIEW_STARTED.new;
    db.mcp_snippet_openers.cols[0].comment = OPENERS_OWNER.new;
    const conn = fakeConn(db);
    const r = await run(conn, true);
    expect(writes(conn)).toEqual([M.ALTERS[1], M.ALTERS[3], M.ALTERS[4]]);
    expect([r.ok, r.changed]).toEqual([true, [LABELS[1], LABELS[3], LABELS[4]]]);
    expect(conn.db).toEqual(model('new'));
  });

  test('run again, --apply or CHECK: nothing is sent', async () => {
    const conn = fakeConn();
    await run(conn, true);
    for (const apply of [true, false]) {
      conn.sent.length = 0;
      const again = await run(conn, apply);
      expect([again.ok, again.changed, writes(conn)]).toEqual([true, [], []]);
      expect(again.line).toBe('GO — the seven comments are the new ones; nothing to apply.');
    }
    expect(conn.db).toEqual(model('new'));
  });

  test('an ALTER fails (a metadata lock it would not wait for): NO-GO naming what was sent, the rest not sent, and a re-run finishes', async () => {
    const conn = fakeConn(model(), { failOn: LABELS[2] });
    const first = await run(conn, true);
    expect([first.ok, first.changed]).toEqual([false, [LABELS[0], LABELS[1]]]);
    expect(first.line).toBe('NO-GO — could not rewrite the comment of mcp_snippet_openers (table): ER_LOCK_WAIT_TIMEOUT Lock wait timeout exceeded. A failed ALTER changes nothing. '
      + `Statements this run sent: mcp_snippets.user_id, mcp_snippets (table). Re-run ${RUNNER} (CHECK), then --apply.`);
    expect(alters(conn)).toEqual(M.ALTERS.slice(0, 3));          // nothing after it was sent
    expect(conn.db.mcp_grants.cols[1].comment).toBe(GRANT_USER.old);
    expect(goLines(first.out)).toEqual([first.line]);
    const again = fakeConn(conn.db);
    const second = await run(again, true);
    expect([second.ok, second.changed]).toEqual([true, LABELS.slice(2)]);
    expect(writes(again)).toEqual(M.ALTERS.slice(2));
    expect(again.db).toEqual(model('new'));
  });

  test('the first ALTER fails: nothing was changed, said so', async () => {
    const conn = fakeConn(model(), { failOn: LABELS[0] });
    const r = await run(conn, true);
    expect([r.ok, r.changed]).toEqual([false, []]);
    expect(r.line).toContain('A failed ALTER changes nothing. Nothing was changed. Re-run');
    expect(conn.db).toEqual(model());
  });
});

describe('a state the script was not written for: NO-GO before the first write, in CHECK and in --apply', () => {
  const NOT_EXPECTED = 'NO-GO — the database is not in a state this script expects (above). Nothing was changed.';
  const shapes = [
    ['another type', (c) => { c.type = 'int'; }, /mcp_grants\.user_id is int, not tinyint/],
    ['nullable', (c) => { c.nullable = 'YES'; }, /mcp_grants\.user_id is nullable, and the statement restates it as tinyint NOT NULL/],
    ['a default', (c) => { c.dflt = '0'; }, /mcp_grants\.user_id has the default "0", and the statement restates it as tinyint NOT NULL/],
    ['an extra', (c) => { c.extra = 'auto_increment'; }, /mcp_grants\.user_id carries "auto_increment"/],
    ['a character set and collation', (c) => { c.charset = 'utf8mb4'; c.collation = 'utf8mb4_bin'; }, /mcp_grants\.user_id has the character set utf8mb4 and the collation utf8mb4_bin/],
    ['a collation alone', (c) => { c.collation = 'utf8mb4_bin'; }, /the collation utf8mb4_bin; a tinyint has neither/],
    ['generated', (c) => { c.generated = '(`id` + 1)'; }, /mcp_grants\.user_id is a generated column/],
    ['no key', (c) => { c.key = ''; }, /mcp_grants\.user_id has the key "", not "MUL"/],
    ['a unique key', (c) => { c.key = 'UNI'; }, /mcp_grants\.user_id has the key "UNI", not "MUL"/],
  ];
  test.each(shapes)('mcp_grants.user_id with %s: refused, and the six other comments are NOT rewritten either', async (_name, bend, says) => {
    for (const apply of [false, true]) {
      const db = model();
      bend(db.mcp_grants.cols[1]);
      const before = copy(db);
      const conn = fakeConn(db);
      const r = await run(conn, apply);
      expect([r.ok, r.changed, r.line]).toEqual([false, [], NOT_EXPECTED]);
      expect(r.out).toMatch(says);
      expect(r.out).toContain('mcp_grants.user_id: NOT as expected');
      expect(writes(conn)).toEqual([]);
      expect(conn.db).toEqual(before);
      expect(goLines(r.out)).toEqual([r.line]);
    }
  });

  test('the same holds for mcp_snippets.user_id, whose target is judged first', async () => {
    const db = model();
    db.mcp_snippets.cols[1].nullable = 'YES';
    const conn = fakeConn(db);
    const r = await run(conn, true);
    expect([r.ok, r.line]).toEqual([false, NOT_EXPECTED]);
    expect(r.out).toContain('  ✗ mcp_snippets.user_id is nullable, and the statement restates it as tinyint NOT NULL');
    expect(writes(conn)).toEqual([]);
  });

  test.each([
    ['mcp_snippets.withdrawn_at NOT NULL', (db) => { db.mcp_snippets.cols[5].nullable = 'NO'; }, '  ✗ mcp_snippets.withdrawn_at is NOT NULL, and the statement restates it as datetime DEFAULT NULL'],
    ['mcp_snippets.withdrawn_at with a default', (db) => { db.mcp_snippets.cols[5].dflt = 'CURRENT_TIMESTAMP'; }, '  ✗ mcp_snippets.withdrawn_at has the default "CURRENT_TIMESTAMP", and the statement restates it as datetime DEFAULT NULL'],
    ['mcp_snippets.withdrawn_at with ON UPDATE', (db) => { db.mcp_snippets.cols[5].extra = 'on update CURRENT_TIMESTAMP'; }, '  ✗ mcp_snippets.withdrawn_at carries "on update CURRENT_TIMESTAMP"'],
    ['mcp_snippets.review_started_at as a timestamp', (db) => { db.mcp_snippets.cols[6].type = 'timestamp'; }, '  ✗ mcp_snippets.review_started_at is timestamp, not datetime'],
    ['mcp_snippets.review_started_at in a key', (db) => { db.mcp_snippets.cols[6].key = 'MUL'; }, '  ✗ mcp_snippets.review_started_at has the key "MUL", not ""'],
    ['mcp_snippet_openers.owner_user_id as a tinyint', (db) => { db.mcp_snippet_openers.cols[0].type = 'tinyint'; }, '  ✗ mcp_snippet_openers.owner_user_id is tinyint, not int'],
    ['mcp_snippet_openers.owner_user_id out of the primary key', (db) => { db.mcp_snippet_openers.cols[0].key = 'MUL'; }, '  ✗ mcp_snippet_openers.owner_user_id has the key "MUL", not "PRI"'],
    ['mcp_snippets.review_started_at missing (a table before S3)', (db) => { db.mcp_snippets.cols.splice(6, 1); }, '  ✗ mcp_snippets.review_started_at does not exist'],
  ])('%s: refused, nothing written', async (_name, bend, says) => {
    for (const apply of [false, true]) {
      const db = model();
      bend(db);
      const before = copy(db);
      const conn = fakeConn(db);
      const r = await run(conn, apply);
      expect([r.ok, r.changed, r.line]).toEqual([false, [], NOT_EXPECTED]);
      expect(r.out).toContain(says);
      expect(writes(conn)).toEqual([]);
      expect(conn.db).toEqual(before);
    }
  });

  test('a shape is judged even when the comment is already the new one', async () => {
    const db = model('new');
    db.mcp_grants.cols[1].type = 'smallint';
    const r = await run(fakeConn(db), true);
    expect([r.ok, r.line]).toEqual([false, NOT_EXPECTED]);
    expect(r.out).toContain('  ✗ mcp_grants.user_id is smallint, not tinyint');
  });

  test.each([
    ['a column comment', (db) => { db.mcp_grants.cols[1].comment = 'somebody wrote this by hand'; }, '  ✗ mcp_grants.user_id carries a comment that is neither the old text nor the new one — read it before changing it: "somebody wrote this by hand"'],
    ['a table comment', (db) => { db.mcp_snippets.comment = 'somebody wrote this by hand'; }, '  ✗ mcp_snippets (table) carries a comment that is neither the old text nor the new one — read it before changing it: "somebody wrote this by hand"'],
    ['an empty comment', (db) => { db.mcp_snippet_openers.comment = ''; }, '  ✗ mcp_snippet_openers (table) carries a comment that is neither the old text nor the new one — read it before changing it: ""'],
    ['the old text with one more word', (db) => { db.mcp_snippets.cols[1].comment = SNIP_USER.old + ' indeed'; }, 'mcp_snippets.user_id carries a comment that is neither the old text nor the new one'],
  ])('%s that is neither text is never overwritten, and nothing else is written', async (_name, bend, says) => {
    for (const apply of [false, true]) {
      const db = model();
      bend(db);
      const before = copy(db);
      const conn = fakeConn(db);
      const r = await run(conn, apply);
      expect([r.ok, r.changed, r.line]).toEqual([false, [], NOT_EXPECTED]);
      expect(r.out).toContain(says);
      expect(writes(conn)).toEqual([]);
      expect(conn.db).toEqual(before);
    }
  });

  test.each([['mcp_snippets'], ['mcp_snippet_openers'], ['mcp_grants']])('no %s table: refused, nothing written', async (table) => {
    const db = model();
    delete db[table];
    const conn = fakeConn(db);
    const r = await run(conn, true);
    expect([r.ok, r.line]).toEqual([false, NOT_EXPECTED]);
    expect(r.out).toContain(`  ✗ the table ${table} does not exist in this database`);
    expect(writes(conn)).toEqual([]);
  });

  test('no user_id column: refused, nothing written', async () => {
    const db = model();
    db.mcp_grants.cols.splice(1, 1);
    const conn = fakeConn(db);
    const r = await run(conn, true);
    expect([r.ok, r.line]).toEqual([false, NOT_EXPECTED]);
    expect(r.out).toContain('  ✗ mcp_grants.user_id does not exist');
    expect(writes(conn)).toEqual([]);
  });
});

describe('the read-back after each ALTER: a server that did anything but change that one comment is a NO-GO', () => {
  const faults = [
    ['stored another comment', LABELS[0], (db) => { db.mcp_snippets.cols[1].comment = ''; }, /mcp_snippets\.user_id does not carry the new comment after the ALTER/],
    ['did not take a table comment', LABELS[1], (db) => { db.mcp_snippets.comment = SNIP_TABLE.old; }, /mcp_snippets \(table\) does not carry the new comment after the ALTER/],
    ['made the column nullable', LABELS[0], (db) => { db.mcp_snippets.cols[1].nullable = 'YES'; }, /mcp_snippets changed beyond the comment of mcp_snippets\.user_id/],
    ['changed the column type', LABELS[3], (db) => { db.mcp_grants.cols[1].type = 'int'; }, /mcp_grants changed beyond the comment of mcp_grants\.user_id/],
    ['gave the column a default', LABELS[3], (db) => { db.mcp_grants.cols[1].dflt = '0'; }, /mcp_grants changed beyond the comment of mcp_grants\.user_id/],
    ['moved another column\'s comment', LABELS[0], (db) => { db.mcp_snippets.cols[2].comment = 'moved'; }, /mcp_snippets changed beyond the comment of mcp_snippets\.user_id/],
    ['changed another column', LABELS[1], (db) => { db.mcp_snippets.cols[3].type = 'varchar(200)'; }, /mcp_snippets changed beyond the comment of mcp_snippets \(table\)/],
    ['moved the table comment with a column\'s', LABELS[3], (db) => { db.mcp_grants.comment = 'moved'; }, /mcp_grants changed beyond the comment of mcp_grants\.user_id/],
    ['moved a column comment with the table\'s', LABELS[2], (db) => { db.mcp_snippet_openers.cols[0].comment = 'moved'; }, /mcp_snippet_openers changed beyond the comment of mcp_snippet_openers \(table\)/],
    ['dropped a key', LABELS[3], (db) => { db.mcp_grants.keys.pop(); }, /mcp_grants changed beyond the comment/],
    ['dropped a foreign key', LABELS[1], (db) => { db.mcp_snippets.fks.pop(); }, /mcp_snippets changed beyond the comment/],
    ['gained a trigger', LABELS[2], (db) => { db.mcp_snippet_openers.triggers.push('trg_x'); }, /mcp_snippet_openers changed beyond the comment/],
    ['changed the collation', LABELS[1], (db) => { db.mcp_snippets.collation = 'utf8mb4_bin'; }, /mcp_snippets changed beyond the comment/],
    ['changed the engine', LABELS[2], (db) => { db.mcp_snippet_openers.engine = 'MyISAM'; }, /mcp_snippet_openers changed beyond the comment/],
    ['reordered the columns', LABELS[0], (db) => { db.mcp_snippets.cols.push(db.mcp_snippets.cols.splice(2, 1)[0]); }, /mcp_snippets changed beyond the comment/],
    // the ordinal position alone: the columns come back in the same order under other numbers
    ['moved the target column to another ordinal position', LABELS[3], (db) => { db.mcp_grants.cols[1].pos = 9; }, /mcp_grants changed beyond the comment of mcp_grants\.user_id/],
    ['moved another column to another ordinal position', LABELS[4], (db) => { db.mcp_snippets.cols[3].pos = 12; }, /mcp_snippets changed beyond the comment of mcp_snippets\.withdrawn_at/],
    ['made a datetime NOT NULL', LABELS[4], (db) => { db.mcp_snippets.cols[5].nullable = 'NO'; }, /mcp_snippets changed beyond the comment of mcp_snippets\.withdrawn_at/],
    ['took a column out of the primary key', LABELS[6], (db) => { db.mcp_snippet_openers.cols[0].key = ''; }, /mcp_snippet_openers changed beyond the comment of mcp_snippet_openers\.owner_user_id/],
    ['dropped the table', LABELS[2], (db) => { delete db.mcp_snippet_openers; }, /the table mcp_snippet_openers is no longer there/],
  ];
  test.each(faults)('a server that %s at %s', async (_name, at, fault, says) => {
    const conn = fakeConn(model(), { after: (db, label) => { if (label === at) fault(db); } });
    const r = await run(conn, true);
    expect(r.ok).toBe(false);
    expect(r.out).toMatch(says);
    expect(r.line).toMatch(new RegExp('^NO-GO — the result does not verify at ' + at.replace(/[.()]/g, '\\$&') + ' \\(above\\)\\. Statements this run sent: '));
    expect(r.changed[r.changed.length - 1]).toBe(at);                    // the statement WAS sent, and the line says so
    expect(alters(conn)).toEqual(M.ALTERS.slice(0, LABELS.indexOf(at) + 1));   // and nothing after it
    expect(goLines(r.out)).toEqual([r.line]);
    expect(r.out).not.toContain(`  ✓ ${at}`);
  });

  test('the end state is read once more, fresh: a comment that went back after its own read-back is caught', async () => {
    // the last statement's read-back passes; the server then loses the FIRST comment
    let armed = false;
    const conn = fakeConn(model(), { after: (db, label) => { if (label === LABELS[6]) armed = true; } });
    const real = conn.query;
    let readsAfter = 0;
    conn.query = async (sql, params) => {
      // the last ALTER's own read-back is five reads of its table; anything read after those is the end-state pass
      if (armed && /FROM information_schema/.test(String(sql)) && ++readsAfter > 5) conn.db.mcp_snippets.cols[1].comment = SNIP_USER.old;
      return real(sql, params);
    };
    const r = await run(conn, true);
    expect(r.ok).toBe(false);
    expect(r.out).toContain('  ✗ mcp_snippets.user_id still carries the old comment');
    expect(r.line).toMatch(/^NO-GO — the end state does not verify \(above\)\. Statements this run sent: mcp_snippets\.user_id, /);
  });
});

describe('a read-back that FAILS after a statement was taken: NO-GO that names what was sent, never "nothing was changed"', () => {
  test('the connection is lost right after the first ALTER: run() answers, it does not throw; the line names the statement and how to resume', async () => {
    const conn = fakeConn(model(), { deafAfter: LABELS[0] });
    const r = await run(conn, true);           // a throw here would reach the command line's catch, whose line says nothing was changed
    expect([r.ok, r.changed]).toEqual([false, [LABELS[0]]]);
    expect(r.line).toBe('NO-GO — the comment of mcp_snippets.user_id was rewritten, and mcp_snippets could not be read back: PROTOCOL_CONNECTION_LOST Connection lost: The server closed the connection.. '
      + `Statements this run sent: mcp_snippets.user_id. None of the rest was sent. Re-run ${RUNNER} (CHECK): it reads the live state, and --apply resumes.`);
    expect(r.line).not.toMatch(/Nothing was changed/);
    expect(alters(conn)).toEqual([M.ALTERS[0]]);                       // and nothing was sent after it
    expect(conn.db.mcp_snippets.cols[1].comment).toBe(SNIP_USER.new);   // the statement WAS taken
    expect(goLines(r.out)).toEqual([r.line]);
    expect(r.out).not.toContain('  ✓ mcp_snippets.user_id');
    // the re-run the line asks for: it finds that comment in place and writes the other six
    const again = fakeConn(conn.db);
    const second = await run(again, true);
    expect([second.ok, second.changed]).toEqual([true, LABELS.slice(1)]);
    expect(writes(again)).toEqual(M.ALTERS.slice(1));
  });

  test('lost part way through a read-back, at a later statement: the same, and every statement sent so far is named', async () => {
    const conn = fakeConn(model(), { deafAfter: LABELS[2], deafReads: 3 });
    const r = await run(conn, true);
    expect([r.ok, r.changed]).toEqual([false, LABELS.slice(0, 3)]);
    expect(r.line).toMatch(/^NO-GO — the comment of mcp_snippet_openers \(table\) was rewritten, and mcp_snippet_openers could not be read back: PROTOCOL_CONNECTION_LOST /);
    expect(r.line).toContain('Statements this run sent: mcp_snippets.user_id, mcp_snippets (table), mcp_snippet_openers (table). None of the rest was sent.');
    expect(alters(conn)).toEqual(M.ALTERS.slice(0, 3));
  });

  test('lost at the final read of the end state, every statement sent and read back: NO-GO that names all seven', async () => {
    const conn = fakeConn(model(), { deafAfter: LABELS[6], deafReads: 5 });     // the last statement's own read-back (five reads) still answers
    const r = await run(conn, true);
    expect([r.ok, r.changed]).toEqual([false, LABELS]);
    expect(r.line).toMatch(/^NO-GO — every statement was sent and read back, and the end state could not be read once more: PROTOCOL_CONNECTION_LOST /);
    expect(r.line).toContain('Statements this run sent: ' + LABELS.join(', ') + '.');
    expect(r.line).not.toMatch(/Nothing was changed/);
    expect(conn.db).toEqual(model('new'));
  });

  test('a read that fails BEFORE anything was sent still throws, and nothing was sent', async () => {
    const conn = fakeConn(model());
    const real = conn.query;
    conn.query = async (sql, params) => { if (/FROM information_schema\.COLUMNS/.test(String(sql))) throw new Error('boom'); return real(sql, params); };
    await expect(M.run(conn, { apply: true, say: () => {} })).rejects.toThrow('boom');
    expect(writes(conn)).toEqual([]);
  });
});

describe('the pieces', () => {
  test('kept(): everything of a table but the one comment the target names', async () => {
    const st = await M.tableState(fakeConn(), 'mcp_snippets');
    const other = await M.tableState(fakeConn(model('new')), 'mcp_snippets');
    // old and new models differ in exactly the two targets of this table
    expect(M.kept(st, SNIP_USER)).not.toBe(M.kept(other, SNIP_USER));       // the table comment differs, and is kept for a column target
    expect(M.kept(st, SNIP_TABLE)).not.toBe(M.kept(other, SNIP_TABLE));     // user_id's comment differs, and is kept for a table target
    const half = model(); half.mcp_snippets.cols[1].comment = SNIP_USER.new;
    expect(M.kept(await M.tableState(fakeConn(half), 'mcp_snippets'), SNIP_USER)).toBe(M.kept(st, SNIP_USER));
    expect(M.commentOf(st, SNIP_USER)).toBe(SNIP_USER.old);
    expect(M.commentOf(st, SNIP_TABLE)).toBe(SNIP_TABLE.old);
    expect(await M.tableState(fakeConn(), 'no_such_table')).toBeNull();
  });

  test('judge(): new, old, wrong', async () => {
    const oldSt = await M.tableState(fakeConn(), 'mcp_grants');
    const newSt = await M.tableState(fakeConn(model('new')), 'mcp_grants');
    expect(M.judge(oldSt, GRANT_USER)).toEqual({ status: 'old', problems: [] });
    expect(M.judge(newSt, GRANT_USER)).toEqual({ status: 'new', problems: [] });
    expect(M.judge(null, GRANT_USER).status).toBe('wrong');
  });

  test('parseArgs: nothing, --apply, --database <schema>; anything else is refused', () => {
    expect(M.parseArgs([])).toEqual({ apply: false, database: null });
    expect(M.parseArgs(['--apply'])).toEqual({ apply: true, database: null });
    expect(M.parseArgs(['--database', 'firm_two', '--apply'])).toEqual({ apply: true, database: 'firm_two' });
    for (const bad of [['--aply'], ['--apply', '--apply'], ['--database'], ['--database', 'a.b'], ['--database', 'a', '--database', 'b'], ['x']]) {
      expect(M.parseArgs(bad).error).toMatch(/^Unknown or malformed arguments: /);
    }
  });

  test('the command line refuses a mistyped option before it connects to anything: exit 1, one NO-GO line', () => {
    // no database is reached: the arguments are judged before the proxy and the connection (and the child gets no environment but PATH)
    // and should a change ever let it past the arguments, it has nowhere to go: dotenv never replaces a variable that is set
    const inert = { PATH: process.env.PATH, host: '127.0.0.1', port: '9', user: 'x', password: 'x', database: 'x_test', DEV_SQL_PROXY_INSTANCE: '' };
    const r = spawnSync(process.execPath, [SCRIPT, '--aply'], { encoding: 'utf8', timeout: 20000, env: inert });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('Unknown or malformed arguments: --aply');
    expect(r.stdout.trim().split('\n').pop()).toBe('NO-GO — pass nothing (CHECK), --apply, and optionally --database <schema>. Nothing was changed.');
    const src = fs.readFileSync(SCRIPT, 'utf8');
    expect(src.indexOf('if (args.error) {')).toBeLessThan(src.indexOf('await ensureSqlProxy()'));
    expect(src.indexOf('if (args.error) {')).toBeLessThan(src.indexOf("require('dotenv')"));     // and before .env is loaded
    expect(src.indexOf('if (args.error) {')).toBeGreaterThan(-1);
  });
});
