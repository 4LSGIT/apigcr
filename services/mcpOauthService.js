// services/mcpOauthService.js
//
// MCP OAuth — the settings, the client record and the pending sign-in request
// (ref/MCP_OAUTH_DESIGN.md §7). Called by routes/mcpOauth.js; takes `db`
// (req.db — the request's tenant), never a pool of its own.
//
// P1a-2a holds the half BEFORE consent: is the connector on, who is asking,
// and the pending row the consent pane will answer. Tokens come with P1a-2b.
'use strict';

const crypto = require('crypto');
const { getSettings } = require('./settingsService');
const { generateToken } = require('../lib/token');
const clients = require('../lib/mcpOauthClients');

// The three settings (lib/settingsRegistry.js). Read on every request, no
// cache: turning the connector off takes effect at once on every instance.
const MODE_SETTING = 'mcp_oauth_enabled';
const REDIRECTS_SETTING = 'mcp_oauth_redirect_uris';
const HOSTS_SETTING = 'mcp_oauth_client_hosts';
// P3: may a connection holding the `write` level change records at all, in this firm? On only while the row is
// exactly '1'; absent, '0' and every other value are OFF. Read on every request, no cache (writeEnabled).
const WRITE_SETTING = 'mcp_write_enabled';

const CLIENT_FRESH_MINUTES = 60;   // a fetched document is believed this long
const CLIENT_USABLE_MINUTES = 24 * 60;   // …and this long when the fetch cap is spent (resolveClient)
const REQUEST_MINUTES = 10;        // a pending request lives this long (§7.2)
const PRUNE_AFTER_MINUTES = 60;    // an unanswered request is deleted this long after it expired

// Column widths the writer must respect — sql_mode is not strict, so MySQL
// would CUT a longer value and store it (design §12). Refused upstream; the
// asserts in createAuthRequest are the last line.
const LIMITS = Object.freeze({ redirect_uri: 500, code_challenge: 43, resource: 255, scope: 255, state: 2048 });
const CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;

/**
 * 'off' | 'su' | 'on'. Exactly 'su' and '1' turn it on; an absent row, '0',
 * blank and every other value are OFF.
 */
function modeOf(raw) {
  if (raw === 'su') return 'su';
  if (raw === '1') return 'on';
  return 'off';
}

/** → { mode, redirectUris, clientHosts } */
async function readConfig(db) {
  const s = await getSettings(db, [MODE_SETTING, REDIRECTS_SETTING, HOSTS_SETTING]);
  return {
    mode: modeOf(s[MODE_SETTING]),
    redirectUris: clients.redirectListInForce(s[REDIRECTS_SETTING]),
    clientHosts: clients.hostListInForce(s[HOSTS_SETTING]),
  };
}

/**
 * What the connections page shows a superuser (P1a-4b): the switch and both
 * lists, each as STORED (null = no row, '' = blank: the shipped defaults are
 * in force) and as in force.
 */
async function readSettingsView(db) {
  const s = await getSettings(db, [MODE_SETTING, REDIRECTS_SETTING, HOSTS_SETTING]);
  const stored = (k) => (s[k] === undefined || s[k] === null ? null : String(s[k]));
  const usesDefaults = (k) => stored(k) === null || stored(k).trim() === '';
  return {
    mode: modeOf(s[MODE_SETTING]),
    redirectUris: { inForce: clients.redirectListInForce(s[REDIRECTS_SETTING]), defaults: usesDefaults(REDIRECTS_SETTING), unreadable: !usesDefaults(REDIRECTS_SETTING) && clients.checkRedirectListSetting(stored(REDIRECTS_SETTING)) !== true },
    clientHosts: { inForce: clients.hostListInForce(s[HOSTS_SETTING]), defaults: usesDefaults(HOSTS_SETTING), unreadable: !usesDefaults(HOSTS_SETTING) && clients.checkHostListSetting(stored(HOSTS_SETTING)) !== true },
  };
}

// What the connections page may store in the switch. '1' (every staff member)
// is not offered here until the consent route asks staff for their password
// (ref/MCP_OAUTH_DESIGN.md §12); the SU db console can still set it.
const PAGE_MODES = Object.freeze(['0', 'su']);

/**
 * writeSetting(db, key, value, by) — the connections page's write of one of
 * the three settings (P1a-4b). value: the exact text to store ('' = back to
 * the shipped defaults, for a list). Checked by the registry's own validator
 * (lib/settingsRegistry.js — the same rule the lists are read by), written
 * with a version row like every settings write, in one transaction holding
 * the row. → { ok: true, changed } | { ok: false, message }
 * The caller has already established a stepped-up superuser.
 */
