// routes/admin.apiKeys.js
//
/**
 * API Keys admin — superuser-only management of inbound credentials.
 * Auto-mounts (routes/). UI: public/apikeys.html.
 *
 *   GET  /api/api-keys                  — external keys list + internal-key status
 *   POST /api/api-keys      {label, scopes?, ttlMinutes?} — mint external key;
 *                                         raw returned ONCE.
 *                                         scopes (access-control B2): route:/<path>
 *                                         and capability names; omitted = NULL =
 *                                         the legacy full surface.
 *                                         ttlMinutes (B6): optional expiry, the
 *                                         session-key mint's input shape; omitted
 *                                         = NULL = never expires
 *   (the GET also serves scope_vocabulary — capabilities + route families from
 *    the live router, lib/routeFamilies — so the page carries no copy)
 *   POST /api/api-keys/:id/revoke       — revoke external key (immediate on this
 *                                         instance; ≤60s on others via cache TTL)
 *   PATCH /api/api-keys/:id   {scopes, remove?} — replace a key's scopes (D2): full list,
 *                                         (a machine-key scope the key holds, tick.fanout,
 *                                         that the list leaves out is a 409 unless `remove`
 *                                         names it — keptScopes below),
 *                                         the mint's rules; never back to NULL
 *   POST /api/api-keys/:id/expiry {ttlMinutes} | {never:true}
 *                                       — set / clear a key's expiry (D2), the
 *                                         B6 mint rule; works on an expired key.
 *                                         Both: 409 on a revoked key (terminal),
 *                                         audited before/after, invalidateCache()
 *                                         here, ≤60s on other instances
 *                                         (lib/apiKeys CACHING)
 *   POST /api/api-keys/rotate-internal  — rotate the app-to-self key
 *   GET  /api/api-keys/internal/log     — usage log for the internal key
 *   GET  /api/api-keys/rejected         — app-wide 401s (no credential resolved);
 *                                         a scoped key's out-of-scope 403s are in
 *                                         that key's own log (forbidden_scope)
 *   GET  /api/api-keys/:id/log          — usage log for one external key
 *
 * ROTATION SEMANTICS (see lib/firmConfig.js + lib/auth.jwtOrApiKey.js):
 *   current effective key (internal_api_key setting → INTERNAL_API_KEY env)
 *   moves to internal_api_key_prev; a fresh yci_ key becomes current. Both
 *   slots verify, so the 60s config-cache skew across instances is harmless.
 *   The displaced key stays valid until the NEXT rotation — which also means:
 *   any EXTERNAL system still calling with the internal key (e.g. Pabbly
 *   pre-migration) survives exactly one rotation. Mint it a named key first.
 *
 * Key material is never returned by rotate, never audit-logged, and never
 * stored in plaintext for external keys (hash only).
 *
 * USAGE LOG — READ THIS BEFORE TRUSTING THE NUMBERS
 *   There is no api_key_id column on jwt_api_audit_log. lib/auth.jwtOrApiKey
 *   writes the key's LABEL into `username` (and the literal 'internal' for the
 *   self-credential; pre-K1 rows used 'API_KEY' for the same thing). So the
 *   only available join is label → username, with these consequences:
 *     - Rows are lower-bounded at the key's created_at, and upper-bounded at
 *       the created_at of the NEXT key sharing the same label. That makes
 *       label REUSE (revoke "Pabbly", mint a new "Pabbly") unambiguous.
 *     - Two keys alive at once under the SAME label are NOT separable. The
 *       response sets label_shared:true so the UI can say so out loud.
 *     - Rejected calls are invisible here. An unrecognized/revoked key never
 *       resolves to a label, so jwtOrApiKey logs username=NULL. "No rows since
 *       revocation" therefore means nothing — it is not evidence the caller
 *       stopped.
 *   jwt_api_audit_log has no index beyond the PK (~103k rows, write-heavy on
 *   every authenticated request). These queries are backward PK scans with a
 *   filter — ~200ms worst case today, which is fine for an admin-only screen.
 *   Paging is keyset (beforeId) precisely so it does not degrade with depth.
 *   If the table passes ~1M rows, revisit — but weigh an index against the
 *   write cost on the hottest insert path in the app before adding one.
 */

