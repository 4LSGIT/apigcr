// services/pageService.js
//
/**
 * Page Service — Landing Pages (Slice 1)
 * services/pageService.js
 *
 * CRUD for the `pages` table, plus the address helpers (path grammar,
 * reserved paths, slash trimming) shared with services/hostRouteService.js
 * and routes/pageLanding.js.
 *
 * Conventions (enforced here, single source of truth):
 *   slug : lowercase ^[a-z0-9-]{1,100}$, never ONE character (reserved)
 *   host, path : RETIRED. A page's address on a public host is a row in
 *          `host_routes` (services/hostRouteService.js, hosts-routes S2).
 *          No query here names the two columns — they are read by nothing
 *          and written by nothing, so they can be dropped; a request body
 *          that sets either is still refused, one that sends them blank
 *          (an old page manager) is accepted and they are ignored.
 *
 * Reserved paths (ref/plans.md "Front door, hosts and routes"): every
 * one-character FIRST path segment on a public host belongs to the platform,
 * used or not (/p /b /m /f /r /v /t /d /c /u today). A root slug or a pinned
 * path that would claim one is refused at write, and the host middleware
 * declines to serve one that reached the table some other way.
 */

const SLUG_RE = /^[a-z0-9-]{1,100}$/;
// An address path (host_routes.path) after normalizePath + lowercasing. Linear: the separator is
// mandatory and every repeat is bounded (and the length cap runs first).
const PATH_RE = /^(?:\/[a-z0-9-]{1,100}){1,8}$/;
const PATH_MAX = 255;   // host_routes.path varchar(255)
const STATUSES = new Set(['draft', 'live']);

const LEAN_COLS = `id, slug, status, hook_slug, thankyou_url,
                   meta_title, created_at, updated_at`;
const FULL_COLS = `${LEAN_COLS}, html`;

// ─────────────────────────────────────────────────────────────
// Normalization / validation helpers
// ─────────────────────────────────────────────────────────────

