// tests/readonlyQueryLogGrant.test.js
//
/**
 * MCP OAuth P1c-2 — scripts/readonlyQueryLogGrant.js without a database: its
 * plan() over every state the table can be read in, the one statement it
 * builds, the order of what it sends, and that ref/migrations' record is the
 * script's own text. CI runs this; the engine's side (the ALTER accepted in
 * place, rows kept, the lock wait, the rolled-back proof) is
 * tests/devToolsP1c2.mysql.test.js, which CI skips.
 *
 * The connection here is a recorder that answers from a state object the way
 * information_schema would. Nothing connects anywhere.
 *
 * Run: npx jest tests/readonlyQueryLogGrant.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const script = require('../scripts/readonlyQueryLogGrant');

const { COMMENTS, FIRST_SENSITIVE_COMMENT, ORDER } = script;

/** The state readState() returns for the table before the migration. */
const OLD = () => ({
  cols: {
    id: { name: 'id', type: 'bigint', nullable: 'NO', dflt: null, comment: '', pos: 1 },
    api_key_id: { name: 'api_key_id', type: 'int', nullable: 'NO', dflt: null, comment: '', pos: 2 },
    sensitive_key: { name: 'sensitive_key', type: 'tinyint(1)', nullable: 'NO', dflt: '0', comment: FIRST_SENSITIVE_COMMENT, pos: 11 },
  },
  index: [],
  size: { approx_rows: 1200, mb: 3 },
  grantsIdType: 'int',
  fk: [{ col: 'api_key_id', ref_table: 'readonly_api_keys', ref_col: 'id', on_delete: 'CASCADE' }],
});
/** OLD with the named steps applied. */
function withDone(done) {
  const s = OLD();
  if (done.includes('nullable')) Object.assign(s.cols.api_key_id, { nullable: 'YES', comment: COMMENTS.api_key_id });
  if (done.includes('column')) { s.cols.grant_id = { name: 'grant_id', type: 'int', nullable: 'YES', dflt: null, comment: COMMENTS.grant_id, pos: 3 }; s.cols.sensitive_key.pos = 12; }
  if (done.includes('index')) s.index = ['grant_id', 'created_at'];
  if (done.includes('comment')) s.cols.sensitive_key.comment = COMMENTS.sensitive_key;
  return s;
}