const express = require('express');
const router = express.Router();
const { superuserOnlyFor, auditAdminAction } = require('../lib/auth.superuser');
const apiKeys = require('../lib/apiKeys');
const firmConfig = require('../lib/firmConfig');
const { CAPABILITIES, MACHINE_KEY_SCOPES, scopesFromColumn } = require('../lib/capabilities');
const { routeFamilies } = require('../lib/routeFamilies');

const TOOL = 'api_keys';
const MAX_LABEL_LEN = 100;

// Usage-log tuning.
const LOG_LIMIT_DEFAULT = 100;
const LOG_LIMIT_MAX     = 500;
const PAYLOAD_CHARS     = 2000;  // per-column cap on query_params/body text
// Labels jwtOrApiKey has used for the internal self-credential. 'API_KEY' is
// the pre-K1 marker — same key, older code path. Both belong to one timeline.
const INTERNAL_LABELS   = ['internal', 'API_KEY'];

function reqMeta(req) {
  return {
    tool: TOOL,
    userId: req.auth?.userId ?? null,
    username: req.auth?.username ?? null,
    route: req.originalUrl,
    method: req.method,
    ip: req.headers['x-forwarded-for']?.split(',').shift() || req.socket?.remoteAddress,
    userAgent: req.headers['user-agent'] || 'unknown',
  };
}

/**
 * Rotate the internal key. Exported for tests.
 * Reads the current slot from the DB directly (not cfg — the cache may be up
 * to 60s stale and rotation must chain exactly), falling back to the env var
 * for the first-ever rotation. Single atomic UPDATE writes both slots.
 * The env var is the IMPLICIT tenant's key only (lib/firmConfig.js): another
 * tenant with a blank row displaces nothing — the deployment's key must never
 * be written into a slot that tenant then accepts. The tenant is the one
 * named, else the handle's, else the ambient (lib/tenantDb.tenantFor).
 * @returns {{ hadPrevious: boolean }}
 */
async function rotateInternal(db, forTenant) {
  const t = require('../lib/tenantDb').tenantFor(db, 'admin.apiKeys.rotateInternal', { tenant: forTenant });   // before the first await
  const envKey = t === require('../lib/tenant').implicit() ? process.env.INTERNAL_API_KEY : null;
  const [[row]] = await db.query(
    "SELECT `value` FROM app_settings WHERE `key` = 'internal_api_key'"
  );
  const displaced = (row && row.value) || envKey || null;
  const next = apiKeys.generateKey('yci_');

  const [res] = await db.query(
    "UPDATE app_settings SET `value` = CASE `key` " +
    "WHEN 'internal_api_key' THEN ? WHEN 'internal_api_key_prev' THEN ? END " +
    "WHERE `key` IN ('internal_api_key','internal_api_key_prev')",
    [next, displaced]
  );
  // CASE-UPDATE matched rows = rows present. Both must exist (K1 migration).
  if ((res.affectedRows ?? 0) < 2) {
    throw new Error(
      'internal_api_key settings rows missing — run the K1 api_keys migration SQL first'
    );
  }
  firmConfig.invalidate(t);   // the tenant whose slots were written, not whichever ambient this runs in
  return { hadPrevious: displaced != null };
}

/** Shared limit/cursor parsing for both log endpoints. */
function logPaging(query) {
  const limit = Math.min(
    LOG_LIMIT_MAX,
    Math.max(1, parseInt(query.limit, 10) || LOG_LIMIT_DEFAULT)
  );
  // Keyset cursor: strictly-less-than on the PK. Cheaper than OFFSET and
  // stable under concurrent inserts (this table is written on every request).
  const raw = parseInt(query.beforeId, 10);
  const beforeId = Number.isInteger(raw) && raw > 0 ? raw : null;
  return { limit, beforeId };
}