function normalizeHost(raw) {
  if (raw == null || String(raw).trim() === '') return null;
  let h = String(raw).trim().toLowerCase();
  h = h.replace(/^https?:\/\//, '');     // strip scheme if pasted
  h = h.replace(/\/.*$/, '');            // strip any path fragment
  h = h.replace(/:\d+$/, '');            // strip port
  return h || null;
}

/**
 * Strip slashes from the end (and, unless `leading: false`, the start) of a
 * path. A loop, not `/\/+$/`: that regex is quadratic on a long run of slashes
 * that is NOT at the end ('/'.repeat(16000) + 'a' ≈ 100 ms), and both callers
 * run on unauthenticated request paths in pageHostMiddleware.
 */
function trimSlashes(s, { leading = true } = {}) {
  s = String(s);
  let start = 0;
  let end = s.length;
  if (leading) while (start < end && s.charCodeAt(start) === 47) start++;
  while (end > start && s.charCodeAt(end - 1) === 47) end--;
  return s.slice(start, end);
}

function normalizePath(raw) {
  if (raw == null) return null;
  let p = String(raw).trim();
  if (p === '' || p === '/') return null;          // root → NULL
  if (!p.startsWith('/')) p = '/' + p;
  p = trimSlashes(p, { leading: false });          // strip trailing slash(es)
  return p === '' ? null : p;
}

/**
 * True when `path` would claim a platform-reserved address: its FIRST segment
 * is one character ("/x", "/x/anything", and a bare "x" root slug). NULL (the
 * site root) is not reserved. Used at write (validatePayload) and at serve
 * (routes/pageLanding.js pageHostMiddleware).
 */
function isReservedPath(path) {
  if (path == null) return false;
  const first = String(path).replace(/^\/+/, '').split('/')[0];
  return first.length === 1;
}

/** A normalized, lower-cased address path that fits the grammar and the column. */
function isValidPinPath(p) {
  return typeof p === 'string' && p.length <= PATH_MAX && PATH_RE.test(p);
}

/**
 * Validate + normalize an incoming create/update payload.
 * Pass `partial = true` for PATCH semantics (only validate present keys).
 * Throws Error with .status = 400 on validation failure.
 *
 * @returns {object} normalized column map ready for SQL
 */
function validatePayload(body, { partial = false } = {}) {
  const out = {};
  const bad = (msg) => { const e = new Error(msg); e.status = 400; throw e; };

  const has = (k) => body[k] !== undefined;

  if (!partial || has('slug')) {
    const slug = String(body.slug || '').trim().toLowerCase();
    if (!SLUG_RE.test(slug)) bad('slug is required and must match ^[a-z0-9-]{1,100}$');
    if (isReservedPath(slug)) bad('slug must be at least 2 characters — one-character addresses are reserved');
    out.slug = slug;
  }

  if (!partial || has('html')) {
    if (typeof body.html !== 'string' || body.html.trim() === '') {
      bad('html is required and must be a non-empty string');
    }
    out.html = body.html;
  }

  // host / path are retired: blank is accepted and ignored (old clients send
  // them), a value is refused and points at where addresses live now. Neither
  // key ever reaches the INSERT / UPDATE — the columns are being dropped.
  for (const k of ['host', 'path']) {
    if (!has(k)) continue;
    const v = k === 'host' ? normalizeHost(body[k]) : normalizePath(body[k]);
    if (v !== null) bad(`${k} is no longer set on a page — give the page an address under Addresses (host_routes)`);
  }

  if (has('status')) {
    const status = String(body.status || '').trim();
    if (!STATUSES.has(status)) bad("status must be 'draft' or 'live'");
    out.status = status;
  }

  if (has('hook_slug')) {
    const hs = body.hook_slug == null || String(body.hook_slug).trim() === ''
      ? null : String(body.hook_slug).trim();
    if (hs !== null && hs.length > 100) bad('hook_slug too long (max 100)');
    out.hook_slug = hs;
  }

  if (has('thankyou_url')) {
    const t = body.thankyou_url == null || String(body.thankyou_url).trim() === ''
      ? null : String(body.thankyou_url).trim();
    if (t !== null && t.length > 500) bad('thankyou_url too long (max 500)');
    out.thankyou_url = t;
  }

  if (has('meta_title')) {
    const m = body.meta_title == null || String(body.meta_title).trim() === ''
      ? null : String(body.meta_title).trim();
    if (m !== null && m.length > 255) bad('meta_title too long (max 255)');
    out.meta_title = m;
  }

  return out;
}

// ─────────────────────────────────────────────────────────────
// CRUD
// ─────────────────────────────────────────────────────────────

async function listPages(db) {
  const [rows] = await db.query(
    `SELECT ${LEAN_COLS} FROM pages ORDER BY updated_at DESC, id DESC`
  );
  return rows;
}

async function getPage(db, id) {
  const [[row]] = await db.query(`SELECT ${FULL_COLS} FROM pages WHERE id = ?`, [id]);
  return row || null;
}

async function getPageBySlug(db, slug) {
  const [[row]] = await db.query(
    `SELECT ${FULL_COLS} FROM pages WHERE slug = ? LIMIT 1`,
    [String(slug || '').toLowerCase()]
  );
  return row || null;
}

async function createPage(db, body) {
  const data = validatePayload(body, { partial: false });
  // Defaults for optional columns when absent
  if (data.status === undefined) data.status = 'draft';

  const [r] = await db.query(`INSERT INTO pages SET ?`, [data]);
  return getPage(db, r.insertId);
}

async function updatePage(db, id, body) {
  const existing = await getPage(db, id);
  if (!existing) return null;

  const data = validatePayload(body, { partial: true });
  if (!Object.keys(data).length) {
    const e = new Error('No updatable fields provided');
    e.status = 400;
    throw e;
  }

  await db.query(`UPDATE pages SET ? WHERE id = ?`, [data, id]);
  return getPage(db, id);
}

async function deletePage(db, id) {
  const [r] = await db.query(`DELETE FROM pages WHERE id = ?`, [id]);
  return r.affectedRows > 0;
}

module.exports = {
  // CRUD
  listPages,
  getPage,
  getPageBySlug,
  createPage,
  updatePage,
  deletePage,
  // Address helpers (the landing route, hostRouteService, tests)
  normalizeHost,
  normalizePath,
  trimSlashes,
  isReservedPath,
  isValidPinPath,
  SLUG_RE,
};