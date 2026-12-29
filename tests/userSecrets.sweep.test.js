// tests/userSecrets.sweep.test.js
//
/**
 * A staff member's credentials (password_hash, reset_token, reset_expires)
 * are read and written in lib/userSecrets.js, from and to `user_secrets`.
 * This parses the app's source and fails when a file goes around it. No
 * database, nothing is run.
 *
 *   - no string or object key outside the helper names one of the three
 *     columns, so no statement can read or write them there — except the lists
 *     that keep them out of an answer, and cta_links' own password_hash. Each
 *     is counted: a new one is judged by whoever adds it here;
 *   - only the helper names the table (and the list of tables the read-only
 *     endpoint refuses, lib/sqlGuard.js);
 *   - `SELECT *` from users: the three that strip the columns, exactly;
 *   - every helper that writes is awaited, on `conn`, directly inside a
 *     `withTransaction(…, async (conn) => …)`; its failure is not caught
 *     there, and an answer that can mean "refused" is used;
 *   - a users row is inserted in one place, with createCredentials after it
 *     in the same transaction; nothing deletes one (accounts are disabled) —
 *     the day something does, it removes the user_secrets row too;
 *   - a file that writes to a table it is handed by name does not name `users`
 *     as one — lib/internal_functions/db.js, which reads it, by its write policy.
 *
 * KNOWN LIMITS:
 *   - a column name put together from pieces, or taken from a request
 *     (`SET ${keys}`), is not seen. The statements that build a users SET list
 *     are counted here, and tests/userSecrets.mysql.test.js sends them the
 *     three names;
 *   - a credential read as a property (`row.password_hash`) off a whole-row
 *     SELECT is not followed to its statement. Two files are allowed that
 *     SELECT, routes/api.users.js and routes/api.firmData.js, and both strip
 *     the columns first; the files that read such a property are listed here;
 *   - a statement whose head is put together ('UPDATE ' + 'users', `SELECT * `
 *     + from) is not recognised as one of users;
 *   - a real condition is not judged: `if (clearsReset)` is trusted;
 *   - that a write is for the right person is the twin's to show;
 *   - inside lib/userSecrets.js a read of users is recognised by the aliases
 *     `u.` and `users.` only: another alias is the twin's to catch, which runs
 *     every statement with the columns absent;
 *   - server.js, routes/, services/, lib/ and startup/ are read; scripts/ is not;
 *   - a statement a superuser types into the database console has no code to
 *     read: ref/AI_CONTEXT.md §30 says how.
 *
 *   npx jest tests/userSecrets.sweep.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { parse } = require('@babel/parser');      // jest's own parser
const U = require('../lib/userSecrets');

const ROOT = path.join(__dirname, '..');
const HOME = 'lib/userSecrets.js';
const PROVISION = 'services/platform/provisionTenant.js';   // a new tenant's seeded users (tenancy T8e)
const dirWalk = (dir) => fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
  const rel = `${dir}/${e.name}`;
  if (e.isDirectory()) return e.name === 'node_modules' ? [] : dirWalk(rel);
  return e.name.endsWith('.js') ? [rel] : [];
});
const FILES = ['server.js', ...['routes', 'services', 'lib', 'startup'].flatMap(dirWalk)];
const OUTSIDE = FILES.filter((f) => f !== HOME);
const SRC = Object.fromEntries(FILES.map((f) => [f, fs.readFileSync(path.join(ROOT, f), 'utf8')]));

const NAMES = new RegExp(`\\b(?:${U.SECRET_COLUMNS.join('|')})\\b`, 'gi');
const WRITERS = ['createCredentials', 'setPasswordHash', 'clearCredentials', 'setResetLink', 'clearResetLink'];
const ANSWERS = ['setPasswordHash', 'setResetLink'];      // false = refused, nothing written

/** Every node of a source with its ancestors, nearest last. */
function nodes(src) {
  const out = [];
  const go = (n, up) => {
    out.push([n, up]);
    const next = [...up, n];
    for (const k of Object.keys(n)) {
      if (k === 'loc' || /Comments$/.test(k)) continue;
      for (const c of [].concat(n[k])) if (c && typeof c.type === 'string') go(c, next);
    }
  };
  go(parse(src, { sourceType: 'script', allowReturnOutsideFunction: true }).program, []);
  return out;
}
/** Its string and template literals, whole; ${…} stands for whatever is put in. */
const texts = (ns) => ns.flatMap(([n]) => (n.type === 'StringLiteral' ? [n.value]
  : n.type === 'TemplateLiteral' ? [n.quasis.map((x) => x.value.cooked).join('${…}')] : []));
