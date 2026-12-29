// tests/aiUserB2Comments.olderScripts.test.js
//
// The two older migration scripts that hold the OLD texts of comments
// scripts/aiUserB2Comments.js rewrites, on scripted connections (no database):
//
//   scripts/mcpSnippetsS3Migrate.js         the table comment of mcp_snippets,
//                                           withdrawn_at's and review_started_at's
//   scripts/mcpSnippetOpenersS4Migrate.js   the table comment of
//                                           mcp_snippet_openers and owner_user_id's
//
// Before this slice, run after the comment migration, S3's --apply wrote its
// own older texts back and said GO, S3's CHECK turned NO-GO on
// review_started_at, and S4's CHECK turned NO-GO. Now each counts its own
// text OR the later one as in place:
//   - S3: with the later texts in place, CHECK and --apply say nothing to do
//     and send no statement; where one of its two comments is neither text,
//     its statement rewrites that one alone — never the later text;
//   - S4: with the later texts in place (both, or either one: the comment
//     migration is resumable), CHECK and --apply are GO;
//   - a third text is refused by both, as before.
// Both scripts load the texts from scripts/aiUserB2Comments.js, a file of
// scripts/ — so neither loads an app module and both still pass the static
// checks of scripts/tenants.js migrate.
//
// The same on a real engine: tests/aiUserB2Comments.mysql.test.js.
// Only `//` comments in this file.
'use strict';

const fs = require('fs');
const path = require('path');

const B2 = require('../scripts/aiUserB2Comments');
const S3 = require('../scripts/mcpSnippetsS3Migrate');
const S4 = require('../scripts/mcpSnippetOpenersS4Migrate');
const runner = require('../services/platform/migrateTenants');

const ROOT = path.join(__dirname, '..');
const GC = 'utf8mb4_general_ci';
const flat = (x) => String(x).replace(/\s+/g, ' ').trim();
const unq = (s) => s.replace(/''/g, "'");
const writes = (conn) => conn.sent.filter((s) => !/^(SET SESSION|SELECT) /.test(s));
const runOf = async (script, conn, apply) => { const out = []; const r = await script.run(conn, { apply, say: (l) => out.push(String(l)) }); return { ...r, out: out.join('\n') }; };

const NEW_TABLE = B2.laterComment('mcp_snippets');
const NEW_WITHDRAWN = B2.laterComment('mcp_snippets', 'withdrawn_at');
const NEW_REVIEW_STARTED = B2.laterComment('mcp_snippets', 'review_started_at');
const NEW_OPENERS = B2.laterComment('mcp_snippet_openers');
const NEW_OWNER = B2.laterComment('mcp_snippet_openers', 'owner_user_id');

