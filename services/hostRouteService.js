// services/hostRouteService.js
//
/**
 * Addresses — the `host_routes` table (hosts-routes S2, ref/plans.md "Front
 * door, hosts and routes"). One row binds an address on a public host
 * (host + path) to something the platform already serves at a canonical path:
 *
 *   kind      target is            canonical path
 *   page      pages.slug           /p/<slug>
 *   booking   booking_views.slug   /b/<slug>
 *   form      form_templates.form_key   /f/<key>
 *   redirect  redirects.slug       /r/<slug>
 *
 * mode 'serve' answers at the address itself; mode 'redirect' sends the
 * visitor to the canonical path on the primary public host. The serving is
 * routes/pageLanding.js (pageHostMiddleware → servePin); this file owns the
 * rules a row must meet, the CRUD, and the lookup cache.
 *
 * Rules, enforced at write (single source of truth):
 *   host   : a registered public host (an active public row of `hosts`, any
 *            of them — lib/publicHosts.js), never the
 *            app host — authored page HTML must not serve on the origin that
 *            holds every staff JWT (AI_CONTEXT §3).
 *   path   : '' for the host root, else pageService's pinned-path grammar
 *            (lower-case, 1–8 segments of [a-z0-9-]), first segment never ONE
 *            character (reserved for the platform), never a system prefix
 *            (api, forms, css, js) and never an address the public allowlist
 *            already answers — the allowlist wins at serve, so such a row
 *            would save and never serve.
 *   target : must exist when the row is written; stored in the target table's
 *            own spelling. Not an FK: a renamed or deleted target leaves the
 *            address dead until it is re-pointed (a page address then behaves
 *            as if the row were absent; the other kinds answer what their
 *            canonical path answers for a missing target).
 *   src_tag: booking only. is_site: page only.
 *
 * Lookup cache: the middleware asks on every public-host request that is not
 * on the allowlist, so the warm path costs no query — all ACTIVE rows live in
 * one Map, refreshed lazily at most every 60 s and dropped on every write on
 * this instance (other Cloud Run instances converge within the TTL). A failed
 * refresh keeps the previous Map; with none yet, no address serves.
 */
'use strict';

const pageService = require('./pageService');
const { normalizeSrcTag } = require('../lib/bookingSrc');

const KINDS = ['page', 'booking', 'form', 'redirect'];
const MODES = ['serve', 'redirect'];

// kind → where its target lives and the canonical public prefix.
const KIND = {
  page:     { table: 'pages',          col: 'slug',     prefix: '/p/', shape: /^[a-z0-9-]{1,100}$/,    lower: true },
  booking:  { table: 'booking_views',  col: 'slug',     prefix: '/b/', shape: /^[a-zA-Z0-9_-]{1,100}$/ },
  form:     { table: 'form_templates', col: 'form_key', prefix: '/f/', shape: /^[a-z0-9_]{1,50}$/,     lower: true },
  redirect: { table: 'redirects',      col: 'slug',     prefix: '/r/', shape: /^[a-zA-Z0-9_-]{1,64}$/ },
};

// First segments that belong to the app's own URL space. The allowlist check
// below catches the exact public shapes; these keep a pin off the rest.
const SYSTEM_FIRST_SEGMENTS = new Set(['api', 'forms', 'css', 'js']);

const COLS = `id, host, path, kind, target, mode, src_tag, is_site, active,
              created_at, updated_at, created_by, updated_by`;

function bad(msg) { const e = new Error(msg); e.status = 400; return e; }

// ─────────────────────────────────────────────────────────────
// Field rules
// ─────────────────────────────────────────────────────────────

/** The registered public hosts, normalized (the `hosts` table; first = primary). */
function publicHosts() {
  return require('../lib/publicHosts').list();
}

/** The same hosts with what each one does, primary first — for the Addresses screen. */
function publicHostRows() {
  const publicHosts = require('../lib/publicHosts');
  // is_primary = leads its group (the firm's hosts, or one brand's);
  // redirects_to = the host this one sends visitors on to, or null.
  return publicHosts.rows().map((r) => {
    const lead = publicHosts.primaryOfGroup(r.hostname);
    return {
      hostname: r.hostname, is_primary: lead === r.hostname, redirect_to_primary: !!r.redirect_to_primary,
      redirects_to: publicHosts.redirectsToPrimary(r.hostname) ? lead : null,
      brand_id: r.brand_id == null ? null : r.brand_id,
    };
  });
}

function parseHost(raw) {
  const host = pageService.normalizeHost(raw);
  if (!host) throw bad('host is required');
  const { cfg } = require('../lib/firmConfig');
  // 4LSG's app host is the implicit tenant's only: another tenant with no app_url compares against nothing (null).
  const appHost = pageService.normalizeHost(cfg('app_url') || require('../lib/tenantDefaults').implicitOnly('https://app.4lsg.com', 'app_url'));
  if (host === appHost) throw bad(`host ${host} is the app host — public addresses never serve there`);
  const hosts = publicHosts();
  if (!hosts.length) throw bad('no public hosts are registered');
  if (!hosts.includes(host)) throw bad(`host must be one of the registered public hosts (${hosts.join(', ')})`);
  return host;
}

