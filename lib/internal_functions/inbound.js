// lib/internal_functions/inbound.js
//
// inbound_since — "has this person called or texted us since …, and what did
// they say?" Built for a workflow that must not go on writing to somebody who
// already answered (the payment-failed messages, 2026-12-23).
//
// The mark is a phone_event_log id, not a time: every incoming call and text of
// every line is one row there, in the order it reached us, so there is no clock
// or time zone to get wrong. Take the mark by calling with `since` left out.
//
// WHO MAY READ IT: a workflow bypasses line grants, an email it sends must not.
// What was said is given only for lines `for_user` may read (mailboxService),
// and a call's summary only while the call archive would show it to them. Any
// other call or text is still counted and listed, without its content — a
// client who reached another line has reached us.

const fns = {};

const MAX_ITEMS = 25;
const MAX_TEXT = 1000;

// '[' too: request_decision resolves [[…]] tokens in the email this lands in.
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"'[]/g, (c) => `&#${c.charCodeAt(0)};`);
const digits = (v) => String(v == null ? '' : v).replace(/\D/g, '').slice(-10);

/** call id → the summary the call archive would show a non-admin. */
async function summariesOf(db, eventIds) {
  const out = new Map();
  if (!eventIds.length) return out;
  const [rows] = await db.query(
    `SELECT t.phone_event_id, t.summary_text
       FROM comms_transcripts t
       JOIN comms_media m ON m.id = t.media_id
       LEFT JOIN comms_summaries s ON s.transcript_id = t.id
      WHERE t.phone_event_id IN (?) AND t.summary_text IS NOT NULL
        AND t.state IN ('transcribed', 'summarized')
        AND m.restricted = 0 AND m.purged_at IS NULL
        AND (s.state IS NULL OR s.state <> 'skipped')
      ORDER BY t.id`,
    [eventIds]
  );
  for (const r of rows) out.set(Number(r.phone_event_id), String(r.summary_text));
  return out;
}

fns.inbound_since = async (params, db) => {
  const blank = params.since === undefined || params.since === null || params.since === '';
  const [[{ top }]] = await db.query('SELECT COALESCE(MAX(id), 0) AS top FROM phone_event_log');
  if (blank) return { success: true, output: { count: 0, last_id: Number(top), html: '' } };

  const since = Number(params.since);
  if (!Number.isInteger(since) || since < 0) throw new Error(`inbound_since: since must be the last_id of an earlier call (got ${JSON.stringify(params.since)})`);
  const phone = digits(params.phone);
  // No usable number = nobody to look for; the emails and the Clio check still stand.
  if (phone.length !== 10) return { success: true, output: { count: 0, last_id: since, html: '' } };

  // The number given, and every other number its owner has with us today.
  const [own] = await db.query(
    `SELECT DISTINCT b.phone FROM contact_phones a
       JOIN contact_phones b ON b.contact_id = a.contact_id AND b.end_date IS NULL
      WHERE a.phone = ? AND a.end_date IS NULL`, [phone]);
  const phones = [...new Set([phone, ...own.map((r) => String(r.phone))])];
  const [rows] = await db.query(
    `SELECT id, event_type, body, line_number, raw_extra, processed_at
       FROM phone_event_log
      WHERE direction = 'incoming' AND suppressed = 0 AND id > ? AND other_party IN (?)
      ORDER BY id`, [since, phones]);
  if (!rows.length) return { success: true, output: { count: 0, last_id: since, html: '' } };

  // lazy require (convention)
  const { DateTime } = require('luxon');
  const { FIRM_TZ } = require('../../services/timezoneService');
  const forUser = Number(params.for_user);
  const readable = Number.isInteger(forUser) && forUser > 0
    ? new Set((await require('../../services/mailboxService').listReadable(db, forUser, 'phone_line')).map((l) => String(l.phone_number)))
    : new Set();
  const [lines] = await db.query('SELECT phone_number, display_name FROM phone_lines');
  const nameOf = new Map(lines.map((l) => [String(l.phone_number), l.display_name]));
  const shown = rows.slice(-MAX_ITEMS);
  const summaries = await summariesOf(db, shown.filter((r) => r.event_type === 'call' && readable.has(String(r.line_number))).map((r) => r.id));

  const items = shown.map((r) => {
    let x = r.raw_extra;
    if (typeof x === 'string') { try { x = JSON.parse(x); } catch (_) { x = null; } }
    x = x || {};
    const at = (v) => { const d = v ? new Date(v) : null; return d && !Number.isNaN(d.getTime()) ? d : null; };
    const start = at(x.started_at), end = at(x.ended_at);
    const when = DateTime.fromJSDate(start || at(x.ts) || new Date(r.processed_at)).setZone(FIRM_TZ).toFormat("ccc LLL d 'at' h:mm a");
    const line = String(r.line_number);
    const to = nameOf.get(line) ? `the ${nameOf.get(line)} line` : line;
    const isCall = r.event_type === 'call';
    const missed = isCall && ['no-answer', 'missed'].includes(String(x.provider_status || '').toLowerCase());
    const mins = isCall && !missed && start && end && end > start ? Math.max(1, Math.round((end - start) / 60000)) : null;
    const head = `${when} — ${isCall ? (missed ? 'missed call' : 'call') : 'text'} to ${to}${mins ? `, about ${mins} min` : ''}`;
    let said;
    if (!readable.has(line)) said = 'What was said is not shown: that line is not shared with you.';
    else if (!isCall) said = String(r.body || '').trim() || '(no words: a picture or an attachment)';
    else said = summaries.get(Number(r.id)) || (missed ? '' : 'No summary of this call yet.');
    if (said.length > MAX_TEXT) said = said.slice(0, MAX_TEXT) + '…';
    return `<li><b>${esc(head)}</b>${said ? `<br>${esc(said).replace(/\r?\n/g, '<br>')}` : ''}</li>`;
  });
  const more = rows.length - shown.length;
  return {
    success: true,
    output: {
      count: rows.length,
      last_id: Number(rows[rows.length - 1].id),
      html: `<ul>${more > 0 ? `<li>(${more} earlier not listed)</li>` : ''}${items.join('')}</ul>`,
    },
  };
};

fns.inbound_since.__meta = {
  category: 'log',
  workflowOnly: true, // it only answers; a sequence cannot read an answer
  description: 'Has this person called or texted us since a mark, and what did they say? Leave since blank to take the mark (output.last_id); pass it back later to get count, last_id and html (a safe list of their calls and texts, a call as its AI summary). Looks at every firm line and at every current number of the contact that owns the phone.',
  params: [
    { name: 'phone', type: 'string', required: false, placeholderAllowed: true,
      description: 'Their phone number, any format. Not a 10-digit number: nothing is found.' },
    { name: 'since', type: 'string', required: false, placeholderAllowed: true,
      description: 'The last_id of an earlier call. Blank = only take the mark: count is 0.' },
    { name: 'for_user', type: 'integer', required: false, placeholderAllowed: true,
      description: 'User id of the person who will read html. What was said is given only for phone lines they may read; other calls and texts are listed without it. Blank = never given.' },
  ],
  example: { phone: '{{phone}}', since: '{{inboundMark}}', for_user: 5 },
};

module.exports = fns;
