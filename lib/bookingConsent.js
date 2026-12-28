// lib/bookingConsent.js
//
// Text-message consent on a booking view (leads L2b) — the ONE place its
// shape is judged. A view may show consent wording above its Book button:
//
//   booking_views.sms_consent_mode   NULL       nothing shown, nothing recorded
//                                    'notice'   the wording is shown; no box
//                                    'required' a checkbox with the wording; a
//                                               booking without the tick is refused
//   booking_views.sms_consent_text   the view's own wording, plain text, at most
//                                    600 characters; required when a mode is set
//
// THE WORDING IS THE FIRM'S AND ITS ATTORNEY APPROVES IT. No wording is made
// here: there is no default and nothing in this file reads as legal advice.
//
// Pure: no database, no request object. Used by
//   routes/api.bookingViews.js   normalize — a save is refused with the reason
//   routes/booking.js            normalize (a stored value that no longer
//                                passes shows nothing), forPage (the public
//                                config), readTick (the public POST), evidence
//   lib/bookingQuestions.js      snapshot stores the evidence as `consent`;
//                                logFields adds logLine
//   services/bookingConsentService.js   the ledger write and the line a
//                                booker with texts turned off is shown
//
// EVERYTHING HERE IS TEXT, wherever it is shown: the wording on the public
// page, in the appointment's "Intake answers" block and in an email. Nothing
// interprets it as markup, so `<` and `>` are allowed in it and are harmless.
// The tick of a POST is PROVEN a boolean first: ["true"], "true" and 1 are
// not a tick.

'use strict';

const MODES = Object.freeze(['notice', 'required']);
const TEXT_MAX = 600;
const USER_AGENT_MAX = 300;
const HOST_MAX = 255;
const IP_MAX = 64;

// One character class, one pass: linear on any input. Tab and new line stay.
const CONTROL_KEEP_LINES_RE = /[\u0000-\u0008\u000b-\u001f\u007f]+/g;
const CONTROL_RE = /[\u0000-\u001f\u007f]+/g;

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * The two columns, from a request or from the row.
 *   → { ok: true, mode: null | 'notice' | 'required', text: null | string }
 *   → { ok: false, reason }                          a sentence for staff
 * mode: null / undefined / '' = off. Any other value must be one of MODES.
 * text: null / undefined / blank = none. Otherwise TEXT (a list or a number
 * is refused), new lines unified, control characters out, trimmed, and at
 * most 600 characters — refused past that, never cut. With a mode the wording
 * is required; with no mode it is kept as written, so turning the mode off
 * and on again does not lose the approved wording.
 */
function normalize(rawMode, rawText) {
  let mode = null;
  if (rawMode !== undefined && rawMode !== null && rawMode !== '') {
    if (typeof rawMode !== 'string' || !MODES.includes(rawMode)) {
      return { ok: false, reason: `Text message consent: the mode must be off, ${MODES.join(' or ')}.` };
    }
    mode = rawMode;
  }
  let text = null;
  if (rawText !== undefined && rawText !== null) {
    if (typeof rawText !== 'string') return { ok: false, reason: 'Text message consent: the wording must be text.' };
    const t = rawText.replace(/\r\n?/g, '\n').replace(CONTROL_KEEP_LINES_RE, ' ').trim();
    if (t.length > TEXT_MAX) return { ok: false, reason: `Text message consent: the wording is longer than ${TEXT_MAX} characters.` };
    text = t === '' ? null : t;
  }
  if (mode !== null && text === null) {
    return { ok: false, reason: 'Text message consent: write the wording the page shows (your attorney approves it), or set the mode to off.' };
  }
  return { ok: true, mode, text };
}

/**
 * What GET /api/book/:slug/config sends as `sms_consent`: the mode and the
 * wording, nothing else — or null for a view with no mode. `consent` is
 * normalize's result (or null).
 */
function forPage(consent) {
  if (!consent || !consent.ok || consent.mode === null) return null;
  return { mode: consent.mode, text: consent.text };
}

