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
 *   noticeOwner()        → the tenant that IS the operator, for a notice
 *   asOperator(db, fn, { kind })   → fn(sendDb, origin), run as the operator
 *   mark(origin, mail)   → the mail, naming the tenant it came from
 *
 * WHO THE OPERATOR IS (tenancy R3). One function says it, noticeOwner() — the
 * name is lib/platformDb.js's sinkOwner() for the other duty: the tenant
 * whose the notices are — and asOperator() asks it at each notice; no site
 * decides for itself and none keeps the answer. One of two tenants:
 *   - the environment-wired tenant (lib/tenant.js implicit()) — the answer
 *     whenever env OPERATOR_NOTICES is not exactly `platform`: unset, blank
 *     or any other value;
 *   - the platform tenant (lib/tenant.js platform(), id 1) — the answer while
 *     env OPERATOR_NOTICES is exactly `platform` AND that tenant can be had at
 *     this moment: lib/platformDb.js platformNow() says it can be written to
 *     (known to the registry, 'active', a main pool handed out — the test the
 *     alert sink makes, asked there and not copied here), and its settings
 *     have been read at least once (lib/firmConfig.js — a notice is sent from
 *     SETTINGS, and before a tenant's first read every one of them answers
 *     null: the notice would fail for want of a recipient the tenant has).
 * The operator's mailbox is that tenant's `email_it`, the sender its
 * `email_automations` (for /api/alert/it its `alert_from_email` first), the
 * texts go from its line (`sms_staff_from`, else `sms_default_from`) to its
 * `alert_critical_sms_to`, its closed hours decide when a notice that can
 * wait goes, and the mail is sent through its mail credentials and logged in
 * its `email_log`. No new setting.
 *
 * THE SWITCH is its own, not ALERT_SINK: a critical alert texts, and the
 * platform tenant needs a phone line before the notices are its, so the two
 * duties move on different days (scripts/tenantNoticeReadiness.js is the
 * check before this one is set). Read from the environment at each call, as
 * ALERT_SINK is; a value that is neither unset, blank nor `platform` does
 * NOT move the notices and is said once per value in the process log.
 *
 * THE FALLBACK IS PERMANENT, and decided inside noticeOwner(). Platform
 * wanted and not to be had → the wired tenant is the operator for THAT
 * notice: a notice delivered by the firm beats one not delivered. (One
 * exception, asked for by the caller: asOperator's `platformOnly` — a notice
 * that carries a tenant's own records is refused instead, below.) Never
 * silent: one line in the process log per change, and ONE alert a day
 * through the operator's alert sink (lib/platformDb.js platformDb() —
 * operator_notice_fallback, a code and no text of any tenant's): a warning
 * when the fallback is first used, an error once this process has been
 * falling back for platformDb's FALLBACK_ERROR_MS. The codes: platformNow()'s
 * (no_platform_tenant, not_active, no_handle, or lib/tenantDb's own reason)
 * and settings_not_loaded. Two states are every boot's and are not told
 * inside FALLBACK_BOOT_GRACE_MS: no platform tenant before the registry's
 * first load, and settings not read yet. The fallback's clock is read only
 * when a notice is sent — there is no timer — so the alert is raised by the
 * first notice sent after the grace (the error, after FALLBACK_ERROR_MS), and
 * never when none follows; and two separate faults with no notice sent
 * between them are one fallback, measured from the first.
 *
 * HOW. The operator's own notice is untouched: fn(db, null) runs where the
 * caller stands, on the handle the caller gave. For any other tenant fn runs
 * INSIDE tenant.run(operator) on the operator's own handle — the wired
 * tenant's by the name lib/platformDb.js wiredDb (not the alert sink's), the
 * platform tenant's as platformNow() handed it out — so every read the site
 * and the mail service make — cfg(), the 4LSG literals behind
 * lib/tenantDefaults.js, closed hours, the credential lookup — answers for
 * the operator and never for the calling tenant: nothing of the caller's
 * settings decides where an operator notice goes or what it is sent from.
 * `origin` then names the caller ({ id, slug, tag, line }) and the site puts
 * it in the subject and the body with mark().
 *
 * WHILE THE PLATFORM TENANT IS THE OPERATOR, THE FIRM IS ANOTHER TENANT
 * (Fred's ruling, R3): the wired tenant's notices carry its origin, count
 * against its budget (below), and POST /api/alert/it answers it with fixed
 * sentences. And the 4LSG literals behind lib/tenantDefaults.js answer null
 * inside fn — the platform tenant's recipient and sender are its rows or
 * nothing.
 *
 * What is the calling tenant's own stays outside fn: its audit row, its
 * stored report, its rate limit, and any link into ITS shell (built before
 * the call, in its own context).
 *
 * A throw — no ambient tenant with two registered (NO_TENANT), the operator's
 * pool unavailable, another tenant over its budget (below) — is the site's
 * failure: nothing is sent, and no site falls back to the caller's own
 * settings.
 */
'use strict';

const tenant = require('./tenant');

const NOTICES_ENV = 'OPERATOR_NOTICES';
const NOTICES_PLATFORM = 'platform';

let fallback = null;       // the fallback in use: { reason, since, level, day } — null while the switch's answer stands
let saidEnv = null;        // the last value of the switch that was said in the log as not understood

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

/** Is the switch set to the platform tenant? Read per call (the header); any other value is said once. */
function wantsPlatform() {
  const raw = process.env[NOTICES_ENV];
  if (raw === NOTICES_PLATFORM) return true;
  if (raw !== undefined && String(raw).trim() !== '' && raw !== saidEnv) {
    saidEnv = raw;
    console.error(`[operatorNotice] env ${NOTICES_ENV} is ${JSON.stringify(String(raw).slice(0, 40))}, not "${NOTICES_PLATFORM}": the operator of a notice stays the wired tenant`);
  }
  return false;
}

/** Have `p`'s settings been read at least once? (The read is started when they have not.) Never throws. */
function settingsRead(p) {
  try {
    return require('./firmConfig').rowState('email_it', p).loaded === true;   // lazy require (convention)
  } catch (_) {
    return false;
  }
}

/** The alert about a fallback in use, through the operator's alert sink: codes only. Never throws. */
function tellFallback(reason, severity, day) {
  let codeOf = () => 'error';
  try {
    const platform = require('./platformDb');   // lazy require (as below)
    codeOf = platform.codeOf;
    const { alert } = require('./alerting');   // lazy require (convention)
    const told = alert(platform.platformDb(), {
      source: 'app',
      kind: 'operator_notice_fallback',
      group_key: 'operator_notice:fallback',
      severity,
      title: 'Notices to the operator are being sent by the wired tenant: the platform tenant cannot be had',
      message: `code ${reason}. Env ${NOTICES_ENV} is "${NOTICES_PLATFORM}", and the platform tenant cannot send a notice from this process at this moment, so a session's alert, an issue report and a feature request are sent as the wired tenant — to its IT mailbox, from its sender and its phone line — until it can. Nothing of those is lost. A firm's alert TEXT is NOT sent meanwhile, in either of its two ways: an alert report sent from a firm's System Alerts (Send to operator) is refused during the fallback, nothing recorded, and can be sent again after; and the automatic alert report of a firm that switched it on (alert_auto_send_to_operator) is refused too — its alerts stay unsent and are sent by a later sweep once the platform tenant is back, while they are less than 24 hours old.`,
      context: { code: reason },
      dedup_key: `operator_notice:fallback:${severity}:${day}`,
    });
    if (told && typeof told.catch === 'function') told.catch(() => {});
  } catch (e) {
    console.error('[operatorNotice] the alert about the notices\' fallback could not be raised:', codeOf(e));
  }
}

/** Keep what is known of the fallback (`reason`, or null: none), and say each change. The shape of lib/platformDb.js noteFallback. */
function noteFallback(reason) {
  if (reason === null) {
    if (fallback !== null) console.log(`[operatorNotice] the operator of a notice is the platform tenant again (it was the wired tenant: ${fallback.reason})`);
    fallback = null;
    return;
  }
  const now = Date.now();
  // every boot's two states (the header): a warning line and no alert until they have lasted
  const booting = reason === 'settings_not_loaded' || (reason === 'no_platform_tenant' && tenant.soleOrNull() !== null);
  if (fallback === null) {
    fallback = { reason, since: now, level: 0, day: null };
    const say = booting ? console.warn : console.error;
    say(`[operatorNotice] env ${NOTICES_ENV} is "${NOTICES_PLATFORM}" and the platform tenant cannot be had (${reason}): the operator of this notice is the wired tenant`);
  } else if (fallback.reason !== reason) {
    console.error(`[operatorNotice] the operator of a notice is still the wired tenant (${fallback.reason} → ${reason})`);
    fallback.reason = reason;
  }
  const { FALLBACK_ERROR_MS, FALLBACK_BOOT_GRACE_MS } = require('./platformDb');   // lazy require (as below): one pair of figures for both duties
  const lasted = now - fallback.since;
  if (booting && lasted < FALLBACK_BOOT_GRACE_MS) return;
  const level = lasted >= FALLBACK_ERROR_MS ? 2 : 1;
  const day = new Date(now).toISOString().slice(0, 10);
  if (fallback.level >= level && fallback.day === day) return;
  fallback.level = level;
  fallback.day = day;
  tellFallback(reason, level === 2 ? 'error' : 'warning', day);
}

/** The platform tenant and its handle while a notice can be sent as it, else null — and the fallback is noted. Never throws. */
function platformIfReady() {
  let got = null;
  let why = 'no_handle';
  try {
    got = require('./platformDb').platformNow();   // lazy require (as below)
    why = got.why;
    if (why === null && !settingsRead(got.who)) why = 'settings_not_loaded';
  } catch (_) { got = null; why = 'no_handle'; }
  try { noteFallback(why); } catch (_) { /* telling never decides who the operator is */ }
  return why === null ? { who: got.who, db: () => got.db } : null;
}

// The WIRED tenant's handle by name (wiredDb), not the alert sink's, which may be another's.
// lazy require: no pool module is loaded for the wired tenant's own notice
const wired = () => require('./platformDb').wiredDb();

/** Who the operator is at this moment and the handle its notices are sent through: ONE decision (the header). */
function operatorNow() {
  const wanted = wantsPlatform();
  // fellBack: the switch says platform and the wired tenant answers in its place (the header's fallback)
  return (wanted && platformIfReady()) || { who: tenant.implicit(), db: wired, fellBack: wanted };
}

/**
 * The tenant that is the platform operator for a notice. See the header:
 * asked again at each notice, never kept.
 */
function noticeOwner() {
  return operatorNow().who;
}

/**
 * @param {object} db          the caller's handle
 * @param {function} fn        (sendDb, origin) => …
 * @param {{kind?: string, platformOnly?: boolean}} [o] kind: what is being sent — the budget's name; a caller that
 *   gives none shares 'notice'. platformOnly: true — a notice that carries a tenant's own records (the text of one of
 *   its system alerts) and so must never be delivered by the FALLBACK: while the switch says platform and the wired
 *   tenant answers in its place, nothing is sent — fn is not run, no budget is spent, and the throw is coded
 *   OPERATOR_NOTICE_NO_PLATFORM, for every caller, the wired tenant included (it is "another tenant" while the
 *   switch is set). With the switch unset the wired tenant is the operator by design and the option changes nothing.
 */
function asOperator(db, fn, o) {
  const t = tenant.currentOrOnly('operatorNotice', asOperator);
  const { who: operator, db: operatorDb, fellBack } = operatorNow();
  if (o && o.platformOnly === true && fellBack === true) {
    const err = new Error('the platform operator cannot be had, and this notice is not sent by the fallback');
    err.code = 'OPERATOR_NOTICE_NO_PLATFORM';
    throw err;
  }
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
  // The operator's own handle — the tenant fn runs as — asked for inside its context, as it always was.
  return tenant.run(operator, () => fn(operatorDb(), origin));
}

/** `mail` with the origin in its subject and at the top of its text / html; unchanged (the same object) for the operator's own. */
function mark(origin, mail) {
  if (!origin) return mail;
  const out = { ...mail, subject: origin.tag + mail.subject };
  if (mail.text != null) out.text = `${origin.line}\n\n${mail.text}`;
  if (mail.html != null) out.html = `<p>${esc(origin.line)}</p>${mail.html}`;
  return out;
}

/** Test seam. reset: every budget, the fallback in use and the switch value last said. */
function _test({ reset } = {}) {
  if (reset) { spent.clear(); fallback = null; saidEnv = null; }
  return { BUDGET, WINDOW_MS, MAX_KEYS, keys: spent.size };
}

module.exports = { noticeOwner, asOperator, mark, _test };
