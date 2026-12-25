// services/courtDocDigestService.js
//
/**
 * Court document filing — the daily review email (court-docs S3a).
 *
 * One email to ONE person (app_settings court_docs_reviewer, a users.user id)
 * saying what the filing sweep (services/courtDocFilingService.js) did, or
 * would do, and what is waiting for a person.
 *
 *   REPORT mode  court_docs_filing_enabled is not exactly '1'. Nothing is ever
 *                filed in that state, so the email is a dry-run sweep's own
 *                results: "this is what the sweep would do". court_doc_files is
 *                not read (a dry run writes no row). A sweep evaluates at most
 *                100 files, so the email PAGES through the folder — up to 5
 *                sweeps, each told to skip what the ones before reported —
 *                and says so when files are still left after that.
 *   LIVE mode    the switch is '1'. The email is read from court_doc_files —
 *                what was filed in the 24 hours before `now`, and everything
 *                still waiting. No sweep is run here: the sweep is its own job.
 *
 * build() renders; send() builds and mails. Nothing here writes to the
 * database or touches storage (a report-mode sweep is a dry run).
 *
 * EVERY value that reaches the HTML goes through esc(): file names and docket
 * text come from outside the firm.
 *
 * `deps` (tests): { sweep, sendEmail, settings, lookupUser, fromAddress } —
 * each defaults to the real module, required lazily (convention).
 */

'use strict';

const KEY_REVIEWER = 'court_docs_reviewer';
const KEY_ENABLED = 'court_docs_filing_enabled';
const KEY_INBOX = 'court_docs_inbox_path';

const WINDOW_MS = 24 * 60 * 60 * 1000;
// A reviewer has to be able to see every file: the cap only keeps a runaway folder from
// producing an email too large to open (Gmail clips a message near 100 KB).
const SECTION_CAP = 300;
const DEFAULT_LIMIT = 100;
const REPORT_PAGES = 5;
// A page of 100 took ~5 min on the real folder (2026-12-25: a download and a parse per
// file). No further page starts after this long, so a run ends well inside the 15 min
// after which routes/process_jobs takes a running job for stuck.
// The first live run read 124 files in the 4 min this used to be and left ~19 unread.
const REPORT_BUDGET_MS = 8 * 60 * 1000;
const CUT_SHORT = 'There are more files in the folder than this email covers.';
const ROW_MAX = 2000;
const DETAIL_SHOWN = 200;

const ESCALATE = Object.freeze(['no_case', 'no_case_folder']);

// "Needs a person — other": the reasons in the order they are listed, each
// with its one-line explanation. `moving` is a status, shown as a reason.
const OTHER = Object.freeze([
  ['key_taken', 'A different file is already filed for this docket entry. Compare the two and keep the right one.'],
  ['name_taken', 'A file with this name is already in the case\'s Docket folder.'],
  ['docket_folder_ambiguous', 'The case folder has more than one Docket folder (or too many folders to read), so none was picked.'],
  ['mixed', 'The PDF holds pages of more than one court document.'],
  ['too_large', 'The file is larger than the sweep reads (40 MB).'],
  ['no_notice', 'No notice of electronic filing has been matched to it yet, so it has no title. This is retried automatically.'],
  ['no_creditor', 'A proof of claim whose creditor could not be read, so it has no name. This is retried automatically.'],
  ['parse_failed', 'The PDF could not be read. This is retried automatically.'],
  ['storage_error', 'The file storage did not answer, or refused. This is retried automatically.'],
  ['move_unconfirmed', 'A move was started and could not be confirmed. This is retried automatically.'],
  ['moving', 'A move was started and has not been confirmed yet. The next sweep settles it.'],
]);
const OTHER_TEXT = new Map(OTHER);
const UNKNOWN_TEXT = 'The sweep recorded a reason this email has no explanation for.';

const SQL = Object.freeze({
  // Filed and duplicate rows inside the window (UTC, as the pool is), every
  // row still in review, every row still moving. A duplicate has no filed_at
  // (courtDocFilingService writes that only when it files): its moment is
  // last_seen_at, set when the copy was moved aside and never touched after.
  live:
    `SELECT id, original_name, status, reason, detail, docket_key, filed_name, to_path, filed_at, last_seen_at
       FROM court_doc_files
      WHERE (status = 'filed' AND filed_at >= ? AND filed_at <= ?)
         OR (status = 'duplicate' AND last_seen_at >= ? AND last_seen_at <= ?)
         OR status IN ('review', 'moving')
      ORDER BY id
      LIMIT ${ROW_MAX}`,
  // an active staff user with an address (services/docsReviewerService's test)
  user:
    "SELECT user, user_name, email FROM users WHERE user = ? AND user_auth LIKE 'authorized%' LIMIT 1",
});