// ── mcp_snippets, as S3 reads it ─────────────────────────────────────────────
// The table after S3: what S2a made that S3 asks about, then the five review columns in order.
function snippets({ table = S3.TABLE_COMMENT, withdrawn = S3.WITHDRAWN_COMMENT, reviewStarted = null } = {}) {
  const cols = [
    { name: 'id', type: 'int', nullable: 'NO', dflt: null, coll: null, comment: '' },
    { name: 'user_id', type: 'tinyint', nullable: 'NO', dflt: null, coll: null, comment: 'x' },
    { name: 'code', type: 'mediumtext', nullable: 'NO', dflt: null, coll: 'utf8mb4_bin', comment: 'x' },
    { name: 'code_sha256', type: 'char(64)', nullable: 'NO', dflt: null, coll: 'utf8mb4_bin', comment: 'x' },
    { name: 'withdrawn_at', type: 'datetime', nullable: 'YES', dflt: null, coll: null, comment: withdrawn },
    ...S3.COLUMNS.map((c) => ({ name: c.name, type: c.type, nullable: 'YES', dflt: null, coll: /^(varchar|mediumtext)/.test(c.type) ? GC : null,
      comment: c.name === 'review_started_at' && reviewStarted !== null ? reviewStarted : c.comment })),
  ];
  return { comment: table, cols };
}
// A connection over that table. An ALTER is applied from its own text: a COMMENT= clause and a MODIFY of withdrawn_at.
function s3Conn(t) {
  const sent = [];
  return {
    t, sent,
    query: async (sql) => {
      const f = flat(sql);
      sent.push(f);
      if (/^SET SESSION /.test(f)) return [{}];
      if (/^SELECT CURRENT_USER\(\)/.test(f)) return [[{ cu: 'root@localhost', db: 'x_test', v: '8.4.0' }]];
      if (/FROM information_schema\.TABLES /.test(f)) return [[{ comment: t.comment }]];
      if (/FROM information_schema\.COLUMNS /.test(f)) return [t.cols.map((c, i) => ({ ...c, pos: i + 1 }))];
      if (/^SELECT COUNT\(\*\) AS total, COALESCE/.test(f)) return [[{ total: 3, reviewed: 0 }]];
      if (/^SELECT COUNT\(\*\) AS total FROM mcp_snippets$/.test(f)) return [[{ total: 3 }]];
      if (/^ALTER TABLE mcp_snippets /.test(f)) {
        const w = f.match(/MODIFY COLUMN withdrawn_at datetime DEFAULT NULL COMMENT '((?:[^']|'')*)'/);
        const c = f.match(/ COMMENT='((?:[^']|'')*)', ALGORITHM=INPLACE, LOCK=NONE$/);
        if (!w && !c) throw new Error('an ALTER this stub does not know: ' + f);
        if (w) t.cols.find((x) => x.name === 'withdrawn_at').comment = unq(w[1]);
        if (c) t.comment = unq(c[1]);
        return [{}];
      }
      throw new Error('unscripted statement: ' + f);
    },
  };
}
const S3_DONE = 'GO — everything is in place; nothing to apply. Next: land + deploy snippet box S3.';
const S3_NO = 'NO-GO — mcp_snippets is not in a state this script expects (above). Nothing was changed.';

// ── mcp_snippet_openers, as S4 reads it (scripts/mcpOauthP1a1Migrate.js tableState) ──
function openers({ table = S4.SHAPE.comment, owner = null } = {}) {
  return {
    coll: GC, engine: 'InnoDB', comment: table,
    cols: S4.SHAPE.columns.map((c) => ({ ...c, comment: c.name === 'owner_user_id' && owner !== null ? owner : c.comment })),
    idx: [{ name: 'PRIMARY', col: 'owner_user_id', seq: 1, nonUnique: 0 }, { name: 'PRIMARY', col: 'opener_user_id', seq: 2, nonUnique: 0 }],
  };
}
function s4Conn(t) {
  const sent = [];
  return {
    t, sent,
    query: async (sql) => {
      const f = flat(sql);
      sent.push(f);
      if (/^SET SESSION /.test(f)) return [{}];
      if (/^SELECT CURRENT_USER\(\)/.test(f)) return [[{ cu: 'root@localhost', db: 'x_test', v: '8.4.0' }]];
      if (/^SELECT @@collation_database/.test(f)) return [[{ coll: GC }]];
      if (/FROM information_schema\.TABLES /.test(f)) return [t ? [{ coll: t.coll, comment: t.comment, engine: t.engine }] : []];
      if (/FROM information_schema\.COLUMNS /.test(f)) return [t.cols];
      if (/FROM information_schema\.STATISTICS /.test(f)) return [t.idx];
      if (/FROM information_schema\.KEY_COLUMN_USAGE /.test(f)) return [[]];
      throw new Error('unscripted statement: ' + f);
    },
  };
}
const S4_DONE = 'GO — mcp_snippet_openers is in place as expected; nothing to apply. Next: land + deploy snippet box S4.';
const S4_NO = 'NO-GO — mcp_snippet_openers is there with another shape (above); this script never alters a table. Nothing was changed.';

