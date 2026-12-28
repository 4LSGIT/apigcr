/**
 * Migadu-native FK1 — scripts/migaduFk1SendCredential.js, against a scripted
 * connection: what it sends and in what order, that CHECK sends no ALTER, what
 * makes it stop before the ALTER, the one line each run ends on, and that the
 * migration file holds the script's own statement. That MySQL takes the
 * statement and reads it back as compared here is the twin's:
 * tests/migaduFk1.mysql.test.js.
 *
 * Run:  npx jest tests/migaduFk1.migrate.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const M = require('../scripts/migaduFk1SendCredential');

const STATEMENT = 'ALTER TABLE mailboxes ADD KEY idx_mailboxes_send_credential (send_credential_id), ADD CONSTRAINT fk_mailboxes_send_credential FOREIGN KEY (send_credential_id) REFERENCES email_credentials (id) ON DELETE RESTRICT';
const WITHOUT_INDEX = 'ALTER TABLE mailboxes ADD CONSTRAINT fk_mailboxes_send_credential FOREIGN KEY (send_credential_id) REFERENCES email_credentials (id) ON DELETE RESTRICT';
const TABLES = [{ name: 'mailboxes', engine: 'InnoDB' }, { name: 'email_credentials', engine: 'InnoDB' }];
const CHILD = { tbl: 'mailboxes', type: 'int unsigned', nullable: 'YES', k: '' };
const PARENT = { tbl: 'email_credentials', type: 'int unsigned', nullable: 'NO', k: 'PRI' };
const KEY = { name: 'fk_mailboxes_send_credential', tbl: 'mailboxes', col: 'send_credential_id', here: 1, ref: 'email_credentials', refcol: 'id', del: 'RESTRICT', upd: 'NO ACTION' };
const OURS = [{ name: 'idx_mailboxes_send_credential', seq: 1, col: 'send_credential_id' }];
const NOTHING_WRITTEN = 'GO — CHECK passed, nothing written. Next: node scripts/migaduFk1SendCredential.js --apply';
const NOTHING_TO_DO = 'GO — nothing to do: the foreign key is in place as expected.';
const OTHER_SHAPE = 'NO-GO — a key or an index is there in another shape (above); this script never alters one. Nothing was changed.';
const OTHER_BASE = 'NO-GO — the database is not in a state this script expects (above). Nothing was changed.';

/** `stored`: what the ALTER leaves behind ({ keys, index }); by default what it asks for. */
function fakeConn({ tables = TABLES, cols = [CHILD, PARENT], keys = [], index = [], lost = [], fail = null, stored = null } = {}) {
  const st = { keys, index };
  const sent = [];
  return {
    sent,
    query: async (sql, params = []) => {
      const flat = String(sql).replace(/\s+/g, ' ').trim();
      sent.push(flat);
      if (/^SET SESSION /.test(flat)) return [{}];
      if (/^SELECT CURRENT_USER\(\)/.test(flat)) return [[{ cu: 'root@localhost', db: 'x_test', v: '8.4.0' }]];
      if (/FROM information_schema\.TABLES/.test(flat)) return [tables.filter((t) => params.includes(t.name))];
      if (/FROM information_schema\.COLUMNS/.test(flat)) return [cols];
      if (/FROM information_schema\.KEY_COLUMN_USAGE/.test(flat)) return [st.keys];
      if (/FROM information_schema\.STATISTICS/.test(flat)) return [st.index];
      if (/^SELECT COUNT\(\*\) AS boxes/.test(flat)) return [[{ boxes: 17, linked: 15 }]];
      if (/LEFT JOIN email_credentials/.test(flat)) return [lost];
      if (/^ALTER TABLE mailboxes /.test(flat)) {
        if (fail) throw Object.assign(new Error(fail.message), { code: fail.code });
        st.keys = stored?.keys || [KEY];
        st.index = stored?.index || (st.index.length ? st.index : OURS);
        return [{}];
      }
      throw new Error('unscripted statement: ' + flat);
    },
  };
}
const run = async (conn, apply) => { const out = []; const r = await M.run(conn, { apply, say: (l) => out.push(l) }); return { ...r, last: out.at(-1), out: out.join('\n') }; };
const alters = (conn) => conn.sent.filter((s) => /^ALTER/.test(s));

test('ref/migrations/2026-12-28_migadu_fk1_mailbox_send_credential.sql holds the script\'s statement and nothing else that runs', () => {
  const body = fs.readFileSync(path.join(__dirname, '..', 'ref', 'migrations', '2026-12-28_migadu_fk1_mailbox_send_credential.sql'), 'utf8');
  expect(M.ALTER).toBe(STATEMENT);
  expect(body.split('\n').filter((l) => l.trim() && !/^\s*--/.test(l))).toEqual([STATEMENT + ';']);
});

