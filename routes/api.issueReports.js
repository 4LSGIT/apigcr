// routes/api.issueReports.js
//
/**
 * Issue Reports API — the "Help & Support" button in the shell.
 * routes/api.issueReports.js
 *
 *   POST  /api/issue-reports              any authed staff — file a report
 *   GET   /api/issue-reports              admin — list (default: unresolved)
 *   POST  /api/issue-reports/resolve      admin — bulk resolve / reopen (no reply)
 *   GET   /api/issue-reports/:id          admin — full row + its reply outcomes
 *   POST  /api/issue-reports/:id/respond  admin — reply to the filer (+ resolve)
 *
 * THE EMAIL'S BUTTONS ARE DEEP LINKS, NOT TOKENS
 *   The notification carries one button per reply outcome for the report's
 *   kind (services/issueReportService.js OUTCOMES). Each opens the Support
 *   Inbox in the app — ?open=tabPanel~adminSupportInbox~r<id>~<outcome> — with
 *   that report expanded and the reply dialog preselected. Nothing happens on
 *   the click itself: a login and the dialog's Send stand between the email
 *   and the reply (Fred, 2026-11-20: deep link, not a /c/ CTA link).
 *
 * WHAT THIS IS FOR, AND HOW IT DIFFERS FROM FEATURE REQUESTS
 *   routes/api.featureRequests.js is a deliberate, public, votable board: you
 *   sit down and write a title and a description for something you want built.
 *   This is the opposite end of the spectrum — one button, one textarea, sent
 *   from wherever you already are, WITH the technical state attached
 *   automatically. It exists for "this just broke and I don't know how to
 *   describe it", which is exactly the report that never gets filed on a board.
 *   The two do not share a table on purpose: half-formed panic notes must not
 *   land on a board every member of staff can read and vote on.
 *
 * THE EMAIL IS AWAITED, NOT DETACHED
 *   featureRequests fires its notification from a floating async IIFE after
 *   res.json(). That pattern is unreliable on Cloud Run: with request-based
 *   billing the instance's CPU is throttled once the response flushes, so
 *   post-response work can stall indefinitely or never run. Here the send is
 *   awaited and its outcome is returned to the caller, so the dialog can
 *   honestly say "sent" vs "saved, but the email didn't go out". Costs ~1s on
 *   a button press a user is already watching — the right trade.
 *
 * HELD IS NOT EMAILED
 *   While the operator is closed the mail service stores the notice and
 *   answers { held: true } (services/sendGate.js): it has not gone out. The
 *   row then keeps emailed_at NULL and says why in email_error ("held: …"),
 *   and the answer is `emailed: false, held: true`. Nothing stamps emailed_at
 *   when the held notice later goes: the stored job is the operator's.
 *
 * TRUST
 *   `context` is client-supplied. It is size-capped before insert and every
 *   value is HTML-escaped on the way into the email. Nothing in it is ever
 *   interpreted, only displayed.
 */

const express      = require('express');
const router       = express.Router();
const jwtOrApiKey  = require('../lib/auth.jwtOrApiKey');
const { isSuperuser } = require('../lib/auth.superuser');
const { cfg }      = require('../lib/firmConfig');
const { makeLimiter, getClientIp, tenantKey } = require('../lib/rateLimiter');
const emailService = require('../services/emailService');
const { escapeLike } = require('../lib/escapeLike');
const issueReportService = require('../services/issueReportService');
const { sentByOf } = require('../lib/sentBy');
const { implicitOnly, implicitOrThrow, ownAppUrl } = require('../lib/tenantDefaults');
const { asOperator, mark } = require('../lib/operatorNotice');

// ── constants ─────────────────────────────────────────────────────────────────

// A2 (ref/ACCESS_CONTROL_DESIGN.md §6): the 'authorized - admin' phantom
// tier is gone (zero holders, unassignable). Behavior-preserving: SU only.
// If a real admin-tier need appears this becomes can(req.auth, <capability>).

