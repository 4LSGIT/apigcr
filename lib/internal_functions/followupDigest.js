// lib/internal_functions/followupDigest.js
//
/**
 * Follow-ups F3 — the recurring entry point (ref/FOLLOWUPS_DESIGN.md §6 "Digest"):
 *   followup_digest   the daily follow-ups email to each person whose time has
 *                     come (their days and time, My Settings), once per office day
 *
 * Auto-scanned by index.js: dropping this file in registers the function.
 *
 * Why a function of its own: no existing one can carry it — run_task_digest
 * refreshes task statuses and texts, lead_summary is per workflow,
 * mail_bounce_digest mails IT. Its own switch, ledger and recipients.
 *
 * CTA: DENIED (services/ctaService.js CTA_FN_DENYLIST) — plumbing that mails
 * staff their lists; no public link may start it.
 *
 *   followup_digest_action   (F3b) what a digest button does: Done, Snooze N
 *                     days or Not needed on ONE item, as the person the digest
 *                     went to. CTA-ELIGIBLE ON PURPOSE — it is the plan step of
 *                     the buttons followupDigestService mints (one CTA per item,
 *                     every param frozen at mint, no clicker input). Being
 *                     eligible, anything that runs an internal function can
 *                     NAME it: the workflow engine, POST /workflows/test-step
 *                     (any staff JWT, API keys), scheduled internal_function
 *                     jobs and every dispatcher that lands in
 *                     job_executor.executeJob (sequence steps, hook targets,
 *                     trigger and form-submit actions, the ingest pickers),
 *                     another SU-minted CTA, a workflow's create_cta. What
 *                     holds them is the CLICK BINDING, not the caller:
 *                       (i)   refused with _execution_id (the engine injects it
 *                             into every internal_function step) — a cheap
 *                             first refusal, not the boundary;
 *                       (d)   expect_last_inbound_at is required;
 *                       (ii)  digest_id is a followup_digests row of for_user in
 *                             claimed / sent / unsure whose `shown` lists the
 *                             item AND records the cta_links id the tick minted
 *                             for it (shown.buttons; the tick writes shown before
 *                             the send — a row without it sent nothing and
 *                             accepts nothing);
 *                       (a)   it acts only inside a click on THAT link: a
 *                             'running' cta_executions row (ctaService
 *                             claimAndOpen inserts it in the claim's
 *                             transaction, before the plan; mode once allows
 *                             one) younger than BUTTON_CLICK_WINDOW_MIN, of the
 *                             recorded cta_links id — named buttonName(item,
 *                             digest), su-minted, once, spent, attributed to
 *                             for_user, unexpired at the claim, the clicked
 *                             option this action — whose option is ONE step of
 *                             this function with frozen params equal to the
 *                             params handed in (key order ignored). No route
 *                             can make another caller hold that row: an SU's
 *                             hand-mint under the same name has another id, and
 *                             no route rewrites a link's options. Residue: a
 *                             caller passing the exact frozen params during the
 *                             seconds a real click on that same link runs (the
 *                             same action), and a superuser with the DB console
 *                             (rewriting shown or cta_links) — outside this
 *                             guard, as every table is.
 *                       (b)   at most BUTTON_DIGEST_MAX_AGE_DAYS old (office date);
 *                       (iii) for_user is active staff (STAFF_WHERE) holding
 *                             followups.manage.
 *                     A failed check is the quiet no-op "Nothing changed: this
 *                     link is no longer valid." — not a throw, so a test-step
 *                     or a scheduled job pages nobody. Only (i) and malformed
 *                     params throw, and no click reaches either: a minted
 *                     plan carries no _-key and only well-formed params.
 *                     It acts through followupActionService.act() — the only
 *                     writer — with actor 'cta'. Every expected no-op (closed,
 *                     a newer inbound, busy, gone, a failed guard) is
 *                     success:true with a sentence that starts "Nothing
 *                     changed:" — a success:false fails the CTA execution and
 *                     pages IT (ctaService executeOpened). Only a real fault
 *                     throws.
 *
 * Everything — who is due, the once-a-day ledger, the content — lives in
 * services/followupDigestService.js: read its header. Safe to invoke by hand
 * beside the recurring job: the ledger's UNIQUE (user_id, digest_date) claim
 * makes a second run skip whoever the first has claimed. The return value is
 * what the job stores in job_results.output_data.
 */

const fns = {};

fns.followup_digest = async (_params = {}, db) => {
  const digest = require('../../services/followupDigestService'); // lazy require (convention)
  const output = await digest.runTick(db);
  console.log(
    `[FOLLOWUPS DIGEST] enabled=${output.enabled}${output.stop ? ` stop=${output.stop}` : ''} due=${output.due} sent=${output.sent} ` +
    `empty=${output.empty} failed=${output.failed} skipped=${output.skipped} stuck_alerts=${output.stuck_alerts}`
  );
  return { success: true, output };
};