describe('CHECK (no --apply)', () => {
  test('clean: types, counts and the plan are printed; GO; no ALTER is sent', async () => {
    const conn = fakeConn();
    const r = await run(conn, false);
    expect([r.ok, r.added, r.line, r.last]).toEqual([true, false, NOTHING_WRITTEN, NOTHING_WRITTEN]);
    expect(r.out).toContain('mailboxes.send_credential_id is int unsigned, email_credentials.id is int unsigned: they match');
    expect(r.out).toContain('fk_mailboxes_send_credential: absent — to do: add');
    expect(r.out).toContain('index on send_credential_id: none');
    expect(r.out).toContain('mailboxes: 17, linked to a sender: 15, linked to one that does not exist: 0');
    expect(r.out).toContain(`Plan (1 statement):\n${STATEMENT};\n`);
    expect(alters(conn)).toEqual([]);
  });

  test('nothing is sent but SET SESSION and SELECT', async () => {
    const conn = fakeConn();
    await run(conn, false);
    expect(conn.sent.filter((s) => !/^(SET SESSION|SELECT) /.test(s))).toEqual([]);
  });
});

describe('--apply', () => {
  test('the session is set before anything is asked: short lock waits, and the server\'s own check on', async () => {
    const conn = fakeConn();
    await run(conn, true);
    expect(conn.sent.slice(0, 4)).toEqual(["SET SESSION time_zone = '+00:00'", 'SET SESSION lock_wait_timeout = 5', 'SET SESSION innodb_lock_wait_timeout = 5', 'SET SESSION foreign_key_checks = 1']);
    expect(conn.sent.filter((s) => /^SET/.test(s))).toHaveLength(4);
  });

  test('clean: the one ALTER, verified, GO; run again, nothing is sent', async () => {
    const conn = fakeConn();
    const r = await run(conn, true);
    expect(alters(conn)).toEqual([STATEMENT]);
    expect([r.ok, r.added]).toEqual([true, true]);
    expect(r.out).toContain('  ✓ verified: mailboxes.send_credential_id → email_credentials.id, ON DELETE RESTRICT, on the index idx_mailboxes_send_credential');
    expect(r.last).toBe('GO — migration applied. Next: land + deploy migadu-native FK1 if it is not live yet (any commit regenerates ref/database.sql).');
    conn.sent.length = 0;
    const again = await run(conn, true);
    expect([again.ok, again.added, again.last, alters(conn)]).toEqual([true, false, NOTHING_TO_DO, []]);
  });

  test('an index the column already leads is used: none is added beside it', async () => {
    const conn = fakeConn({ index: [{ name: 'by_hand', seq: 1, col: 'send_credential_id' }] });
    const r = await run(conn, true);
    expect([r.ok, alters(conn)]).toEqual([true, [WITHOUT_INDEX]]);
    expect(r.out).toContain('on the index by_hand');
    // one it is only the second column of does not serve
    const second = fakeConn({ index: [{ name: 'other', seq: 2, col: 'send_credential_id' }], stored: { index: OURS } });
    await run(second, true);
    expect(alters(second)).toEqual([STATEMENT]);
  });

  test('a failed ALTER: NO-GO with the server\'s words, nothing claimed', async () => {
    const r = await run(fakeConn({ fail: { code: 'ER_LOCK_WAIT_TIMEOUT', message: 'Lock wait timeout exceeded' } }), true);
    expect([r.ok, r.added]).toEqual([false, false]);
    expect(r.last).toBe('NO-GO — adding fk_mailboxes_send_credential failed: ER_LOCK_WAIT_TIMEOUT Lock wait timeout exceeded. A failed ALTER adds nothing. Re-run node scripts/migaduFk1SendCredential.js (CHECK), then --apply.');
    expect(r.out).not.toContain('✓');
  });

  test.each([
    ['no key', { keys: [], index: OURS }, 'fk_mailboxes_send_credential is still absent'],
    ['another delete rule', { keys: [{ ...KEY, del: 'CASCADE' }], index: OURS }, 'ON DELETE CASCADE'],
    ['no index', { index: [{ name: 'x', seq: 2, col: 'send_credential_id' }] }, 'no index leads with send_credential_id'],
  ])('an ALTER that left %s behind does not verify: NO-GO', async (_, stored, says) => {
    const r = await run(fakeConn({ stored }), true);
    expect([r.ok, r.last]).toEqual([false, 'NO-GO — the result does not verify (above). Paste this output to Claude.']);
    expect(r.out).toContain(says);
    expect(r.out).not.toContain('✓ verified');
  });
});