// ─────────────────────────────────────────────────────────────
// Pure helpers
// ─────────────────────────────────────────────────────────────

/** Text made safe for HTML, element content and attribute values alike. */
function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** A Date as a UTC DATETIME literal — the pool runs UTC. */
function utcSql(date) {
  return new Date(date).toISOString().slice(0, 19).replace('T', ' ');
}

/** A DATETIME as mysql2 returns it (a Date) or as UTC text → epoch ms; NaN when unreadable. */
function utcMs(v) {
  if (v instanceof Date) return v.getTime();
  if (typeof v !== 'string' || !v) return NaN;
  return Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(v) ? v : `${v.replace(' ', 'T')}Z`);
}

/** Was this instant in the 24 hours before `nowMs` (now itself included, exactly 24 hours ago not)? */
function inWindow(v, nowMs) {
  const ms = utcMs(v);
  if (!Number.isFinite(ms)) return false;
  return ms > nowMs - WINDOW_MS && ms <= nowMs;
}

/** '/A/B/Case/Docket/file.pdf' → 'Case / Docket': the folder a file went to, and that folder's parent. */
function destFolder(toPath) {
  const parts = String(toPath == null ? '' : toPath).split('/').filter(Boolean);
  parts.pop();                                   // the file name
  return parts.slice(-2).join(' / ');
}

function clip(s, n) {
  const v = String(s == null ? '' : s);
  return v.length > n ? `${v.slice(0, n - 1)}…` : v;
}

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

// ─────────────────────────────────────────────────────────────
// Items: one shape for a sweep result and for a court_doc_files row
// ─────────────────────────────────────────────────────────────

function fromSweep(r) {
  const kind = r.action === 'file' ? 'file' : r.action === 'duplicate' ? 'duplicate' : 'review';
  return {
    kind, reason: kind === 'review' ? String(r.reason || 'unknown') : null,
    name: r.name, docketKey: r.docketKey || null, detail: r.detail || null,
    filedName: r.filedName || null, toPath: r.toPath || null,
    proposedName: r.proposedName || null,
  };
}

/** A court_doc_files row as an item, or null when it is not this email's (a filing outside the window). */
function fromRow(r, nowMs) {
  let kind;
  if (r.status === 'filed' || r.status === 'duplicate') {
    if (!inWindow(r.status === 'filed' ? r.filed_at : r.last_seen_at, nowMs)) return null;
    kind = r.status === 'filed' ? 'file' : 'duplicate';
  } else if (r.status === 'review' || r.status === 'moving') {
    kind = 'review';
  } else {
    return null;
  }
  return {
    kind, reason: kind === 'review' ? (r.status === 'moving' ? 'moving' : String(r.reason || 'unknown')) : null,
    name: r.original_name, docketKey: r.docket_key || null, detail: r.detail || null,
    filedName: r.filed_name || null, toPath: r.to_path || null,
    // a named_unfiled row keeps the name it was PROPOSED in filed_name (nothing was renamed)
    proposedName: kind === 'review' && r.reason === 'named_unfiled' ? (r.filed_name || null) : null,
  };
}

/** Items → the sections' rows. */
function route(items) {
  const s = { escalate: [], other: [], empty: [], named: [], noStamp: [], filed: [], duplicates: [] };
  for (const it of items) {
    if (it.kind === 'file') s.filed.push(it);
    else if (it.kind === 'duplicate') s.duplicates.push(it);
    else if (ESCALATE.includes(it.reason)) s.escalate.push(it);
    else if (it.reason === 'empty_file') s.empty.push(it);
    else if (it.reason === 'named_unfiled') s.named.push(it);
    else if (it.reason === 'no_stamp') s.noStamp.push(it);
    else s.other.push(it);
  }
  // "other" is listed by reason, in OTHER's order; a reason this file does not know goes last
  const rank = (it) => { const i = OTHER.findIndex(([k]) => k === it.reason); return i === -1 ? OTHER.length : i; };
  s.other = s.other.map((it, i) => [it, i]).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map(([it]) => it);
  return s;
}