// One projection for both log views so the UI can render either with the same
// row shape. query_params/body are JSON columns; CAST → LEFT caps them.
const LOG_COLUMNS =
  `id, created_at, route, method, ip_address, user_agent, auth_status, username,
   LEFT(CAST(query_params AS CHAR), ${PAYLOAD_CHARS}) AS query_text,
   LEFT(CAST(body         AS CHAR), ${PAYLOAD_CHARS}) AS body_text`;

/**
 * Fetch audit rows for a set of labels within an optional time window.
 * @param {string[]} labels    usernames to match (label === username)
 * @param {Date|null} since    inclusive lower bound (key creation)
 * @param {Date|null} until    exclusive upper bound (next same-label key)
 */
async function fetchKeyLog(db, labels, { since, until, limit, beforeId }) {
  const where = ["auth_type = 'api_key'", `username IN (${labels.map(() => '?').join(',')})`];
  const params = [...labels];
  if (since)    { where.push('created_at >= ?'); params.push(since); }
  if (until)    { where.push('created_at < ?');  params.push(until); }
  if (beforeId) { where.push('id < ?');          params.push(beforeId); }

  const [rows] = await db.query(
    `SELECT ${LOG_COLUMNS}
       FROM jwt_api_audit_log
      WHERE ${where.join(' AND ')}
      ORDER BY id DESC
      LIMIT ?`,
    [...params, limit]
  );
  return rows;
}

/**
 * Fetch requests rejected for presenting no usable credential.
 *
 * SCOPE — auth_type='none' AND auth_status='unauthorized', deliberately narrow:
 *   - 'none' is where a bad/revoked x-api-key lands. jwtOrApiKey falls through
 *     to the JWT check on an unrecognized key, finds no Bearer header, and logs
 *     (none, null, unauthorized). requireAuth writes ('jwt', <username>,
 *     'unauthorized') for role/audience failures — a staff-permissions problem,
 *     not a credential one, so it's excluded.
 *   - 'invalid_token' is excluded too: ~1.3k rows, overwhelmingly expired
 *     browser JWTs, which would bury the ~290 rows that matter.
 *
 * There is no key attribution here and there cannot be — logJwtApiAttempt
 * deletes x-api-key from the stored headers before the row is written, so the
 * presented key never reaches the table in any form. user_agent and ip are the
 * only handles, which in practice is enough: a caller keeps its UA across a
 * credential change. See the note in public/apikeys.html.
 */
async function fetchRejected(db, { limit, beforeId }) {
  const where = ["auth_type = 'none'", "auth_status = 'unauthorized'"];
  const params = [];
  if (beforeId) { where.push('id < ?'); params.push(beforeId); }

  const [rows] = await db.query(
    `SELECT ${LOG_COLUMNS}
       FROM jwt_api_audit_log
      WHERE ${where.join(' AND ')}
      ORDER BY id DESC
      LIMIT ?`,
    [...params, limit]
  );
  return rows;
}

// ── GET list + internal status ───────────────────────────────────────────────
router.get('/api/api-keys', ...superuserOnlyFor(TOOL), async (req, res) => {
  try {
    const keys = await apiKeys.listKeys(req.db);
    const [rows] = await req.db.query(
      "SELECT `key`, `value` IS NOT NULL AS is_set, updated_at " +
      "FROM app_settings WHERE `key` IN ('internal_api_key','internal_api_key_prev')"
    );
    const bySlot = Object.fromEntries(rows.map((r) => [r.key, r]));
    const cur = bySlot['internal_api_key'];
    res.json({
      status: 'success',
      keys,
      internal: {
        // false = still running on the INTERNAL_API_KEY env var (never rotated)
        rotated: !!(cur && Number(cur.is_set)),
        last_rotated_at: cur && Number(cur.is_set) ? cur.updated_at : null,
        has_previous: !!(bySlot['internal_api_key_prev'] && Number(bySlot['internal_api_key_prev'].is_set)),
      },
      // The scope picker's source (B6): capability names + descriptions and the
      // route families this instance serves. A menu only — the POST validates.
      // machine_scopes (T8d-3): the names a key may hold that the picker offers
      // no box for. The page shows one a key holds as a fixed chip and sends it
      // back with every save — it never rebuilds a list from its boxes alone.
      scope_vocabulary: {
        capabilities: Object.entries(CAPABILITIES).map(([name, v]) => ({ name, desc: v.desc })),
        route_families: routeFamilies(req.app),
        machine_scopes: Object.entries(MACHINE_KEY_SCOPES).map(([name, v]) => ({ name, desc: v.desc })),
      },
    });
  } catch (err) {
    console.error('GET /api/api-keys error:', err);
    res.status(500).json({ status: 'error', message: 'Failed to load keys' });
  }
});