fns.followup_digest.__meta = {
  category: 'system',
  uiHidden: true,   // internal plumbing — driven by the "Follow-ups Digest" recurring job
  description:
    'Internal: sends the daily follow-ups email to each person who turned it on in My Settings, on their days ' +
    'and at their time, when the office is open — once per person per day. Gated on app_settings ' +
    'followup_digest_enabled (on unless 0). Driven by its recurring job — do not add to workflows. Not CTA-eligible.',
  params: [],
  example: {},
};

const { DateTime } = require('luxon');
const DIGEST_ACTIONS = Object.freeze(['done', 'snooze', 'not_needed']);
const DONE_SAYS = Object.freeze({ done: 'Marked done.', not_needed: 'Closed: no reply needed.' });
const posId = (v) => (/^\d{1,10}$/.test(String(v)) && Number(v) >= 1 ? Number(v) : null);
const nothing = (why) => ({ success: true, output: { changed: false, message: `Nothing changed: ${why}` } });
/** act()'s own sentences ("This follow-up is already closed.") under the "Nothing changed:" lead. */
const lowerFirst = (m) => String(m || '').replace(/^./, (c) => c.toLowerCase());
/** A param object compared key-order-insensitively (MySQL JSON re-orders keys on write). */
function canon(v) {
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}`;
  return JSON.stringify(v === undefined ? null : v);
}

fns.followup_digest_action = async (params = {}, db) => {
  // (i) never from a workflow step: the engine adds _execution_id to every internal_function step.
  if (params && Object.prototype.hasOwnProperty.call(params, '_execution_id')) {
    throw new Error('followup_digest_action runs only behind a follow-ups digest button, not in a workflow');
  }
  const p = params || {};
  const itemId = posId(p.item_id);
  const digestId = posId(p.digest_id);
  const forUser = posId(p.for_user);
  const action = DIGEST_ACTIONS.includes(p.action) ? p.action : null;
  if (!itemId || !digestId || !forUser || forUser > 127 || !action) {
    throw new Error('followup_digest_action: item_id, digest_id, for_user (1-127) and action (done | snooze | not_needed) are required');
  }
  const days = action === 'snooze' ? Number(p.snooze_days ?? 2) : null;
  if (action === 'snooze' && !(Number.isInteger(days) && days >= 1 && days <= 30)) {
    throw new Error('followup_digest_action: snooze_days must be a whole number of days, 1-30');
  }
  const digest = require('../../services/followupDigestService');           // lazy require (convention)
  const actions = require('../../services/followupActionService');         // lazy require (convention)
  const invalid = () => nothing('this link is no longer valid.');

  // (d) the digest's own read of the item is required: without it a newer inbound could not refuse.
  const expectAt = typeof p.expect_last_inbound_at === 'string' ? p.expect_last_inbound_at : '';
  if (!expectAt || Number.isNaN(Date.parse(expectAt))) return invalid();

  // (ii) + (b) a real digest of this person that may have been mailed, at most the links' life + a day
  // old (firm-local office date), whose recorded `shown` lists this item and the cta_links id the tick
  // minted for it. A row without `shown` (the tick writes it before the send: one that died earlier sent
  // nothing) accepts nothing.
  const oldest = DateTime.now().setZone(process.env.FIRM_TIMEZONE || 'America/Detroit')
    .minus({ days: digest.BUTTON_DIGEST_MAX_AGE_DAYS }).toISODate();
  const [[dg]] = await db.query(
    `SELECT shown FROM followup_digests
      WHERE id = ? AND user_id = ? AND state IN ('claimed', 'sent', 'unsure') AND digest_date >= ?`,
    [digestId, forUser, oldest]);
  let shown = dg ? dg.shown : null;
  if (typeof shown === 'string') { try { shown = JSON.parse(shown); } catch { shown = null; } }
  const listed = !!shown && typeof shown === 'object'
    && ['due_soon', 'new', 'open'].some((k) => Array.isArray(shown[k]) && shown[k].map(Number).includes(itemId));
  if (!listed) return invalid();
  const linkId = shown.buttons && typeof shown.buttons === 'object' ? posId(shown.buttons[String(itemId)]) : null;
  if (!linkId) return invalid();

  // (a) only INSIDE a click on THAT link: the CTA claim (ctaService claimAndOpen) inserts a 'running'
  // cta_executions row in the claim's transaction, before the plan runs — so a test-step, a scheduled
  // job, a sequence / hook / trigger / form action, another CTA (an SU's hand-mint under the same name
  // included: its id is not the recorded one) finds nothing here. The link must be the row the tick
  // minted and recorded: its id and name, su-minted, mode once and spent, attributed to for_user,
  // unexpired at the claim, the clicked option this action — and the option's single plan step this
  // function with exactly the params we were handed.
  const [clicks] = await db.query(
    `SELECT l.options FROM cta_links l JOIN cta_executions e ON e.cta_id = l.id
      WHERE l.id = ? AND l.name = ? AND l.mint_source = 'su' AND l.mode = 'once' AND l.status = 'used' AND l.attributed_user_id = ?
        AND l.expires_at > e.executed_at
        AND e.status = 'running' AND e.option_value = ? AND e.responded_via <> 'timeout'
        AND e.executed_at > NOW() - INTERVAL ${Number(digest.BUTTON_CLICK_WINDOW_MIN)} MINUTE`,
    [linkId, digest.buttonName(itemId, digestId), forUser, action]);
  const handed = canon(p);
  const bound = clicks.some((c) => {
    let opts = c.options;
    if (typeof opts === 'string') { try { opts = JSON.parse(opts); } catch { return false; } }
    const o = Array.isArray(opts) ? opts.find((x) => x && x.value === action) : null;
    const step = o && Array.isArray(o.plan) && o.plan.length === 1 ? o.plan[0] : null;
    return !!step && step.fn === 'followup_digest_action' && canon(step.params) === handed;
  });
  if (!bound) return invalid();

  // (iii) the person it was minted for is still active staff who may act on follow-ups.
  const [[u]] = await db.query(`SELECT \`user\`, roles FROM users WHERE \`user\` = ? AND ${digest.STAFF_WHERE}`, [forUser]);
  if (!u || !digest.rowCan(u, 'followups.manage')) return invalid();

  const now = new Date();
  const body = { expect_last_inbound_at: expectAt };
  let untilDay = null;
  if (action === 'snooze') {
    untilDay = DateTime.fromJSDate(now, { zone: process.env.FIRM_TIMEZONE || 'America/Detroit' }).startOf('day').plus({ days });
    body.until = untilDay.toISODate();
  }
  let res;
  try {
    res = await actions.act(db, itemId, action, body, { userId: forUser, now, cta: { digest_id: digestId } });
  } catch (e) {
    if (e && e.code === 'changed' && /new message/i.test(e.message)) return nothing('a new message arrived after this digest was sent. Open the Follow-ups page to see it.');
    if (e && e.code === 'changed') return nothing('this follow-up changed at the same moment. Open the Follow-ups page to see it.');
    if (e && e.code === 'busy') return nothing('someone else was changing this follow-up. Open the Follow-ups page to try again.');
    if (e && e.code === 'not_found') return nothing('this follow-up no longer exists.');
    throw e;
  }
  if (!res.changed) return nothing(lowerFirst(res.message || 'This follow-up is already closed.'));
  const message = action === 'snooze'
    ? `Snoozed until ${untilDay.setLocale('en-US').toFormat('cccc, LLLL d')}.`
    : DONE_SAYS[action];
  return { success: true, output: { changed: true, message, state: res.item ? res.item.state : null } };
};