/** May this text be stored under this key from the page? No database. → true | the refusal, in words */
function checkSetting(key, value) {
  if (![MODE_SETTING, REDIRECTS_SETTING, HOSTS_SETTING].includes(key)) throw new Error('writeSetting: not a connector setting');
  if (typeof value !== 'string') return 'The value must be text.';
  if (value.length > 20000) return 'The value is too long.';
  if (key === MODE_SETTING && !PAGE_MODES.includes(value)) return 'The connector can be set to off or to superusers only from this page.';
  const check = require('../lib/settingsRegistry').validate(key, value);   // lazy require (convention)
  return check === true ? true : String(check);
}

async function writeSetting(db, key, value, by) {
  const check = checkSetting(key, value);
  if (check !== true) return { ok: false, message: check };
  const { withTransaction, retryOnDeadlock } = require('../lib/withTransaction');
  const span = () => withTransaction(db, async (conn) => {
    const [[cur]] = await conn.query('SELECT `key`, `value` FROM app_settings WHERE `key` = ? FOR UPDATE', [key]);
    // The column compares without case, the readers by exact name: a row under another spelling would take
    // the write and change nothing that is read.
    if (cur && cur.key !== key) return { ok: false, message: `This setting is stored under another spelling (${String(cur.key).slice(0, 60)}). Rename the row in the database console first.` };
    if (cur && cur.value === value) return { ok: true, changed: false };
    if (cur) await conn.query('UPDATE app_settings SET `value` = ? WHERE `key` = ?', [value, key]);
    else await conn.query('INSERT INTO app_settings (`key`, `value`, is_secret, is_editable) VALUES (?, ?, 0, 1)', [key, value]);
    await conn.query('INSERT INTO app_settings_versions (setting_key, old_value, new_value, changed_by, changed_via) VALUES (?, ?, ?, ?, ?)',
      [key, cur ? cur.value : null, value, by, 'ui']);
    return { ok: true, changed: true, was: cur ? cur.value : null };
  }, { retries: 1 });
  try {
    return await retryOnDeadlock(span);
  } catch (err) {
    if (!err || err.code !== 'ER_DUP_ENTRY') throw err;   // two first writes of a missing row: the loser UPDATEs
    return span();
  }
}

/**
 * Has the firm switched a connection's changes on (the `write` level)? Only the text '1' is yes. Never throws:
 * a setting that cannot be read is OFF, so every caller fails closed without a try of its own.
 */
async function writeEnabled(db) {
  try {
    const s = await getSettings(db, [WRITE_SETTING]);
    return s[WRITE_SETTING] === '1';
  } catch (err) {
    console.error('[mcpOauth] the write switch could not be read — treated as off:', err && err.message);
    return false;
  }
}

/** Only the switch — the metadata routes need nothing else. */
async function readMode(db) {
  const s = await getSettings(db, [MODE_SETTING]);
  return modeOf(s[MODE_SETTING]);
}

function listOf(v) {
  if (Array.isArray(v)) return v;
  if (typeof v === 'string') { try { const a = JSON.parse(v); return Array.isArray(a) ? a : []; } catch (_) { return []; } }
  return [];
}

/**
 * The client behind an id that already passed lib/mcpOauthClients.checkClientId
 * (pass its result as `checked`). A document fetched within the hour is used
 * from mcp_clients; otherwise it is fetched again, and a fetch or a document
 * that fails REFUSES — a stale row is never fallen back on, so a client that
 * withdrew a return address stops being honoured within the hour.
 *
 * `mayFetch()` is the caller's cap on outbound fetches (anyone can name any
 * path on an approved host, and each unknown one costs a GET from here). It
 * is asked only when a fetch is really needed. When it says no: a client seen
 * within the last 24 hours is served from its row — otherwise junk requests
 * could spend the cap and lock real sign-ins out once the hour ran out — and
 * an unknown or older one is refused (`document_fetch_busy`). That is the one
 * case an hour-old row is used, and never after a fetch that was TRIED.
 *
 * → { ok, id, clientId, name, redirectUris } | { ok:false, reason }
 */
