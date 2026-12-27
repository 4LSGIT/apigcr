// lib/apptIcs.js
//
/**
 * "Add to calendar" for one appointment: the .ics file (RFC 5545) and the
 * Google Calendar link, built on the SERVER so the time is right.
 *
 * appts.appt_date is FIRM-LOCAL NAIVE. The caller hands in that wall-clock
 * string and the firm's zone (lib/firmTime firmTz(), asked per call — this
 * file names no zone and reads none); the file carries UTC instants
 * (DTSTART / DTEND ending in Z), which every calendar reads the same way
 * wherever its owner is.
 *
 *   event({ start, lengthMin, zone }) → { startUtc, endUtc } | null
 *   build({ uid, start, lengthMin, zone, summary, description?, location?, url?, now? })
 *                                      → the file's text (CRLF lines) | null
 *   googleUrl({ start, lengthMin, zone, summary, description?, location? })
 *                                      → https://calendar.google.com/… | null
 *   uidFor(seed)                       → a stable opaque UID for the same seed
 *   send(res, text)                    → answers with the file
 *
 * null = no event can be made (a start that is not 'YYYY-MM-DD HH:mm' in the
 * zone, a length that is not 1–1440 minutes). Never a guess.
 *
 * WHAT GOES IN THE FILE is the caller's to decide, and the rule is the page's:
 * nothing about the client that the page asking for it does not already show
 * that client. This file adds no attendee, no organizer and no contact field.
 *
 * Text values are escaped per RFC 5545 §3.3.11 (backslash, semicolon, comma,
 * newline); other control characters are dropped, so staff-authored text (a
 * view's title) cannot start a new property. Lines are folded at 75 OCTETS,
 * never inside a UTF-8 sequence, and end in CRLF.
 */
'use strict';

const crypto = require('crypto');
const { DateTime } = require('luxon');

const START_FORMAT = 'yyyy-MM-dd HH:mm';
const START_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/;
const UTC_FORMAT = "yyyyMMdd'T'HHmmss'Z'";
const MAX_LENGTH_MIN = 24 * 60;
const FOLD_OCTETS = 75;
const MIME = 'text/calendar; charset=utf-8';
const FILE_NAME = 'appointment.ics';

/** The appointment's two instants in UTC, or null. */
function event({ start, lengthMin, zone } = {}) {
  if (typeof start !== 'string' || !START_RE.test(start)) return null;
  if (typeof zone !== 'string' || !zone) return null;
  const len = Number(lengthMin);
  if (!Number.isInteger(len) || len < 1 || len > MAX_LENGTH_MIN) return null;
  const begin = DateTime.fromFormat(start, START_FORMAT, { zone });
  if (!begin.isValid) return null;
  return {
    startUtc: begin.toUTC().toFormat(UTC_FORMAT),
    endUtc:   begin.plus({ minutes: len }).toUTC().toFormat(UTC_FORMAT),
  };
}

/** A TEXT value, escaped (RFC 5545 §3.3.11). */
function escapeText(v) {
  return String(v == null ? '' : v)
    .replace(/\r\n|\r|\n/g, '\n')
    .replace(/[\u0000-\u0009\u000B-\u001F\u007F]/g, '')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\n/g, '\\n');
}

/** One content line folded at 75 octets; a continuation starts with a space. */
function fold(line) {
  const out = [];
  let piece = '';
  let octets = 0;
  let limit = FOLD_OCTETS;
  for (const ch of line) {                       // by code point: never splits a UTF-8 sequence
    const n = Buffer.byteLength(ch, 'utf8');
    if (octets + n > limit) {
      out.push(piece);
      piece = '';
      octets = 0;
      limit = FOLD_OCTETS - 1;                   // the leading space counts
    }
    piece += ch;
    octets += n;
  }
  out.push(piece);
  return out.join('\r\n ');
}

/** A stable opaque UID: the same seed gives the same event in a calendar. */
function uidFor(seed) {
  return crypto.createHash('sha256').update('appt-ics:' + String(seed)).digest('hex').slice(0, 32);
}

const has = (v) => v != null && String(v).trim() !== '';

/** The .ics text, or null when no event can be made. */
function build({ uid, start, lengthMin, zone, summary, description, location, url, now } = {}) {
  const ev = event({ start, lengthMin, zone });
  if (!ev || !has(uid)) return null;
  const stamp = (now ? DateTime.fromJSDate(now) : DateTime.now()).toUTC().toFormat(UTC_FORMAT);
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//YisraCase//Appointments//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    'UID:' + escapeText(uid),
    'DTSTAMP:' + stamp,
    'DTSTART:' + ev.startUtc,
    'DTEND:' + ev.endUtc,
    'SUMMARY:' + escapeText(has(summary) ? String(summary).trim() : 'Appointment'),
  ];
  if (has(description)) lines.push('DESCRIPTION:' + escapeText(String(description).trim()));
  if (has(location))    lines.push('LOCATION:' + escapeText(String(location).trim()));
  // URL is a URI value, not TEXT: written as it is, and only an http(s)
  // address with no character that could end the line or the value.
  // (`$` alone would pass a trailing newline, so whitespace is refused first.)
  if (typeof url === 'string' && !/\s/.test(url) && /^https?:\/\/[^"<>\\]+$/i.test(url)) lines.push('URL:' + url);
  lines.push('END:VEVENT', 'END:VCALENDAR');
  return lines.map(fold).join('\r\n') + '\r\n';
}

/** Google Calendar's "new event" link for the same appointment, or null. */
function googleUrl({ start, lengthMin, zone, summary, description, location } = {}) {
  const ev = event({ start, lengthMin, zone });
  if (!ev) return null;
  const q = new URLSearchParams({
    action: 'TEMPLATE',
    text:   has(summary) ? String(summary).trim() : 'Appointment',
    dates:  ev.startUtc + '/' + ev.endUtc,
  });
  if (has(description)) q.set('details', String(description).trim());
  if (has(location))    q.set('location', String(location).trim());
  return 'https://calendar.google.com/calendar/render?' + q.toString();
}

/** What a booking platform is called on the client's pages (public/manage.html platformLabel). */
function platformLabel(p) {
  return { telephone: 'Phone call', Zoom: 'Zoom', 'in-person': 'In person' }[p] || '';
}

/**
 * Answer with the file. The type is OURS and fixed, never the caller's; the
 * name is fixed; nosniff + attachment, as the documents raw route serves
 * bytes (routes/api.documents.js). no-store: the answer is one appointment's.
 */
function send(res, text) {
  const body = Buffer.from(text, 'utf8');
  res.setHeader('Content-Type', MIME);
  res.setHeader('Content-Disposition', `attachment; filename="${FILE_NAME}"`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Content-Length', String(body.length));
  res.status(200).end(body);
}

module.exports = { event, build, googleUrl, uidFor, platformLabel, escapeText, fold, send, MIME, FILE_NAME };