// Read per call (not module-load consts) so live edits of the email_automations
// / email_it settings apply without a redeploy — same convention as
// api.featureRequests.js.
// The literals are 4LSG's and answer the implicit tenant only
// (lib/tenantDefaults.js). FROM_ADDR and ADMIN_EMAIL are read ONLY inside
// asOperator() (lib/operatorNotice.js): a report goes to the platform
// operator for every tenant, so both answer for the operator, never for the
// caller — and for an operator that is not the wired tenant (the platform
// tenant, tenancy R3) they are its rows or null: with no recipient or no
// sender the report is filed, not mailed. APP_URL is the opposite: the Support Inbox link opens the REPORTING
// tenant's own shell, so it is read in that tenant's context, before the
// operator call — and a tenant with no app_url has no link to give: the
// report is filed, not mailed, and says so (`emailed: false`).
const FROM_ADDR   = () => cfg('email_automations') || implicitOnly('automations@4lsg.com', 'email_automations');
const ADMIN_EMAIL = () => cfg('email_it') || implicitOnly('IT@4lsg.com', 'email_it');
const APP_URL     = () => (ownAppUrl(cfg('app_url')) || implicitOrThrow('https://app.4lsg.com', 'app_url')).replace(/\/+$/, '');   // ownAppUrl: another tenant's must be a plain https address, used as its origin

const VALID_KINDS = ['problem', 'idea', 'question', 'casey', 'from_casey'];   // casey: Casey v2 S4b — a Casey answer flagged for review (the page's flag button or Casey's flag_for_review tool); from_casey: Casey v2 S7 — a message Casey itself sends IT (its message_it tool), not shown in the user's chat
const CASEY_KINDS = ['casey', 'from_casey'];   // both name their chat (context.casey.chat_id) and link to Admin → Casey Admin → Chats

const KIND_META = {
  problem:  { emoji: '🐛', label: 'Problem',  color: '#dc2626', bg: '#fef2f2' },
  idea:     { emoji: '💡', label: 'Idea',     color: '#b45309', bg: '#fffbeb' },
  question: { emoji: '❓', label: 'Question', color: '#0369a1', bg: '#f0f9ff' },
  casey:    { emoji: '🐾', label: 'Casey report', color: '#7c3aed', bg: '#f5f3ff' },
  from_casey: { emoji: '📨', label: 'Message from Casey', color: '#6d28d9', bg: '#f5f3ff' },
};
// A Casey report may come without words (the flag alone says "look at this");
// every other kind needs the reporter's note.
const CASEY_DEFAULT_NOTE = 'Flagged for review (no note).';

// A from_casey report (S7) is Casey writing to IT, never shown in the user's chat:
// no reply outcome exists for it (services/issueReportService.js OUTCOMES), so the email
// offers none — IT answers with a Casey Note or a code change and resolves it in the inbox.
const FROM_CASEY_NO_REPLY = 'Casey wrote this; it was never shown in the user\'s chat, so there is no reply. Answer with a Casey Note (Admin → Casey Admin → Notes) or a code change, then resolve it in the Support Inbox.';

// Caps. sql_mode has no STRICT_TRANS_TABLES (see ref/SCHEMA_CONVENTIONS.md),
// so an over-length write would TRUNCATE SILENTLY rather than error. Every
// bound value is clamped here, at the door, because the database will not do
// it for us.
const NOTE_MAX     = 4000;
const URL_MAX      = 1000;
const CONTEXT_MAX  = 24 * 1024;   // serialized JSON bytes
const ERRORS_MAX   = 30;          // ring-buffer entries kept

// 10 reports / 10 min. Keyed on user id where we have one: the whole office
// shares one NAT egress IP, so an IP-keyed limit would let one stuck user lock
// everyone else out of the button.
const limited = makeLimiter(10 * 60 * 1000, 10);

// ── helpers ───────────────────────────────────────────────────────────────────

function isAdmin(req) {
  return isSuperuser(req.auth);
}