/** → '' for the root, else the normalized lower-case path. Throws 400. */
function parsePath(raw) {
  let p = pageService.normalizePath(raw);
  if (p === null) return '';
  p = p.toLowerCase();
  if (!pageService.isValidPinPath(p)) {
    throw bad('path must look like /offer or /offers/ch7 — lowercase letters, numbers and hyphens, up to 8 segments');
  }
  if (pageService.isReservedPath(p)) throw bad('path must not start with a one-character segment — one-character addresses are reserved');
  const first = p.split('/')[1];
  if (SYSTEM_FIRST_SEGMENTS.has(first)) throw bad(`path must not start with /${first} — that address belongs to the system`);
  // Lazy: routes/pageLanding.js requires this module.
  const landingAllowed = require('../routes/pageLanding')._landingAllowed;
  if (['GET', 'POST'].some((method) => landingAllowed({ path: p, method }))) {
    throw bad(`${p} is already answered by the system on every public host`);
  }
  return p;
}

function parseBool(v, name) {
  if (v === true || v === 1 || v === '1') return 1;
  if (v === false || v === 0 || v === '0') return 0;
  throw bad(`${name} must be true or false`);
}

/**
 * Validate a create (partial=false) or a PATCH (partial=true, against the
 * existing row). Returns the columns to write. Cross-field rules (target vs
 * kind, src_tag and is_site vs kind) are judged on the EFFECTIVE row, so a
 * PATCH that changes only the kind is still held to them.
 *
 * A field sent as null is a field NOT sent — a client that posts null for
 * what it did not touch must not move an address to the root or switch it
 * off. The one exception is src_tag, where null (or blank) clears the tag.
 */
async function validate(db, body, { existing = null } = {}) {
  body = body || {};
  const partial = !!existing;
  const has = (k) => body[k] !== undefined && (k === 'src_tag' || body[k] !== null);
  const out = {};

  if (!partial || has('host')) out.host = parseHost(body.host);
  if (!partial || has('path')) out.path = parsePath(body.path);

  if (!partial || has('kind')) {
    const kind = String(body.kind || '').trim();
    if (!KINDS.includes(kind)) throw bad(`kind must be one of ${KINDS.join(', ')}`);
    out.kind = kind;
  }
  if (has('mode')) {
    const mode = String(body.mode || '').trim();
    if (!MODES.includes(mode)) throw bad(`mode must be one of ${MODES.join(', ')}`);
    out.mode = mode;
  }
  if (has('active')) out.active = parseBool(body.active, 'active');
  if (has('is_site')) out.is_site = parseBool(body.is_site, 'is_site');
  if (has('src_tag')) {
    if (body.src_tag == null || String(body.src_tag).trim() === '') out.src_tag = null;
    else {
      const tag = normalizeSrcTag(String(body.src_tag));
      if (!tag) throw bad('src_tag must be 1–30 of a-z, 0-9, _ or -, starting with a letter or digit');
      out.src_tag = tag;
    }
  }

  const eff = { ...(existing || { mode: 'serve', src_tag: null, is_site: 0 }), ...out };

  // The target is re-resolved whenever it or the kind is written.
  if (!partial || has('target') || has('kind')) {
    const k = kindOf(eff.kind);
    if (!k) throw bad(`kind must be one of ${KINDS.join(', ')}`);   // a row written past this service
    let target = String((has('target') ? body.target : eff.target) || '').trim();
    if (k.lower) target = target.toLowerCase();
    if (!k.shape.test(target)) throw bad(`target is required: the ${eff.kind}'s ${k.col === 'form_key' ? 'form key' : 'slug'}`);
    const [[row]] = await db.query(`SELECT \`${k.col}\` AS v FROM \`${k.table}\` WHERE \`${k.col}\` = ? LIMIT 1`, [target]);
    if (!row) throw bad(`no ${eff.kind} "${target}" exists`);
    // The table's own spelling is what is stored and served; a key written past its
    // own validator (a mixed-case page slug) would save here and never serve.
    if (!k.shape.test(String(row.v))) throw bad(`the ${eff.kind} "${row.v}" has a key an address cannot point at`);
    out.target = String(row.v);
  }

  if (eff.src_tag != null && eff.kind !== 'booking') throw bad('src_tag applies to a booking address only');
  if (Number(eff.is_site) === 1 && eff.kind !== 'page') throw bad('is_site applies to a page address only');
  return out;
}

// ─────────────────────────────────────────────────────────────
// CRUD
// ─────────────────────────────────────────────────────────────

function shape(row) {
  if (!row) return null;
  return { ...row, is_site: !!row.is_site, active: !!row.active };
}

async function list(db) {
  const [rows] = await db.query(`SELECT ${COLS} FROM host_routes ORDER BY host, path`);
  return rows.map(shape);
}