describe('the texts the older scripts hold, and where the later ones come from', () => {
  test('each older text is the OLD text of the comment migration, and each later text its NEW one — taken from that file, not copied', () => {
    const t = (table, column = null) => B2.TARGETS.find((x) => x.table === table && x.column === column);
    expect(S3.TABLE_COMMENT).toBe(t('mcp_snippets').old);
    expect(S3.WITHDRAWN_COMMENT).toBe(t('mcp_snippets', 'withdrawn_at').old);
    expect(S3.COLUMNS.find((c) => c.name === 'review_started_at').comment).toBe(t('mcp_snippets', 'review_started_at').old);
    expect(S4.SHAPE.comment).toBe(t('mcp_snippet_openers').old);
    expect(S4.COLUMNS.find((c) => c.name === 'owner_user_id').comment).toBe(t('mcp_snippet_openers', 'owner_user_id').old);
    expect(S3.LATER).toEqual({ table: NEW_TABLE, withdrawn_at: NEW_WITHDRAWN, review_started_at: NEW_REVIEW_STARTED });
    expect(S4.LATER).toEqual({ table: NEW_OPENERS, owner_user_id: NEW_OWNER });
    for (const [older, later] of [[S3.TABLE_COMMENT, NEW_TABLE], [S3.WITHDRAWN_COMMENT, NEW_WITHDRAWN], [S4.SHAPE.comment, NEW_OPENERS]]) expect(later).not.toBe(older);
    // every comment the comment migration rewrites on these two tables is one an older script accepts:
    // none is left for which the older script would say "differs" (mcp_snippets.user_id is S2a's, which S3 does not read)
    const covered = [['mcp_snippets', null], ['mcp_snippets', 'withdrawn_at'], ['mcp_snippets', 'review_started_at'], ['mcp_snippet_openers', null], ['mcp_snippet_openers', 'owner_user_id']];
    const mine = B2.TARGETS.filter((x) => x.table !== 'mcp_grants' && !(x.table === 'mcp_snippets' && x.column === 'user_id')).map((x) => [x.table, x.column]);
    expect(mine.sort()).toEqual(covered.sort());
  });

  test('both older scripts still pass the static checks of scripts/tenants.js migrate: they load a sibling of scripts/, no app module', () => {
    for (const name of ['mcpSnippetsS3Migrate.js', 'mcpSnippetOpenersS4Migrate.js']) {
      const src = fs.readFileSync(path.join(ROOT, 'scripts', name), 'utf8');
      expect(src).toContain("require('./aiUserB2Comments')");
      expect(runner.usesAppModules(src)).toBe(false);
      expect(runner.takesSchemaFromEnv(src)).toBe(true);
      expect(runner.hasApplyMode(src)).toBe(true);
      expect(runner.resolveScript('scripts/' + name).problem).toBeUndefined();
    }
    // and the file they load loads nothing of the app either, at any depth: it requires nothing at module scope
    const b2 = fs.readFileSync(path.join(ROOT, 'scripts', 'aiUserB2Comments.js'), 'utf8');
    expect(b2.slice(0, b2.indexOf('if (require.main === module)'))).not.toMatch(/require\(/);
  });

  test('S3 statement 2 is unchanged when both comments are to write, and can be cut to either one', () => {
    expect(S3.commentSql()).toBe(S3.COMMENT_SQL);
    expect(S3.commentSql({ withdrawn: true, table: true })).toBe(S3.COMMENT_SQL);
    const lit = (s) => "'" + s.replace(/'/g, "''") + "'";
    expect(S3.COMMENT_SQL).toBe(['ALTER TABLE mcp_snippets', `  MODIFY COLUMN withdrawn_at datetime DEFAULT NULL COMMENT ${lit(S3.WITHDRAWN_COMMENT)},`, `  COMMENT=${lit(S3.TABLE_COMMENT)},`, '  ALGORITHM=INPLACE, LOCK=NONE'].join('\n'));
    expect(S3.commentSql({ withdrawn: false, table: true })).toBe(['ALTER TABLE mcp_snippets', `  COMMENT=${lit(S3.TABLE_COMMENT)},`, '  ALGORITHM=INPLACE, LOCK=NONE'].join('\n'));
    expect(S3.commentSql({ withdrawn: true, table: false })).toBe(['ALTER TABLE mcp_snippets', `  MODIFY COLUMN withdrawn_at datetime DEFAULT NULL COMMENT ${lit(S3.WITHDRAWN_COMMENT)},`, '  ALGORITHM=INPLACE, LOCK=NONE'].join('\n'));
  });
});

describe('scripts/mcpSnippetsS3Migrate.js after the comment migration', () => {
  test('its own texts in place: done, as it always was', async () => {
    for (const apply of [false, true]) {
      const conn = s3Conn(snippets());
      const r = await runOf(S3, conn, apply);
      expect([r.ok, r.did, r.line]).toEqual([true, [], S3_DONE]);
      expect(r.out).not.toContain('left as it is');
      expect(writes(conn)).toEqual([]);
    }
  });

  test('the three later texts in place: CHECK says nothing to do for the comments, and --apply sends no comment statement', async () => {
    for (const apply of [false, true]) {
      const conn = s3Conn(snippets({ table: NEW_TABLE, withdrawn: NEW_WITHDRAWN, reviewStarted: NEW_REVIEW_STARTED }));
      const r = await runOf(S3, conn, apply);
      expect([r.ok, r.did, r.line]).toEqual([true, [], S3_DONE]);
      expect(r.out).toContain('1. the five review columns: present, as expected');
      expect(r.out).toContain('2. the two comments (table, withdrawn_at): as expected');
      expect(r.out).toContain('   left as it is — the later text of scripts/aiUserB2Comments.js is in place: the table, withdrawn_at, review_started_at');
      expect(r.out).not.toContain('Plan:');
      expect(writes(conn)).toEqual([]);
      // the new texts were not written back to the old ones
      expect([conn.t.comment, conn.t.cols[4].comment]).toEqual([NEW_TABLE, NEW_WITHDRAWN]);
    }
  });

  test.each([
    ['the table\'s alone', { table: NEW_TABLE }, 'the table'],
    ['withdrawn_at\'s alone', { withdrawn: NEW_WITHDRAWN }, 'withdrawn_at'],
    ['review_started_at\'s alone', { reviewStarted: NEW_REVIEW_STARTED }, 'review_started_at'],
    ['the table\'s and review_started_at\'s', { table: NEW_TABLE, reviewStarted: NEW_REVIEW_STARTED }, 'the table, review_started_at'],
  ])('half way through the comment migration — %s: still done, nothing sent', async (_name, state, later) => {
    const conn = s3Conn(snippets(state));
    const before = JSON.stringify(conn.t);
    const r = await runOf(S3, conn, true);
    expect([r.ok, r.did, r.line]).toEqual([true, [], S3_DONE]);
    expect(r.out).toContain(`is in place: ${later}`);
    expect(writes(conn)).toEqual([]);
    expect(JSON.stringify(conn.t)).toBe(before);
  });

  test('the table comment is neither text, withdrawn_at holds the later one: statement 2 rewrites the table comment ALONE', async () => {
    const chk = s3Conn(snippets({ table: 'as before S3', withdrawn: NEW_WITHDRAWN }));
    const c = await runOf(S3, chk, false);
    expect(c.line).toBe('GO — CHECK passed, nothing written. Next: node scripts/mcpSnippetsS3Migrate.js --apply');
    expect(c.out).toContain("2. the two comments (table, withdrawn_at): to do: rewrite (the table's only)");
    expect(c.out).toContain(`Plan:\n${S3.commentSql({ withdrawn: false, table: true })}\n`);
    expect(writes(chk)).toEqual([]);

    const conn = s3Conn(snippets({ table: 'as before S3', withdrawn: NEW_WITHDRAWN }));
    const r = await runOf(S3, conn, true);
    expect([r.ok, r.did]).toEqual([true, [2]]);
    expect(writes(conn)).toEqual([flat(S3.commentSql({ withdrawn: false, table: true }))]);
    expect(writes(conn)[0]).not.toContain('MODIFY COLUMN');
    expect([conn.t.comment, conn.t.cols[4].comment]).toEqual([S3.TABLE_COMMENT, NEW_WITHDRAWN]);      // the later text stands
  });

  test('withdrawn_at is neither text, the table holds the later one: statement 2 rewrites withdrawn_at ALONE', async () => {
    const conn = s3Conn(snippets({ table: NEW_TABLE, withdrawn: 'as before S3' }));
    const r = await runOf(S3, conn, true);
    expect([r.ok, r.did]).toEqual([true, [2]]);
    expect(r.out).toContain("2. the two comments (table, withdrawn_at): to do: rewrite (withdrawn_at's only)");
    expect(writes(conn)).toEqual([flat(S3.commentSql({ withdrawn: true, table: false }))]);
    expect(writes(conn)[0]).not.toContain(' COMMENT=');
    expect([conn.t.comment, conn.t.cols[4].comment]).toEqual([NEW_TABLE, S3.WITHDRAWN_COMMENT]);        // the later text stands
  });

  test('both neither text (a table before S3\'s statement 2): the whole statement, as it always was', async () => {
    const conn = s3Conn(snippets({ table: 'as before S3', withdrawn: 'as before S3' }));
    const r = await runOf(S3, conn, true);
    expect([r.ok, r.did]).toEqual([true, [2]]);
    expect(r.out).toContain('2. the two comments (table, withdrawn_at): to do: rewrite\n');
    expect(writes(conn)).toEqual([flat(S3.COMMENT_SQL)]);
    expect([conn.t.comment, conn.t.cols[4].comment]).toEqual([S3.TABLE_COMMENT, S3.WITHDRAWN_COMMENT]);
  });

  test('a THIRD text on review_started_at is still refused, in CHECK and in --apply; nothing sent', async () => {
    for (const apply of [false, true]) {
      const conn = s3Conn(snippets({ reviewStarted: 'somebody wrote this by hand' }));
      const r = await runOf(S3, conn, apply);
      expect([r.ok, r.did, r.line]).toEqual([false, [], S3_NO]);
      expect(r.out).toContain('  ✗ mcp_snippets.review_started_at comment differs from this file');
      expect(writes(conn)).toEqual([]);
    }
  });

  test('the later text excuses that one column only: another review column\'s comment that differs is refused', async () => {
    const t = snippets({ table: NEW_TABLE, withdrawn: NEW_WITHDRAWN, reviewStarted: NEW_REVIEW_STARTED });
    t.cols.find((c) => c.name === 'review_model').comment = NEW_REVIEW_STARTED;        // a later text, on a column it is not the text of
    const r = await runOf(S3, s3Conn(t), true);
    expect([r.ok, r.line]).toEqual([false, S3_NO]);
    expect(r.out).toContain('  ✗ mcp_snippets.review_model comment differs from this file');
  });

  test('state(): which comments are to write, and which hold the later text', async () => {
    expect(await S3.state(s3Conn(snippets()))).toMatchObject({ columns: 'present', comments: true, commentTodo: { withdrawn: false, table: false }, later: [] });
    expect(await S3.state(s3Conn(snippets({ table: NEW_TABLE, withdrawn: 'x' })))).toMatchObject({ comments: false, commentTodo: { withdrawn: true, table: false }, later: ['the table'] });
    expect(await S3.state(s3Conn(snippets({ table: 'x', withdrawn: NEW_WITHDRAWN, reviewStarted: NEW_REVIEW_STARTED }))))
      .toMatchObject({ columns: 'present', comments: false, commentTodo: { withdrawn: false, table: true }, later: ['withdrawn_at', 'review_started_at'] });
    // a later text in the WRONG place is not "in place": the table's text on withdrawn_at, withdrawn_at's on the table
    expect(await S3.state(s3Conn(snippets({ table: NEW_WITHDRAWN, withdrawn: NEW_TABLE })))).toMatchObject({ comments: false, commentTodo: { withdrawn: true, table: true }, later: [] });
  });
});

describe('scripts/mcpSnippetOpenersS4Migrate.js after the comment migration', () => {
  test('its own texts in place: GO, as it always was', async () => {
    for (const apply of [false, true]) {
      const conn = s4Conn(openers());
      const r = await runOf(S4, conn, apply);
      expect([r.ok, r.created, r.line]).toEqual([true, false, S4_DONE]);
      expect(r.out).toContain('mcp_snippet_openers: present, as expected');
      expect(r.out).not.toContain('the later text');
      expect(writes(conn)).toEqual([]);
    }
  });

  test.each([
    ['both later texts', { table: NEW_OPENERS, owner: NEW_OWNER }, 'the table, owner_user_id'],
    ['the table\'s alone (the comment migration half done)', { table: NEW_OPENERS }, 'the table'],
    ['owner_user_id\'s alone', { owner: NEW_OWNER }, 'owner_user_id'],
  ])('%s in place: CHECK and --apply are GO, nothing sent', async (_name, state, later) => {
    for (const apply of [false, true]) {
      const conn = s4Conn(openers(state));
      const r = await runOf(S4, conn, apply);
      expect([r.ok, r.created, r.line]).toEqual([true, false, S4_DONE]);
      expect(r.out).toContain('mcp_snippet_openers: present, as expected');
      expect(r.out).toContain(`   the later text of scripts/aiUserB2Comments.js is in place: ${later}`);
      expect(writes(conn)).toEqual([]);
    }
  });

  test.each([
    ['a third text on the table', { table: 'somebody wrote this by hand' }, '  ✗ mcp_snippet_openers table comment differs from the migration file'],
    ['a third text on owner_user_id', { owner: 'somebody wrote this by hand' }, '  ✗ mcp_snippet_openers.owner_user_id comment differs from the migration file'],
    ['a third text on the table beside the later owner_user_id', { table: 'somebody wrote this by hand', owner: NEW_OWNER }, '  ✗ mcp_snippet_openers table comment differs from the migration file'],
    ['the later texts swapped', { table: NEW_OWNER, owner: NEW_OPENERS }, '  ✗ mcp_snippet_openers table comment differs from the migration file'],
  ])('%s: still NO-GO, in CHECK and in --apply', async (_name, state, says) => {
    for (const apply of [false, true]) {
      const conn = s4Conn(openers(state));
      const r = await runOf(S4, conn, apply);
      expect([r.ok, r.created, r.line]).toEqual([false, false, S4_NO]);
      expect(r.out).toContain(says);
      expect(writes(conn)).toEqual([]);
    }
  });

  test('the later texts excuse nothing but themselves: another column\'s comment, or another shape, beside them is a NO-GO', async () => {
    const t = openers({ table: NEW_OPENERS, owner: NEW_OWNER });
    t.cols[1] = { ...t.cols[1], comment: NEW_OWNER };            // the later text of owner_user_id, on opener_user_id
    const r = await runOf(S4, s4Conn(t), false);
    expect([r.ok, r.line]).toEqual([false, S4_NO]);
    expect(r.out).toContain('  ✗ mcp_snippet_openers.opener_user_id comment differs from the migration file');
    const t2 = openers({ table: NEW_OPENERS, owner: NEW_OWNER });
    t2.cols[0] = { ...t2.cols[0], type: 'tinyint' };
    const r2 = await runOf(S4, s4Conn(t2), false);
    expect(r2.ok).toBe(false);
    expect(r2.out).toContain('  ✗ mcp_snippet_openers.owner_user_id is tinyint, expected int');
  });

  test('the table absent: the plan is the script\'s own CREATE, with its own texts (a new table then takes the comment migration)', async () => {
    const conn = s4Conn(null);
    const r = await runOf(S4, conn, false);
    expect([r.ok, r.line]).toEqual([true, 'GO — CHECK passed, nothing written. Next: node scripts/mcpSnippetOpenersS4Migrate.js --apply']);
    expect(r.out).toContain(S4.CREATE_SQL);
    expect(S4.CREATE_SQL).not.toContain('§14.12');
    expect(writes(conn)).toEqual([]);
  });

  test('ACCEPTED is this file\'s shape first, then the three states the comment migration leaves or passes through', () => {
    expect(S4.ACCEPTED.map((a) => a.later)).toEqual([[], ['the table', 'owner_user_id'], ['the table'], ['owner_user_id']]);
    expect(S4.ACCEPTED[0].shape).toBe(S4.SHAPE);
    expect(S4.ACCEPTED.map((a) => [a.shape.comment, a.shape.columns[0].comment])).toEqual([
      [S4.SHAPE.comment, S4.COLUMNS[0].comment], [NEW_OPENERS, NEW_OWNER], [NEW_OPENERS, S4.COLUMNS[0].comment], [S4.SHAPE.comment, NEW_OWNER]]);
    for (const a of S4.ACCEPTED) expect(a.shape.columns.slice(1)).toEqual(S4.SHAPE.columns.slice(1));
  });
});