// ─────────────────────────────────────────────────────────────
// Rendering. A section is { title, note?, lines: [{ group?, main, sub? }], more }
// in plain text; the HTML is made from the same lines, every one escaped.
// ─────────────────────────────────────────────────────────────

const label = (it) => `${it.name || '(no name)'} — ${it.docketKey || 'no docket number read'}`;

function capped(rows, toLine, budget = SECTION_CAP) {
  const shown = rows.slice(0, Math.max(0, budget));
  return { lines: shown.map(toLine), more: rows.length - shown.length };
}

function sectionsOf(s, mode) {
  const out = [];
  if (s.escalate.length) {
    const c = capped(s.escalate, (it) => ({
      main: label(it),
      sub: it.reason === 'no_case' ? 'No case in YisraCase has this case number.'
        : it.detail ? `${clip(it.detail, DETAIL_SHOWN)}.` : 'The case has no folder on record.',
    }));
    out.push({
      title: 'Needs a person — no case or no case folder',
      note: 'A case or a case folder is never created automatically. Once it exists, the sweep files these by itself.',
      ...c,
    });
  }
  if (s.other.length) {
    let last = null;
    const c = capped(s.other, (it) => {
      const line = { main: label(it) };
      if (it.reason !== last) {
        last = it.reason;
        line.group = `${it.reason}: ${OTHER_TEXT.get(it.reason) || UNKNOWN_TEXT}`;
      }
      if (it.detail) line.sub = clip(it.detail, DETAIL_SHOWN);
      return line;
    });
    out.push({ title: 'Needs a person — other', ...c });
  }
  if (s.empty.length) {
    out.push({
      title: 'Empty downloads',
      note: 'These files hold nothing. Download these again.',
      ...capped(s.empty, (it) => ({ main: label(it) })),
    });
  }
  if (s.named.length) {
    out.push({
      title: 'Named, not filed — no destination yet',
      note: 'These carry no court filing stamp. Each was read and given the name below; nothing was renamed or moved.',
      ...capped(s.named, (it) => ({
        main: `${it.name || '(no name)'} → ${it.proposedName || '(no name)'}`,
        ...(it.detail ? { sub: clip(it.detail, DETAIL_SHOWN) } : {}),
      })),
    });
  }
  if (s.noStamp.length) {
    out.push({
      title: 'No court stamp',
      note: `${plural(s.noStamp.length, 'file has', 'files have')} no court filing stamp, so the sweep cannot tell what ${s.noStamp.length === 1 ? 'it is' : 'they are'}.`,
      ...capped(s.noStamp, (it) => ({
        main: it.name || '(no name)',
        ...(it.detail ? { sub: clip(it.detail, DETAIL_SHOWN) } : {}),
      })),
    });
  }
  if (s.filed.length || s.duplicates.length) {
    const f = capped(s.filed, (it) => ({
      main: label(it),
      sub: `${mode === 'report' ? 'would be named' : 'named'} ${it.filedName || '(no name)'} — in ${destFolder(it.toPath) || '(no folder)'}`,
    }));
    const d = capped(s.duplicates, (it) => ({
      main: label(it),
      sub: mode === 'report' ? 'already filed — would be moved to Already filed' : 'already filed — moved to Already filed',
    }), SECTION_CAP - f.lines.length);
    out.push({ title: mode === 'report' ? 'Would be filed' : 'Filed', lines: [...f.lines, ...d.lines], more: f.more + d.more });
  }
  return out;
}

const moreLine = (n) => `…and ${n} more`;

function renderText(first, notes, sections) {
  const out = [first, ...notes];
  for (const sec of sections) {
    out.push('', sec.title.toUpperCase());
    if (sec.note) out.push(sec.note);
    for (const l of sec.lines) {
      if (l.group) out.push('', l.group);
      out.push(`- ${l.main}${l.sub ? `\n    ${l.sub}` : ''}`);
    }
    if (sec.more > 0) out.push(moreLine(sec.more));
  }
  return out.join('\n');
}