/**
 * The `sms_consent` of a booking POST, judged against the view's mode.
 *   → { ok: true, ticked: true | null }       ticked is true for 'required' alone
 *   → { ok: false, code: 'invalid_consent' | 'consent_required' }
 * invalid_consent: a value that is not a boolean (in any mode — a list, text
 * and a number are never a tick). consent_required: the view requires the
 * tick and it is absent or false. With no mode, or 'notice', a boolean is
 * ignored: there is no box to tick, and a page loaded before the mode was
 * turned off still books.
 */
function readTick(mode, raw) {
  const given = raw === undefined ? null : raw;
  if (given !== null && typeof given !== 'boolean') return { ok: false, code: 'invalid_consent' };
  if (mode !== 'required') return { ok: true, ticked: null };
  if (given !== true) return { ok: false, code: 'consent_required' };
  return { ok: true, ticked: true };
}

const clip = (v, max) => {
  if (typeof v !== 'string') return null;
  const s = v.replace(CONTROL_RE, ' ').trim();
  return s === '' ? null : s.slice(0, max);
};

/**
 * The evidence a booking keeps (the snapshot's `consent`, and what the ledger
 * event carries): the wording AS SHOWN, verbatim, and how it was shown.
 *   { mode, text, ticked?, view_id, host, ip, user_agent, at }
 * ticked is present (true) for 'required' alone. host / ip / user_agent are
 * what the request said, clipped; null when it said nothing. `at` is an ISO
 * time (UTC). → null for a view with no mode.
 */
function evidence(consent, { ticked = null, viewId = null, host = null, ip = null, userAgent = null, at = null } = {}) {
  if (!consent || !consent.ok || consent.mode === null) return null;
  const when = at instanceof Date && !Number.isNaN(at.getTime()) ? at : new Date();
  const e = { mode: consent.mode, text: consent.text };
  if (consent.mode === 'required') e.ticked = ticked === true;
  e.view_id = viewId != null ? Number(viewId) : null;
  e.host = clip(host, HOST_MAX);
  e.ip = clip(ip, IP_MAX);
  e.user_agent = clip(userAgent, USER_AGENT_MAX);
  e.at = when.toISOString();
  return e;
}

/** A snapshot's `consent` block, or null when it is not one. */
function blockOf(snap) {
  const c = isPlainObject(snap) ? snap.consent : null;
  if (!isPlainObject(c) || !MODES.includes(c.mode) || typeof c.text !== 'string') return null;
  return c;
}

/**
 * The ONE line a consent block adds to the appointment's log entry, as
 * { key: text } — how the wording was shown, never the address it came from.
 * {} when the snapshot holds none.
 */
function logLine(snap) {
  const c = blockOf(snap);
  if (!c) return {};
  if (c.mode === 'required') {
    return { 'Text consent': c.ticked === true
      ? 'The visitor ticked the consent checkbox on the booking page; the wording shown is kept with the appointment'
      : 'The consent checkbox on the booking page was NOT ticked' };
  }
  return { 'Text consent': 'The consent wording was shown on the booking page (a notice, no checkbox); it is kept with the appointment' };
}

function phoneWords(ten) {
  const d = String(ten == null ? '' : ten).replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
  return /^\d{10}$/.test(d) ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : null;
}

/**
 * What a booker whose number has text messages turned off is told — on the
 * booked screen and in the confirmation email, as text. `smsFrom` is the line
 * a confirmation text would have come from; when it is not a ten-digit number
 * the line says "our office number" and names none.
 */
function textsOffLine(smsFrom) {
  const number = phoneWords(smsFrom);
  return 'Text messages to the phone number for this appointment are turned off, so you will not get reminders by text. '
    + `To turn appointment reminders by text back on, text START to ${number || 'our office number'}.`;
}

module.exports = {
  MODES, TEXT_MAX, USER_AGENT_MAX, HOST_MAX, IP_MAX,
  normalize, forPage, readTick, evidence, blockOf, logLine, textsOffLine, phoneWords,
};