const keyName = (n) => ((n.type === 'ObjectProperty' || n.type === 'ObjectMethod') && !n.computed && n.key.type === 'Identifier' ? n.key.name : '');

/** How often a source names one of the columns in a string or as an object key. */
const named = (ns) => [...texts(ns), ...ns.map(([n]) => keyName(n))].reduce((k, s) => k + (s.match(NAMES) || []).length, 0);

// a schema is a name or, in a template, whatever is put in (${…}): provisioning writes `${schema}`.`users`
const T = '(?:(?:`?\\w+`?|\\$\\{…\\})\\.)?`?users`?(?![\\w$])';
/** Statements that read whole users rows: a `*` (not COUNT(*)) before a FROM or JOIN of users. */
const wholeRows = (ns) => texts(ns).filter((s) => {
  const m = new RegExp(`\\b(?:FROM|JOIN|,)\\s*${T}(?:\\s+(?:AS\\s+)?(?!WHERE|ON|SET|JOIN|LEFT|ORDER|LIMIT)(\\w+))?`, 'i').exec(s);
  if (!m || !/\bSELECT\b/i.test(s)) return false;
  return new RegExp(`(?:\\bSELECT|,)\\s*(?:DISTINCT\\s+)?(?:(?:\`?users\`?${m[1] ? `|${m[1]}` : ''})\\.)?\\*`, 'i').test(s);
}).length;
const inserts = (ns) => texts(ns).filter((s) => new RegExp(`^\\s*(?:INSERT|REPLACE)\\s+(?:\\w+\\s+)*?${T}`, 'i').test(s)).length;
const openUpdates = (ns) => texts(ns).filter((s) => new RegExp(`^\\s*UPDATE\\b[^;]*?\\b${T}[\\s\\S]*?\\bSET\\s+(?:\\$\\{|\\?|$)`, 'i').test(s)).length;

const FN = /^(?:ArrowFunctionExpression|FunctionExpression|FunctionDeclaration|ObjectMethod|ClassMethod)$/;
/** Is this arrow the second argument of withTransaction, async, taking conn? */
const isTx = (fn, call) => fn.type === 'ArrowFunctionExpression' && fn.async && fn.params.length === 1 && fn.params[0].name === 'conn'
  && !!call && call.type === 'CallExpression' && call.callee.name === 'withTransaction' && call.arguments[1] === fn;
const FALSE = (t) => (t.type === 'BooleanLiteral' && !t.value) || (t.type === 'NumericLiteral' && !t.value) || t.type === 'NullLiteral' || (t.type === 'LogicalExpression' && t.operator === '&&' && (FALSE(t.left) || FALSE(t.right)));

/** The calls of the helpers that write → { name, why } — why: what is wrong with it, or ''. */
function writerCalls(ns) {
  return ns.filter(([n]) => n.type === 'CallExpression' && WRITERS.includes(n.callee.name || (n.callee.property && n.callee.property.name))).map(([n, up]) => {
    const name = n.callee.name;
    const why = () => {
      if (!name) return 'reached through an object';
      if (!n.arguments[0] || n.arguments[0].name !== 'conn') return 'not on conn';
      if (up[up.length - 1].type !== 'AwaitExpression') return 'not awaited, or its failure caught';
      if (ANSWERS.includes(name) && up[up.length - 2].type === 'ExpressionStatement') return 'its answer is not used';
      const i = up.findLastIndex((x) => FN.test(x.type));
      if (i < 1 || !isTx(up[i], up[i - 1])) return 'not in a transaction';
      for (let k = i + 1; k < up.length; k++) {
        const inside = up[k + 1] || n;
        if (up[k].type === 'TryStatement' && up[k].handler && up[k].block === inside) return 'its failure is caught';
        if ((up[k].type === 'IfStatement' || up[k].type === 'ConditionalExpression') && inside === up[k].consequent && FALSE(up[k].test)) return 'never runs';
        if (up[k].type === 'LogicalExpression' && up[k].operator === '&&' && inside === up[k].right && FALSE(up[k].left)) return 'never runs';
      }
      return '';
    };
    return { name, why: why() };
  });
}

