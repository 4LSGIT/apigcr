// tests/userSecrets.sweep.test.js
//
/**
 * A staff member's credentials (password_hash, reset_token, reset_expires)
 * are written to `users` and kept in `user_secrets` by lib/userSecrets.js.
 * This reads the app's source and fails when a writer forgets. No database.
 *
 *   - every statement in the app that writes a users row — named plainly, in
 *     backticks, with its database, or reached through a JOIN — either is a
 *     literal naming none of the three columns, or is sent on `conn` inside a
 *     `withTransaction(…, async (conn) => …)` and followed, in that same
 *     transaction and before any other write of users, by
 *     `await syncUserSecrets(conn, …)`. A statement with anything
 *     interpolated or joined on, or `SET ?`, counts as able to carry them. A
 *     statement kept in a one-line wrapper (`const write = (db) => db.query(…)`)
 *     is judged where the wrapper is called with conn;
 *   - a copy behind a constant-false guard is no copy;
 *   - nothing deletes a users row (accounts are disabled): the day something
 *     does, it removes the user_secrets row too, and says so here;
 *   - a file that writes to a table it is handed by name does not name `users`
 *     as one — lib/internal_functions/db.js, which reads it, by its write policy;
 *   - only lib/userSecrets.js names the user_secrets table (and the list of
 *     tables the read-only endpoint refuses, lib/sqlGuard.js).
 *
 * KNOWN LIMITS — this reads text, it does not run code:
 *   - a real condition is not judged. `if (clearsReset)` / `if (emailChanged)`
 *     around the transaction, whose else-branch sends the wrapper on the pool,
 *     is trusted to be true whenever one of the three is set; that the copy is
 *     for the same person as the write is trusted too. Both are what
 *     tests/userSecrets.mysql.test.js shows for the writers there are;
 *   - a guard that is false only in effect (`if (OFF)`) is not seen;
 *   - a statement whose first words are themselves put together ('UPDATE ' +
 *     'users'), that reaches users through a view, or whose DELETE reaches it
 *     through a JOIN alias, is not seen;
 *   - a transaction taken by hand (getConnection / beginTransaction), or whose
 *     connection has another name than conn, is reported though it may be right;
 *   - server.js, routes/, services/, lib/ and startup/ are read; scripts/ is not;
 *   - a statement a superuser types into the database console has no code to
 *     read: scripts/userSecretsCreate.js --apply after one.
 *
 *   npx jest tests/userSecrets.sweep.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { SECRET_COLUMNS, SYNC_SQL, syncUserSecrets } = require('../lib/userSecrets');

const ROOT = path.join(__dirname, '..');
const HOME = 'lib/userSecrets.js';
const walk = (dir) => fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
  const rel = `${dir}/${e.name}`;
  if (e.isDirectory()) return e.name === 'node_modules' ? [] : walk(rel);
  return e.name.endsWith('.js') ? [rel] : [];
});
const FILES = ['server.js', ...['routes', 'services', 'lib', 'startup'].flatMap(walk)];
const SRC = Object.fromEntries(FILES.map((f) => [f, fs.readFileSync(path.join(ROOT, f), 'utf8')]));

const NAMES = new RegExp(`\\b(?:${SECRET_COLUMNS.join('|')})\\b`, 'i');
/** Every string literal that is a write statement, whole: quote, the statement. */
const STATEMENT = /(["'`])\s*(?:\/\*(?:(?!\*\/)[\s\S])*\*\/\s*)?((?:UPDATE|INSERT|REPLACE)\s[\s\S]*?)(?<!\\)\1/gi;
/** Does the statement write a users row? Its target is what stands before SET (an UPDATE, JOINs included) or before the columns (an INSERT). */
function writesUsers(sql) {
  const target = /^UPDATE/i.test(sql) ? sql.split(/\bSET\b/i)[0] : sql.split(/\(|\b(?:SET|SELECT|VALUES?)\b/i)[0];
  return /(?<![\w$])users(?![\w$])/i.test(target.replace(/^(?:UPDATE|INSERT|REPLACE)/i, ''));
}

/** src with every comment line blanked, same length: positions stay true, words in a comment do not count. */
const blank = (src) => src.replace(/^\s*\/\/[^\n]*$/gm, (l) => ' '.repeat(l.length));

/** The [start, end) of every `withTransaction(…, async (conn) => …)` call. */
function transactions(src) {
  const out = [];
  for (const m of src.matchAll(/\bwithTransaction\(/g)) {
    let depth = 0; let i = m.index + m[0].length - 1;
    for (; i < src.length; i++) { if (src[i] === '(') depth++; else if (src[i] === ')' && --depth === 0) break; }
    if (/^withTransaction\([^,]+, async \(conn\) =>/.test(src.slice(m.index, i))) out.push([m.index, i]);
  }
  return out;
}

/** Is there, in src[from, to), a copy on conn before the next write of users — and not behind a constant false? */
function copied(src, from, to) {
  let end = to;
  const rest = src.slice(from, to);
  for (const m of rest.matchAll(STATEMENT)) if (writesUsers(m[2])) { end = from + m.index; break; }
  const m = src.slice(from, end).match(/^([^\n]*?)\bawait syncUserSecrets\(conn, /m);
  return !!m && !/\bif\s*\(\s*(?:false|0|null|undefined|!1|!true|''|"")\s*(?:\)|&&)|\b(?:false|0|null)\s*(?:&&|\?)/.test(m[1]);
}

/** The users writes of one source that can carry a credential → { sql, synced }. */
function credentialWrites(raw) {
  const src = blank(raw);
  const spans = transactions(src);
  const out = [];
  for (const m of src.matchAll(STATEMENT)) {
    const sql = m[2];
    if (!writesUsers(sql)) continue;
    const at = m.index; const past = at + m[0].length;
    const joined = /^\s*\+/.test(src.slice(past));                        // 'UPDATE users SET ' + cols
    const open = /\$\{/.test(sql) || /\bSET\s+\?/i.test(sql) || joined;
    if (!open && !NAMES.test(sql)) continue;
    const before = src.slice(0, at);
    const direct = /\bconn\.(?:query|execute)\(\s*$/.test(before);
    const wrapper = before.match(/\bconst (\w+) = \((\w+)\) => \2\.(?:query|execute)\(\s*$/);
    let synced = false;
    if (direct) synced = spans.some(([a, b]) => a < at && past <= b && copied(src, past, b));
    else if (wrapper) {
      const call = new RegExp(`\\bawait ${wrapper[1]}\\(conn\\)`, 'g');
      const calls = [...src.matchAll(call)].filter((c) => c.index > past);
      synced = calls.length > 0 && calls.every((c) => spans.some(([a, b]) => a < c.index && c.index < b && copied(src, c.index + c[0].length, b)));
    }
    out.push({ sql: sql.replace(/\s+/g, ' ').slice(0, 60), synced });
  }
  return out;
}

describe('every write of a credential on users is copied to user_secrets', () => {
  const found = FILES.flatMap((f) => credentialWrites(SRC[f]).map((w) => ({ f, ...w })));

  test('the writers, exactly (a new one is added here once it calls syncUserSecrets)', () => {
    const count = {};
    for (const w of found) count[w.f] = (count[w.f] || 0) + 1;
    expect(count).toEqual({
      'routes/admin.users.js': 3,          // create, edit (disable / a new address), disable
      'routes/auth.password.js': 1,        // a reset asked for
      'routes/auth.profile.js': 1,         // one's own new address
      'routes/auth.recovery.js': 1,        // writeAddress — the recovery address removed, confirmed
      'services/mcpOauthTokens.js': 1,     // replacePassword — every new password on an existing user
    });
  });

  test('each is sent on a transaction\'s connection and copied on it, in that transaction', () => {
    expect(found.filter((w) => !w.synced)).toEqual([]);
  });

  test('every copy is made on a transaction\'s own connection', () => {
    for (const f of new Set(found.map((w) => w.f))) {
      const src = blank(SRC[f]);
      const spans = transactions(src);
      const calls = [...src.matchAll(/\bsyncUserSecrets\(([^,)]*)/g)];
      expect(calls.length).toBeGreaterThan(0);
      for (const c of calls) expect([f, c[1], spans.some(([a, b]) => a < c.index && c.index < b)]).toEqual([f, 'conn', true]);
    }
  });

  test('no copy has its failure swallowed', () => {
    for (const f of FILES) expect([f, /syncUserSecrets\([^;]*\)\s*\.catch\(/.test(SRC[f])]).toEqual([f, false]);
  });

  test('every mention of a column being SET belongs to a file on that list', () => {
    // the pieces a statement is put together from: sets.push('reset_token = NULL'), { password_hash: … }
    const piece = new RegExp(`\\b(?:${SECRET_COLUMNS.join('|')})\`?\\s*=\\s*NULL\\b|\\bSET\\s+\`?(?:${SECRET_COLUMNS.join('|')})\\b`, 'i');
    const files = FILES.filter((f) => f !== HOME && piece.test(SRC[f]));
    expect(files).toEqual([...new Set(found.map((w) => w.f))].filter((f) => files.includes(f)));
    expect(files.length).toBeGreaterThan(3);
  });
});

describe('the ways around it', () => {
  test('nothing deletes a users row', () => {
    expect(FILES.filter((f) => /\bDELETE\s+(?:[\w`.]+\s+)?FROM\s+(?:`?\w+`?\.)?`?users\b|\bTRUNCATE\s+(?:TABLE\s+)?(?:`?\w+`?\.)?`?users\b/i.test(SRC[f]))).toEqual([]);
  });

  test('a file that writes to a table it is handed by name does not hand it users', () => {
    const generic = FILES.filter((f) => /\b(?:UPDATE|INTO|DELETE FROM)\s+(?:\\?`)?(?:\$\{|\?\?)/i.test(SRC[f]));
    expect(generic).toContain('lib/internal_functions/db.js');
    expect(generic.filter((f) => /(["'`])users\1/.test(SRC[f]))).toEqual(['lib/internal_functions/db.js']);
    const policy = require('../lib/internal_functions/db').__WRITE_POLICY;
    expect(Object.keys(policy).length).toBeGreaterThan(0);
    expect(Object.keys(policy).filter((t) => /^user(s|_secrets)$/i.test(t))).toEqual([]);
  });

  test('only lib/userSecrets.js names the table', () => {
    expect(FILES.filter((f) => /\buser_secrets\b/.test(SRC[f])).sort()).toEqual(['lib/sqlGuard.js', HOME]);
  });
});

describe('the helper', () => {
  test('copies the three columns of one person, from the row itself', async () => {
    const calls = [];
    await syncUserSecrets({ query: async (...a) => { calls.push(a); return [{}]; } }, 7);
    expect(calls).toEqual([[SYNC_SQL, [7]]]);
  });
  test('refuses anything but a user id, and lets a failure through', async () => {
    const db = { query: jest.fn(async () => { throw new Error('db down'); }) };
    for (const id of [undefined, null, '7', [7], -1, 1.5]) await expect(syncUserSecrets(db, id)).rejects.toThrow('a user id is required');
    expect(db.query).not.toHaveBeenCalled();
    await expect(syncUserSecrets(db, 0)).rejects.toThrow('db down');
  });
});

describe('the sweep sees what it exists for (synthetic sources)', () => {
  const unsynced = (src) => credentialWrites(src).filter((w) => !w.synced).length;
  const tx = (...lines) => `await withTransaction(db, async (conn) => {\n  ${lines.join('\n  ')}\n});`;
  const W = "await conn.query('UPDATE users SET reset_token = NULL WHERE user = ?', [1]);";
  const COPY = 'await syncUserSecrets(conn, 1);';

  test.each([
    ['a literal', "await db.query('UPDATE users SET reset_token = NULL WHERE user = ?', [id]);"],
    ['with backticks', 'await db.query("UPDATE `users` SET `password_hash` = ? WHERE user = ?", [h, id]);'],
    ['an interpolated list', 'await db.query(`UPDATE users SET ${sets} WHERE user = ?`, v);'],
    ['a joined list', "await db.query('UPDATE users SET ' + sets.join(', ') + ' WHERE user = ?', v);"],
    ['SET ?', "await db.query('UPDATE users SET ? WHERE user = ?', [data, id]);"],
    ['an insert', "await db.query('INSERT INTO users (username, password_hash) VALUES (?, ?)', v);"],
    ['an insert with no INTO', "await db.query('INSERT users (username, password_hash) VALUES (?, ?)', v);"],
    ['through a JOIN', "await conn.query('UPDATE tasks t JOIN users u ON u.user = t.task_to SET u.reset_token = NULL');"],
    ['with its database', "await conn.query('UPDATE firm.users SET reset_token = NULL');"],
    ['with its database, in backticks', "await conn.query('UPDATE `firm`.`users` AS u SET u.password_hash = NULL');"],
    ['low priority', "await conn.query('UPDATE LOW_PRIORITY users SET reset_token = NULL');"],
    ['no copy in the transaction', tx(W)],
    ['written on the pool, copied in a transaction after it', `await db.query('UPDATE users SET reset_token = NULL');\n${tx(COPY)}`],
    ['written on the pool INSIDE the transaction', tx("await db.query('UPDATE users SET reset_token = NULL');", COPY)],
    ['copied in another transaction', `${tx(W)}\n${tx(COPY)}`],
    ['copied after the transaction', `${tx(W)}\n${COPY}`],
    ['no transaction at all, though on something named conn', `${W}\n${COPY}`],
    ['the copy first', tx(COPY, W)],
    ['the copy in a comment', tx(W, `// ${COPY}`)],
    ['the copy on the pool', tx(W, 'await syncUserSecrets(db, 1);')],
    ['not awaited', tx(W, 'syncUserSecrets(conn, 1);')],
    ['two writes, one copy', tx(W, W, COPY)],
    ['the copy behind if (false)', tx(W, `if (false) ${COPY}`)],
    ['the copy behind false &&', tx(W, `if (false && x) ${COPY}`)],
    ['the copy behind 0 &&', tx(W, `0 && ${COPY}`)],
    ['a wrapper sent on the pool only', 'const write = (db) => db.query(`UPDATE users SET ${sets}`, v);\nawait write(req.db);'],
    ['a wrapper on conn, not copied', `const write = (db) => db.query(\`UPDATE users SET \${sets}\`, v);\n${tx('await write(conn);')}`],
    ['a wrapper on the pool, copied', `const write = (db) => db.query(\`UPDATE users SET \${sets}\`, v);\n${tx('await write(req.db);', COPY)}`],
  ])('reported: %s', (_n, src) => expect(unsynced(src)).toBe(1));

  test.each([
    ['written and copied', tx(W, COPY)],
    ['copied under a real condition', tx("const [w] = await conn.query('UPDATE users SET reset_token = NULL');", `if (w.affectedRows) ${COPY}`)],
    ['two writes, each copied', tx(W, COPY, W, COPY)],
    ['a wrapper on conn, copied', `const write = (db) => db.query(\`UPDATE users SET \${sets}\`, v);\nif (x) ${tx('await write(conn);', COPY)}\nelse await write(req.db);`],
    ['another column, a plain literal', "await db.query('UPDATE users SET phone = ? WHERE user = ?', v);"],
    ['another table', "await db.query('UPDATE users_archive SET reset_token = NULL');"],
    ['another table that only reads users', "await db.query('INSERT INTO t (reset_token) SELECT reset_token FROM users');"],
  ])('passes: %s', (_n, src) => expect(unsynced(src)).toBe(0));
});