describe('plan', () => {
  test('the table as production has it: four steps, in order, no problem', () => {
    expect(script.plan(OLD())).toEqual({ pending: ['nullable', 'column', 'index', 'comment'], problems: [] });
  });

  test('the end state: nothing left', () => {
    expect(script.plan(withDone(ORDER))).toEqual({ pending: [], problems: [] });
  });

  test('every subset of the steps already there leaves exactly the others (a hand-run clause is resumed, not refused)', () => {
    for (let mask = 0; mask < 16; mask += 1) {
      const done = ORDER.filter((_, i) => mask & (1 << i));
      if (done.includes('index') && !done.includes('column')) continue;     // an index on a column that is not there is not a state
      expect([done, script.plan(withDone(done))]).toEqual([done, { pending: ORDER.filter((x) => !done.includes(x)), problems: [] }]);
    }
  });

  const broken = (change) => { const s = OLD(); change(s); return script.plan(s); };
  test.each([
    ['the table is not there', (s) => { s.size = null; }, /^readonly_query_log is not there/],
    ['mcp_grants.id is bigint', (s) => { s.grantsIdType = 'bigint'; }, /^mcp_grants\.id is bigint, not int/],
    ['mcp_grants is not there', (s) => { s.grantsIdType = null; }, /^mcp_grants\.id is not there, not int/],
    ['api_key_id is not there', (s) => { delete s.cols.api_key_id; }, /^api_key_id is not there/],
    ['api_key_id is bigint', (s) => { s.cols.api_key_id.type = 'bigint'; }, /^api_key_id has another shape \(bigint/],
    ['api_key_id has a default', (s) => { s.cols.api_key_id.dflt = '0'; }, /^api_key_id has another shape \(int, default 0\)/],
    ['api_key_id is nullable with no comment', (s) => { s.cols.api_key_id.nullable = 'YES'; }, /^api_key_id is neither the old nor the new definition \(nullable YES, comment differs\)/],
    ['api_key_id is NOT NULL under the new comment', (s) => { s.cols.api_key_id.comment = COMMENTS.api_key_id; }, /^api_key_id is neither the old nor the new definition \(nullable NO, comment ok\)/],
    ['api_key_id carries someone else\'s comment', (s) => { s.cols.api_key_id.comment = 'x'; }, /^api_key_id is neither the old nor the new definition/],
    ['grant_id is bigint', (s) => { s.cols.grant_id = { type: 'bigint', nullable: 'YES', dflt: null, comment: COMMENTS.grant_id, pos: 3 }; }, /^grant_id is there with another shape \(bigint/],
    ['grant_id is NOT NULL', (s) => { s.cols.grant_id = { type: 'int', nullable: 'NO', dflt: null, comment: COMMENTS.grant_id, pos: 3 }; }, /^grant_id is there with another shape \(int, nullable NO/],
    ['grant_id has a default', (s) => { s.cols.grant_id = { type: 'int', nullable: 'YES', dflt: '0', comment: COMMENTS.grant_id, pos: 3 }; }, /^grant_id is there with another shape \(int, nullable YES, default 0/],
    ['grant_id has another comment', (s) => { s.cols.grant_id = { type: 'int', nullable: 'YES', dflt: null, comment: '', pos: 3 }; }, /^grant_id is there with another shape .*comment differs\)/],
    ['grant_id is not after api_key_id', (s) => { s.cols.grant_id = { type: 'int', nullable: 'YES', dflt: null, comment: COMMENTS.grant_id, pos: 13 }; }, /^grant_id is there but not after api_key_id/],
    ['the index is over other columns', (s) => { s.index = ['created_at']; }, /^idx_grant_time is there over other columns \(created_at\)/],
    ['the index has its columns the other way round', (s) => { s.index = ['created_at', 'grant_id']; }, /^idx_grant_time is there over other columns/],
    ['sensitive_key is not there', (s) => { delete s.cols.sensitive_key; }, /^sensitive_key is not there/],
    ['sensitive_key is nullable', (s) => { s.cols.sensitive_key.nullable = 'YES'; }, /^sensitive_key has another shape/],
    ['sensitive_key has another default', (s) => { s.cols.sensitive_key.dflt = '1'; }, /^sensitive_key has another shape/],
    ['sensitive_key is another type', (s) => { s.cols.sensitive_key.type = 'int'; }, /^sensitive_key has another shape \(int/],
    ['sensitive_key carries someone else\'s comment', (s) => { s.cols.sensitive_key.comment = 'x'; }, /^sensitive_key carries a comment that is neither/],
    ['the foreign key is not there', (s) => { s.fk = []; }, /^fk_rqlog_key is not there/],
    ['the foreign key was never read', (s) => { delete s.fk; }, /^fk_rqlog_key is not there/],
    ['the foreign key does not cascade', (s) => { s.fk[0].on_delete = 'RESTRICT'; }, /^fk_rqlog_key is not api_key_id → readonly_api_keys\.id ON DELETE CASCADE \(api_key_id → readonly_api_keys\.id ON DELETE RESTRICT\)/],
    ['the foreign key sets NULL', (s) => { s.fk[0].on_delete = 'SET NULL'; }, /^fk_rqlog_key is not .*ON DELETE SET NULL\)/],
    ['the foreign key points at another table', (s) => { s.fk[0].ref_table = 'users'; }, /^fk_rqlog_key is not .*\(api_key_id → users\.id/],
    ['the foreign key points at another column', (s) => { s.fk[0].ref_col = 'parent_key_id'; }, /^fk_rqlog_key is not .*readonly_api_keys\.parent_key_id/],
    ['the foreign key is on another column', (s) => { s.fk[0].col = 'row_count'; }, /^fk_rqlog_key is not .*\(row_count → /],
    ['the foreign key spans two columns', (s) => { s.fk.push({ ...s.fk[0], col: 'row_count' }); }, /^fk_rqlog_key is not /],
  ])('%s: a problem, so nothing would be written', (_what, change, why) => {
    const p = broken(change);
    expect(p.problems).toHaveLength(1);
    expect(p.problems[0]).toMatch(why);
  });
});

describe('the statement', () => {
  test('all four steps: one in-place ALTER that keeps reads and writes going, each definition restated exactly', () => {
    expect(script.alterSql(ORDER)).toBe([
      'ALTER TABLE readonly_query_log',
      `  MODIFY COLUMN api_key_id int NULL COMMENT '${COMMENTS.api_key_id}',`,
      `  ADD COLUMN grant_id int NULL COMMENT '${COMMENTS.grant_id}' AFTER api_key_id,`,
      '  ADD KEY idx_grant_time (grant_id, created_at),',
      `  MODIFY COLUMN sensitive_key tinyint(1) NOT NULL DEFAULT '0' COMMENT '${COMMENTS.sensitive_key}',`,
      '  ALGORITHM=INPLACE, LOCK=NONE',
    ].join('\n'));
  });

  test('a subset is the same statement with only those clauses', () => {
    expect(script.alterSql(['index'])).toBe('ALTER TABLE readonly_query_log\n  ADD KEY idx_grant_time (grant_id, created_at),\n  ALGORITHM=INPLACE, LOCK=NONE');
  });

  test('no comment holds a quote the statement would have to escape, and none is over the engine\'s 1024', () => {
    for (const c of Object.values(COMMENTS)) { expect(c).not.toMatch(/['\\]/); expect(c.length).toBeLessThan(1024); }
  });

  test('no step adds a constraint, drops anything, or touches a row', () => {
    const bare = script.alterSql(ORDER).replace(/COMMENT '[^']*'/g, 'COMMENT …');   // the comments say `CHECK` and `foreign key` in words
    expect(bare).not.toMatch(/\b(CHECK|DROP|FOREIGN|UPDATE|DELETE|RENAME|ALGORITHM=COPY)\b/i);
  });

  test('ref/migrations holds the script\'s statement, character for character', () => {
    const record = fs.readFileSync(path.join(__dirname, '..', 'ref', 'migrations', '2026-12-25_readonly_query_log_grant.sql'), 'utf8');
    const statements = record.split('\n').filter((l) => !l.startsWith('--')).join('\n').trim();
    expect(statements).toBe(`${script.alterSql(ORDER)};`);
  });
});

describe('run, on a recorder', () => {
  /** A connection that answers readState() from `state` and records every statement; `onAlter` moves the state. */
  function fake(state, { onAlter, alterFails, insertFails, smokeLeft = 0, keys = [{ id: 91 }], counts = [3, 3] } = {}) {
    const sent = [];
    let inTx = false;
    let nextId = 1000;
    const conn = {
      sent,
      destroyed: 0,
      destroy: () => { conn.destroyed += 1; sent.push('<destroy>'); },
      beginTransaction: async () => { sent.push('BEGIN'); inTx = true; },
      rollback: async () => { sent.push('ROLLBACK'); inTx = false; },
      query: async (opts, params = []) => {
        const sql = typeof opts === 'string' ? opts : opts.sql;
        const s = sql.replace(/\s+/g, ' ').trim();
        sent.push(s);
        if (typeof opts === 'string' || !(opts.timeout > 0)) throw new Error('unit: a statement was sent with no time limit');
        if (/^SET SESSION/.test(s)) return [{}];
        if (/information_schema\.COLUMNS WHERE TABLE_SCHEMA = DATABASE\(\) AND TABLE_NAME = \? AND COLUMN_NAME IN/.test(s)) return [Object.values(state.cols)];
        if (/information_schema\.STATISTICS/.test(s)) return [state.index.map((name) => ({ name }))];
        if (/information_schema\.REFERENTIAL_CONSTRAINTS/.test(s)) return [state.fk || []];
        if (/information_schema\.TABLES/.test(s)) return [state.size ? [state.size] : []];
        if (/TABLE_NAME = 'mcp_grants'/.test(s)) return [state.grantsIdType ? [{ type: state.grantsIdType }] : []];
        if (/^SELECT COUNT\(\*\) AS n FROM readonly_query_log WHERE sql_text = \?/.test(s)) return [[{ n: smokeLeft }]];
        if (/^SELECT COUNT\(\*\) AS n FROM readonly_query_log$/.test(s)) return [[{ n: sent.some((x) => /^ALTER TABLE/.test(x)) ? counts[1] : counts[0] }]];   // [before the ALTER, after it] — keyed on what was sent, not on call order
        if (/^ALTER TABLE/.test(s)) { if (alterFails) throw alterFails; if (onAlter) onAlter(state); return [{}]; }
        if (/^INSERT INTO readonly_query_log/.test(s)) { if (!inTx) throw new Error('unit: an INSERT outside the transaction'); if (insertFails) throw insertFails; nextId += 1; return [{ insertId: nextId }]; }
        if (/^SELECT api_key_id IS NULL AS no_key, grant_id FROM/.test(s)) return [[{ no_key: 1, grant_id: 0 }]];
        if (/^SELECT id FROM readonly_api_keys/.test(s)) return [keys];
        if (/^SELECT api_key_id = \? AS same_key/.test(s)) return [[{ same_key: 1, no_grant: 1 }, { same_key: 1, no_grant: 1 }]];
        throw new Error('unit: unscripted: ' + s);
      },
    };
    return conn;
  }
  const finish = (state) => Object.assign(state, withDone(ORDER));
  const out = () => { const lines = []; return { lines, log: (x) => lines.push(String(x)) }; };
  const writes = (conn) => conn.sent.filter((s) => /^(ALTER|INSERT|UPDATE|DELETE|DROP|CREATE|BEGIN|ROLLBACK)/.test(s));

  test('the lock waits are set before anything else is sent, and every statement carries a time limit', async () => {
    const conn = fake(OLD());
    await script.run(conn, { log: () => {} });
    expect(conn.sent.slice(0, 2)).toEqual(['SET SESSION lock_wait_timeout = 5', 'SET SESSION innodb_lock_wait_timeout = 5']);
  });

  test('CHECK writes nothing — no ALTER, no INSERT, no transaction', async () => {
    const conn = fake(OLD());
    const o = out();
    expect(await script.run(conn, { log: o.log })).toEqual({ ok: true, pending: ORDER });
    expect(writes(conn)).toEqual([]);
    expect(o.lines.filter((l) => /^\s*(GO|NO-GO)\b/.test(l.trim()))).toEqual(['\nGO — CHECK passed, nothing written. 4 of 4 steps left, as one in-place ALTER. Next: node scripts/readonlyQueryLogGrant.js --apply']);
  });

  test('--apply: the lock waits, then the one ALTER, then the proof inside a transaction that is rolled back', async () => {
    const conn = fake(OLD(), { onAlter: finish });
    const o = out();
    expect(await script.run(conn, { apply: true, log: o.log })).toEqual({ ok: true, pending: [] });
    const w = writes(conn);
    expect(w[0]).toBe(script.alterSql(ORDER).replace(/\s+/g, ' '));
    expect(w.slice(1).map((s) => s.split(' ').slice(0, 3).join(' '))).toEqual(['BEGIN', 'INSERT INTO readonly_query_log', 'INSERT INTO readonly_query_log', 'INSERT INTO readonly_query_log', 'ROLLBACK']);
    expect(w.filter((s) => /^ALTER/.test(s))).toHaveLength(1);
    expect(conn.sent.indexOf('SET SESSION lock_wait_timeout = 5')).toBeLessThan(conn.sent.findIndex((s) => /^ALTER/.test(s)));
    expect(o.lines[o.lines.length - 1]).toBe('\nGO — readonly_query_log records a session key or a connection. Nothing else to run.');
  });

  const clientTimeout = () => Object.assign(new Error('Query inactivity timeout'), { code: 'PROTOCOL_SEQUENCE_TIMEOUT' });

  test('the ALTER outlasts this client: the connection is destroyed, nothing more is sent, and the NO-GO says the server may still be at it', async () => {
    const conn = fake(OLD(), { alterFails: clientTimeout() });
    let err = null;
    try { await script.run(conn, { apply: true, log: () => {} }); } catch (e) { err = e; }
    expect(err.message).toBe('the ALTER got no answer within 15 min and the connection was closed');
    expect(err.next).toBe('the server may still be finishing the ALTER, and whether it applied is not known from here. Next: node scripts/readonlyQueryLogGrant.js (CHECK reads the live state; run it again in a few minutes if it still shows steps left)');
    expect(conn.destroyed).toBe(1);
    expect(conn.sent[conn.sent.length - 1]).toBe('<destroy>');                 // nothing after it: no count, no proof, no ROLLBACK
    expect(conn.sent[conn.sent.length - 2]).toMatch(/^ALTER TABLE/);
  });

  test('a proof INSERT outlasts this client: destroyed, NO ROLLBACK sent on the dead connection, and the NO-GO says the rows go with it', async () => {
    const conn = fake(withDone(ORDER), { insertFails: clientTimeout() });
    let err = null;
    try { await script.run(conn, { apply: true, log: () => {} }); } catch (e) { err = e; }
    expect(err.message).toMatch(/^the schema change is in place, but the proof did not finish: a statement got no answer within 30 s and the connection was closed: INSERT INTO readonly_query_log/);
    expect(err.next).toBe('the proof\'s rows are rolled back with the closed connection (the server may still be finishing the statement first). Next: node scripts/readonlyQueryLogGrant.js --apply (it alters nothing and proves again)');
    expect(conn.destroyed).toBe(1);
    expect(conn.sent[conn.sent.length - 1]).toBe('<destroy>');
    expect(conn.sent).not.toContain('ROLLBACK');
  });

  test('a read outlasts this client (CHECK): destroyed, and the error names the next command', async () => {
    const conn = fake(OLD());
    const query = conn.query;
    conn.query = async (opts, params) => { if (/information_schema\.STATISTICS/.test(opts.sql)) { conn.sent.push('STATISTICS'); throw clientTimeout(); } return query(opts, params); };
    let err = null;
    try { await script.run(conn, { log: () => {} }); } catch (e) { err = e; }
    expect(err.timedOut).toBe(true);
    expect(err.message).toMatch(/^a statement got no answer within 30 s and the connection was closed: SELECT COLUMN_NAME AS name FROM information_schema\.STATISTIC$/);   // the statement's first 60 characters
    expect(err.next).toBe('the server may still be finishing that statement. Next: node scripts/readonlyQueryLogGrant.js (CHECK reads the live state)');
    expect(conn.destroyed).toBe(1);
    expect(conn.sent[conn.sent.length - 1]).toBe('<destroy>');
  });

  test('an INSERT the engine refuses is not a timeout: the transaction is rolled back and the connection kept', async () => {
    const conn = fake(withDone(ORDER), { insertFails: Object.assign(new Error('refused'), { code: 'ER_BAD_FIELD_ERROR' }) });
    await expect(script.run(conn, { apply: true, log: () => {} })).rejects.toThrow('the columns are in place but the proof failed: an INSERT was refused: ER_BAD_FIELD_ERROR');
    expect(conn.destroyed).toBe(0);
    expect(conn.sent).toContain('ROLLBACK');
  });

  test('the foreign key is read AFTER the ALTER too: an end state without it is a NO-GO, and the proof is not run', async () => {
    const conn = fake(OLD(), { onAlter: (st) => { finish(st); st.fk = []; } });
    await expect(script.run(conn, { apply: true, log: () => {} })).rejects.toThrow('the end state does not read back: fk_rqlog_key is not there (api_key_id\'s foreign key to readonly_api_keys)');
    expect(writes(conn).filter((x) => !/^ALTER/.test(x))).toEqual([]);
  });

  test('fewer rows after the ALTER than before it: NO-GO, and the proof is not run', async () => {
    const conn = fake(OLD(), { onAlter: finish, counts: [3, 2] });
    const o = out();
    await expect(script.run(conn, { apply: true, log: o.log })).rejects.toThrow('the table holds FEWER rows than before the ALTER (3 → 2)');
    expect(writes(conn).filter((s) => !/^ALTER/.test(s))).toEqual([]);
    expect(o.lines.filter((l) => /^\s*GO\b/.test(l.trim()))).toEqual([]);
    // more rows is the ordinary case: session keys go on writing while it runs
    const more = fake(OLD(), { onAlter: finish, counts: [3, 5] });
    expect(await script.run(more, { apply: true, log: () => {} })).toEqual({ ok: true, pending: [] });
  });

  test('the proof names the columns a session key\'s routes send — both lists — and a connection\'s', async () => {
    const conn = fake(withDone(ORDER));
    await script.run(conn, { apply: true, log: () => {} });
    const inserts = conn.sent.filter((s) => /^INSERT/.test(s)).map((s) => s.match(/\(([^)]*)\) VALUES/)[1]);
    const queryLog = require('../services/devTools/queryLog');
    const cols = (statement) => statement.match(/\(([^)]*)\) VALUES/)[1];
    expect(inserts).toEqual([cols(queryLog.statementFor('grant_id', true)), cols(queryLog.statementFor('api_key_id', true)), cols(queryLog.statementFor('api_key_id', false))]);
  });

  test('a foreign shape stops both modes before any write, with what to do next', async () => {
    for (const apply of [false, true]) {
      const state = OLD(); state.cols.api_key_id.type = 'bigint';
      const conn = fake(state);
      let err = null;
      try { await script.run(conn, { apply, log: () => {} }); } catch (e) { err = e; }
      expect(err.message).toMatch(/not in a shape this script knows:\n {2}- api_key_id has another shape \(bigint/);
      expect(err.next).toMatch(/^nothing was written\. Next: /);
      expect(writes(conn)).toEqual([]);
    }
  });

  test('a busy table is its own NO-GO (nothing changed, the same command again); any other ALTER failure sends the reader to CHECK', async () => {
    const busy = fake(OLD(), { alterFails: Object.assign(new Error('Lock wait timeout exceeded'), { code: 'ER_LOCK_WAIT_TIMEOUT' }) });
    await expect(script.run(busy, { apply: true, log: () => {} })).rejects.toMatchObject({ message: 'the table was busy: the ALTER could not get its lock within 5 s', next: 'nothing was changed. Next: node scripts/readonlyQueryLogGrant.js --apply' });
    expect(writes(busy).filter((s) => !/^ALTER/.test(s))).toEqual([]);
    const lost = fake(OLD(), { alterFails: Object.assign(new Error('socket closed'), { code: 'PROTOCOL_CONNECTION_LOST' }) });
    await expect(script.run(lost, { apply: true, log: () => {} })).rejects.toMatchObject({ message: 'the ALTER did not finish: PROTOCOL_CONNECTION_LOST', next: 'whether it applied is not known from here. Next: node scripts/readonlyQueryLogGrant.js (CHECK reads the live state)' });
  });

  test('an ALTER that reports success but did not leave the end state is a NO-GO, not a GO', async () => {
    const conn = fake(OLD(), { onAlter: (s) => Object.assign(s, withDone(['nullable', 'column'])) });
    await expect(script.run(conn, { apply: true, log: () => {} })).rejects.toThrow(/the end state does not read back: index still to do; comment still to do/);
    expect(conn.sent.filter((s) => /^INSERT/.test(s))).toEqual([]);
  });

  test('a smoke row left behind, or no key to prove with, is a NO-GO that says the schema change stands', async () => {
    const left = fake(withDone(ORDER), { smokeLeft: 2 });
    await expect(script.run(left, { apply: true, log: () => {} })).rejects.toMatchObject({ message: expect.stringMatching(/2 smoke row\(s\) were NOT rolled back/), next: expect.stringMatching(/^the schema change stands and is additive\./) });
    const noKey = fake(withDone(ORDER), { keys: [] });
    await expect(script.run(noKey, { apply: true, log: () => {} })).rejects.toThrow(/no readonly_api_keys row to prove a session key's INSERT with/);
    expect(noKey.sent[noKey.sent.length - 2]).toBe('ROLLBACK');
  });

  test('nothing it prints is a row: the log lines hold definitions, counts and verdicts', async () => {
    const conn = fake(OLD(), { onAlter: finish });
    const o = out();
    await script.run(conn, { apply: true, log: o.log });
    expect(o.lines.join('\n')).not.toMatch(/192\.0\.2\.1|smoke \(rolled back\)/);
  });
});
