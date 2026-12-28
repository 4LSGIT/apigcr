// lib/shellMeta.js
//
/**
 * The part of the two client shells a link preview reads — public/book.html
 * (/book/<slug>, /b/<slug>, a pinned booking address) and public/manage.html
 * (/m/<token>) — written by the SERVER, per booking view and its brand.
 *
 * A phone's messages app, a chat or a social site shows a texted link from
 * the page's static <head> alone: it runs no script. The shells fill their
 * title, logo and tab icon in from /config only after they boot, so a booking
 * link previewed as "Book an Appointment" with no picture, and on a brand's
 * address loaded the firm's tab icons first.
 *
 *   book(req, db, slug, [html])  → the booking shell for an ACTIVE view:
 *       <title>, description, og:title / og:description / og:image / og:url /
 *       og:type, twitter:card, the canonical link and — when the view's brand
 *       has one — the tab icon. null = no such active view, or anything that
 *       could not be read: the caller sends the file as it always has.
 *       The picture (previewImage): the view's share image, else its brand's
 *       — a wide card, twitter:card summary_large_image — else the view's
 *       logo, else the brand's, as a small one (summary). A logo that is an
 *       SVG is left out: most previews draw none, and a broken picture is
 *       worse than no picture. No og:image:width / height is written: the
 *       size of a picture nobody fetched is not known.
 *       `html` is the shell to write into (a pinned address hands in the one
 *       lib/bookShell.js already named the view in); default the file.
 *   manage(req, db, token)       → the manage shell with the BRAND's name in
 *       the title and its tab icon, for an appointment of a brand or a brand's
 *       address. null = the firm's page: the file, byte for byte. Nothing of
 *       the appointment and nothing of the token is ever written into it.
 *
 * NEVER throws: a view, brand or host that cannot be read costs the preview,
 * never the page.
 *
 * ── Every value is escaped ──
 * A view's title and subtitle are staff-authored text. Each value is written
 * through esc() (& < > " '), as text in <title> and as a double-quoted
 * attribute everywhere else, so none can close its tag or its attribute. A
 * URL is written only when it is http(s).
 *
 * ── og:url / canonical: the host the request was served on ──
 * lib/frontDoor.hostOf(req) is the host the app itself routes by, and with the
 * front door off it reads a header a client can send. So it is written only
 * when it is one of the OWN hosts of the request's tenant
 * (frontDoor.kindOfHostFor, asked with that tenant: an active public row of that
 * tenant's `hosts`, or its app host) — a vanity domain is named because
 * the hosts table lists it, never because a request said so. Any other host:
 * no og:url and no canonical, the rest unchanged. The path is the request's
 * own, without its query: a prefill link's ?c= never reaches a meta tag.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const PUBLIC = path.join(__dirname, '..', 'public');
const BOOK_FILE = path.join(PUBLIC, 'book.html');
const MANAGE_FILE = path.join(PUBLIC, 'manage.html');
const SLUG_RE = /^[a-zA-Z0-9_-]{1,100}$/;   // routes/booking.js SLUG_RE

const BOOK_TITLE = 'Book an Appointment';       // the file's own, and book.html's fallback
const MANAGE_TITLE = 'Manage Your Appointment'; // the file's own

const esc = (v) => String(v == null ? '' : v)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const str = (v) => (v == null ? '' : String(v).replace(/\s+/g, ' ').trim());
const httpUrl = (v) => (/^https?:\/\/[^\s"'<>]+$/i.test(str(v)) ? str(v) : '');

// The parts written, found by their SHAPE (lib/brandedPage.js does the same):
// the <title> line and the run of tab-icon <link> lines. One of each, or the
// file is not the one this was written for and it is sent unchanged.
const TITLE = /^<title>[^<\n]*<\/title>\n/gm;
const ICONS = /(?:^<link rel="(?:icon|apple-touch-icon)"[^>\n]*>\n)+/gm;
const once = (src, re) => (src.match(re) || []).length === 1;

/**
 * `src` with its title replaced, `extra` head lines after it, and — with a
 * favicon — the brand's icon in place of the built-in ones. null when the
 * file's parts are not where expected. Replacements are FUNCTIONS: a `$` in a
 * staff-authored title is text, never a replacement pattern.
 */