function renderHtml(first, notes, sections) {
  const P = 'margin:4px 0;font-size:13px;color:#6b7280;';
  const parts = [
    '<div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#1f2937;max-width:760px;margin:0 auto;padding:4px;">',
    '<h2 style="margin:0 0 6px;font-size:20px;color:#0f172a;">Court documents</h2>',
    `<p style="margin:0 0 8px;font-size:15px;"><strong>${esc(first)}</strong></p>`,
    ...notes.map((n) => `<p style="${P}">${esc(n)}</p>`),
  ];
  for (const sec of sections) {
    parts.push(`<h3 style="font-size:15px;margin:20px 0 2px;color:#111827;border-left:4px solid #9ca3af;padding-left:8px;">${esc(sec.title)}</h3>`);
    if (sec.note) parts.push(`<p style="${P}">${esc(sec.note)}</p>`);
    let open = false;
    const close = () => { if (open) { parts.push('</ul>'); open = false; } };
    for (const l of sec.lines) {
      if (l.group) { close(); parts.push(`<p style="margin:10px 0 2px;font-size:13px;color:#374151;">${esc(l.group)}</p>`); }
      if (!open) { parts.push('<ul style="margin:4px 0 8px;padding-left:20px;font-size:13px;">'); open = true; }
      parts.push(`<li style="margin:3px 0;">${esc(l.main)}${l.sub ? `<br><span style="color:#6b7280;">${esc(l.sub)}</span>` : ''}</li>`);
    }
    close();
    if (sec.more > 0) parts.push(`<p style="${P}">${esc(moreLine(sec.more))}</p>`);
  }
  parts.push('</div>');
  return parts.join('');
}

// ─────────────────────────────────────────────────────────────
// Dependencies (each real module required lazily — convention)
// ─────────────────────────────────────────────────────────────

function _deps(deps = {}) {
  return {
    sweep: deps.sweep || ((db, o) => require('./courtDocFilingService').sweep(db, o)),   // lazy require (convention)
    clock: deps.clock || (() => Date.now()),
    emailService: deps.emailService || require('./emailService'),   // lazy require (convention): _deps runs inside build
    settings: deps.settings || require('./settingsService'),   // lazy require (convention): _deps runs inside build
    lookupUser: deps.lookupUser || (async (db, id) => {
      const [[u]] = await db.query(SQL.user, [id]);
      if (!u || !u.email || !String(u.email).includes('@')) return null;
      return { user_id: Number(u.user), email: String(u.email).trim() };
    }),
    // the automation sender, as lib/internal_functions/court.js court_activity_summary resolves it
    fromAddress: deps.fromAddress || (() => {
      const { cfg } = require('../lib/firmConfig');                 // lazy require (convention)
      const { implicitOnly } = require('../lib/tenantDefaults');    // lazy require (convention)
      return cfg('email_automations') || implicitOnly('automations@4lsg.com', 'email_automations');
    }),
  };
}

// ─────────────────────────────────────────────────────────────
// build / send
// ─────────────────────────────────────────────────────────────

