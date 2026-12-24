// tests/helpers/secretsFake.js
//
// For scripted-database tests of routes that read or write a staff member's
// credentials: the statements of lib/userSecrets.js over the test's own
// in-memory people. The statements on a real engine: tests/userSecrets.mysql.test.js.
//
//   d.users: { 7: { user: 7, …, password_hash, reset_token } } or a Map of the
//   same. The three credentials sit on the person here, as if one table.
//   …inside d.query:  const r = handleSecrets(d, f, params); if (r) return r;
//
// Recorded: d.credentialWrites — { user, values, bump } per write (values: the
// columns written; bump: password_version + 1 with it) — and 'credentials' in
// d.order. d.beforeLock(person) runs just before a write takes the person's
// row: what another request finished meanwhile.
'use strict';

const READ = /^SELECT ((?:u\.\w+, )+)s\.password_hash FROM users u LEFT JOIN user_secrets s ON s\.user = u\.user WHERE u\.(user|username) = \?$/;
const WRITE = /^INSERT INTO user_secrets \(user, ([\w, ]+)\) VALUES \(\?(?:, \?)+\) ON DUPLICATE KEY UPDATE /;
const LINK = /^UPDATE user_secrets SET reset_token = \?, reset_expires = \? WHERE user = \?$/;
const BACK = /^UPDATE users SET (password_version = password_version \+ 1, )?((?:(?:, )?(\w+) = \(SELECT s\.\3 FROM user_secrets s WHERE s\.user = users\.user\))+) WHERE user = \?$/;

function handleSecrets(d, f, params) {
  const all = () => (d.users instanceof Map ? [...d.users.values()] : Object.values(d.users || {}));
  const get = (id) => all().find((u) => u.user === Number(id));
  d.order = d.order || [];
  d.credentialWrites = d.credentialWrites || [];
  let m = READ.exec(f);
  if (m) {
    const u = m[2] === 'user' ? get(params[0]) : all().find((x) => x.username === params[0]);
    if (!u) return [[], []];
    const cols = m[1].split(', ').filter(Boolean).map((c) => c.slice(2));
    return [[Object.fromEntries([...cols.map((c) => [c, u[c] ?? (c === 'password_version' ? 0 : null)]), ['password_hash', u.password_hash ?? null]])], []];
  }
  if (f === 'SELECT u.user, u.username FROM user_secrets s JOIN users u ON u.user = s.user WHERE s.reset_token = ? AND s.reset_expires > NOW() LIMIT 1') {
    return [all().filter((u) => u.reset_token && u.reset_token === params[0]).map((u) => ({ user: u.user, username: u.username })), []];
  }
  if (f === 'SELECT user, (password_hash IS NOT NULL) AS has_hash, (reset_token IS NOT NULL AND reset_expires > NOW()) AS reset_pending FROM user_secrets') {
    return [all().map((u) => ({ user: u.user, has_hash: u.password_hash ? 1 : 0, reset_pending: u.reset_token ? 1 : 0 })), []];
  }
  if (f === 'SELECT password_version FROM users WHERE user = ? FOR UPDATE') {
    const u = get(params[0]);
    if (u && d.beforeLock) d.beforeLock(u);
    return [u ? [{ password_version: u.password_version || 0 }] : [], []];
  }
  if (f === 'SELECT user FROM user_secrets WHERE user = ? AND reset_token = ? AND reset_expires > NOW() FOR UPDATE') {
    const u = get(params[0]);
    return [u && u.reset_token === params[1] ? [{ user: u.user }] : [], []];
  }
  m = WRITE.exec(f);
  if (m) {
    const values = Object.fromEntries(m[1].split(', ').map((c, i) => [c, params[i + 1]]));
    Object.assign(get(params[0]), values);
    d.order.push('credentials');
    d.credentialWrites.push({ user: params[0], values, bump: false });
    return [{ affectedRows: 1 }, []];
  }
  if (LINK.test(f)) {
    const values = { reset_token: params[0], reset_expires: params[1] };
    Object.assign(get(params[2]), values);
    d.order.push('credentials');
    d.credentialWrites.push({ user: params[2], values, bump: false });
    return [{ affectedRows: 1 }, []];
  }
  m = BACK.exec(f);
  if (m) {
    // the copy back is of the columns just written, and no other
    const copied = [...m[2].matchAll(/(\w+) = \(SELECT/g)].map((x) => x[1]);
    const wrote = Object.keys(d.credentialWrites[d.credentialWrites.length - 1].values);
    if (copied.join() !== wrote.join()) throw new Error(`copied back ${copied}, wrote ${wrote}`);
    if (m[1]) {
      const u = get(params[0]);
      u.password_version = (u.password_version || 0) + 1;
      d.credentialWrites[d.credentialWrites.length - 1].bump = true;
    }
    return [{ affectedRows: 1 }, []];
  }
  return null;
}

/** For a real-engine twin that seeds its people in `users`, credentials included: the same in user_secrets. */
const FILL_SQL = 'INSERT INTO user_secrets (user, password_hash, reset_token, reset_expires) SELECT u.user, u.password_hash, u.reset_token, u.reset_expires FROM users u';

module.exports = { handleSecrets, FILL_SQL };
