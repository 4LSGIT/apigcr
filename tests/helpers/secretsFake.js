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

// An AI user (user_type 2, lib/userKind.js) is answered as the statements answer on the engine
// (tests/userKind.mysql.test.js): its hash reads as none, its reset link finds nobody, no password is stored for it.
const READ = /^SELECT ((?:u\.\w+, )+)s\.password_hash FROM users u LEFT JOIN user_secrets s ON s\.user = u\.user AND \(u\.user_type <> 2\) WHERE u\.(user|username) = \?$/;
const isAi = (u) => Number(u && u.user_type) === 2;
const WRITE = /^INSERT INTO user_secrets \(user, ([\w, ]+)\) VALUES \(\?(?:, \?)+\) ON DUPLICATE KEY UPDATE /;
const LINK = /^UPDATE user_secrets SET reset_token = \?, reset_expires = \? WHERE user = \?$/;
const BUMP = 'UPDATE users SET password_version = password_version + 1 WHERE user = ?';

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
    return [[Object.fromEntries([...cols.map((c) => [c, u[c] ?? (c === 'password_version' ? 0 : null)]), ['password_hash', isAi(u) ? null : (u.password_hash ?? null)]])], []];
  }
  if (f === 'SELECT u.user, u.username FROM user_secrets s JOIN users u ON u.user = s.user WHERE s.reset_token = ? AND s.reset_expires > NOW() AND (u.user_type <> 2) LIMIT 1') {
    return [all().filter((u) => u.reset_token && u.reset_token === params[0] && !isAi(u)).map((u) => ({ user: u.user, username: u.username })), []];
  }
  if (f === 'SELECT user, (password_hash IS NOT NULL) AS has_hash, (reset_token IS NOT NULL AND reset_expires > NOW()) AS reset_pending FROM user_secrets') {
    return [all().map((u) => ({ user: u.user, has_hash: u.password_hash ? 1 : 0, reset_pending: u.reset_token ? 1 : 0 })), []];
  }
  if (f === 'SELECT password_version FROM users WHERE user = ? FOR UPDATE') {
    const u = get(params[0]);
    if (u && d.beforeLock) d.beforeLock(u);
    return [u ? [{ password_version: u.password_version || 0 }] : [], []];
  }
  if (f === 'SELECT user_type FROM users WHERE user = ?') {
    const u = get(params[0]);
    return [u ? [{ user_type: u.user_type === undefined ? 1 : u.user_type }] : [], []];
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
  if (f === BUMP) {
    const u = get(params[0]);
    u.password_version = (u.password_version || 0) + 1;
    d.credentialWrites[d.credentialWrites.length - 1].bump = true;
    return [{ affectedRows: 1 }, []];
  }
  return null;
}

module.exports = { handleSecrets };