fns.followup_digest_action.__meta = {
  category: 'system',
  uiHidden: true,   // the plan step of the follow-ups digest buttons — minted by followupDigestService, never picked by hand
  description:
    'Internal: what a follow-ups digest button does — Done, Snooze N days or Not needed on one follow-up, as the person the ' +
    'digest went to (actor cta). CTA-eligible on purpose: the digest mints one link per item with these params frozen. ' +
    'Acts only inside a click on its own digest button (anything else gets "Nothing changed"), on an item a recent digest of that ' +
    'person listed, while they are staff who may act on follow-ups; refused outright in a workflow step.',
  params: [
    { name: 'item_id', type: 'number', required: true, description: 'followup_items.id the digest listed.' },
    { name: 'action', type: 'string', required: true, description: "'done', 'snooze' or 'not_needed'." },
    { name: 'for_user', type: 'number', required: true, description: 'users.user the digest went to (the actor recorded).' },
    { name: 'digest_id', type: 'number', required: true, description: 'followup_digests.id of the digest that carried the button.' },
    { name: 'expect_last_inbound_at', type: 'string', required: true,
      description: "The item's last_inbound_at as the digest read it (ISO, UTC): a newer inbound refuses the action." },
    { name: 'snooze_days', type: 'number', required: false, default: 2,
      description: 'Snooze only: calendar days from the click, to the start of that firm-local day.' },
  ],
  example: { item_id: 42, action: 'done', for_user: 6, digest_id: 7, expect_last_inbound_at: '2026-12-10T15:00:00.000Z' },
};

module.exports = fns;
