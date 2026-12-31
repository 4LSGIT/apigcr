// lib/alertReport.js
//
// The TEXT of a firm's system alerts, as it is mailed to the platform operator.
// Two mails are built here and nothing is sent here:
//
//   operatorMail(row, who)   ONE alert, sent by a superuser's own act
//                            (routes/admin.systemAlerts.js, tenancy E1)
//   autoMail(rows, total)    up to AUTO_MAX_ALERTS alerts in one notice, sent by
//                            the firm's sweep while its setting
//                            alert_auto_send_to_operator is on
//                            (lib/alerting.js _autoSendToOperator, tenancy E2)
//
// It also names the lock the two sends share (SEND_LOCK).
//
// Both are built in the SENDING firm's context, from rows of its own
// system_alerts, and are plain text: the mail service escapes it into HTML.
// The same fact lines, title, message and context for both; the automatic
// notice holds less of each alert (AUTO_MESSAGE_MAX, AUTO_CONTEXT_MAX) and is
// held to AUTO_BODY_MAX_BYTES as a whole.
//
// WHAT autoMail LEAVES OUT IS NOT SENT, AND IS SAID. An alert whose text does
// not fit the notice is not in it at all: autoMail answers `ids`, the alerts
// that ARE in the text, and only those may be recorded as sent. The rest are
// counted in the notice ("More waiting") and follow in a later one.
'use strict';

const appBuild = require('./appBuild');

// ONE LOCK FOR BOTH SENDS: the name (per database, lib/dbLock.js) under which an alert's read, mail and stamp run —
// the sweep's automatic notice and a superuser's own send take it without waiting, so one alert is not mailed by both.
const SEND_LOCK = require('./dbLock').literalExpr('alert_auto_send');

const SUBJECT_TITLE_MAX = 120;
const MESSAGE_MAX = 32 * 1024;      // characters of one alert's message in the mail a person sends
const CONTEXT_MAX = 16 * 1024;      // characters of its context JSON there

const AUTO_MAX_ALERTS = 20;                 // alerts in one automatic notice
const AUTO_WINDOW_HOURS = 24;               // an alert older than this is never sent automatically
const AUTO_MESSAGE_MAX = 4000;              // characters of one alert's message in the automatic notice
const AUTO_CONTEXT_MAX = 2000;              // characters of its context JSON there
const AUTO_TITLE_MAX = 1000;                // the column holds 500; a bound all the same
const AUTO_BODY_MAX_BYTES = 120 * 1024;     // the automatic notice's text, in UTF-8 bytes
const AUTO_HEAD_RESERVE_BYTES = 2048;       // of those, kept for the lines above the alerts

// `text` cut to `max` characters, with a line saying how much was left out.
function bounded(text, max) {
  const s = String(text);
  if (s.length <= max) return s;
  return `${s.slice(0, max)}\n… [truncated: the first ${max} of ${s.length} characters]`;
}

// A DATETIME as mysql2 hands it (a Date on a UTC pool) → `YYYY-MM-DD HH:MM:SS UTC`; anything else as text.
function when(v) {
  if (v == null) return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : `${v.toISOString().slice(0, 19).replace('T', ' ')} UTC`;
  return String(v);
}

const buildLine = () => `${appBuild.build}${appBuild.commit ? ` (commit ${String(appBuild.commit).slice(0, 12)})` : ''}`;

// The context column as indented JSON ('' when there is none); text that is not JSON as it stands.
function contextText(row) {
  if (row.context == null || row.context === '') return '';
  try { return JSON.stringify(typeof row.context === 'string' ? JSON.parse(row.context) : row.context, null, 2); }
  catch (_) { return String(row.context); }
}

// The alert's own facts, in the mail's order. `seen`: the group's alert_state row, or null.
function alertFacts(row, seen) {
  return [
    ['Alert', `#${row.id}`],
    ['Severity', row.severity],
    ['Source', row.source],
    ['Kind', row.kind],
    ['Group', row.group_key],
    ['Created', when(row.created_at)],
    ['First seen', seen ? when(seen.first_seen) : null],
    ['Last seen', seen ? when(seen.last_seen) : null],
    ['Occurrences', seen && seen.occurrence_count != null ? String(seen.occurrence_count) : null],
  ];
}

const factLines = (facts) => facts.filter(([, v]) => v != null && v !== '').map(([k, v]) => `${k}: ${v}`);