describe.each([['CHECK', false], ['--apply', true]])('what stops %s before the ALTER', (_, apply) => {
  const stops = async (opts, line, says) => {
    const conn = fakeConn(opts);
    const r = await run(conn, apply);
    expect([r.ok, r.added, r.last, alters(conn)]).toEqual([false, false, line, []]);
    for (const s of [].concat(says)) expect(r.out).toContain(s);
    return r;
  };

  test('links to a sender that does not exist: each mailbox id with the id it names', async () => {
    await stops({ lost: [{ id: 4, link: 99 }, { id: 9, link: 41 }] },
      'NO-GO — 2 mailboxes name senders that do not exist (above). Choose a sender for each, or switch its sending off, then run node scripts/migaduFk1SendCredential.js again. Nothing was changed.',
      ['linked to one that does not exist: 2', '✗ mailbox 4 names sender 99, which does not exist', '✗ mailbox 9 names sender 41, which does not exist']);
    await stops({ lost: [{ id: 4, link: 99 }] },
      'NO-GO — 1 mailbox names a sender that does not exist (above). Choose a sender for each, or switch its sending off, then run node scripts/migaduFk1SendCredential.js again. Nothing was changed.', []);
  });

  test('links gone dangling under a key that is there: still a NO-GO, not "nothing to do"', async () => {
    const r = await stops({ keys: [KEY], index: OURS, lost: [{ id: 4, link: 99 }] }, expect.stringMatching(/^NO-GO — 1 mailbox names/), []);
    expect(r.out).toContain('fk_mailboxes_send_credential: present, as expected');
  });

  test.each([
    ['another type', { cols: [{ ...CHILD, type: 'int' }, PARENT] }, ['mailboxes.send_credential_id is int, email_credentials.id is int unsigned: they do NOT match', 'the two columns have different types']],
    ['a link that cannot be empty', { cols: [{ ...CHILD, nullable: 'NO' }, PARENT] }, 'mailboxes.send_credential_id is NOT NULL'],
    ['a sender id that is no primary key', { cols: [CHILD, { ...PARENT, k: 'MUL' }] }, 'email_credentials.id is not the primary key'],
    ['no such column', { cols: [PARENT] }, 'mailboxes.send_credential_id does not exist'],
    ['no sender id', { cols: [CHILD] }, 'email_credentials.id does not exist'],
    ['no such table', { tables: [TABLES[0]] }, 'the table email_credentials does not exist in this database'],
    ['another engine', { tables: [TABLES[0], { ...TABLES[1], engine: 'MyISAM' }] }, 'email_credentials is MyISAM, not InnoDB'],
  ])('%s', async (_what, opts, says) => { await stops(opts, OTHER_BASE, says); });

  test.each([
    ['delete rule', { del: 'SET NULL' }], ['update rule', { upd: 'CASCADE' }], ['table', { tbl: 'phone_lines' }], ['column', { col: 'alias_of' }],
    ['parent table', { ref: 'credentials' }], ['parent column', { refcol: 'email' }], ['parent database', { here: 0 }],
  ])('a key of that name with another %s', async (_what, over) => {
    await stops({ keys: [{ ...KEY, ...over }], index: OURS }, OTHER_SHAPE, 'a key of this name is there with another definition — fk_mailboxes_send_credential: ');
  });

  test('a key of that name over two columns; another key on the column, alone or beside ours', async () => {
    await stops({ keys: [KEY, { ...KEY, col: 'alias_of' }], index: OURS }, OTHER_SHAPE, 'with another definition');
    const other = { ...KEY, name: 'mailboxes_ibfk_1' };
    for (const keys of [[other], [KEY, other]]) {
      await stops({ keys, index: OURS }, OTHER_SHAPE, 'another foreign key is on that column — mailboxes_ibfk_1: mailboxes.send_credential_id → email_credentials.id, ON DELETE RESTRICT, ON UPDATE NO ACTION');
    }
  });

  test('our index name on other columns', async () => {
    await stops({ index: [{ name: 'idx_mailboxes_send_credential', seq: 1, col: 'active' }] }, OTHER_SHAPE, 'an index named idx_mailboxes_send_credential is there on other columns');
  });

  test('the key already there, its update rule read back either way: nothing to do', async () => {
    for (const upd of ['NO ACTION', 'RESTRICT']) {
      const conn = fakeConn({ keys: [{ ...KEY, upd }], index: OURS });
      const r = await run(conn, apply);
      expect([r.ok, r.added, r.last, alters(conn)]).toEqual([true, false, NOTHING_TO_DO, []]);
    }
  });
});

test('the command line: an unknown flag is a NO-GO before anything connects', () => {
  for (const args of [['--aply'], ['--apply', '--apply']]) {
    const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'migaduFk1SendCredential.js'), ...args],
      { encoding: 'utf8', timeout: 20000, env: { PATH: process.env.PATH, host: '127.0.0.1', DEV_SQL_PROXY_INSTANCE: '' } });
    expect(r.status).toBe(1);
    expect(r.stdout.trim().split('\n').at(-1)).toBe('NO-GO — pass nothing (CHECK) or --apply. Nothing was changed.');
  }
});