async function compose(db, { now = new Date(), limit = DEFAULT_LIMIT } = {}, d) {
  const no = (reason) => ({ out: { ok: false, reason }, reviewer: null });

  // 1. who it goes to — before anything else runs
  const id = parseInt(String((await d.settings.getSetting(db, KEY_REVIEWER)) ?? '').trim(), 10);
  if (!Number.isInteger(id) || id <= 0) return no('no_reviewer');
  const reviewer = await d.lookupUser(db, id);
  if (!reviewer || !reviewer.email) return no('no_reviewer');

  // 2. the folder: without one the sweep does nothing, and there is nothing to say
  const inbox = String((await d.settings.getSetting(db, KEY_INBOX)) ?? '').trim();
  if (!inbox) return no('no_inbox_path');

  const mode = (await d.settings.getSetting(db, KEY_ENABLED)) === '1' ? 'live' : 'report';
  const nowMs = new Date(now).getTime();
  const notes = [];
  let items;

  if (mode === 'report') {
    // A dry run records nothing, so a second one would report the same files:
    // each further page is told to skip what the pages before it reported.
    const results = [];
    const reported = [];
    let cut = false;
    const startedMs = d.clock();
    for (let page = 0; page < REPORT_PAGES; page++) {
      // the sweep starts no file past the budget either: a page of slow reads ends with more: true
      const res = await d.sweep(db, { dryRun: true, limit, now, deadlineMs: startedMs + REPORT_BUDGET_MS, ...(page ? { skip: [...reported] } : {}) });
      if (page === 0) {
        if (!res || res.ok !== true) return no((res && res.reason) || 'sweep_failed');   // no_inbox_path is the sweep's own answer
        if (res.skipped) return no(`sweep_${res.skipped}`);                              // another sweep holds the lock
      } else if (!res || res.ok !== true || res.skipped) {
        cut = true;                                // a later page that could not run: what was read is still true
        break;
      }
      const got = res.results || [];
      const before = reported.length;
      for (const r of got) {
        results.push(r);
        if (r && typeof r.externalId === 'string' && r.externalId) reported.push(r.externalId);
      }
      if (res.truncated) cut = true;               // the folder listing itself was cut
      if (res.more !== true) break;
      // more to read: stop when this was the last page, or when the page gave nothing new to skip
      if (page === REPORT_PAGES - 1 || reported.length === before || d.clock() - startedMs >= REPORT_BUDGET_MS) { cut = true; break; }
    }
    items = results.map(fromSweep);
    if (cut) notes.push(CUT_SHORT);
  } else {
    const since = utcSql(nowMs - WINDOW_MS);
    const until = utcSql(nowMs);
    const [rows] = await db.query(SQL.live, [since, until, since, until]);
    items = (rows || []).map((r) => fromRow(r, nowMs)).filter(Boolean);
    if ((rows || []).length >= ROW_MAX) notes.push('There are more rows than this email covers.');
  }

  const s = route(items);
  const counts = {
    review: s.escalate.length + s.other.length + s.empty.length + s.named.length + s.noStamp.length,
    escalate: s.escalate.length, other: s.other.length, empty: s.empty.length, named: s.named.length, noStamp: s.noStamp.length,
    filed: s.filed.length, duplicate: s.duplicates.length,
  };
  const first = mode === 'report'
    ? 'Nothing has been moved. This is what the filing sweep would do.'
    : `${plural(counts.filed, 'document was', 'documents were')} filed in the last 24 hours.`;
  const sections = sectionsOf(s, mode);
  const subject = `Court documents — ${counts.review} to review, ${counts.filed} ${mode === 'report' ? 'would be filed (report only)' : 'filed'}`;

  return {
    out: {
      ok: true, mode, subject,
      html: renderHtml(first, notes, sections),
      text: renderText(first, notes, sections),
      counts, recipientUserId: reviewer.user_id,
      empty: sections.length === 0,
    },
    reviewer,
  };
}

/**
 * The email, not sent.
 * @returns {Promise<object>}
 *   { ok:false, reason:'no_reviewer' | 'no_inbox_path' | 'sweep_busy' | … }
 *   { ok:true, mode:'report'|'live', subject, html, text,
 *     counts:{ review, escalate, other, empty, named, noStamp, filed, duplicate },
 *     recipientUserId, empty }          empty: no section has a row
 */
async function build(db, opts = {}, deps = {}) {
  return (await compose(db, opts, _deps(deps))).out;
}

/**
 * Build and mail it to the reviewer.
 * @returns {Promise<object>}
 *   build()'s { ok:false, reason }                          nothing sent
 *   { ok:true, sent:false, reason:'nothing_to_report' }     no section has a row
 *   { ok:true, sent:true, to:<users.user>, counts, mode }
 * A mail failure THROWS (the job run shows failed).
 */
async function send(db, opts = {}, deps = {}) {
  const d = _deps(deps);
  const { out, reviewer } = await compose(db, opts, d);
  if (!out.ok) return out;
  if (out.empty) return { ok: true, sent: false, reason: 'nothing_to_report' };
  await d.emailService.sendEmail(db, {
    from: d.fromAddress(), to: reviewer.email,
    subject: out.subject, html: out.html, text: out.text,
    sent_by: 0, purpose: 'staff',
  });
  return { ok: true, sent: true, to: out.recipientUserId, counts: out.counts, mode: out.mode };
}

module.exports = {
  build, send,
  // pure helpers (tests)
  esc, inWindow, destFolder, route, utcSql,
  KEY_REVIEWER, SECTION_CAP, WINDOW_MS, REPORT_PAGES, REPORT_BUDGET_MS, SQL,
};