async function resolveClient(db, clientId, checked, deps, mayFetch) {
  const [[row]] = await db.query(
    `SELECT id, client_name, redirect_uris,
            (fetched_at > UTC_TIMESTAMP() - INTERVAL ? MINUTE) AS fresh,
            (fetched_at > UTC_TIMESTAMP() - INTERVAL ? MINUTE) AS usable
       FROM mcp_clients WHERE client_id = ?`,
    [CLIENT_FRESH_MINUTES, CLIENT_USABLE_MINUTES, clientId]
  );
  const fromRow = () => ({ ok: true, id: row.id, clientId, name: row.client_name || null, redirectUris: listOf(row.redirect_uris) });
  if (row && !!Number(row.fresh)) return fromRow();
  if (typeof mayFetch === 'function' && !mayFetch()) {
    if (row && !!Number(row.usable)) return fromRow();
    return { ok: false, reason: 'document_fetch_busy' };
  }
  const got = await clients.fetchDocument(checked.url, deps);
  if (!got.ok) return got;
  const doc = clients.checkDocument(got.doc, clientId);
  if (!doc.ok) return doc;

  await db.query(
    `INSERT INTO mcp_clients (client_id, client_name, redirect_uris, fetched_at)
     VALUES (?, ?, ?, UTC_TIMESTAMP())
     ON DUPLICATE KEY UPDATE client_name = VALUES(client_name),
                             redirect_uris = VALUES(redirect_uris),
                             fetched_at = VALUES(fetched_at)`,
    [clientId, doc.name, JSON.stringify(doc.redirectUris)]
  );
  const [[saved]] = await db.query(`SELECT id FROM mcp_clients WHERE client_id = ?`, [clientId]);
  if (!saved) return { ok: false, reason: 'client_not_saved' };
  return { ok: true, id: saved.id, clientId, name: doc.name, redirectUris: doc.redirectUris };
}

const sha256 = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');

/**
 * Store a pending sign-in request and return the id the browser carries to
 * the consent pane. Only the id's SHA-256 is stored.
 *
 * Every value was validated by the route; the checks here repeat the widths
 * because a value MySQL cuts is a security bug, and this is the only writer.
 */
async function createAuthRequest(db, r) {
  if (!Number.isInteger(r.mcpClientId)) throw new Error('createAuthRequest: mcpClientId');
  if (typeof r.redirectUri !== 'string' || !r.redirectUri || r.redirectUri.length > LIMITS.redirect_uri) throw new Error('createAuthRequest: redirect_uri');
  if (typeof r.codeChallenge !== 'string' || !CHALLENGE_RE.test(r.codeChallenge)) throw new Error('createAuthRequest: code_challenge');
  if (typeof r.resource !== 'string' || !r.resource || r.resource.length > LIMITS.resource) throw new Error('createAuthRequest: resource');
  if (typeof r.scope !== 'string' || r.scope.length > LIMITS.scope) throw new Error('createAuthRequest: scope');
  if (r.state != null && (typeof r.state !== 'string' || r.state.length > LIMITS.state)) throw new Error('createAuthRequest: state');

  // Unanswered requests are worth nothing an hour after they expired. Approved
  // and declined rows (used_at set) are never touched here (design §12).
  try {
    await db.query(
      `DELETE FROM mcp_auth_requests
        WHERE used_at IS NULL AND expires_at < UTC_TIMESTAMP() - INTERVAL ? MINUTE
        LIMIT 200`,
      [PRUNE_AFTER_MINUTES]
    );
  } catch (err) {
    console.error('[mcpOauth] pruning old requests failed:', err && err.message);
  }

  const id = generateToken();
  await db.query(
    `INSERT INTO mcp_auth_requests
       (request_hash, mcp_client_id, redirect_uri, code_challenge, resource, scope, state,
        host, request_ip, user_agent, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(), UTC_TIMESTAMP() + INTERVAL ? MINUTE)`,
    [
      sha256(id), r.mcpClientId, r.redirectUri, r.codeChallenge, r.resource, r.scope,
      r.state == null ? null : r.state,
      String(r.host || '').slice(0, 255),
      r.ip ? String(r.ip).slice(0, 64) : null,
      r.userAgent ? String(r.userAgent).slice(0, 255) : null,
      REQUEST_MINUTES,
    ]
  );
  return id;
}

module.exports = {
  MODE_SETTING,
  REDIRECTS_SETTING,
  HOSTS_SETTING,
  WRITE_SETTING,
  writeEnabled,
  LIMITS,
  CHALLENGE_RE,
  CLIENT_FRESH_MINUTES,
  CLIENT_USABLE_MINUTES,
  REQUEST_MINUTES,
  modeOf,
  readConfig,
  readMode,
  readSettingsView,
  writeSetting,
  checkSetting,
  PAGE_MODES,
  resolveClient,
  createAuthRequest,
  sha256,
};
