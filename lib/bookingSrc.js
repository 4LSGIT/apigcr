// lib/bookingSrc.js
//
// The booking attribution tag (?src=<tag>) — ONE definition of its shape.
// routes/booking.js validates the tag a widget forwards (body.src) with it;
// services/hostRouteService.js validates the default tag stored on a pinned
// booking address with it. The appt_source contract itself (how a tag is
// composed with the view's own tag) stays in routes/booking.js.
'use strict';

// Trimmed and lower-cased first, then: starts with a letter or digit, up to 30
// of [a-z0-9_-]. Anything else is no tag at all.
const SRC_TAG_RE = /^[a-z0-9][a-z0-9_-]{0,29}$/;

/** → the normalized tag, or null when `v` is not a valid tag. Never throws. */
function normalizeSrcTag(v) {
  if (typeof v !== 'string') return null;
  const t = v.trim().toLowerCase();
  return SRC_TAG_RE.test(t) ? t : null;
}

module.exports = { SRC_TAG_RE, normalizeSrcTag };