// ── POST create external key ─────────────────────────────────────────────────
router.post('/api/api-keys', ...superuserOnlyFor(TOOL), async (req, res) => {
  const label = String(req.body?.label ?? '').trim();
  if (!label) {
    return res.status(400).json({ status: 'error', message: 'label is required' });
  }
  if (label.length > MAX_LABEL_LEN) {
    return res.status(400).json({ status: 'error', message: `label exceeds ${MAX_LABEL_LEN} chars` });
  }
  try {
    // scopes (B2): optional; route:/<path> and capability names only.
    // Omitted = NULL = the legacy full surface.
    // ttlMinutes (B6): optional; omitted = NULL = never expires.
    const out = await apiKeys.createKey(req.db, label, req.auth.userId, req.body?.scopes, req.body?.ttlMinutes, req.tenant);
    const expiresAt = out.expires_at ? out.expires_at.toISOString() : null;
    await auditAdminAction(req.db, {
      ...reqMeta(req),
      status: 'created',
      details: { key_id: out.id, label: out.label, key_prefix: out.key_prefix, scopes: out.scopes, expires_at: expiresAt },
    });
    // The ONLY time the raw key ever leaves the server.
    res.json({ status: 'success', key: out.raw, id: out.id, label: out.label, key_prefix: out.key_prefix, scopes: out.scopes, expires_at: expiresAt });
  } catch (err) {
    if (err && err.status === 400) {
      return res.status(400).json({ status: 'error', message: err.message });
    }
    console.error('POST /api/api-keys error:', err);
    res.status(500).json({ status: 'error', message: 'Failed to create key' });
  }
});

// ── POST revoke ──────────────────────────────────────────────────────────────
router.post('/api/api-keys/:id/revoke', ...superuserOnlyFor(TOOL), async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id < 1) {
    return res.status(400).json({ status: 'error', message: 'invalid id' });
  }
  try {
    await apiKeys.revokeKey(req.db, id);
    await auditAdminAction(req.db, {
      ...reqMeta(req),
      status: 'revoked',
      details: { key_id: id },
    });
    res.json({ status: 'success' });
  } catch (err) {
    console.error(`POST /api/api-keys/${id}/revoke error:`, err);
    res.status(500).json({ status: 'error', message: 'Failed to revoke key' });
  }
});

// ── PATCH scopes / POST expiry (D2) ──────────────────────────────────────────
// The internal yci_ key is not an api_keys row and is untouched by both.
function editHandler(status, write, shape, guard) {
  // a guard runs in the apply step, with the arguments apply gets: before the write, and no second read of the request
  const apply = guard
    ? async (db, id, body, tenant) => { await guard(db, id, body, tenant); return write(db, id, body, tenant); }
    : write;
  return async (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id < 1 || String(id) !== req.params.id) {
      return res.status(400).json({ status: 'error', message: 'invalid id' });
    }
    try {
      const { before, after } = await apply(req.db, id, req.body || {}, req.tenant);
      await auditAdminAction(req.db, {
        ...reqMeta(req),
        status,
        details: { key_id: id, before: shape(before), after: shape(after) },
      });
      res.json({ status: 'success', id, before: shape(before), after: shape(after) });
    } catch (err) {
      if (err && [400, 404, 409].includes(err.status)) {
        return res.status(err.status).json({ status: 'error', message: err.message });
      }
      console.error(`${req.method} ${req.originalUrl} error:`, err);
      res.status(500).json({ status: 'error', message: 'Failed to update key' });
    }
  };
}

