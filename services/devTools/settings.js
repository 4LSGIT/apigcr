// services/devTools/settings.js
//
// MCP OAuth P1c-2b — the body of GET /api/readonly/settings, as a function
// (ref/MCP_OAUTH_DESIGN.md §5 "How the dev tools run", §12 P1c-2b):
// app_settings without its secrets. routes/api.readonly.js calls it for a
// session key; routes/mcp.js calls it for a connection (grantSettings — the
// developer level's settings_read, a level not offered yet). A connection's
// log row is written before the read and the read is not made without it
// (503 NOT_LOGGED); a session key's is written beside the answer, as ever.
//
// app_settings is a SECRET table to the SQL function (lib/sqlGuard): it holds
// live credentials, and a statement regex cannot split it by row. This serves
// the rest, judged by the settings registry in code, so a key registered kind
// 'secret' is withheld the moment it is registered — no list to keep in step
// (a view would need one: a row's is_secret flag is not reliable —
// RingCentral's renewal REPLACEs rc_subscriptions without it).
//
// Served (fail closed — anything not matched is withheld):
//   - a REGISTERED key whose kind is not secret / access / retired
//     (reg.NEVER_SERVED), except AI_WITHHELD below;
//   - an UNREGISTERED row with is_editable = 1 that does not fold onto a
//     registered key (the collation: app_settings.key ignores case and
//     trailing spaces, so 'Quo_Api_Key ' would read as quo_api_key);
//   and in both cases never a row that is secret by either source
//   (reg.isSecret: registry kind or the row's is_secret = 1).
// A secret row's value is also NULLed inside MySQL (SETTINGS_SQL — the ONE
// statement that reads the table on the read-only pool, for every caller), so
// it never reaches this process; the registry filter is the boundary.
//
// read({ db, roDb, caller, sensitive, client }) — as services/devTools/
// readonlySql.js run(): `db` the tenant's read-write handle (the log row),
// `roDb` () => the same tenant's read-only pool, `caller` one of the two
// shapes, `sensitive` the boolean the log row records (it changes nothing
// served here), `client` { ip, userAgent }.
// → { status: 200, body: { ok, settings: [{ key, value, updated_at,
//     registered, kind, home }], count, durationMs } }  ordered by key
//   | { status: 500, body: { error } }
//   | { status: 503, body: { error, code: 'NOT_LOGGED' } }   a connection only
'use strict';

const reg = require('../../lib/settingsRegistry');
const queryLog = require('./queryLog');
const { LOG_TAG, DEFAULT_TIMEOUT } = require('./readonlySql');

// Not credentials by kind, but not for AI sessions: the live Clio 2FA code
// (staff read it through GET /clio-code).
const AI_WITHHELD = Object.freeze(['clio_login_code']);

function aiReadableSetting(row) {
  const key = row && row.key;
  if (typeof key !== 'string') return null;
  if (reg.isSecret(key, row.is_secret)) return null;
  const entry = reg.get(key);
  if (entry) {
    if (reg.NEVER_SERVED.includes(entry.kind) || AI_WITHHELD.includes(key)) return null;
    return { key, value: row.value, updated_at: row.updated_at, registered: true, kind: entry.kind, home: entry.home };
  }
  if (reg.registeredSpelling(key)) return null;
  if (Number(row.is_editable) !== 1) return null;
  return { key, value: row.value, updated_at: row.updated_at, registered: false, kind: 'variable', home: 'firm' };
}

const SETTINGS_SQL =
  'SELECT `key`, IF(is_secret = 0, `value`, NULL) AS `value`, is_secret, is_editable, updated_at ' +
  'FROM app_settings ORDER BY `key`';
const WHAT = 'GET /api/readonly/settings';

async function read({ db, roDb, caller, sensitive, client }) {
  queryLog.callerOf(caller);
  const started = Date.now();
  const c = client || {};
  // A connection's row first, and no read without it (queryLog.begin); a session key's beside the answer, as ever.
  const entry = await queryLog.begin(LOG_TAG, db, caller, { ip: c.ip, userAgent: c.userAgent, sensitive: sensitive === true }, { sql_text: WHAT });
  if (!entry.ok) return entry.refusal;
  let conn;
  try {
    conn = await roDb().getConnection();
    await conn.query('SET SESSION MAX_EXECUTION_TIME = ?', [DEFAULT_TIMEOUT]);
    const [rows] = await conn.query(SETTINGS_SQL);
    const settings = rows.map(aiReadableSetting).filter(Boolean);
    const closed = entry.end({
      row_count: settings.length, duration_ms: Date.now() - started,
      status: 'success',
    });
    if (closed) await closed;
    return { status: 200, body: { ok: true, settings, count: settings.length, durationMs: Date.now() - started } };
  } catch (err) {
    const closed = entry.end({
      duration_ms: Date.now() - started,
      status: 'error', error_text: err.message,
    });
    if (closed) await closed;
    return { status: 500, body: { error: 'settings read failed' } };
  } finally {
    if (conn) conn.release();
  }
}

module.exports = { AI_WITHHELD, SETTINGS_SQL, aiReadableSetting, read };