function rewrite(src, { title, extra = [], favicon = '' }) {
  if (!once(src, TITLE) || !once(src, ICONS)) return null;
  const head = [`<title>${esc(title)}</title>`, ...extra].join('\n') + '\n';
  let out = src.replace(TITLE, () => head);
  if (favicon) {
    const icon = esc(favicon);
    out = out.replace(ICONS, () => `<link rel="icon" href="${icon}">\n<link rel="apple-touch-icon" href="${icon}">\n`);
  }
  return out;
}

const meta = (attr, name, content) => `<meta ${attr}="${name}" content="${esc(content)}">`;

/**
 * The picture of a booking link's preview, and whether it is a wide card.
 * Pure. → { image, large }: a share image (the view's own, else its brand's)
 * is large; without one the logo (the view's, else the brand's) is a small
 * picture, unless it is an SVG. '' = no picture. A stored share image that is
 * not what lib/shareImageUrl allows (a row written by hand) is passed over,
 * not written.
 */
function previewImage({ viewShare, brandShare, viewLogo, brandLogo } = {}) {
  const shareImageUrl = require('./shareImageUrl');   // lazy require (convention)
  for (const v of [viewShare, brandShare]) {
    const s = httpUrl(v);
    if (s && shareImageUrl.problem(s) == null) return { image: s, large: true };
  }
  const logo = httpUrl(viewLogo) || httpUrl(brandLogo);
  if (logo && !shareImageUrl.isSvg(logo)) return { image: logo, large: false };
  return { image: '', large: false };
}

/** The booking shell's head for one view. Pure. → html | null */
function bookHtml(src, { title, description, image, large = false, url, favicon }) {
  const t = str(title) || BOOK_TITLE;
  const d = str(description);
  const extra = [];
  if (d) extra.push(meta('name', 'description', d));
  extra.push(meta('property', 'og:type', 'website'));
  extra.push(meta('property', 'og:title', t));
  if (d) extra.push(meta('property', 'og:description', d));
  if (httpUrl(image)) extra.push(meta('property', 'og:image', httpUrl(image)));
  if (httpUrl(url)) {
    extra.push(meta('property', 'og:url', httpUrl(url)));
    extra.push(`<link rel="canonical" href="${esc(httpUrl(url))}">`);
  }
  extra.push(meta('name', 'twitter:card', large && httpUrl(image) ? 'summary_large_image' : 'summary'));
  return rewrite(src, { title: t, extra, favicon: httpUrl(favicon) });
}

/** The manage shell's head for one brand. Pure. → html | null */
function manageHtml(src, { name, favicon }) {
  const n = str(name);
  return rewrite(src, { title: n ? MANAGE_TITLE + ' | ' + n : MANAGE_TITLE, favicon: httpUrl(favicon) });
}

/**
 * 'https://<host>' of this request — only for a host the app knows as its own
 * (see the header). '' otherwise. Never throws.
 */
function servedOrigin(req) {
  try {
    const frontDoor = require('./frontDoor');   // lazy require (convention)
    const host = frontDoor.hostOf(req);
    const kind = frontDoor.kindOfHostFor(req.tenant, host);
    if (kind !== 'public' && kind !== 'app') return '';
    return /^[a-z0-9.-]+$/.test(host) ? 'https://' + host : '';
  } catch (_) {
    return '';
  }
}

/** servedOrigin + the request's own path (no query), and only a plain path. '' otherwise. */
function servedUrl(req) {
  const origin = servedOrigin(req);
  const p = String((req && req.path) || '');
  if (!origin || !/^\/[A-Za-z0-9._~\/-]*$/.test(p)) return '';
  return origin + p;
}

/** A shell's text, read per request as lib/brandedPage.js reads its page: no copy is kept here. */
const fileHtml = (file) => fs.promises.readFile(file, 'utf8');