/**
 * A scopes edit REPLACES the list, and a page builds that list from the boxes
 * and route chips it knows. A machine-key scope has neither (MACHINE_KEY_SCOPES:
 * tick.fanout on the Scheduler's key), so a page that did not carry it — an
 * older copy in a browser, or any other client — would take it off by saving
 * anything at all, and every tick would then run for one tenant only. So: a
 * machine-key scope the key HOLDS and the new list LEAVES OUT is a 409, unless
 * the body names it in `remove` (a list of scope names) — taking one off is
 * then something a caller said, never something a form forgot. Nothing else
 * is judged here: lib/apiKeys.setScopes still validates and writes the list.
 * ORDER: the list is validated first, with setScopes' own validator (shape,
 * vocabulary, tick.fanout off the platform tenant), and only a list that
 * would be accepted reads the row — a request refused for what it ASKS never
 * reads a key (tests/tenantKeys.chain.test.js pins it for the fan-out scope).
 * (The read and the write are two statements; a second edit landing between
 * them is judged on what it read — an admin screen, not a hot path.)
 */
async function keptScopes(db, id, body, tenant) {
  const { scopes, remove } = body;
  if (remove !== undefined && !(Array.isArray(remove) && remove.every((s) => typeof s === 'string'))) {
    throw Object.assign(new Error('remove must be a list of scope names'), { status: 400 });
  }
  if (!Array.isArray(scopes)) return;   // setScopes refuses it
  apiKeys.machineKeyScopes(scopes, tenant);   // throws the 400 setScopes would, before any read
  const [rows] = await db.query('SELECT scopes FROM api_keys WHERE id = ?', [id]);
  const held = (rows && rows.length ? scopesFromColumn(rows[0].scopes) : null) || [];
  const lost = held.filter((s) => Object.prototype.hasOwnProperty.call(MACHINE_KEY_SCOPES, s)
    && !scopes.includes(s) && !(remove || []).includes(s));
  if (lost.length) {
    throw Object.assign(new Error(
      `this key holds ${lost.join(', ')}, and the list sent leaves it out — nothing was changed. ` +
      `Send it back in scopes to keep it, or name it in remove to take it off`), { status: 409 });
  }
}

router.patch('/api/api-keys/:id', ...superuserOnlyFor(TOOL),
  editHandler('scopes_edited', (db, id, body, tenant) => apiKeys.setScopes(db, id, body.scopes, tenant),
    (scopes) => ({ scopes }), keptScopes));

router.post('/api/api-keys/:id/expiry', ...superuserOnlyFor(TOOL),
  editHandler('expiry_set', (db, id, body) => apiKeys.setExpiry(db, id, { ttlMinutes: body.ttlMinutes, never: body.never }),
    (d) => ({ expires_at: d ? d.toISOString() : null })));

// ── POST rotate internal ─────────────────────────────────────────────────────
router.post('/api/api-keys/rotate-internal', ...superuserOnlyFor(TOOL), async (req, res) => {
  try {
    const { hadPrevious } = await rotateInternal(req.db, req.tenant);
    await auditAdminAction(req.db, {
      ...reqMeta(req),
      status: 'rotated_internal',
      details: { had_previous: hadPrevious }, // never key material
    });
    res.json({ status: 'success', rotated_at: new Date().toISOString() });
  } catch (err) {
    console.error('POST /api/api-keys/rotate-internal error:', err);
    res.status(500).json({ status: 'error', message: err.message || 'Rotation failed' });
  }
});

