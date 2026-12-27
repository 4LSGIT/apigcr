// lib/shareImageUrl.js
//
/**
 * The picture a link preview shows — `brands.share_image_url` and
 * `booking_views.share_image_url` (leads L1b) — as one rule for both writers
 * (services/brandService.js, routes/api.bookingViews.js) and the reader
 * (lib/shellMeta.js).
 *
 * A messages app, a chat or a social site draws a pasted link from og:image.
 * Most of them draw no SVG, and several fetch only https. So a share image is
 * an absolute https:// address, at most 500 characters, of a picture that is
 * not an SVG. That it IS a picture, and its size, cannot be known without
 * fetching it, and the server fetches no address a person typed: the editors
 * say what to give (a 1200 x 630 PNG or JPG) and nothing is written about its
 * size in the page.
 *
 *   problem(raw)   null when `raw` may be stored (blank included), else the
 *                  reason, as a sentence for the person saving
 *   clean(raw)     the value to store: the trimmed address, or null for blank
 *   isSvg(url)     true when the address's PATH ends .svg or .svgz, whatever
 *                  its query — also asked of a logo, which is left out of a
 *                  preview when it is one
 */
'use strict';

const MAX = 500;
// What lib/shellMeta.js will write into an attribute: no space, quote or bracket.
const SAFE = /^https:\/\/[^\s"'<>]+$/i;

function isSvg(url) {
  if (typeof url !== 'string') return false;
  let pathname;
  try { pathname = new URL(url.trim()).pathname; } catch (_) { pathname = url.trim().split(/[?#]/)[0]; }
  return /\.svgz?$/i.test(pathname);
}

function problem(raw) {
  if (raw == null) return null;
  if (typeof raw !== 'string') return 'Share image must be a web address.';
  const s = raw.trim();
  if (!s) return null;
  if (s.length > MAX) return `Share image address may be up to ${MAX} characters.`;
  let url = null;
  try { url = new URL(s); } catch (_) { url = null; }
  if (!url || url.protocol !== 'https:' || !url.hostname || !SAFE.test(s)) {
    return 'Share image must be a full https:// address with no spaces or quotes.';
  }
  if (isSvg(s)) return 'Share image cannot be an SVG: link previews do not show one. Use a PNG or JPG (1200 x 630).';
  return null;
}

function clean(raw) {
  if (raw == null || typeof raw !== 'string') return null;
  return raw.trim() || null;
}

module.exports = { problem, clean, isSvg, MAX };