/**
 * A brand_id's row → { brand, unread }. `brand` is null for no brand_id and
 * for an id naming no row (the firm's, as routes/manage.js reads it). `unread`
 * is true when the read FAILED: the brand costs its logo, icon and name then,
 * never the page — and the firm's name is not put in its place. Never throws.
 */
async function readBrand(db, brandId) {
  if (brandId == null) return { brand: null, unread: false };
  try {
    return { brand: (await require('../services/brandService').getCached(db, brandId)) || null, unread: false };   // lazy require (convention)
  } catch (_) {
    return { brand: null, unread: true };
  }
}

/** The name a page says it is from: the brand's own, else the firm's. '' when neither can be read. */
function nameOf(brand) {
  try {
    return str(require('../services/brandService').mergeTemplateIdentity(brand, new Set()).name);
  } catch (_) {
    return str(brand && brand.name);
  }
}

/** nameOf for a brand_id: the brand's, else the firm's; '' for a brand that could not be read. Never throws. */
async function nameFor(db, brandId) {
  const { brand, unread } = await readBrand(db, brandId);
  return unread ? '' : nameOf(brand);
}

async function book(req, db, slug, html) {
  try {
    if (typeof slug !== 'string' || !SLUG_RE.test(slug) || !db) return null;
    // SELECT *: share_image_url is younger than this file (leads L1b), and a
    // database without the column must cost the picture, not the preview.
    const [[view]] = await db.query(
      'SELECT * FROM booking_views WHERE slug = ? AND active = 1 LIMIT 1',
      [slug]
    );
    if (!view) return null;
    const { brand, unread } = await readBrand(db, view.brand_id);
    const name = unread ? '' : nameOf(brand);
    const out = bookHtml(html == null ? await fileHtml(BOOK_FILE) : html, {
      title:       view.title,
      description: str(view.subtitle) || (name ? 'Book an appointment with ' + name + '.' : 'Choose a date and time that works for you.'),
      ...previewImage({
        viewShare: view.share_image_url, brandShare: brand && brand.share_image_url,
        viewLogo:  view.logo_url,        brandLogo:  brand && brand.logo_url,   // the page's own order
      }),
      url:         servedUrl(req),
      favicon:     brand && brand.favicon_url,
    });
    if (out == null) console.warn('[shellMeta] book.html: the title or the icons are not where expected — sent unchanged');
    return out;
  } catch (err) {
    console.warn('[shellMeta] booking preview not written — the page was sent as the file:', (err && err.code) || (err && err.message) || err);
    return null;
  }
}

async function manage(req, db, token) {
  try {
    if (!db) return null;
    const { PUBLIC_TOKEN_RE } = require('./token');             // lazy require (convention)
    const { pageBrand } = require('./pageBrand');
    // The appointment's own brand when the link names one (TEXT before it is a
    // SQL parameter: a string of the token's shape, or it is never asked);
    // else the brand of the address — lib/pageBrand's order.
    let stamped;
    if (typeof token === 'string' && PUBLIC_TOKEN_RE.test(token)) {
      const [[row]] = await db.query('SELECT brand_id FROM appts WHERE appt_manage_token = ? LIMIT 1', [token]);
      if (row) stamped = row.brand_id == null ? null : row.brand_id;
    }
    const brand = await pageBrand(req, db, { stamped });
    if (!brand) return null;
    const out = manageHtml(await fileHtml(MANAGE_FILE), { name: brand.name, favicon: brand.favicon_url });
    if (out == null) console.warn('[shellMeta] manage.html: the title or the icons are not where expected — sent unchanged');
    return out;
  } catch (err) {
    console.warn('[shellMeta] manage page brand not written — the page was sent as the file:', (err && err.code) || (err && err.message) || err);
    return null;
  }
}

module.exports = { book, manage, bookHtml, manageHtml, previewImage, servedOrigin, servedUrl, nameFor, esc, BOOK_TITLE, MANAGE_TITLE };