/** INSERTs of a users row with no createCredentials(conn, …) after them in the same transaction. */
function bareInserts(ns) {
  const created = ns.filter(([n]) => n.type === 'CallExpression' && n.callee.name === 'createCredentials');
  const txOf = (up) => up.findLast((x, i) => FN.test(x.type) && i > 0 && isTx(x, up[i - 1]));
  return ns.filter(([n]) => /^(?:StringLiteral|TemplateLiteral)$/.test(n.type) && inserts([[n, []]]))
    .filter(([n, up]) => !txOf(up) || !created.some(([c, cu]) => c.start > n.end && txOf(cu) === txOf(up))).length;
}

const AST = Object.fromEntries(FILES.map((f) => [f, nodes(SRC[f])]));
const tally = (files, count) => Object.fromEntries(files.map((f) => [f, count(AST[f])]).filter(([, n]) => n));

describe('the three columns are read and written in lib/userSecrets.js only', () => {
  test('who else names one, exactly: lists that keep them out of an answer, and cta_links', () => {
    expect(tally(OUTSIDE, named)).toEqual({
      'routes/api.firmData.js': 3,                  // USER_STRIP
      'routes/api.users.js': 3,                     // USER_STRIP
      'services/resolverService.js': 3,             // a template cannot name them
      'lib/caseySqlRules.js': 2,                    // Casey's queries cannot
      'lib/internal_functions/db.js': 3,            // query_db cannot
      'lib/internal_functions/users.js': 3,         // never returned
      'lib/reportSchema/manifest.js': 3,            // a report cannot
      'lib/roGrants.js': 1,                         // KNOWN_COLUMNS: cta_links' own, named as an exception
      'services/ctaService.js': 2,                  // cta_links.password_hash: a link's own password
      [PROVISION]: 1,                               // operatorLogin: whether the seeded operator has a password — a flag, never the value
    });
  });

  test('the helper itself takes none of the three from users: every statement of both tables names them on user_secrets', () => {
    const of = (sql) => texts(nodes(`q(\`${sql}\`)`));
    const usersColumn = (list) => list.filter((t) => new RegExp(`\\b(?:users|u)\\.\`?(?:${U.SECRET_COLUMNS.join('|')})\\b`, 'i').test(t)
      || (/\busers\b/i.test(t) && !/\buser_secrets\b/.test(t) && (t.match(NAMES) || []).length > 0)
      || (/^\s*UPDATE\s+`?users\b/i.test(t) && !/^UPDATE users SET password_version = password_version \+ 1 WHERE user = \?$/.test(t)));
    expect(usersColumn(texts(AST[HOME]))).toEqual([]);
    expect(texts(AST[HOME]).filter((t) => /\bUPDATE users\b/.test(t))).toHaveLength(1);
    for (const bad of ['SELECT u.password_hash FROM users u LEFT JOIN user_secrets s ON s.user = u.user', 'SELECT reset_token FROM users WHERE user = ?', 'UPDATE users SET ${x} WHERE user = ?',
      'UPDATE users SET password_hash = (SELECT s.password_hash FROM user_secrets s WHERE s.user = users.user) WHERE user = ?']) expect([bad, usersColumn(of(bad.replace('${x}', '${1}'))).length]).toEqual([bad, 1]);
  });

  test('the pages name one in one place: the Sequences reference, as a column a template cannot use', () => {
    const pages = (dir) => fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? pages(`${dir}/${e.name}`) : /\.(?:html|js)$/.test(e.name) ? [`${dir}/${e.name}`] : []));
    const found = {};
    for (const f of pages('public')) { const k = (fs.readFileSync(path.join(ROOT, f), 'utf8').match(NAMES) || []).length; if (k) found[f] = k; }
    expect(found).toEqual({ 'public/automation/sequences.html': 1 });
  });

  test('only the helper names the table', () => {
    expect(FILES.filter((f) => /\buser_secrets\b/.test(texts(AST[f]).join('\n'))).sort()).toEqual(['lib/sqlGuard.js', HOME, PROVISION]);
    // provisioning a tenant READS which seeded users have a row (its check sends SELECTs only, in a schema it names):
    // and whether the seeded operator has a password (operatorLogin's check, a flag):
    // these three statements and no other, and no statement of its own that changes the table or a row of it
    const there = texts(AST[PROVISION]).filter((t) => /\buser_secrets\b/.test(t));
    expect(there.filter((t) => /^\s*(?:SELECT|SHOW)\b/i.test(t))).toEqual([
      "SELECT table_name AS t FROM information_schema.tables WHERE table_schema = ? AND table_name IN ('app_settings', 'users', 'user_secrets', 'hosts')",
      'SELECT `user` AS u FROM ${…}.`user_secrets` WHERE `user` IN (?)',
      'SELECT (password_hash IS NOT NULL) AS has_hash FROM ${…}.`user_secrets` WHERE `user` = ?',
    ]);
    expect(there.filter((t) => /\b(?:INSERT|REPLACE|UPDATE|DELETE|ALTER|DROP|RENAME|TRUNCATE|CREATE|GRANT)\b/i.test(t))).toEqual([]);
    expect(there).toHaveLength(5);      // the three reads, and two messages that say a row is missing or has no person
  });

  test('whole users rows are read in three places, and each file strips them', () => {
    expect(tally(OUTSIDE, wholeRows)).toEqual({ 'routes/api.firmData.js': 1, 'routes/api.users.js': 2 });
    for (const f of ['routes/api.firmData.js', 'routes/api.users.js']) {
      const list = /const USER_STRIP = \[([^\]]+)\]/.exec(SRC[f])[1];
      for (const c of U.SECRET_COLUMNS) expect([f, list.includes(`'${c}'`)]).toEqual([f, true]);
    }
  });

  test('who reads a credential off a row in hand, exactly: none of the files that select whole rows', () => {
    const reads = (ns) => ns.filter(([n]) => n.type === 'MemberExpression' && U.SECRET_COLUMNS.includes(n.computed ? n.property.value : n.property.name)).length;
    expect(Object.keys(tally(OUTSIDE, reads))).toEqual([
      'routes/admin.elevate.js', 'routes/auth.login.js', 'routes/auth.password.js',    // personWithHash
      'services/commsArchiveAdmin.js',                                                 // personWithHash
      'services/ctaService.js',                                                        // cta_links
      PROVISION,                                                                       // personWithHash: operatorLogin compares the password it was given with what it stored
      'lib/accountMailScrub.js',                                                       // LIVE_SQL
      'lib/ownPassword.js',                                                            // handed the row by its callers
    ]);
  });

  test('the statements that build a users SET list, exactly (the twin sends them the three names)', () => {
    expect(tally(OUTSIDE, openUpdates)).toEqual({ 'routes/admin.users.js': 1, 'routes/auth.profile.js': 1 });
  });
});

describe('every write goes through the helper, inside a transaction', () => {
  const found = OUTSIDE.flatMap((f) => writerCalls(AST[f]).map((w) => ({ f, ...w })));

  test('the writers, exactly', () => {
    expect(found.map((w) => `${w.f} ${w.name}`).sort()).toEqual([
      'routes/admin.users.js clearCredentials',        // disabled through the Edit form
      'routes/admin.users.js clearCredentials',        // the Disable button
      'routes/admin.users.js clearResetLink',          // another staff address
      'routes/admin.users.js createCredentials',       // a new person
      'routes/admin.users.js createCredentials',       // a new AI user (AI user A2b): null, no password
      'routes/auth.password.js setResetLink',          // a reset asked for
      'routes/auth.profile.js clearResetLink',         // one's own new address
      'routes/auth.recovery.js clearResetLink',        // writeAddress: the recovery address removed, confirmed
      'services/mcpOauthTokens.js setPasswordHash',    // replacePassword: every new password on an existing user
      `${PROVISION} createCredentials`,                // a new tenant's seeded users: a row with no password
      `${PROVISION} setPasswordHash`,                  // operatorLogin: the seeded operator of a tenant, from the platform's command line
    ]);
  });

  test('each is awaited on a transaction\'s connection, and nothing there swallows its failure', () => {
    expect(found.filter((w) => w.why)).toEqual([]);
  });

  test('the helper is taken by its own names (a renamed one would not be seen)', () => {
    const users = OUTSIDE.filter((f) => /userSecrets['"]/.test(SRC[f]));
    expect(users.length).toBeGreaterThan(6);
    for (const f of users) {
      const all = SRC[f].match(/require\(['"][./]*(?:lib\/)?userSecrets['"]\)/g).length;
      const plain = SRC[f].match(/const \{ [\w, ]+ \} = require\(['"][./]*(?:lib\/)?userSecrets['"]\)/g) || [];
      expect([f, plain.length]).toEqual([f, all]);
    }
  });

  test('a users row is inserted in one place, with its credentials row after it', () => {
    // routes/admin.users.js has two: a person's, and an AI user's (AI user A2b), whose credentials row is written with no password: nothing signs in as one
    expect(tally(OUTSIDE, inserts)).toEqual({ 'routes/admin.users.js': 2, [PROVISION]: 1 });
    const admin = SRC['routes/admin.users.js'];
    const ai = admin.indexOf('async function createAiUser(');
    const aiEnd = admin.indexOf("router.patch('/api/admin/users/:id'");
    expect(ai > 0 && aiEnd > ai).toBe(true);
    expect(admin.slice(0, ai).match(/createCredentials\([^)]*\)/g)).toEqual(['createCredentials(conn, ins.insertId, hash)']);
    expect(admin.slice(ai, aiEnd).match(/INSERT INTO users/g)).toHaveLength(1);
    expect(admin.slice(ai, aiEnd).match(/createCredentials\([^)]*\)/g)).toEqual(['createCredentials(conn, ins.insertId, null)']);
    expect(admin.slice(ai, aiEnd)).not.toMatch(/setPasswordHash\(|setPassword\(|bcrypt\./);
    // provisioning writes the row with no password, and only for a seeded user that has none: this call, once
    expect(SRC[PROVISION].match(/createCredentials\([^)]*\)/g)).toEqual(['createCredentials(conn, id, null)']);
    expect(SRC[PROVISION]).toContain('for (const id of secrets) await createCredentials(conn, id, null);');
    expect(tally(OUTSIDE, bareInserts)).toEqual({});
  });
});

describe('the ways around it', () => {
  test('nothing deletes a users row', () => {
    expect(FILES.filter((f) => /\bDELETE\s+(?:[\w`.]+\s+)?FROM\s+(?:`?\w+`?\.)?`?users\b|\bTRUNCATE\s+(?:TABLE\s+)?(?:`?\w+`?\.)?`?users\b/i.test(SRC[f]))).toEqual([]);
  });

  test('a file that writes to a table it is handed by name does not hand it users', () => {
    const generic = OUTSIDE.filter((f) => /\b(?:UPDATE|INTO|DELETE FROM)\s+(?:\\?`)?(?:\$\{|\?\?)/i.test(SRC[f]));
    expect(generic).toContain('lib/internal_functions/db.js');
    expect(generic.filter((f) => /(["'`])users\1/.test(SRC[f])).sort()).toEqual(['lib/internal_functions/db.js', PROVISION]);
    // provisioning is handed a SCHEMA, never a table: each of its writes names its table itself (or the ledger's
    // constant), users twice — the seed's INSERT, and operatorLogin's UPDATE of user_auth on the seeded operator's
    // row, nothing else of it — and user_secrets never
    const handed = SRC[PROVISION].match(/\b(?:UPDATE|INTO|DELETE FROM)\s+(?:\\?`)?(?:\$\{|\?\?)/gi);
    const targets = [...SRC[PROVISION].matchAll(/\b(UPDATE|INTO|DELETE FROM)\s+\$\{(?:ctx\.m|q\(db\))\}\.(\\`\w+\\`|\$\{q\(LEDGER\)\})/g)].map((m) => `${m[1]} ${m[2].replace(/\\/g, '')}`);
    expect(targets).toHaveLength(handed.length);
    expect(targets.filter((t) => /users/.test(t))).toEqual(['INTO `users`', 'UPDATE `users`']);
    expect(texts(AST[PROVISION]).filter((t) => /^\s*UPDATE\b[\s\S]*`users`/.test(t))).toEqual(['UPDATE ${…}.`users` SET user_auth = ? WHERE `user` = ? AND username = ? AND user_auth = ?']);
    expect(targets.filter((t) => /user_secrets/.test(t))).toEqual([]);
    const policy = require('../lib/internal_functions/db').__WRITE_POLICY;
    expect(Object.keys(policy).length).toBeGreaterThan(0);
    expect(Object.keys(policy).filter((t) => /^user(s|_secrets)$/i.test(t))).toEqual([]);
  });
});

describe('the helper', () => {
  /** A connection that answers by the statement's first words, and keeps what it was sent. */
  const fake = ({ person = { password_version: 4 }, holds = true, row = true } = {}) => {
    const sent = [];
    return { sent, query: jest.fn(async (sql, params) => {
      sent.push([sql, params]);
      if (/^SELECT password_version FROM users/.test(sql)) return [person ? [person] : []];
      if (/^SELECT user FROM user_secrets/.test(sql)) return [holds ? [{ user: 7 }] : []];
      return [{ affectedRows: /^UPDATE user_secrets/.test(sql) && !row ? 0 : 1 }];
    }) };
  };
  const BUMP = 'UPDATE users SET password_version = password_version + 1 WHERE user = ?';
  const kinds = (c) => c.sent.map(([sql]) => /^(?:SELECT \w+ FROM \w+|INSERT INTO \w+|UPDATE \w+)/.exec(sql)[0]);

  test('every write: the users row locked first, then user_secrets, and no credential to users — one table a statement', async () => {
    const whole = 'INSERT INTO user_secrets'; const link = 'UPDATE user_secrets';
    const writes = [[whole, (c) => U.setPasswordHash(c, 7, 'h')], [whole, (c) => U.clearCredentials(c, 7)], [whole, (c) => U.createCredentials(c, 7, null)],
      [link, (c) => U.setResetLink(c, 7, 't', new Date())], [link, (c) => U.clearResetLink(c, 7)]];
    for (const [second, w] of writes) {
      const c = fake();
      await w(c);
      // a write that stores a password asks the row's kind under the lock first (no password is stored for an AI user)
      const asksKind = c.sent[1][0] === 'SELECT user_type FROM users WHERE user = ?';
      expect([w.toString(), asksKind]).toEqual([w.toString(), /setPasswordHash/.test(w.toString())]);
      if (asksKind) c.sent.splice(1, 1);
      expect(kinds(c).slice(0, 2)).toEqual(['SELECT password_version FROM users', second]);
      expect(c.sent.slice(2).every(([sql]) => sql === BUMP)).toBe(true);
      expect(c.sent[0][0]).toMatch(/ FOR UPDATE$/);
      for (const [sql, params] of c.sent) { expect(sql).not.toMatch(/\bJOIN\b/); expect(params.flat()).toContain(7); }
    }
  });

  test('password_version moves with another password and with a closed account, and with nothing else', async () => {
    const bumps = async (w) => { const c = fake(); await w(c); return c.sent.filter(([sql]) => sql === BUMP).length; };
    expect(await bumps((c) => U.setPasswordHash(c, 7, 'h'))).toBe(1);
    expect(await bumps((c) => U.clearCredentials(c, 7))).toBe(1);
    expect(await bumps((c) => U.setResetLink(c, 7, 't', new Date()))).toBe(0);
    expect(await bumps((c) => U.clearResetLink(c, 7))).toBe(0);
    expect(await bumps((c) => U.createCredentials(c, 7, 'h'))).toBe(0);
  });

  test('what the caller\'s check rested on is tested under the locks; gone → false, nothing written', async () => {
    const attempt = async (opts, only) => { const c = fake(opts); const ok = await U.setPasswordHash(c, 7, 'h', only); return [ok, c.sent.some(([s]) => /^(?:INSERT|UPDATE)/.test(s))]; };
    expect(await attempt({}, { version: 4 })).toEqual([true, true]);
    expect(await attempt({}, { version: 3 })).toEqual([false, false]);
    expect(await attempt({}, { resetToken: 't' })).toEqual([true, true]);
    expect(await attempt({ holds: false }, { resetToken: 't' })).toEqual([false, false]);
    expect(await attempt({ person: null }, {})).toEqual([false, false]);
    const c = fake();
    await U.setPasswordHash(c, 7, 'h', { resetToken: 't' });
    expect(kinds(c).slice(0, 2)).toEqual(['SELECT password_version FROM users', 'SELECT user FROM user_secrets']);
    expect(c.sent[1][0]).toMatch(/reset_expires > NOW\(\) FOR UPDATE$/);
    await expect(U.createCredentials(fake({ person: null }), 7, 'h')).rejects.toThrow('no such person');
  });

  test('no user_secrets row: a link is refused with one line naming the id; clearing makes no row', async () => {
    const err = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const c = fake({ row: false });
      expect(await U.setResetLink(c, 7, 'not-a-real-token', new Date())).toBe(false);
      expect(kinds(c)).toEqual(['SELECT password_version FROM users', 'UPDATE user_secrets']);
      expect(err.mock.calls).toEqual([['[userSecrets] user 7 has no user_secrets row: no reset link was issued']]);
      const d = fake({ row: false });
      expect(await U.clearResetLink(d, 7)).toBe(true);
      expect(kinds(d)).toEqual(['SELECT password_version FROM users', 'UPDATE user_secrets']);
    } finally { err.mockRestore(); }
  });

  test('what is not text, or not a user id, is refused before it reaches the database', async () => {
    const c = fake();
    for (const id of [undefined, null, '7', [7], -1, 1.5]) await expect(U.clearResetLink(c, id)).rejects.toThrow('a user id is required');
    for (const bad of [undefined, null, '', 0, [0], ['h'], {}]) {
      expect(() => U.setPasswordHash(c, 7, bad)).toThrow('a hash is required');
      expect(() => U.setResetLink(c, 7, bad, new Date())).toThrow('a token is required');
      await expect(U.personByResetToken(c, bad)).rejects.toThrow('a token is text');
    }
    for (const bad of [[0], 0, {}, undefined]) await expect(U.personWithHash(c, { username: bad }, ['user'])).rejects.toThrow('a username is text');
    for (const bad of [[7], '7 ', 'x', {}, undefined, null, true]) expect(await U.personWithHash(c, { user: bad }, ['user'])).toBe(null);
    for (const cols of [[], ['password_hash'], ['user, s.reset_token'], ['*']]) await expect(U.personWithHash(c, { user: 7 }, cols)).rejects.toThrow('names of users columns');
    await expect(U.personWithHash(c, { email: 'x' }, ['user'])).rejects.toThrow('by { user } or { username }');
    expect(c.sent).toEqual([]);
    for (const bad of [0, [0], '']) {
      const d = fake();
      await expect(U.setPasswordHash(d, 7, 'h', { resetToken: bad })).rejects.toThrow('a token is text');
      expect(kinds(d)).toEqual(['SELECT password_version FROM users']);
    }
  });

  test('a read is one statement, and takes the credential from user_secrets', async () => {
    const reads = [(c) => U.personWithHash(c, { user: '7' }, ['user', 'password_version']), (c) => U.personWithHash(c, { username: 'x' }, ['user']), (c) => U.personByResetToken(c, 't')];
    for (const r of reads) {
      const c = fake();
      await r(c);
      expect(c.sent).toHaveLength(1);
      expect(c.sent[0][0]).toMatch(/\bs\.(?:password_hash FROM|reset_token = \?)/);
      expect(c.sent[0][0]).not.toMatch(/\bu\.(?:password_hash|reset_)/);
    }
    expect(U.LIVE_SQL).toMatch(/ FROM user_secrets WHERE /);
    const c = fake();
    await U.personByResetToken(c, 't');
    expect(c.sent[0][0]).toMatch(/ AND s\.reset_expires > NOW\(\) /);     // the write tests it again, so only this sees it go
  });

  test('a failure is the caller\'s', async () => {
    await expect(U.clearResetLink({ query: async () => { throw new Error('db down'); } }, 0)).rejects.toThrow('db down');
  });
});

describe('the sweep sees what it exists for (synthetic sources)', () => {
  const tx = (body) => `async function f(db, req) { return withTransaction(db, async (conn) => { ${body} }); }`;
  const why = (src) => writerCalls(nodes(src)).map((w) => w.why).join('|');

  test.each([
    ['a read of the hash', "db.query('SELECT user, password_hash FROM users WHERE user = ?')"],
    ['of the token, in backticks', 'db.query("SELECT `reset_token` FROM `users`")'],
    ['in a template', 'db.query(`SELECT ${cols}, u.reset_expires FROM users u`)'],
    ['in a WHERE', "db.query('SELECT user FROM users WHERE reset_token = ?')"],
    ['in capitals', "db.query('SELECT PASSWORD_HASH FROM users')"],
    ['a write', "db.query('UPDATE users SET reset_token = NULL WHERE user = ?')"],
    ['a piece of a list', "sets.push('reset_token = NULL')"],
    ['an object for SET ?', "db.query('UPDATE users SET ?', [{ password_hash: h }])"],
  ])('a column named: %s', (_n, src) => expect(named(nodes(src))).toBe(1));
  test('not a comment, not a field of a row in hand', () => expect(named(nodes('// reset_token\nif (row.password_hash) go();'))).toBe(0));

  test.each(['SELECT * FROM users', 'SELECT u.* FROM users u', 'SELECT t.id, u.* FROM tasks t JOIN users u ON u.user = t.x', 'SELECT * FROM `firm`.`users` WHERE 1', 'SELECT users.* FROM users', 'SELECT * FROM users AS p'])('a whole row: %s', (sql) => {
    expect(wholeRows(nodes(`q(${JSON.stringify(sql)})`))).toBe(1);
  });
  test.each(['SELECT COUNT(*) FROM users', 'SELECT t.* FROM tasks t JOIN users u ON u.user = t.x', 'SELECT * FROM users_archive', 'SELECT user FROM users'])('not a whole row: %s', (sql) => {
    expect(wholeRows(nodes(`q(${JSON.stringify(sql)})`))).toBe(0);
  });

  test.each([
    ['on the pool', tx('await clearResetLink(db, 1);'), 'not on conn'],
    ['on a request\'s pool', tx('await clearResetLink(req.db, 1);'), 'not on conn'],
    ['not awaited', tx('clearResetLink(conn, 1);'), 'not awaited, or its failure caught'],
    ['.catch', tx('await clearResetLink(conn, 1).catch(() => {});'), 'not awaited, or its failure caught'],
    ['try / catch', tx('try { await clearResetLink(conn, 1); } catch (e) {}'), 'its failure is caught'],
    ['no transaction', 'async function f(conn) { await clearResetLink(conn, 1); }', 'not in a transaction'],
    ['a callback inside one', tx('ids.forEach(async (id) => { await clearResetLink(conn, id); });'), 'not in a transaction'],
    ['another wrapper', 'async function f(db) { return withTx(db, async (conn) => { await clearResetLink(conn, 1); }); }', 'not in a transaction'],
    ['if (false)', tx('if (false) await clearResetLink(conn, 1);'), 'never runs'],
    ['0 &&', tx('0 && await clearResetLink(conn, 1);'), 'never runs'],
    ['through the module', tx('await U.clearResetLink(conn, 1);'), 'reached through an object'],
    ['an answer thrown away', tx("await setPasswordHash(conn, 1, 'h');"), 'its answer is not used'],
  ])('a write reported: %s', (_n, src, reason) => expect(why(src)).toBe(reason));
  test.each([
    ['plain', tx('await clearResetLink(conn, 1);')],
    ['under a real condition', tx('if (w.affectedRows) await clearCredentials(conn, 1); else await clearResetLink(conn, 1);')],
    ['its answer used', tx("if (!await setPasswordHash(conn, 1, 'h')) return false;")],
    ['rethrown by the caller\'s own try, outside', `try { ${tx('await clearResetLink(conn, 1);')} } catch (e) { fail(e); }`],
  ])('a write that passes: %s', (_n, src) => expect(why(src).replace(/\|/g, '')).toBe(''));

  test('an insert with no credentials row, or with it before, or in another transaction', () => {
    const I = "await conn.query('INSERT INTO users (username) VALUES (?)');"; const C = 'await createCredentials(conn, 1, null);';
    for (const src of [tx(I), tx(C + I), `${tx(I)}\n${tx(C).replace('f(', 'g(')}`, `async function f(conn) { ${I}${C} }`]) expect(bareInserts(nodes(src))).toBe(1);
    expect(bareInserts(nodes(tx(I + C)))).toBe(0);
    expect(inserts(nodes("q('INSERT IGNORE INTO `users` (a) VALUES (1)'); q('REPLACE users (a) VALUES (1)'); q('INSERT INTO users_x (a) SELECT a FROM users');"))).toBe(2);
  });
  test('a SET list from outside', () => {
    expect(openUpdates(nodes("q(`UPDATE users SET ${s} WHERE user = ?`); q('UPDATE users SET ?'); q('UPDATE users SET ' + s); q('UPDATE users SET phone = ?'); q(`UPDATE t SET ${s}`);"))).toBe(3);
  });
});
