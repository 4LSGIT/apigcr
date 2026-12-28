// lib/bookingSrc.js
//
// The booking attribution tag (?src=<tag>) — ONE definition of its shape.
// routes/booking.js validates the tag a widget forwards (body.src) with it;
// services/hostRouteService.js validates the default tag stored on a pinned
// booking address with it. The appt_source contract is here too, both ways:
// composeApptSource writes a booking's appt_source from the view and the tag
// (routes/booking.js), apptSourceTag reads the tag back out of a stored one
// (services/bookingStatsService.js, the counts by source).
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

// appts.appt_source is varchar(60) under the relaxed sql_mode (silent
// truncation); a slug may be 100 long, so the BASE is cut to keep the whole tag.
const APPT_SOURCE_MAX = 60;

/** The appt_source for a booking on `view`: untagged → exactly the view's
 *  source_tag || null; tagged → "<base>:<tag>" within 60, base = the view's
 *  source_tag, else its slug. */
function composeApptSource(view, tag) {
  if (!tag) return view.source_tag || null;
  const base = String(view.source_tag || view.slug || '');
  return base.slice(0, APPT_SOURCE_MAX - 1 - tag.length) + ':' + tag;
}

/**
 * The inverse of composeApptSource: the tag a stored appt_source carries, or
 * null when the booking was untagged. `view` is the booking's view AS IT IS
 * NOW ({ source_tag }), or null when the view is not known.
 *
 *   - no text, or exactly the view's own source_tag → null. The second rule
 *     is what reads a source_tag that itself holds a ':' ("web:google")
 *     correctly: an untagged booking stored it whole.
 *   - otherwise what follows the LAST ':' when that is a tag in normal form
 *     (a tag never holds a ':', a base may), else null.
 *
 * It never checks the base: a view's source_tag or slug edited since the
 * booking must not lose the booking's tag. TWO THINGS IT CANNOT KNOW, because
 * the stored text is the same either way:
 *   - a view whose source_tag held a ':' WHEN the booking was made and holds
 *     another value now: that booking's own "web:google" reads as tag google;
 *   - a source_tag of exactly 60 characters ending in ":<tag>": a booking
 *     tagged <tag> is cut to the very same text, and reads as untagged.
 * Never throws.
 */
function apptSourceTag(apptSource, view) {
  if (typeof apptSource !== 'string' || apptSource === '') return null;
  const own = view && typeof view.source_tag === 'string' ? view.source_tag : '';
  if (own !== '' && apptSource === own) return null;
  const at = apptSource.lastIndexOf(':');
  if (at < 0) return null;
  const tail = apptSource.slice(at + 1);
  return normalizeSrcTag(tail) === tail ? tail : null;
}

module.exports = { SRC_TAG_RE, normalizeSrcTag, APPT_SOURCE_MAX, composeApptSource, apptSourceTag };
