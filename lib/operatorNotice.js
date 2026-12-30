// lib/operatorNotice.js
//
/**
 * A notice to the PLATFORM OPERATOR (tenancy T8d-3; Fred's ruling 2026-12-24).
 *
 * Three things staff or a session send are read by whoever runs and develops
 * the product, not by the firm's own IT: POST /api/alert/it (a session key's
 * alert), a feature request or a comment on one, and an issue report. For
 * EVERY tenant they go to the operator.
 *
 *   asOperator(db, fn, { kind })   → fn(sendDb, origin), run as the operator
 *   mark(origin, mail)   → the mail, naming the tenant it came from
 *
 * WHO THE OPERATOR IS. The implicit tenant — the environment-wired one
 * (lib/tenant.js implicit()), whatever its id. The PLATFORM tenant (platform(), id 1) is
 * another tenant wherever the wired id is not 1, and holds the Tenants
 * console only (tenancy R1); the notices are not its yet (R3, ref/plans.md).
 * So for notices there is no separate platform identity today: the
 * operator's mailbox is the wired tenant's `email_it`, the sender its
 * `email_automations` (for /api/alert/it its `alert_from_email` first), the
 * texts go from its line to its `alert_critical_sms_to`, and the mail is
 * sent through its mail credentials and logged in its `email_log`. No new
 * setting.
 *
 * HOW. The implicit tenant's own notice is untouched: fn(db, null) runs where
 * the caller stands, on the handle the caller gave. For any other tenant fn
 * runs INSIDE tenant.run(implicit) on the wired tenant's handle
 * (lib/platformDb.js wiredDb — by that name, not the alert sink's), so every read the
 * site and the mail service make — cfg(), the 4LSG literals behind
 * lib/tenantDefaults.js, closed hours, the credential lookup — answers for
 * the operator and never for the calling tenant: nothing of the caller's
 * settings decides where an operator notice goes or what it is sent from.
 * `origin` then names the caller ({ id, slug, tag, line }) and the site puts
 * it in the subject and the body with mark().
 *
 * What is the calling tenant's own stays outside fn: its audit row, its
 * stored report, its rate limit, and any link into ITS shell (built before
 * the call, in its own context).
 *
 * A throw — no ambient tenant with two registered (NO_TENANT), the platform
 * pool unavailable, another tenant over its budget (below) — is the site's
 * failure: nothing is sent, and no site falls back to the caller's own
 * settings.
 */
'use strict';

const tenant = require('./tenant');

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ANOTHER TENANT'S BUDGET. Its notices are sent from the operator's sender to
// the operator's mailbox, and one of the three routes (a new feature request)
// has no limit of its own: a signed-in member of another firm could loop it and
// mail the operator without bound. So each (origin tenant, kind) gets
// BUDGET notices per WINDOW_MS, counted here, before fn runs. 30 an hour: a
// firm's real volume is a handful a day, and the existing per-caller limits
// (10 an hour per root key for an alert, 10 per ten minutes per person for an
// issue report) sit under it for one caller, so it bites only a loop or many
// callers at once — which then costs the operator at most 30 mails an hour per
// kind. Per KIND, so a feature-request loop cannot spend the budget of that
// firm's alerts. Over budget: nothing is sent, fn is not run, and a coded
// error (OPERATOR_NOTICE_BUDGET — its text holds nothing of the operator's)
// is the caller's "not emailed"; one log line per tenant, kind and window.
// The operator's own notices are never counted. In memory, per instance.
const BUDGET = 30;
const WINDOW_MS = 60 * 60 * 1000;
const MAX_KEYS = 2000;
const spent = new Map();   // `t<tenant id>:<kind>` → { times: [epoch ms, …] within the window, loggedAt }

function overBudget(t, kind) {
  const now = Date.now();
  const key = `t${t.id}:${kind}`;
  let e = spent.get(key);
  if (!e) {
    if (spent.size >= MAX_KEYS) {
      for (const [k, v] of spent) if (!v.times.length || v.times[v.times.length - 1] < now - WINDOW_MS) spent.delete(k);
      if (spent.size >= MAX_KEYS) return true;   // full of live keys: refuse, never grow
    }
    e = { times: [], loggedAt: 0 };
    spent.set(key, e);
  }
  e.times = e.times.filter((at) => at > now - WINDOW_MS);
  if (e.times.length < BUDGET) { e.times.push(now); return false; }
  if (now - e.loggedAt >= WINDOW_MS) {
    e.loggedAt = now;
    console.warn(`[operatorNotice] tenant ${t.id}: more than ${BUDGET} "${kind}" notices in an hour — not sent until the window clears`);
  }
  return true;
}

/**
 * @param {object} db          the caller's handle
 * @param {function} fn        (sendDb, origin) => …
 * @param {{kind?: string}} [o] what is being sent — the budget's name; a caller that gives none shares 'notice'
 */
function asOperator(db, fn, o) {
  const t = tenant.currentOrOnly('operatorNotice', asOperator);
  const operator = tenant.implicit();
  if (t === operator) return fn(db, null);
  const kind = o && typeof o.kind === 'string' && /^[a-z_]{1,24}$/.test(o.kind) ? o.kind : 'notice';
  if (overBudget(t, kind)) {
    const err = new Error('too many notices to the platform operator this hour');
    err.code = 'OPERATOR_NOTICE_BUDGET';
    throw err;
  }
  const origin = Object.freeze({
    id: t.id,
    slug: t.slug,
    tag: `[tenant ${t.id} ${t.slug}] `,
    line: `From tenant ${t.id} (${t.slug}).`,
  });
  // The WIRED tenant's handle by name (wiredDb), the tenant fn runs as — not the alert sink's, which may be another's.
  const { wiredDb } = require('./platformDb');   // lazy: no pool module is loaded for the implicit tenant's own notice
  return tenant.run(operator, () => fn(wiredDb(), origin));
}

/** `mail` with the origin in its subject and at the top of its text / html; unchanged (the same object) for the operator's own. */
function mark(origin, mail) {
  if (!origin) return mail;
  const out = { ...mail, subject: origin.tag + mail.subject };
  if (mail.text != null) out.text = `${origin.line}\n\n${mail.text}`;
  if (mail.html != null) out.html = `<p>${esc(origin.line)}</p>${mail.html}`;
  return out;
}

/** Test seam. */
function _test({ reset } = {}) {
  if (reset) spent.clear();
  return { BUDGET, WINDOW_MS, MAX_KEYS, keys: spent.size };
}

module.exports = { asOperator, mark, _test };
