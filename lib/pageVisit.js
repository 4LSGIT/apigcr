// lib/pageVisit.js
//
// What a public page may say about one visit to it (leads L3a) — ONE
// definition of every value's shape. Pure: no database, no request.
//
// The page reports a FIXED list of values read from its own address:
//   src            the booking attribution tag (lib/bookingSrc.js)
//   utm_source, utm_medium, utm_campaign
//   ref            the HOST NAME of document.referrer — never a path or query
//   ad             'google' (the address carried a gclid) or 'facebook' (fbclid);
//                  a link from a landing page carries the word itself (ad=google)
//
// A request value is TEXT before it is anything else: every key is proven
// typeof 'string' and length-capped BEFORE it is trimmed, matched or handed to
// SQL (mysql2 writes an array parameter as a bare list). A value that is not
// text, is too long or is of another shape is DROPPED — the visit is still
// counted, without it. Nothing here throws.
//
// Every pattern is one character class under a bounded repeat, run on a value
// already capped: linear (tests/leadsL3a.visit.test.js times the worst case).
'use strict';

const { normalizeSrcTag } = require('./bookingSrc');

// What can be visited. 'booking' = a public booking page (booking_views.id);
// 'page' = a landing page (pages.id, leads L3d).
const KINDS = Object.freeze(['booking', 'page']);

// The longest raw text read for a key, before trimming. Anything longer is
// not a value at all.
const RAW_MAX = 300;
const UTM_MAX = 64;
const HOST_MAX = 253;

// Trimmed and lower-cased first, then: starts with a letter or digit, up to
// UTM_MAX of letters, digits, space and _ . + -
const UTM_RE = new RegExp('^[a-z0-9][a-z0-9 _.+-]{0,' + (UTM_MAX - 1) + '}$');
// One label of a host name.
const LABEL_RE = /^[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?$/;
const ADS = Object.freeze(['google', 'facebook']);

// → the text, or null when `v` is not a string of at most RAW_MAX characters.
function text(v) {
  return typeof v === 'string' && v.length <= RAW_MAX ? v : null;
}

// → the normalized utm value, or null. Never throws.
function normalizeUtm(v) {
  const t = text(v);
  if (t === null) return null;
  const s = t.trim().toLowerCase();
  return UTM_RE.test(s) ? s : null;
}

// → the lower-cased host name, or null when `v` is anything but a bare host
// name: a URL, a path, a port, an address in brackets and a name with no dot
// are all null. Never throws.
function normalizeHost(v) {
  const t = text(v);
  if (t === null) return null;
  let s = t.trim().toLowerCase();
  if (s.endsWith('.')) s = s.slice(0, -1);
  if (!s || s.length > HOST_MAX) return null;
  const labels = s.split('.');
  if (labels.length < 2) return null;
  for (const l of labels) if (!LABEL_RE.test(l)) return null;
  return s;
}

// → 'google' | 'facebook' | null.
function normalizeAd(v) {
  const t = text(v);
  return t !== null && ADS.includes(t) ? t : null;
}

// The body of a visit report → exactly the six values a visit row may hold,
// each a string or null. `body` may be anything at all.
function cleanVisit(body) {
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  return {
    src: text(b.src) === null ? null : normalizeSrcTag(b.src),
    utm_source: normalizeUtm(b.utm_source),
    utm_medium: normalizeUtm(b.utm_medium),
    utm_campaign: normalizeUtm(b.utm_campaign),
    ref_host: normalizeHost(b.ref),
    ad: normalizeAd(b.ad),
  };
}

module.exports = { KINDS, RAW_MAX, UTM_MAX, HOST_MAX, UTM_RE, cleanVisit, normalizeUtm, normalizeHost, normalizeAd };