async function get(db, id) {
  const [[row]] = await db.query(`SELECT ${COLS} FROM host_routes WHERE id = ?`, [id]);
  return shape(row);
}

async function create(db, body, userId) {
  const data = await validate(db, body);
  if (userId != null) data.created_by = userId;
  const [r] = await db.query('INSERT INTO host_routes SET ?', [data]);
  invalidate();
  return get(db, r.insertId);
}

async function update(db, id, body, userId) {
  const existing = await get(db, id);
  if (!existing) return null;
  const data = await validate(db, body, { existing });
  if (!Object.keys(data).length) throw bad('No updatable fields provided');
  if (userId != null) data.updated_by = userId;
  await db.query('UPDATE host_routes SET ? WHERE id = ?', [data, id]);
  invalidate();
  return get(db, id);
}

async function remove(db, id) {
  const [r] = await db.query('DELETE FROM host_routes WHERE id = ?', [id]);
  invalidate();
  return r.affectedRows > 0;
}

// ─────────────────────────────────────────────────────────────
// Lookup cache (for pageHostMiddleware)
// ─────────────────────────────────────────────────────────────

const TTL_MS = 60 * 1000;
// One state PER TENANT (T4): each tenant has its own host_routes. Whose: the
// tenant of the db handed in, else the ambient (lib/tenantDb.tenantFor).
//   cache        Map<"host\npath", row> | null
//   refreshAfter epoch ms; 0 = refresh on the next lookup
//   loading      in-flight refresh — concurrent callers of that tenant share it
const states = new Map();   // tenant id → { cache, refreshAfter, loading }
let generation = 0;      // bumped by every invalidate()
const noTenantLogged = new Set();   // reasons already logged — once per process each

const keyOf = (host, path) => String(host).toLowerCase() + '\n' + String(path).toLowerCase();

function invalidate() {
  generation += 1;
  for (const st of states.values()) st.refreshAfter = 0;   // every tenant's
}

async function load(db, st) {
  const gen = generation;
  const [rows] = await db.query(`SELECT ${COLS} FROM host_routes WHERE active = 1`);
  const next = new Map();
  for (const r of rows) next.set(keyOf(r.host, r.path), shape(r));
  st.cache = next;
  // A write that landed while the query was out may not be in these rows:
  // keep them for this request, but leave the cache due for a refresh.
  if (gen === generation) st.refreshAfter = Date.now() + TTL_MS;
}

/**
 * The active row for an address, or null. `path` is '' for the root. Zero DB
 * cost while the cache is fresh; one shared query when it is stale. Never
 * throws: a failed refresh keeps the last Map (logged), and with no Map yet
 * the answer is null — the request falls through to what it got before.
 * A lookup that can name no tenant (two tenants, a handle the registry does
 * not know, no ambient) also answers null, logged once per process per
 * reason: it never serves another tenant's pin.
 */
async function lookup(db, host, path) {
  let t;
  try { t = require('../lib/tenantDb').tenantFor(db, 'hostRouteService.lookup'); }   // before the first await
  catch (err) {
    const reason = err.code || 'error';
    if (!noTenantLogged.has(reason)) {
      noTenantLogged.add(reason);
      console.error(`[host_routes] lookup without a tenant (${reason}) — no pin served: ${err.message}`);
    }
    return null;
  }
  let st = states.get(t.id);
  if (!st) { st = { cache: null, refreshAfter: 0, loading: null }; states.set(t.id, st); }
  if (Date.now() >= st.refreshAfter) {
    if (!st.loading) {
      st.loading = load(db, st)
        .catch((err) => {
          console.error('[host_routes] cache refresh failed:', err.message);
          st.refreshAfter = Date.now() + 5000;   // retry in 5 s, not on every request
        })
        .finally(() => { st.loading = null; });
    }
    await st.loading;
  }
  if (!st.cache) return null;
  return st.cache.get(keyOf(host, path)) || null;
}

/** The canonical public path of a row's target: /p/<slug>, /b/<slug>, … */
function canonicalPath(row) {
  return KIND[row.kind].prefix + encodeURIComponent(row.target);
}

/**
 * Serve-time guard for a row that reached the table past this service: an
 * unknown kind, or a target outside its kind's shape (".." would make the
 * rewritten URL climb), is not servable. Rows written here always pass.
 */
// An own key only: 'constructor' or '__proto__' in a row's kind is not a kind.
function kindOf(kind) {
  return Object.prototype.hasOwnProperty.call(KIND, kind) ? KIND[kind] : undefined;
}

function isServable(row) {
  const k = row && kindOf(row.kind);
  return !!k && typeof row.target === 'string' && k.shape.test(row.target) && MODES.includes(row.mode);
}

/** Test seam. */
function _reset() { states.clear(); noTenantLogged.clear(); generation = 0; }

module.exports = {
  list, get, create, update, remove,
  lookup, invalidate, canonicalPath, isServable, publicHosts, publicHostRows,
  KINDS, MODES, _reset,
};