// ── GET internal-key usage log ───────────────────────────────────────────────
// MUST be declared before /api/api-keys/:id/log — Express matches in order and
// ':id' would otherwise swallow 'internal'.
router.get('/api/api-keys/internal/log', ...superuserOnlyFor(TOOL), async (req, res) => {
  const { limit, beforeId } = logPaging(req.query);
  try {
    // An external key labelled 'internal' would be indistinguishable here.
    // Nothing forbids that label today, so check rather than assume.
    const [[dupe]] = await req.db.query(
      'SELECT COUNT(*) AS n FROM api_keys WHERE label IN (?, ?) AND revoked_at IS NULL',
      INTERNAL_LABELS
    );
    const log = await fetchKeyLog(req.db, INTERNAL_LABELS, {
      since: null, until: null, limit, beforeId,
    });
    res.json({
      status: 'success',
      key: { id: 'internal', label: 'internal' },
      window: { since: null, until: null },
      label_shared: Number(dupe?.n || 0) > 0,
      log,
      limit,
      next_before_id: log.length === limit ? log[log.length - 1].id : null,
    });
  } catch (err) {
    console.error('GET /api/api-keys/internal/log error:', err);
    res.status(500).json({ status: 'error', message: 'Failed to load log' });
  }
});

// ── GET rejected calls ───────────────────────────────────────────────────────
// App-wide, not per-key: rejected rows carry no key identity to filter on.
// Same row shape as the per-key logs so the UI reuses one renderer.
router.get('/api/api-keys/rejected', ...superuserOnlyFor(TOOL), async (req, res) => {
  const { limit, beforeId } = logPaging(req.query);
  try {
    const log = await fetchRejected(req.db, { limit, beforeId });
    res.json({
      status: 'success',
      log,
      limit,
      next_before_id: log.length === limit ? log[log.length - 1].id : null,
    });
  } catch (err) {
    console.error('GET /api/api-keys/rejected error:', err);
    res.status(500).json({ status: 'error', message: 'Failed to load rejected calls' });
  }
});

// ── GET external-key usage log ───────────────────────────────────────────────
router.get('/api/api-keys/:id/log', ...superuserOnlyFor(TOOL), async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id < 1) {
    return res.status(400).json({ status: 'error', message: 'invalid id' });
  }
  const { limit, beforeId } = logPaging(req.query);

  try {
    const [[key]] = await req.db.query(
      'SELECT id, label, created_at, revoked_at FROM api_keys WHERE id = ?',
      [id]
    );
    if (!key) {
      return res.status(404).json({ status: 'error', message: 'key not found' });
    }

    // Upper bound = the moment a LATER key took over this label. Without it,
    // a reused label shows the predecessor's traffic as if it were this key's.
    // Pure aggregate, no GROUP BY — safe under the relaxed sql_mode.
    const [[nextSame]] = await req.db.query(
      'SELECT MIN(created_at) AS next_at FROM api_keys WHERE label = ? AND id > ?',
      [key.label, id]
    );
    const until = nextSame?.next_at || null;

    // Simultaneously-live duplicates can't be separated at all — flag them.
    const [[dupe]] = await req.db.query(
      'SELECT COUNT(*) AS n FROM api_keys WHERE label = ? AND id <> ?',
      [key.label, id]
    );

    const log = await fetchKeyLog(req.db, [key.label], {
      since: key.created_at, until, limit, beforeId,
    });

    res.json({
      status: 'success',
      key: { id: key.id, label: key.label, created_at: key.created_at, revoked_at: key.revoked_at },
      window: { since: key.created_at, until },
      label_shared: Number(dupe?.n || 0) > 0,
      log,
      limit,
      next_before_id: log.length === limit ? log[log.length - 1].id : null,
    });
  } catch (err) {
    console.error(`GET /api/api-keys/${id}/log error:`, err);
    res.status(500).json({ status: 'error', message: 'Failed to load log' });
  }
});

module.exports = router;
module.exports._rotateInternal = rotateInternal; // exported for tests