// Title, message and context, each under its own rule.
function alertSections(row, { titleMax = null, messageMax, contextMax }) {
  const title = String(row.title == null ? '' : row.title);
  const ctx = contextText(row);
  return [
    '--- title ---',
    titleMax == null ? title : bounded(title, titleMax),
    '',
    '--- message ---',
    row.message == null || row.message === '' ? '(none)' : bounded(row.message, messageMax),
    '',
    '--- context ---',
    ctx ? bounded(ctx, contextMax) : '(none)',
  ];
}

// The mail for one alert row, sent by a person: subject and plain text.
function operatorMail(row, { seen, senderName, senderId }) {
  // One line, and no control character: a subject is a mail HEADER, and the title is whatever raised the alert.
  const oneLine = String(row.title == null ? '' : row.title).replace(/\s+/g, ' ').replace(/[\x00-\x1f\x7f]/g, '').trim();
  const title = oneLine.length > SUBJECT_TITLE_MAX ? `${oneLine.slice(0, SUBJECT_TITLE_MAX - 1)}…` : oneLine;
  const facts = [
    ['Sent by', `${senderName} (user ${senderId})`],
    ...alertFacts(row, seen),
    ['App build', buildLine()],
  ];
  const text = [
    "A superuser of this firm sent this alert from the firm's own System Alerts to the platform operator.",
    '',
    ...factLines(facts),
    '',
    ...alertSections(row, { messageMax: MESSAGE_MAX, contextMax: CONTEXT_MAX }),
  ].join('\n');
  return { subject: `[YisraCase] Alert report: ${title || `alert #${row.id}`}`, text };
}

// The automatic notice. `rows`: the alerts to send, oldest first, each with its
// group's first_seen / last_seen / occurrence_count beside its own columns (a
// LEFT JOIN: null where the group has no state row). `total`: how many alerts
// are waiting in all, these included. Answers { subject, text, ids, waiting }:
// `ids` are the alerts whose text is in the notice — at most AUTO_MAX_ALERTS,
// and fewer when the next one would take the text past AUTO_BODY_MAX_BYTES —
// and `waiting` how many are not. The first alert is always in.
function autoMail(rows, total) {
  const blocks = [];
  const ids = [];
  let bytes = 0;
  for (const row of rows.slice(0, AUTO_MAX_ALERTS)) {
    const block = [
      ...factLines(alertFacts(row, row)),
      '',
      ...alertSections(row, { titleMax: AUTO_TITLE_MAX, messageMax: AUTO_MESSAGE_MAX, contextMax: AUTO_CONTEXT_MAX }),
    ].join('\n');
    const size = Buffer.byteLength(block, 'utf8') + 64;   // and its heading line
    if (ids.length > 0 && bytes + size > AUTO_BODY_MAX_BYTES - AUTO_HEAD_RESERVE_BYTES) break;
    bytes += size;
    blocks.push(block);
    ids.push(row.id);
  }
  const n = ids.length;
  const offered = Math.min(rows.length, AUTO_MAX_ALERTS);
  const waiting = Math.max(Number(total) || 0, rows.length) - n;
  const text = [
    'This firm has automatic sending switched on (its setting alert_auto_send_to_operator): the text of its error and critical alerts is sent to the platform operator without anyone asking. Nobody pressed Send.',
    '',
    `Alerts in this notice: ${n}`,
    ...(waiting > 0 ? [`More waiting: ${waiting} (not in this notice and not marked as sent; they follow in later notices, at most ${AUTO_MAX_ALERTS} in each)`] : []),
    ...(n < offered ? [`[truncated: ${offered - n} alert(s) did not fit in ${AUTO_BODY_MAX_BYTES / 1024} KB and were left out whole]`] : []),
    `App build: ${buildLine()}`,
    ...blocks.flatMap((block, i) => ['', `=== ${i + 1} of ${n}: alert #${ids[i]} ===`, block]),
  ].join('\n');
  return { subject: `[YisraCase] Alert report (automatic): ${n} alert(s)`, text, ids, waiting };
}

module.exports = {
  bounded, when, operatorMail, autoMail, SEND_LOCK,
  SUBJECT_TITLE_MAX, MESSAGE_MAX, CONTEXT_MAX,
  AUTO_MAX_ALERTS, AUTO_WINDOW_HOURS, AUTO_MESSAGE_MAX, AUTO_CONTEXT_MAX, AUTO_TITLE_MAX, AUTO_BODY_MAX_BYTES,
};