function requireAdmin(req, res, next) {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Admin only' });
  next();
}

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function clamp(s, n) {
  if (s == null) return null;
  const str = String(s);
  return str.length > n ? str.slice(0, n - 1) + '…' : str;
}

/** Dotted lookup that never throws on a missing branch. */
function dig(obj, path) {
  return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

/**
 * Serialize `context` and enforce CONTEXT_MAX. Oversized payloads are not
 * rejected — a too-chatty diagnostic must never lose the human's note. The
 * error ring buffer is trimmed first (it is both the biggest and the most
 * compressible part); if that still isn't enough the whole thing is replaced
 * with a marker so the row stays valid JSON.
 */
function packContext(raw) {
  if (raw == null || typeof raw !== 'object') return null;
  const ctx = { ...raw };

  if (Array.isArray(ctx.errors)) ctx.errors = ctx.errors.slice(-ERRORS_MAX);

  let json;
  try { json = JSON.stringify(ctx); }
  catch (_) { return JSON.stringify({ _error: 'context was not serializable' }); }

  if (json.length <= CONTEXT_MAX) return json;

  if (Array.isArray(ctx.errors) && ctx.errors.length) {
    ctx.errors = ctx.errors.slice(-5);
    ctx._truncated = 'error buffer trimmed to fit';
    try {
      json = JSON.stringify(ctx);
      if (json.length <= CONTEXT_MAX) return json;
    } catch (_) { /* fall through */ }
  }
  return JSON.stringify({ _truncated: `context exceeded ${CONTEXT_MAX} bytes and was dropped` });
}

// ── email rendering ───────────────────────────────────────────────────────────

function renderErrors(errors) {
  if (!Array.isArray(errors) || !errors.length) return '';
  const rows = errors.map((e) => {
    const when  = esc(String(e?.t || '').replace('T', ' ').slice(0, 19));
    const type  = esc(e?.type || 'error');
    const frame = e?.frame ? ` <span style="color:#9ca3af">(${esc(e.frame)})</span>` : '';
    const rep   = e?.n > 1 ? ` <strong style="color:#b91c1c">×${Number(e.n)}</strong>` : '';
    return `<div style="margin:0 0 8px;padding:8px 10px;background:#fff;border-left:3px solid #dc2626;border-radius:3px">
              <div style="font-size:11px;color:#6b7280;margin-bottom:3px">${when} · ${type}${frame}${rep}</div>
              <div style="font-family:monospace;font-size:11px;color:#374151;white-space:pre-wrap;word-break:break-word">${esc(e?.detail)}</div>
            </div>`;
  }).join('');
  return `<h3 style="margin:22px 0 8px;font-size:14px;color:#b91c1c">
            Client errors captured before the report (${errors.length})
          </h3>
          <div style="padding:10px;background:#f9fafb;border-radius:4px">${rows}</div>`;
}

function renderFacts(facts) {
  const rows = facts
    .filter(([, v]) => v != null && v !== '')
    .map(([k, v]) => `<tr>
        <td style="padding:4px 14px 4px 0;font-weight:600;color:#6b7280;white-space:nowrap;vertical-align:top">${esc(k)}</td>
        <td style="padding:4px 0;color:#111827;word-break:break-word">${esc(v)}</td>
      </tr>`).join('');
  return `<table style="border-collapse:collapse;font-size:13px;margin:4px 0 0">${rows}</table>`;
}

/** The Support Inbox deep link (public/issueReports.html reads the rest). */
function inboxLink(id, outcomeKey) {
  return `${APP_URL()}/?open=tabPanel~adminSupportInbox~r${Number(id)}${outcomeKey ? `~${outcomeKey}` : ''}`;
}

function renderActions(id, kind, hasEmail) {
  const btn = (href, label, primary) =>
    `<a href="${esc(href)}" style="display:inline-block;margin:0 6px 6px 0;padding:7px 13px;border-radius:5px;`
    + `font-size:13px;text-decoration:none;${primary
      ? 'background:#1d4ed8;color:#ffffff;border:1px solid #1d4ed8'
      : 'background:#ffffff;color:#1d4ed8;border:1px solid #93c5fd'}">${esc(label)}</a>`;
  const replies = kind === 'from_casey'
    ? `<div style="font-size:12px;color:#6d28d9;margin:0 0 6px">${esc(FROM_CASEY_NO_REPLY)}</div>`
    : hasEmail
      ? issueReportService.outcomesFor(kind).map((o) => btn(inboxLink(id, o.key), `Reply: ${o.label}`, false)).join('')
      : '<div style="font-size:12px;color:#b45309;margin:0 0 6px">The filer has no email address on file — no reply can be sent.</div>';
  return `<div style="margin:0 0 18px">
            ${replies}${btn(inboxLink(id, null), 'Open in Support Inbox', true)}
            <div style="font-size:11px;color:#9ca3af">Each button opens the report in YisraCase; nothing is sent until you press Send there.</div>
          </div>`;
}

function buildEmail({ id, kind, note, userLabel, userEmail, pageUrl, context }) {
  const meta = KIND_META[kind] || KIND_META.problem;
  const ctx  = context || {};

  const activeView = [dig(ctx, 'active_tab.label'), dig(ctx, 'active_frame.sub_tab')]
    .filter(Boolean).join(' › ');

  const openFiles = Array.isArray(ctx.open_files) && ctx.open_files.length
    ? ctx.open_files.map((f) => f?.title).filter(Boolean).join(', ')
    : null;

  const viewport = dig(ctx, 'browser.viewport');
  const screen   = dig(ctx, 'browser.screen');

  // S7: a from_casey report is Casey's, written in the user's chat — the user is the chat's owner, not the sender
  const fromCasey = kind === 'from_casey';
  const who = fromCasey ? `${meta.label} (${userLabel}'s chat)` : `${meta.label} from ${userLabel}`;
  const facts = [
    ['From',         fromCasey ? `Casey, in ${userLabel}'s chat` : userLabel + (userEmail ? ` <${userEmail}>` : '')],
    ['Chat owner',   fromCasey ? userLabel + (userEmail ? ` <${userEmail}>` : '') : null],
    ['Type',         meta.label],
    ['Active view',  activeView],
    ['Open files',   openFiles],
    ['Frame URL',    dig(ctx, 'active_frame.url')],
    ['Page URL',     pageUrl],
    ['App build',    ctx.build],
    ['Browser',      dig(ctx, 'browser.ua')],
    ['Screen',       viewport && screen ? `${viewport} viewport / ${screen} screen` : (viewport || screen)],
    ['Theme',        dig(ctx, 'session.theme')],
    ['Client time',  dig(ctx, 'browser.local_time')],
  ];

  let ctxJson = '';
  try { ctxJson = JSON.stringify(ctx, null, 2); } catch (_) { ctxJson = '(unserializable)'; }

  const html = `
    <div style="font-family:Arial,Helvetica,sans-serif;max-width:720px;color:#111827">
      <h2 style="margin:0 0 4px;font-size:19px;color:${meta.color}">
        ${meta.emoji} ${esc(who)}
      </h2>
      <p style="margin:0 0 16px;font-size:12px;color:#9ca3af">Report #${Number(id)} · YisraCase</p>

      <div style="margin:0 0 18px;padding:14px 16px;background:${meta.bg};border-left:4px solid ${meta.color};border-radius:4px;font-size:15px;line-height:1.55;white-space:pre-wrap">${esc(note)}</div>

      ${renderActions(id, kind, !!userEmail)}

      <h3 style="margin:0 0 4px;font-size:14px;color:#374151">Where they were</h3>
      ${renderFacts(facts)}

      ${renderErrors(ctx.errors)}

      <h3 style="margin:22px 0 6px;font-size:14px;color:#374151">Full context</h3>
      <pre style="margin:0;padding:12px;background:#f9fafb;border:1px solid #e5e7eb;border-radius:4px;font-size:11px;color:#4b5563;overflow:auto;white-space:pre-wrap;word-break:break-word">${esc(ctxJson)}</pre>

      <p style="margin:18px 0 0;font-size:12px;color:#9ca3af">
        ${fromCasey ? `Written by Casey itself (message_it — a model's words, from what it saw in its chat with ${esc(userLabel)}; read the chat before acting on them) in the YisraCase shell (${esc(APP_URL())}); the chat does not show it to the user. Read the chat in Admin → Casey Admin → Chats.` : kind === 'casey' ? `Flagged from a Casey answer${ctx.casey && ctx.casey.by === 'casey' ? ' by Casey itself (flag_for_review), on the user\'s behalf' : ''} in the YisraCase shell (${esc(APP_URL())}); read the chat in Admin → Casey Admin → Chats.` : ctx.via === 'casey' ? `Sent through Casey — a card the user approved in their own words — in the YisraCase shell (${esc(APP_URL())}).` : `Sent by the Help &amp; Support button in the YisraCase shell (${esc(APP_URL())}).
        The reporter saw none of the technical detail above — only their own message.`}
      </p>
    </div>`;

  const text = [
    fromCasey ? who : `${who}${userEmail ? ` <${userEmail}>` : ''}`,
    `Report #${id}`,
    '',
    note,
    '',
    `Respond: ${inboxLink(id, null)}`,
    '',
    '--- where they were ---',
    ...facts.filter(([, v]) => v != null && v !== '').map(([k, v]) => `${k}: ${v}`),
    '',
    '--- full context ---',
    ctxJson,
  ].join('\n');

  const subject = `[YisraCase] ${meta.emoji} ${who}: ${clamp(note.replace(/\s+/g, ' '), 70)}`;

  return { subject, html, text };
}

// ── POST /api/issue-reports ───────────────────────────────────────────────────

router.post('/api/issue-reports', jwtOrApiKey, async (req, res) => {
  try {
    const db  = req.db;
    const uid = req.auth?.userId != null ? Number(req.auth.userId) : null;

    const kind = VALID_KINDS.includes(req.body?.kind) ? req.body.kind : 'problem';
    // S7: Casey's own messages (from_casey) count on their own key, so a chatty Casey never
    // locks the user out of the Help & Support button, nor the user Casey (the tool is once per turn anyway).
    const rlKey = Number.isInteger(uid) ? `${kind === 'from_casey' ? 'c' : 'u'}:${uid}` : `ip:${getClientIp(req)}`;
    if (limited(tenantKey(req, rlKey))) {
      return res.status(429).json({ error: 'Too many reports in a short window — give it a few minutes.' });
    }

    let note = typeof req.body?.note === 'string' ? req.body.note.trim() : '';
    if (!note && kind === 'casey') note = CASEY_DEFAULT_NOTE;
    if (!note) return res.status(400).json({ error: 'note is required' });
    if (CASEY_KINDS.includes(kind)) {
      const c = req.body?.context && req.body.context.casey;
      const chatId = c && typeof c === 'object' && !Array.isArray(c) && (typeof c.chat_id === 'number' || typeof c.chat_id === 'string') ? Number(c.chat_id) : NaN;
      if (!(Number.isInteger(chatId) && chatId > 0)) return res.status(400).json({ error: `a ${kind} report names its chat: context.casey.chat_id` });
      c.chat_id = chatId;   // stored as the number the review joins on (a string "5", "5.0" or " 5" would never match)
      // S7: the chat must be the caller's OWN. A report that says "Casey wrote this" (or a flag) against someone else's
      // chat is refused — x-casey-via proves nothing (client-settable); ownership does. The email's "Chat owner" is then
      // true by construction. The pane's flag control exists only outside review mode, so it only ever flags the owner's chat.
      const [own] = Number.isInteger(uid) ? await db.query('SELECT 1 AS ok FROM casey_chats WHERE id = ? AND user_id = ? LIMIT 1', [chatId, uid]) : [[]];
      if (!Array.isArray(own) || !own.length) return res.status(400).json({ error: `a ${kind} report names a chat of your own: chat ${chatId} is not yours` });
      if (c.seq != null) c.seq = Number.isInteger(Number(c.seq)) && Number(c.seq) > 0 ? Number(c.seq) : null;
    }
    const noteClamped = clamp(note, NOTE_MAX);
    const pageUrl     = clamp(req.body?.page_url, URL_MAX);
    const contextJson = packContext(req.body?.context);
    if (CASEY_KINDS.includes(kind) && !/"chat_id"/.test(contextJson || '')) return res.status(400).json({ error: `a ${kind} report's context is too large to keep its chat` });   // packContext drops an oversized context (24 KB) for its marker: a casey report must keep the chat it names

    // Attribution. The users row is the authority for the display name; fall
    // back to the JWT username, then to a stable "#id" so a report is never
    // anonymous. Denormalized into the row — see the migration's note.
    let userName  = req.auth?.username || null;
    let userEmail = null;
    if (Number.isInteger(uid)) {
      try {
        const [[u]] = await db.query(
          'SELECT user_name, email FROM users WHERE user = ? LIMIT 1', [uid]
        );
        if (u?.user_name) userName = u.user_name;
        if (u?.email)     userEmail = u.email;
      } catch (e) {
        console.error('[issue-reports] user lookup failed:', e.message);
      }
    }
    const userLabel = clamp(userName || (Number.isInteger(uid) ? `#${uid}` : 'Unknown user'), 64);

    const [ins] = await db.query(
      `INSERT INTO issue_reports (user_id, user_name, kind, note, page_url, context)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [Number.isInteger(uid) ? uid : null, userLabel, kind, noteClamped, pageUrl, contextJson]
    );
    const id = ins.insertId;

    // ── notify (awaited — see the header note on Cloud Run CPU throttling) ──
    let emailed = false;
    let held = false;
    let emailErr = null;
    try {
      // To the platform operator, for every tenant (lib/operatorNotice.js). The
      // mail is BUILT here, in the reporting tenant's context (its inbox link);
      // recipient, sender and the send are the operator's.
      let parsedCtx = null;
      try { parsedCtx = contextJson ? JSON.parse(contextJson) : null; } catch (_) { }

      const mail = buildEmail({
        id, kind, note: noteClamped, userLabel, userEmail,
        pageUrl, context: parsedCtx,
      });

      const sent = await asOperator(db, async (opDb, origin) => {
        try {
          const to = ADMIN_EMAIL();
          if (!to) throw new Error('no email_it setting configured');
          const { subject, html, text } = mark(origin, mail);
          // `later`: a person filed it — it waits only while the operator is closed (services/sendGate.js), not for a quiet day or the night.
          const out = await emailService.sendEmail(opDb, { from: FROM_ADDR(), to, subject, html, text, sent_by: 0, purpose: 'later' });
          // Stored for the operator's open hours, not sent. When and why are the operator's: another tenant is told neither.
          if (out && out.held) return { held: true, why: origin ? null : `${out.reason || 'the firm is closed'}${out.until ? `; it goes at ${out.until}` : ''}` };
          return { held: false };
        } catch (e) {
          if (!origin) throw e;
          // Another tenant's row and answer never carry the operator's own error text.
          console.error(`[issue-reports] operator notice for tenant ${origin.id} failed:`, e.message || String(e));
          throw new Error('the notice to the platform operator could not be sent');
        }
      }, { kind: 'issue' });
      if (sent && sent.held) {
        held = true;
        emailErr = sent.why ? `held: ${sent.why}` : 'held: the notice goes out when the operator reopens';
        await db.query('UPDATE issue_reports SET email_error = ? WHERE id = ?', [clamp(emailErr, 255), id])
          .catch((e) => console.error('[issue-reports] held note failed:', e.message));
      } else {
        emailed = true;
        await db.query('UPDATE issue_reports SET emailed_at = NOW() WHERE id = ?', [id])
          .catch((e) => console.error('[issue-reports] emailed_at stamp failed:', e.message));
      }
    } catch (e) {
      emailErr = e.message || String(e);
      console.error('[issue-reports] email failed:', emailErr);
      // Best effort — the row is already durable, this is only for triage.
      await db.query(
        'UPDATE issue_reports SET email_error = ? WHERE id = ?', [clamp(emailErr, 255), id]
      ).catch(() => { });
    }

    // 201 either way: the report IS filed. `emailed` lets the dialog tell the
    // truth rather than promise a notification that never left.
    res.status(201).json({ id, emailed, ...(held ? { held: true } : {}), ...(emailed ? {} : { email_error: emailErr }) });

  } catch (err) {
    console.error('POST /api/issue-reports error:', err);
    res.status(500).json({ error: 'Failed to file report' });
  }
});

// ── GET /api/issue-reports (admin) ────────────────────────────────────────────
//
// Response shape deliberately mirrors GET /admin/system-alerts
// ({ rows, total, limit, offset, counts }) so public/issueReports.html reads
// like public/systemAlerts.html — one idiom for the two triage tools.

router.get('/api/issue-reports', jwtOrApiKey, requireAdmin, async (req, res) => {
  try {
    const status = ['open', 'resolved', 'all'].includes(req.query.status) ? req.query.status : 'open';
    const kind   = VALID_KINDS.includes(req.query.kind) ? req.query.kind : null;
    const q      = typeof req.query.q === 'string' && req.query.q.trim() ? req.query.q.trim() : null;
    const limit  = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200);
    const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);

    const where  = [];
    const params = [];
    if (status === 'open')     where.push('resolved_at IS NULL');
    if (status === 'resolved') where.push('resolved_at IS NOT NULL');
    if (kind) { where.push('kind = ?'); params.push(kind); }
    if (q) {
      where.push('(note LIKE ? OR user_name LIKE ?)');
      params.push(`%${escapeLike(q)}%`, `%${escapeLike(q)}%`);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

    // `context` is deliberately NOT selected here. It is the bulk of the row
    // (up to 24KB) and nothing in a list view renders it — 50 rows would be a
    // 1.2MB response for data the page throws away. The detail expansion
    // fetches the single row instead.
    const [rows] = await req.db.query(
      `SELECT id, user_id, user_name, kind, note, page_url,
              emailed_at, email_error, resolved_at, resolved_by,
              resolution, replied_at, reply_error, created_at
         FROM issue_reports
         ${whereSql}
        ORDER BY id DESC
        LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );

    const [[{ total }]] = await req.db.query(
      `SELECT COUNT(*) AS total FROM issue_reports ${whereSql}`, params
    );

    // Counts are filter-independent — they describe the whole table, so the
    // cards keep meaning something while you are filtered down to one row.
    // never_emailed is the one that earns its place: it is the ONLY surface
    // that shows a report whose notification silently failed to leave. A
    // notice HELD for the operator's open hours (email_error 'held: …') did
    // not fail: it is not counted.
    const [[counts]] = await req.db.query(
      `SELECT
         SUM(resolved_at IS NULL)                          AS open_total,
         SUM(resolved_at IS NULL AND kind = 'problem')     AS open_problem,
         SUM(resolved_at IS NULL AND kind = 'idea')        AS open_idea,
         SUM(resolved_at IS NULL AND kind = 'question')    AS open_question,
         SUM(resolved_at IS NULL AND kind = 'casey')       AS open_casey,
         SUM(resolved_at IS NULL AND kind = 'from_casey')  AS open_from_casey,
         SUM(resolved_at >= NOW() - INTERVAL 7 DAY)        AS resolved_7d,
         SUM(emailed_at IS NULL AND (email_error IS NULL OR email_error NOT LIKE 'held:%')) AS never_emailed
       FROM issue_reports`
    );

    res.json({
      rows, total, limit, offset,
      counts: Object.fromEntries(
        Object.entries(counts).map(([k, v]) => [k, Number(v) || 0])
      ),
    });
  } catch (err) {
    console.error('GET /api/issue-reports error:', err);
    res.status(500).json({ error: 'Failed to fetch reports' });
  }
});

// ── POST /api/issue-reports/resolve (admin) — bulk resolve / reopen ───────────
//
// Mounted BEFORE the /:id getter below only for readability; the two cannot
// collide anyway (different verbs).

router.post('/api/issue-reports/resolve', jwtOrApiKey, requireAdmin, async (req, res) => {
  try {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids : null;
    if (!ids || !ids.length || ids.length > 500) {
      return res.status(400).json({ error: 'body.ids must be a non-empty array of ints (max 500)' });
    }
    const clean = ids.map(Number).filter((n) => Number.isInteger(n) && n > 0);
    if (clean.length !== ids.length) return res.status(400).json({ error: 'body.ids must all be positive ints' });

    if (typeof req.body?.resolved !== 'boolean') {
      return res.status(400).json({ error: 'body.resolved (boolean) is required' });
    }

    const who = clamp(req.auth?.username || `#${req.auth?.userId}`, 64);
    const [r] = req.body.resolved
      ? await req.db.query(
          `UPDATE issue_reports SET resolved_at = NOW(), resolved_by = ?
            WHERE id IN (?) AND resolved_at IS NULL`, [who, clean])
      : await req.db.query(
          `UPDATE issue_reports SET resolved_at = NULL, resolved_by = NULL
            WHERE id IN (?)`, [clean]);

    res.json({ updated: r.affectedRows });
  } catch (err) {
    console.error('POST /api/issue-reports/resolve error:', err);
    res.status(500).json({ error: 'Failed to update reports' });
  }
});

// ── GET /api/issue-reports/:id (admin) — full row incl. context ───────────────

router.get('/api/issue-reports/:id', jwtOrApiKey, requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'bad id' });

    const [[row]] = await req.db.query(
      'SELECT * FROM issue_reports WHERE id = ? LIMIT 1', [id]
    );
    if (!row) return res.status(404).json({ error: 'Not found' });

    // Whether a reply can reach the filer — the dialog says so up front
    // rather than letting Send fail. Read fresh: the users row is the
    // authority (user_name on the report is a denormalized label).
    let replyTo = null;
    if (row.user_id != null) {
      const [[u]] = await req.db.query('SELECT email FROM users WHERE user = ? LIMIT 1', [row.user_id]);
      replyTo = u && u.email ? String(u.email).trim() || null : null;
    }
    res.json({ row, reply_to: replyTo, outcomes: issueReportService.outcomesFor(row.kind) });
  } catch (err) {
    console.error('GET /api/issue-reports/:id error:', err);
    res.status(500).json({ error: 'Failed to fetch report' });
  }
});

// ── POST /api/issue-reports/:id/respond (admin) — reply to the filer ──────────
//
// body { outcome, message?, resolve? }. 200 { ok:true, resolved, to } when the
// reply went out; 200 { ok:false, resolved, reply_error } when the send failed
// (the claim was undone — see services/issueReportService.js respond()).
// 400 bad outcome/message · 404 · 409 a reply went out seconds ago · 422 no
// address to send to or from.

router.post('/api/issue-reports/:id/respond', jwtOrApiKey, requireAdmin, async (req, res) => {
  try {
    const out = await issueReportService.respond(req.db, {
      id: req.params.id,
      outcome: req.body?.outcome,
      message: req.body?.message,
      resolve: req.body?.resolve === true,
      by: req.auth?.username || `#${req.auth?.userId}`,
      sentBy: sentByOf(req),   // F1b: the SU typing the reply (requireAdmin refuses API keys, so never 0 here)
    });
    res.json(out);
  } catch (err) {
    if (err && err.status) return res.status(err.status).json({ error: err.message });
    console.error('POST /api/issue-reports/:id/respond error:', err);
    res.status(500).json({ error: 'Failed to send the reply' });
  }
});

module.exports = router;
