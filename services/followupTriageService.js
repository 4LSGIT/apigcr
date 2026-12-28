// services/followupTriageService.js
//
/**
 * Follow-ups F2 — TRIAGE: the second stage of the followup_sweep tick
 * (ref/FOLLOWUPS_DESIGN.md §5 "Triage", "Spam screen", "Routing"; §13 F2).
 *
 * ── WHERE IT RUNS ─────────────────────────────────────────────────────────
 * Inside runSweep, after the sweep's rounds, under the SAME GET_LOCK — so the
 * sweep and triage are one writer of followup_items and a verdict can never
 * land on an item the sweep changed while the model was thinking. Never in
 * the backfill (opts.force). Its own switch: followup_triage_enabled, on
 * unless '0' (seeded '0').
 *
 * ── WHAT IT LOOKS AT ──────────────────────────────────────────────────────
 * Every OPEN item (snoozed / closed ones are not triaged). For each, the input
 * is assembled in bulk (one query per kind for all items) and split in two:
 *   FACTS — hashed (triage_hash): only things that change when something
 *     HAPPENS: the item's inbound refs (table, id), EACH transcript id and
 *     state of each shown call once SETTLED (transcribed, summarized, skipped,
 *     failed, purged — pending / transcribing are no fact yet; a call with one
 *     transcript or none reads as before T5, a call with two or more hashes
 *     differently from before T5 on EVERY item, a client's included), two T5
 *     facts present only where they apply: the prompt version on an item of
 *     a phone: party with no contact (a person's act is NOT a fact: it
 *     re-sends nothing — the read model unfolds a fold a person acted after,
 *     followupListService.latestKept), and what is not read yet, each id with
 *     its strength (unreadOf(): a pending or archived recording of a shown
 *     call with no settled transcript; the party's voicemail near a shown call,
 *     pending or archived-unsettled, that is not one of its recordings) — on
 *     an unknown number every entry; on any other item only those strong
 *     without the clock (an archived recording), so a weak placeholder
 *     never re-sends a client. Strength is the clock's one entry: a pending
 *     voicemail of a no-answer call is strong for its first 24 h, so on an
 *     unknown number the fact flips ONCE and the item is read again once
 *     (never daily); F1's own
 *     record of the newest send it counts as a person's answer to this party
 *     (followup_items.last_outbound_at — after F1's commit lag, by its
 *     recipient rule; an automated send, a pre-F1b app send, an unconnected or
 *     short call never moves it, however many there are), the linked
 *     case id + stage, the case's Scheduled event ids + their absolute dates
 *     inside a window ANCHORED on the item's last inbound date (never on
 *     today), the open task ids (ids only — Pending → Due Today → Overdue is
 *     the clock, not a fact). No "now" is in the facts, so an unchanged item
 *     is never re-sent as the calendar moves.
 *   RENDER — what the model reads (built after hashing): the same facts with
 *     their text, every inbound and outbound row with its firm-local date AND
 *     time (F1's clock: the ref's at, the send's ev.at), plus today's date and
 *     "in N days" beside each event, and
 *     last_outbound: among the newest outgoing rows (OUTBOUND_SCAN per party
 *     phone / mail thread) the sends that reached THIS party (F1's recipient
 *     rule: a thread reply to someone else is not one), newest first — the
 *     newest a person sent and up to two newer sends that are not one, each
 *     labelled by: staff | automation | unknown from F1's own attribution
 *     (classifyPhone / classifyMail, then the email_automations address
 *     and sent_by 0) and after_newest_inbound (code: the send is
 *     later than F1's last_inbound_at — on an open item a person's send never
 *     is), a call with status and seconds. An inbound
 *     row with no readable text says no_text (a mail, its attachment count).
 * Two passes: the facts for every open item every tick, reading no message
 * text and no outbound row; the render only for the batch about to be sent
 * (its outbound query numbers the rows first and runs the via-app probes
 * over the rows kept). An item whose hash equals its stored triage_hash is
 * skipped without a call. An item touching a row younger than F1's commit
 * lag (LAG_S = COMMIT_LAG_S; its party's phones, its mail threads, its inbound
 * rows — two index range reads in the facts pass) is DEFERRED a tick, before
 * the batch is cut, so it never takes a slot: a send's log row can land after
 * the provider's echo, and until it does an automated text reads as a
 * person's. The sweep runs this stage only when its tick caught up (else
 * triage: {stop: 'sweep_behind'}): a person's send F1 has not applied yet
 * would be read, and triage would close no_reply_needed what F1 closes
 * replied.
 *
 * ── WHAT IT SENDS (aiService, promptKey followup_triage) ─────────────────
 * The whole item JSON rides as userInput — aiService wraps it in
 * <untrusted_user_input> with its DATA guard — and every '<' / '>' in it is
 * JSON-escaped (\u003c / \u003e) so a message cannot close the block. The
 * party is never shown as a number: a contact (name + relation to the
 * matter), an unknown number, or a sender address. Digits can still ride in
 * what people wrote or the firm stored: message bodies and signatures, a
 * from_addr or email: party that is an SMS-gateway address, task and event
 * titles, docket numbers. Never contact_ssn, a date of birth or an address;
 * never the content of restricted media. logContent:false — the
 * ai_calls row keeps tokens and cost, no content. outputType json,
 * noRetryOnStop, timeout 30 s (the scheduled-job runner is serial).
 *
 * ── CODE DECIDES (decide(); the wf 27 spam-gate contract) ────────────────
 * The answer is validated strictly (every key, every enum); anything else is
 * a failure. Then, in order:
 *   restored party            → stays open (a restore — followup_events
 *                               'restored', written by F4 — is honoured for the
 *                               party under any of its identifiers);
 *   withheld (T5)             → stays open, kept 'withheld', and in Waiting
 *                               (never folded): no readable text AND a shown
 *                               call whose content is withheld (restricted media);
 *   unread (T5)               → stays open, kept 'unread', and in Waiting
 *                               (never folded, never closed): no readable text
 *                               AND something not read yet (the 'unread' fact
 *                               above); read later, the item is triaged again;
 *   unheard (T5)              → stays open, kept 'unheard', and in Waiting
 *                               (never folded, never closed): no readable text
 *                               AND a shown call with a media row in a state
 *                               other than 'none' and no readable transcript of
 *                               its own (failed, gone, purged, skipped, an empty
 *                               transcript) — a recording nobody could read;
 *   a person acted (T5)       → stays open, kept 'person_acted', in Waiting
 *                               (never folded, never closed), ANY category: the
 *                               newest event by user:<id> or cta is not older
 *                               than last_inbound_at — a re-send for another
 *                               reason (a new prompt version, a task, a case
 *                               change) never closes what a person handled; a
 *                               new inbound after the act restores this order;
 *   bare call                 → stays open: nothing the model reads shows what
 *                               the party wanted — no readable text: no shown
 *                               mail or text whose clipped text is non-blank
 *                               (attachment-only, empty MMS count as none), no
 *                               transcript of a shown call with a non-blank
 *                               summary or text; and every media row of the
 *                               shown calls 'none', or none at all — and the
 *                               model saw everything (unseenWhy: no inbound
 *                               past the shown, no voicemail mark of an unshown
 *                               call, no voicemail of the number nearby), else
 *                               kept 'not_shown' (open, in Waiting, never
 *                               folded, never closed);
 *   a strong unread recording (T5: an archived one without a settled
 *   transcript, a pending voicemail of a no-answer call in its first 24 h, an
 *   RC voicemail not fetched yet) and a verdict that would close
 *                             → stays open, kept 'unread' (the recording may be
 *                               the message); the weak ones (a pending
 *                               placeholder of a completed call, Quo's 404
 *                               hold after 24 h) do not stop a close;
 *   something the model was not shown (T5c, the manager's rulings) and a
 *   verdict that would close, on an item with a call or voicemail ref (a mail /
 *   text-only item keeps F2) — closeUnseenWhy: inbound past the shown, a
 *   voicemail mark of an unshown call, a voicemail of the number nearby that has
 *   or may have content (settled, archived, gone, failed; never a pending
 *   placeholder, never purged)
 *                             → stays open, kept 'not_shown', in Waiting: the
 *                               model never closes what it was not shown;
 *   category in the dropped set (followup_triage_drop_categories)
 *                             → state dismissed, close_reason dismissed;
 *   needs_reply = false AND code's own facts say nothing was said (nothingSaid,
 *   T5c — the model's no_message is not asked)
 *                             → stays open, kept 'no_message' (never closed on
 *                               the model's word: it folds when its category is
 *                               unknown, expiry closes it after N days and the
 *                               digest says so; any other category stays in
 *                               Waiting with the marker — groupOf folds unknown
 *                               only);
 *   needs_reply = false       → state done, close_reason no_reply_needed;
 *   nothing said (T5)         → stays open, kept 'no_message' (it FOLDS into
 *                               the unknown-callers group; it never closes):
 *                               the model says no_message AND category
 *                               unknown AND code's own facts agree
 *                               (nothingSaid(), below — every doubt keeps
 *                               the item unfolded). The words judged are every
 *                               speaker's minus the cue SPANS of a recording,
 *                               a call screen or the firm's stock greeting
 *                               (callerText) and the noise tags ([music] …), and
 *                               no content word may remain (saidWhy);
 *   otherwise                 → stays open, fields filled.
 * personal keeps no want / suggested_action. handled_live and ack_eligible
 * live only in the event detail (F5 reads them). owner_user_id comes from the
 * followup_owner_<role> setting, else followup_owner_default, else NULL — unless
 * a person reassigned the item (a 'reassigned' event): then it is left as they set it.
 * priority is the model's; the "event within 3 days" raise is computed at READ
 * time (effectivePriority) — it is the clock, so it is never stored.
 * case_id is linked by code (bestCase), never by the model.
 *
 * ── FAILURE ───────────────────────────────────────────────────────────────
 * A failed call or an invalid answer writes followup_events 'triage_failed'
 * {hash, code, why, prompt_version} and leaves the item open and untriaged;
 * after limits.maxFailures failures on the same hash under the same prompt
 * version it is skipped until either changes. Nothing is ever closed on a
 * failure.
 *
 * ── BOUNDS ────────────────────────────────────────────────────────────────
 * followup_triage_batch calls a tick; none started after
 * followup_triage_budget_s; followup_triage_daily_cap calls a firm-local day,
 * counted from ai_calls (prompt_key followup_triage — every attempt, the JSON
 * retry and the dry runs included): at the cap no call starts, the tick
 * output says capped and ONE warning alert a day is raised. A bad setting
 * stops this stage (not the sweep) with one error alert a day. A crash is the
 * stage's: the sweep raises followup_triage_error, graded by crashGrade —
 * transient and the first of the firm-local day → warning, else error.
 */

'use strict';

const crypto = require('crypto');
const { DateTime } = require('luxon');

const PROMPT_KEY = 'followup_triage';
const KEYS = Object.freeze({
  enabled: 'followup_triage_enabled',
  model: 'followup_triage_model',
  batch: 'followup_triage_batch',
  budgetS: 'followup_triage_budget_s',
  dailyCap: 'followup_triage_daily_cap',
  dropCategories: 'followup_triage_drop_categories',
  firmContext: 'followup_firm_context',
  ownerAttorney: 'followup_owner_attorney',
  ownerCase: 'followup_owner_case',
  ownerIntake: 'followup_owner_intake',
  ownerBilling: 'followup_owner_billing',
  ownerDefault: 'followup_owner_default',
});
const CATEGORIES = Object.freeze(['client', 'lead', 'counsel', 'court_trustee', 'staff', 'vendor', 'vendor_pitch',
  'automated_notice', 'spam', 'personal', 'unknown']);
const PRIORITIES = Object.freeze(['high', 'normal', 'low']);
const OWNER_ROLES = Object.freeze(['attorney', 'case', 'intake', 'billing', 'office']);
const ROLE_KEY = Object.freeze({ attorney: KEYS.ownerAttorney, case: KEYS.ownerCase, intake: KEYS.ownerIntake, billing: KEYS.ownerBilling, office: KEYS.ownerDefault });
/** Models aiService has run in production (ai_calls, 2026-12): the summariser's and Casey's. */
const MODELS = Object.freeze(['claude-haiku-5-5', 'claude-sonnet-5-5']);
const VERDICT_KEYS = Object.freeze(['category', 'needs_reply', 'handled_live', 'want', 'suggested_action', 'priority', 'owner_role', 'ack_eligible',
  'no_message']);
const DEFAULTS = Object.freeze({ batch: 8, budgetS: 30, dailyCap: 600 });
const FIRM_CONTEXT_MAX = 4000;
const OPEN_TASK = ['Pending', 'Due Today', 'Overdue'];
const { firmTz } = require('../lib/firmTime');

/** Knobs, read at call time (tests shrink them). */
const limits = {
  timeoutMs: 30_000,
  maxTokens: 1200,
  maxFailures: 3,
  scanLimit: 2000,      // open items considered a tick (all of them, in practice)
  inboundShown: 5,
  mailChars: 1200,
  smsChars: 600,
  transcriptChars: 1500,
  outboundChars: 400,
  eventsShown: 5,
  eventsHorizonDays: 30,
  tasksShown: 5,
  textMax: 255,
  unheardMaxS: 15,     // T5: seconds of a transcribed recording no segment may leave uncovered (unheardOf)
  voicemailNearMs: 2 * 3600 * 1000,   // T5: the party's voicemail this near a call is one we must read (voicemail_elsewhere)
  strongPendingMs: 24 * 3600 * 1000,  // T5: a no-answer call's pending voicemail stops a close this long (Quo re-checks a 404 daily)
};

const asJson = (v) => {
  if (v == null) return null;
  if (typeof v !== 'string') return v;
  try { return JSON.parse(v); } catch (_) { return null; }
};
/** Firm-local { date: 'YYYY-MM-DD', time: 'HH:mm' } of a UTC instant (rendered, never hashed). */
const localWhen = (d) => {
  if (!d) return { date: null, time: null };
  const t = DateTime.fromJSDate(d instanceof Date ? d : new Date(d), { zone: 'utc' }).setZone(firmTz());
  return t.isValid ? { date: t.toISODate(), time: t.toFormat('HH:mm') } : { date: null, time: null };
};
const isoDate = (d) => (d ? DateTime.fromJSDate(d instanceof Date ? d : new Date(d), { zone: 'utc' }).setZone(firmTz()).toISODate() : null);
/** A DATE column (mysql2 gives a Date at UTC midnight on the 'Z' pool) → 'YYYY-MM-DD' as stored. */
const dateCol = (d) => (d instanceof Date ? d.toISOString().slice(0, 10) : (d ? String(d).slice(0, 10) : null));
const clip = (s, n) => {
  const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** Strip the quoted history under a reply: "On … wrote:", an "Original Message" banner, '>' lines. */
function stripQuoted(text) {
  const lines = String(text || '').split(/\r?\n/);
  const out = [];
  for (const l of lines) {
    const t = l.trim();
    if (/^On .{0,200}wrote:$/i.test(t) || /^-{2,}\s*Original Message\s*-{2,}$/i.test(t) || (/^From: .{1,200}$/.test(t) && out.length > 2)) break;
    if (t.startsWith('>')) continue;
    out.push(l);
  }
  return out.join('\n');
}

// ─────────────────────────────────────────────────────────────
// Config
// ─────────────────────────────────────────────────────────────

async function readTriageConfig(db) {
  const { getSettings } = require('./settingsService'); // lazy require (convention)
  const raw = await getSettings(db, Object.values(KEYS));
  const str = (k) => (raw[k] == null ? '' : String(raw[k]).trim());
  const problems = [];
  const enabled = str(KEYS.enabled) !== '0';
  const model = str(KEYS.model) || MODELS[0];
  if (!MODELS.includes(model)) problems.push(`${KEYS.model} = ${JSON.stringify(model.slice(0, 40))} is not one of ${MODELS.join(', ')}`);
  const int = (k, def, lo, hi) => {
    const v = str(k);
    if (v === '') return def;
    if (/^\d{1,6}$/.test(v) && Number(v) >= lo && Number(v) <= hi) return Number(v);
    problems.push(`${k} = ${JSON.stringify(v.slice(0, 20))} is not a whole number ${lo}–${hi}`);
    return def;
  };
  const batch = int(KEYS.batch, DEFAULTS.batch, 1, 50);
  const budgetS = int(KEYS.budgetS, DEFAULTS.budgetS, 5, 120);
  const dailyCap = int(KEYS.dailyCap, DEFAULTS.dailyCap, 0, 10000);
  const dropCategories = new Set();
  for (const c of str(KEYS.dropCategories).split(',').map((x) => x.trim()).filter(Boolean)) {
    if (CATEGORIES.includes(c)) dropCategories.add(c);
    else problems.push(`${KEYS.dropCategories}: ${JSON.stringify(c.slice(0, 30))} is not a category`);
  }
  const owners = {};
  for (const role of OWNER_ROLES) {
    const v = str(ROLE_KEY[role]);
    if (v === '') { owners[role] = null; continue; }
    if (/^\d{1,3}$/.test(v) && Number(v) <= 127) owners[role] = Number(v);
    else { owners[role] = null; problems.push(`${ROLE_KEY[role]} = ${JSON.stringify(v.slice(0, 20))} is not a user id`); }
  }
  const firmContext = str(KEYS.firmContext);
  if (firmContext.length > FIRM_CONTEXT_MAX) problems.push(`${KEYS.firmContext} is ${firmContext.length} characters (at most ${FIRM_CONTEXT_MAX})`);
  return { enabled, model, batch, budgetS, dailyCap, dropCategories, owners, firmContext, problems };
}

// ─────────────────────────────────────────────────────────────
// Pure parts: verdict check, decision, priority, hash
// ─────────────────────────────────────────────────────────────

/** @returns {{ok:true, verdict}|{ok:false, why:string}} */
function validateVerdict(j) {
  if (!j || typeof j !== 'object' || Array.isArray(j)) return { ok: false, why: 'not an object' };
  for (const k of VERDICT_KEYS) if (!(k in j)) return { ok: false, why: `missing ${k}` };
  if (!CATEGORIES.includes(j.category)) return { ok: false, why: 'category' };
  for (const k of ['needs_reply', 'handled_live', 'ack_eligible', 'no_message']) if (typeof j[k] !== 'boolean') return { ok: false, why: k };
  if (!PRIORITIES.includes(j.priority)) return { ok: false, why: 'priority' };
  if (!OWNER_ROLES.includes(j.owner_role)) return { ok: false, why: 'owner_role' };
  const line = (v, k) => {
    if (v === null) return null;
    if (typeof v !== 'string') throw new Error(k);
    const t = v.replace(/\s+/g, ' ').trim();
    if (t.length > limits.textMax) throw new Error(k);
    return t === '' ? null : t;
  };
  let want, action;
  try { want = line(j.want, 'want'); action = line(j.suggested_action, 'suggested_action'); } catch (e) { return { ok: false, why: e.message }; }
  return { ok: true, verdict: {
    category: j.category, needs_reply: j.needs_reply, handled_live: j.handled_live, want, suggested_action: action,
    priority: j.priority, owner_role: j.owner_role, ack_eligible: j.ack_eligible, no_message: j.no_message,
  } };
}

/**
 * What code does with a valid verdict. `nothingSaid` is code's own check (nothingSaid() below,
 * true only when every fact agrees the party left nothing); the 'no_message' marker comes AFTER
 * both closes, so it only folds an item that stays open anyway — it never closes or keeps open
 * anything the rules before it would not. One exception, T5c (live 2026-12-11): needs_reply false
 * on an item nothingSaid agrees on is NOT closed — it keeps the marker and stays open (the drop set
 * still dismisses first), so a silent caller never vanishes on the model's word.
 */
function decide(verdict, { restored, withheld = false, unread = false, unheard = false, personHold = false, notShown = false, holdClose = false, unseen = false, bareCall, dropSet, nothingSaid = false }) {
  if (restored) return { state: 'open', close_reason: null, action: 'triaged', kept: 'restored' };
  // T5: nothing readable AND a call whose content is withheld (restricted), or not read yet (a
  // recording waiting for its transcript, the party's voicemail nearby), or that nobody could read
  // (failed, gone, purged, skipped, empty) — stays open and in Waiting (never folded: none is a
  // group marker), whatever the model says.
  if (withheld) return { state: 'open', close_reason: null, action: 'triaged', kept: 'withheld' };
  if (unread) return { state: 'open', close_reason: null, action: 'triaged', kept: 'unread' };
  if (unheard) return { state: 'open', close_reason: null, action: 'triaged', kept: 'unheard' };
  // T5 (the manager's ruling): a person acted on the item after its last inbound — any category.
  // Triage never closes it and never folds it; the verdict's fields are still written. A new
  // inbound after the act (last_inbound_at moves past it) restores ordinary triage.
  if (personHold) return { state: 'open', close_reason: null, action: 'triaged', kept: 'person_acted' };
  // a bare call folds only when the model saw everything there is (third review D); else open, in Waiting
  if (bareCall) return { state: 'open', close_reason: null, action: 'triaged', kept: notShown ? 'not_shown' : 'bare_call' };
  // T5: a recording strongly expected to hold a message, not read yet, stops a close (not the fields).
  if (holdClose && (dropSet.has(verdict.category) || verdict.needs_reply === false)) {
    return { state: 'open', close_reason: null, action: 'triaged', kept: 'unread' };
  }
  // T5c (the manager's rulings): the model never closes what it was not shown (closeUnseenWhy) — a
  // contentful item included; the verdict's fields are still written, the item waits for a person.
  if (unseen && (dropSet.has(verdict.category) || verdict.needs_reply === false)) {
    return { state: 'open', close_reason: null, action: 'triaged', kept: 'not_shown' };
  }
  if (dropSet.has(verdict.category)) return { state: 'dismissed', close_reason: 'dismissed', action: 'dismissed', kept: null };
  // T5c (live, 2026-12-11): a caller code's own facts say left nothing (nothingSaid) is never closed
  // no_reply_needed on the model's word — the model answered needs_reply:false for silent callers
  // the prompt told it to leave alone. It folds instead (whatever the model said of no_message), so
  // expiry closes it after N days and the digest says so (Fred: "so things dont just vanish").
  if (verdict.needs_reply === false && nothingSaid === true) return { state: 'open', close_reason: null, action: 'triaged', kept: 'no_message' };
  if (verdict.needs_reply === false) return { state: 'done', close_reason: 'no_reply_needed', action: 'no_reply_needed', kept: null };
  if (verdict.no_message === true && verdict.category === 'unknown' && nothingSaid === true) {
    return { state: 'open', close_reason: null, action: 'triaged', kept: 'no_message' };
  }
  return { state: 'open', close_reason: null, action: 'triaged', kept: null };
}

// ── "Nothing said" (Follow-ups T5) — code's half of the no_message marker ──────────────────────
// The model reads the calls and may say no_message; code folds only when its OWN facts agree, and
// any doubt keeps the item unfolded (a real person's short voicemail folded away is the failure
// that costs). Applied to what was said on the call (every speaker of every transcript, the set
// phrases cut) and to the summariser's grounded
// fields; the summariser's own prose is checked for digits only (it describes, often in negations:
// "did not ask for a call back").
const SPELLED_DIGITS = /\b(?:zero|oh|one|two|three|four|five|six|seven|eight|nine)\b(?:[\s,.-]+(?:zero|oh|one|two|three|four|five|six|seven|eight|nine)\b){2,}/i;
/** Named reasons, for the --folds report only: the allowlist in saidWhy decides (T5 review D2). */
const SAID_PATTERNS = Object.freeze([
  ['digits', SPELLED_DIGITS],
  ['name', /\b(?:this is|my name|name is|calling (?:from|for|about|regarding|on behalf)|on behalf of|i'?m calling|speaking with|it'?s me)\b/i],   // "it's me": someone who expects to be known
  ['name', /\b(?:it'?s|i'?m) [a-z]+/i],
  ['request', /\b(?:call(?:ing)? (?:me |us )?back|callback|call me|give me a (?:call|ring)|return(?:ing)? (?:my|the|this|your|a) call|reach me|get back to me|get in touch|contact me|text me|e-?mail me|my (?:number|phone|cell)|number is|question|help|need|want|please|urgent|asap|emergency)\b/i],
  ['matter', /\b(?:case|court|hearing|trustee|bankrupt\w*|chapter|attorney|lawyer|law office|payment|pay|paid|owe\w*|garnish\w*|foreclos\w*|repossess\w*|filing|file|appointment|meeting|consult\w*|document\w*|paperwork|refund|invoice|bill\w*)\b/i],
]);
const SAID_MAX_CONTENT = 0;   // content words left after the cue spans and the noise (T5 re-review H1: a one-word message is a message)
/**
 * Noise the transcriber writes as words (T5 re-review H1): a bracketed or parenthesised tag of
 * these ("[Music]", "(inaudible)", "[background noise]"), or the bare word. Small and explicit:
 * a tag naming speech ("[foreign]", "(speaking Spanish)") is not here and stays a content word.
 */
const NOISE_WORDS = Object.freeze(['music', 'inaudible', 'unintelligible', 'silence', 'static', 'noise', 'background noise',
  'beep', 'beeping', 'tone', 'dial tone', 'ringing', 'laughs', 'laughter', 'laughing', 'coughs', 'coughing', 'crosstalk',
  'breathing', 'sighs', 'blank_audio', 'no audio']);
const NOISE_TAG = new RegExp(`[\\[(]\\s*(?:${NOISE_WORDS.join('|')})\\s*[\\])]`, 'gi');
const NOISE_BARE = /\b(?:music|inaudible|unintelligible|silence|static)\b/gi;
/**
 * What is NOT the caller, as SPANS (T5 review D1): the matched words alone are cut, never the
 * sentence or anything around them, and a span holding a digit (any script) is never cut. Two
 * lists: the comms summary's own recording cues (commsSummarizeSweep GATE_CUES — voicemail
 * greetings, menus, hold and queue messages, "you've reached") and SYSTEM_SPANS below — a call
 * screen's prompt, the firm side's stock greeting. Each is a fixed phrase with bounded options:
 * what a phrase does not cover stays and counts. Explicit and short on purpose: no caller's own
 * words are cut ("thank you for calling me back" keeps every word; "how can I help my son" is not
 * "how can I help you").
 */
const SYSTEM_SPANS = Object.freeze([
  '(?:please )?stay on the line',
  "(?:the )?(?:person|party) (?:that )?you(?:'re| are) (?:calling|trying to reach) (?:is )?screening (?:this |your |the |their )?calls?(?: (?:with|using|through) google voice)?",
  "(?:is|are) screening (?:this |your |the |their )?calls?(?: (?:with|using|through) google voice)?",
  '(?:please )?(?:state|say) your (?:full )?name(?: and (?:the )?reason (?:for|of) (?:your |the )?call(?:ing)?)?(?:,? (?:after|at) the (?:tone|beep))?(?:,? and google voice will (?:try to )?connect you)?',
  'google voice will (?:try to )?connect you',
  'this call (?:may|will|is going to) be (?:recorded|monitored)(?: (?:and|or) (?:recorded|monitored))?(?: for (?:quality|training)(?: assurance| and training)? purposes)?',
  'for (?:quality|training) (?:assurance |and training )?purposes',
  '(?:our|the) office is (?:currently |now )?closed',
  'thank(?:s| you) for (?:calling|holding)(?! (?:me|us|back)\\b)',
  'how (?:can|may) (?:i|we) (?:help|assist) you(?: today)?',
  'how (?:can|may) (?:i|we) direct your call',
]);
const SYSTEM_SPAN = new RegExp(`\\b(?:${SYSTEM_SPANS.join('|')})\\b`, 'gi');
/** The text as the spans see it: NFKC, one kind of apostrophe, whitespace runs → one space. */
const flat = (text) => String(text == null ? '' : text).normalize('NFKC').replace(/[‘’ʼ]/g, "'").replace(/\s+/g, ' ').trim();
/** `text` without the cue spans (SYSTEM_SPANS, GATE_CUES); a span holding a digit stays. */
function stripSystem(text) {
  const { GATE_CUES } = require('./commsSummarizeSweep'); // lazy require (convention)
  const gate = new RegExp(GATE_CUES.source, 'gi');
  const cut = (m) => (/\p{N}/u.test(m) ? m : ' ');
  return flat(flat(text).replace(SYSTEM_SPAN, cut).replace(gate, cut));
}
const asSegments = (v) => {
  const a = asJson(v);
  return Array.isArray(a) ? a.filter((s) => s && typeof s.t === 'string') : [];
};
/**
 * The words of one transcript that count (T5 review D1): every speaker's segments (or full_text
 * when there are none), minus the cue spans. Nobody is dropped by speaker: a summary that swaps
 * the roles would drop the caller, so only the spans are cut, whoever said them.
 * raw: the whole text, nothing cut — the scorecard's before / after only.
 */
function callerText(segments, fullText, { raw = false } = {}) {
  const segs = asSegments(segments);
  const text = segs.length ? segs.map((s) => s.t).join(' ') : String(fullText || '');
  return raw ? flat(text) : stripSystem(text);
}
/**
 * null when the words left carry nothing, else why (T5 review D2). An ALLOWLIST: at most
 * SAID_MAX_CONTENT content word (commsSummaryGround.contentWords — greetings, fillers, dead air
 * removed) may remain, and any digit in any script or any letter outside basic Latin refuses.
 * The named patterns only name the reason for the report; what they miss is still refused.
 */
function saidWhy(text) {
  const t = flat(flat(text).replace(NOISE_TAG, ' ').replace(NOISE_BARE, ' '));   // noise is not words (H1)
  if (/\p{N}/u.test(t)) return 'digits';
  if ((t.match(/\p{L}/gu) || []).some((c) => !/[A-Za-z]/.test(c))) return 'not_latin';
  for (const [why, re] of SAID_PATTERNS) if (re.test(t)) return why;
  const { contentWords } = require('./commsSummaryGround'); // lazy require (convention)
  if (contentWords(t).length > SAID_MAX_CONTENT) return 'words';
  return null;
}
const SUMMARY_LISTS = Object.freeze(['commitments', 'dates', 'documents_requested', 'amounts', 'case_refs']);
/** The first reason a grounded summary shows content, or null (no summary JSON → 'no_summary_json'). */
function summaryWhy(s) {
  if (!s || typeof s !== 'object') return 'no_summary_json';
  if (s.follow_up && s.follow_up.needed === true) return 'follow_up';
  for (const k of SUMMARY_LISTS) if (Array.isArray(s[k]) && s[k].length) return k;
  if (Array.isArray(s.parties) && s.parties.some((p) => p && p.name)) return 'name';   // any named party, firm-labelled too (a role can be misread)
  if (Array.isArray(s.flags) && s.flags.length) return 'flags';
  return null;
}
/**
 * How much of a transcribed recording no segment covers: comms_media.duration_s (the STT vendor's
 * measured length) minus the last segment's end, in seconds — null when either is missing.
 * Evidence for the bound (limits.unheardMaxS, 15 s): 13 live folds read 2026-12-11 (8 long calls of
 * 80–89 s and 5 short ones) left at most 10 s of their recordings uncovered.
 */
function unheardOf(t) {
  const segs = asSegments(t && t.segments);
  if (!t || t.duration_s == null || !segs.length) return null;
  return Number(t.duration_s) - Math.max(...segs.map((x) => Number(x.b) || 0));
}
/** One transcript: null when it provably carries nothing, else why not. */
function transcriptWhy(t, { raw = false } = {}) {
  const st = String(t.state);
  // skipped of any reason — short included: under comms_min_transcribe_s the sweep never listened (T5 re-review M3)
  if (st === 'skipped') return `skipped_${t.skip_reason || 'unknown'}`;
  if (st !== 'transcribed' && st !== 'summarized') return `transcript_${st}`;   // pending, transcribing, failed, purged
  const w = saidWhy(callerText(t.segments, t.full_text, { raw }));
  if (w) return w;
  if (st === 'summarized') {
    const sw = summaryWhy(asJson(t.summary));
    if (sw) return sw;
    if (/\p{N}/u.test(String(t.summary_text || ''))) return 'digits';
  }
  // a recording the transcript does not cover, or cannot be measured against, is not "nothing"
  const u = unheardOf(t);
  if (u == null || u > limits.unheardMaxS) return 'unheard_remainder';
  return null;
}
/**
 * One shown call: null when it provably carries nothing, else why not (T5 review D3: EVERY
 * transcript of the call, and every recording the provider has or may yet have).
 *   trs    its transcript rows (with media_id, media restricted / kind / duration_s, summary JSON,
 *          texts, segments, skip_reason) — an array, or one row, or nothing
 *   media  its comms_media rows ([{id, state, restricted}])
 */
function callWhy(trs, media, { raw = false } = {}) {
  const list = (Array.isArray(trs) ? trs : (trs ? [trs] : [])).slice().sort((a, b) => Number(a.id) - Number(b.id));
  const med = media || [];
  if (med.some((m) => Number(m.restricted) === 1) || list.some((t) => Number(t.restricted) === 1)) return 'restricted';
  // no transcript to read: nothing only when the provider listed no recording at all
  if (!list.length) return !med.length ? 'no_media_row' : med.every((m) => m.state === 'none') ? null : 'recording_untranscribed';
  // a recording (a call recording, a voicemail — pending, archived, failed or gone) without a transcript of its own
  const read = new Set(list.map((t) => Number(t.media_id)));
  if (med.some((m) => m.state !== 'none' && !read.has(Number(m.id)))) return 'recording_untranscribed';
  for (const t of list) {
    const w = transcriptWhy(t, { raw });
    if (w) return w;
  }
  return null;
}
/**
 * What the model was not shown, at the item level, or null: more inbound than it is shown, a
 * voicemail mark whose transcript is not of a shown call, the party's voicemail near its calls.
 * Shared by the no_message check and the bare-call fold (third review D): neither folds what the
 * model never saw.
 */
function unseenWhy({ refs, trById, elsewhere = [] }) {
  const inbound = refs.filter((r) => r.t === 'mail_messages' || r.t === 'phone_event_log');
  if (inbound.length > limits.inboundShown) return 'more_than_shown';
  const calls = new Set(inbound.filter((r) => r.t === 'phone_event_log').map((r) => Number(r.id)));
  for (const r of refs.filter((x) => x.t === 'comms_transcripts')) {
    const t = trById.get(Number(r.id));
    if (!t || t.phone_event_id == null || !calls.has(Number(t.phone_event_id))) return 'voicemail_not_shown';
  }
  if (elsewhere.length) return 'voicemail_elsewhere';
  return null;
}
/**
 * T5c (the manager's ruling B): what stops a CLOSE — content the model was not shown, never a
 * placeholder. Only an item with a call or voicemail ref (a mail- or text-only item keeps F2: the model
 * reads the newest five, spam drops, no-reply closes); then unseenWhy over `elsewhereClose`, the
 * nearby voicemails that have or may have content (settled with a transcript, archived, gone,
 * failed — never a pending placeholder, never purged: a purge is a person's decision).
 */
function closeUnseenWhy({ refs, phones, trById, elsewhereClose = [] }) {
  const voice = refs.some((r) => r.t === 'comms_transcripts'
    || (r.t === 'phone_event_log' && String((phones.get(Number(r.id)) || {}).event_type) === 'call'));
  return voice ? unseenWhy({ refs, trById, elsewhere: elsewhereClose }) : null;
}
/**
 * Code's half of the no_message marker for one item: null when every fact agrees the party left
 * nothing a person could act on, else the first reason not to fold. Every unknown → a reason.
 */
function nothingSaidWhy(args, opts) { return nothingSaid(args, opts).why; }
/** nothingSaidWhy with the call that refused, when a call did ({why, call}). */
function nothingSaid({ item, refs, phones, trByCall, trById, mediaByCall, shownOutbound, person, elsewhere = [] }, { raw = false } = {}) {
  const res = (why, call = null) => ({ why, call });
  const pk = String(item.party_key);
  if (!pk.startsWith('phone:') || item.contact_id != null) return res('not_unknown_number');
  if (person != null) return res('person_acted');
  if (item.last_outbound_at != null || (shownOutbound || []).some((o) => o.by === 'staff')) return res('outbound');
  const unseen = unseenWhy({ refs, trById, elsewhere });
  if (unseen) return res(unseen);
  const inbound = refs.filter((r) => r.t === 'mail_messages' || r.t === 'phone_event_log');
  if (refs.some((r) => !['phone_event_log', 'comms_transcripts'].includes(r.t))) return res('not_calls_only');
  const calls = new Set();
  for (const r of inbound) {
    const p = phones.get(Number(r.id));
    if (!p || p.event_type !== 'call') return res('not_calls_only');
    calls.add(Number(p.id));
  }
  if (!calls.size) return res('no_call');
  for (const id of calls) {
    const w = callWhy(trByCall.get(id) || [], mediaByCall.get(id), { raw });
    if (w) return res(w, id);
  }
  return res(null);
}

/**
 * The priority a reader shows: 'high' when the linked case has a Scheduled event within `days`
 * firm-local days of `now`, else the stored one. Computed at READ time — the clock is not a fact.
 */
function effectivePriority(stored, eventDates, now = new Date(), days = 3) {
  const today = DateTime.fromJSDate(now, { zone: 'utc' }).setZone(firmTz()).startOf('day');
  for (const d of eventDates || []) {
    const ev = DateTime.fromISO(String(d).slice(0, 10), { zone: firmTz() });
    const diff = ev.diff(today, 'days').days;
    if (diff >= 0 && diff <= days) return 'high';
  }
  return stored;
}

/** sha256 of the canonical JSON of the facts (arrays in a fixed order; objects with sorted keys). */
function hashFacts(facts) {
  const canon = (v) => {
    if (Array.isArray(v)) return v.map(canon);
    if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])]));
    return v;
  };
  return crypto.createHash('sha256').update(JSON.stringify(canon(facts))).digest('hex');
}

/** The untrusted block's text: JSON with no literal '<' or '>' (a message cannot close the wrapper). */
const safeJson = (o) => JSON.stringify(o, null, 1).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
const escapeTrusted = (s) => String(s || '').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// ─────────────────────────────────────────────────────────────
// Bulk context
// ─────────────────────────────────────────────────────────────

const inQ = async (db, sql, ids, extra = []) => (ids.length ? (await db.query(sql, [ids, ...extra]))[0] : []);

/** Transcript states whose content is settled (what the item shows will not change until a new state). */
const LAG_S = 60;             // = followupSweepService.COMMIT_LAG_S (asserted in tests)
const SETTLED_TR = new Set(['transcribed', 'summarized', 'skipped', 'failed', 'purged']);
const OUTBOUND_SCAN = 10;     // newest outgoing rows read per party phone / mail thread (render pass only)

/**
 * Who sent an outbound row and to whom, by F1's own code (followupSweepService classifyPhone /
 * classifyMail, its via_app fragments, mailRecipients):
 *   F1 counts it as a person's send → 'staff' (out: true);
 *   any other mail from the email_automations address → 'automation' (F1's From rule);
 *   YisraCase sent it with sent_by 0 → 'automation';
 *   anything else F1 refuses (a pre-F1b row with sent_by NULL, a call that did not connect or ran
 *   short, a backfilled or suppressed row) → 'unknown'.
 * `to` is the identifiers it went to: F1's ev.ids when it has them, else the mail's recipients or
 * the text's other party — an answer must reach THIS party (the item's idents), as in F1.
 */
function attribute(sweep, cfg, firm, r, isMail) {
  const scratch = { dropped: {}, text_ts_ignored: 0, dropped_senders: [], dropped_senders_total: 0, dropped_labels: {} };
  const ev = isMail ? sweep.classifyMail({ ...r, is_sent: 1 }, cfg, firm, scratch) : sweep.classifyPhone(r, cfg, firm, scratch);
  const to = ev.ids || (isMail ? sweep.mailRecipients(r, firm).map((a) => `email:${a}`) : [`phone:${String(r.other_party)}`]);
  if (ev.kind === 'out') return { by: 'staff', out: true, at: ev.at, to };
  if (isMail && firm.automations && sweep.bareAddress(r.from_addr) === firm.automations) return { by: 'automation', out: false, at: ev.at, to };
  return { by: Number(r.via_auto) === 1 ? 'automation' : 'unknown', out: false, at: ev.at, to };
}

/** What the model reads of one transcript ({kind, summary | transcript, reached_voicemail}), or null when it has no text. */
function renderTranscript(t) {
  const summary = clip(t.summary_text, limits.transcriptChars);
  const full = t.state !== 'purged' ? clip(t.full_text, limits.transcriptChars) : '';
  if (summary) {
    const s = asJson(t.summary) || {};
    return { kind: t.media_kind, summary, reached_voicemail: s.reached_voicemail === true || t.media_kind === 'voicemail' };
  }
  if (full) return { kind: t.media_kind, transcript: full, reached_voicemail: t.media_kind === 'voicemail' ? true : null };
  return null;
}

/**
 * Everything the items need, one query per kind. Two passes, same facts:
 *   text: false — every open item, every tick: the FACTS and their hash only, no message bodies;
 *   text: true  — the queued items: the facts again plus what the model reads (render), the
 *                 bare-call verdict, the identities, the linked case.
 * → Map itemId → { facts, hash, render?, bareCall?, idents, caseId, eventDates }
 */
async function loadContext(db, items, { now = new Date(), text = true, rawVeto = false } = {}) {
  const sweep = require('./followupSweepService'); // lazy require (convention)
  const refsOf = new Map(items.map((it) => [it.id, (Array.isArray(asJson(it.source_refs)) ? asJson(it.source_refs) : [])]));
  const mailIds = new Set(), phoneIds = new Set(), trIds = new Set();
  for (const refs of refsOf.values()) for (const r of refs) {
    if (r.t === 'mail_messages') mailIds.add(Number(r.id));
    else if (r.t === 'phone_event_log') phoneIds.add(Number(r.id));
    else if (r.t === 'comms_transcripts') trIds.add(Number(r.id));
  }
  const mails = new Map((await inQ(db,
    text ? 'SELECT id, from_addr, subject, date, ingested_at, body_text, snippet, thread_key, attachments FROM mail_messages WHERE id IN (?)'
      : 'SELECT id, thread_key FROM mail_messages WHERE id IN (?)',
    [...mailIds])).map((r) => [Number(r.id), r]));
  const phones = new Map((await inQ(db,
    text ? 'SELECT id, event_type, direction, body, raw_extra, processed_at FROM phone_event_log WHERE id IN (?)'
      : 'SELECT id, event_type, raw_extra, processed_at FROM phone_event_log WHERE id IN (?)',
    [...phoneIds])).map((r) => [Number(r.id), r]));
  const callIds = [...phones.values()].filter((p) => p.event_type === 'call').map((p) => Number(p.id));
  const trRows = callIds.length || trIds.size
    ? (await db.query(
      `SELECT t.id, t.phone_event_id, t.media_id, t.state, m.restricted, m.kind AS media_kind${text ? ', m.duration_s, t.summary, t.summary_text, t.full_text, t.segments, t.skip_reason' : ''}
         FROM comms_transcripts t JOIN comms_media m ON m.id = t.media_id
        WHERE t.phone_event_id IN (?) OR t.id IN (?)`, [callIds.length ? callIds : [0], trIds.size ? [...trIds] : [0]]))[0]
    : [];
  // T5 (review D3): EVERY transcript of a call (a Quo call can carry a recording's and a voicemail's), oldest first.
  const trByCall = new Map();
  for (const t of [...trRows].sort((a, b) => Number(a.id) - Number(b.id))) if (t.phone_event_id != null) {
    const k = Number(t.phone_event_id);
    if (!trByCall.has(k)) trByCall.set(k, []);
    trByCall.get(k).push(t);
  }
  const trById = new Map(trRows.map((t) => [Number(t.id), t]));
  // T5: the newest event a PERSON wrote on each item — on the page (user:<id>) or by a digest button (cta) …
  const personOf = new Map((await inQ(db,
    "SELECT item_id, MAX(id) AS id, MAX(at) AS at FROM followup_events WHERE item_id IN (?) AND (actor LIKE 'user:%' OR actor = 'cta') GROUP BY item_id",
    items.map((it) => it.id))).map((r) => [Number(r.item_id), { id: Number(r.id), at: r.at }]));
  // … each call's recordings (nothingSaid proves "no recording" from them; a recording not read yet is a fact) …
  const mediaByCall = new Map();
  for (const m of await inQ(db,
    "SELECT id, source_id, kind, state, restricted, captured_at FROM comms_media WHERE source_table = 'phone_event_log' AND source_id IN (?) AND kind IN ('call_recording', 'voicemail')",
    callIds)) {
    const k = Number(m.source_id);
    if (!mediaByCall.has(k)) mediaByCall.set(k, []);
    mediaByCall.get(k).push(m);
  }
  // … and the voicemails of the calls' numbers near them, whatever their source (idx_comms_media_party):
  // one that is not a recording of the item's own calls is a message the item does not show.
  const callSpan = (p) => {
    const ex = asJson(p.raw_extra) || {};
    const a = ex.started_at ? new Date(ex.started_at) : new Date(p.processed_at);
    const b = ex.ended_at ? new Date(ex.ended_at) : a;
    return isNaN(a) ? null : [a.getTime(), isNaN(b) ? a.getTime() : b.getTime()];
  };
  const spans = new Map();
  for (const p of phones.values()) if (p.event_type === 'call') { const sp = callSpan(p); if (sp) spans.set(Number(p.id), sp); }
  const vmParties = [...new Set(items.map((it) => String(it.party_key)).filter((k) => k.startsWith('phone:')).map((k) => k.slice(6)))];
  const allSpans = [...spans.values()];
  const nearVm = vmParties.length && allSpans.length ? (await db.query(
    `SELECT m.id, m.source_table, m.source_id, m.party, m.captured_at, m.state,
            EXISTS (SELECT 1 FROM comms_transcripts t WHERE t.media_id = m.id AND t.state IN (?)) AS settled
       FROM comms_media m
      WHERE m.kind = 'voicemail' AND m.state <> 'none' AND m.party IN (?) AND m.captured_at BETWEEN ? AND ?`,
    [[...SETTLED_TR], vmParties, new Date(Math.min(...allSpans.map((x) => x[0])) - limits.voicemailNearMs),
      new Date(Math.max(...allSpans.map((x) => x[1])) + limits.voicemailNearMs)]))[0] : [];

  const contactIds = [...new Set(items.map((it) => it.contact_id).filter((x) => x != null).map(Number))];
  const contacts = new Map((await inQ(db,
    'SELECT contact_id, contact_name, contact_fname, contact_lname FROM contacts WHERE contact_id IN (?)', contactIds))
    .map((r) => [Number(r.contact_id), r]));
  const cPhones = await inQ(db, 'SELECT contact_id, phone_active_uniq AS v FROM contact_phones WHERE contact_id IN (?) AND phone_active_uniq IS NOT NULL', contactIds);
  const cEmails = await inQ(db, 'SELECT contact_id, email_active_uniq AS v FROM contact_emails WHERE contact_id IN (?) AND email_active_uniq IS NOT NULL', contactIds);
  const identsOf = new Map();
  const addIdent = (cid, s) => { if (!identsOf.has(cid)) identsOf.set(cid, { phones: new Set(), emails: new Set() }); identsOf.get(cid)[s.t].add(String(s.v).toLowerCase()); };
  for (const r of cPhones) addIdent(Number(r.contact_id), { t: 'phones', v: r.v });
  for (const r of cEmails) addIdent(Number(r.contact_id), { t: 'emails', v: r.v });

  const relRows = await inQ(db,
    `SELECT cr.case_relate_client_id AS cid, cr.case_relate_type AS rtype, c.case_id, c.case_number_full, c.case_number,
            c.case_type, c.case_stage, c.case_open_date
       FROM case_relate cr JOIN cases c ON c.case_id = cr.case_relate_case_id
      WHERE cr.case_relate_client_id IN (?) AND cr.case_relate_type IN ('Primary', 'Secondary')`, contactIds);
  const casesOf = new Map();
  for (const r of relRows) { const k = Number(r.cid); if (!casesOf.has(k)) casesOf.set(k, []); casesOf.get(k).push(r); }
  const caseIds = [...new Set(relRows.map((r) => r.case_id))];
  const evRows = await inQ(db,
    `SELECT event_id, event_link_id, event_date, event_title, event_type FROM events
      WHERE event_link_type = 'case' AND event_link_id IN (?) AND event_status = 'Scheduled' AND superseded_by_event_id IS NULL`, caseIds);
  const eventsOf = new Map();
  for (const e of evRows) { if (!eventsOf.has(e.event_link_id)) eventsOf.set(e.event_link_id, []); eventsOf.get(e.event_link_id).push(e); }
  const taskRows = (caseIds.length || contactIds.length) ? (await db.query(
    `SELECT task_id, task_title, task_link_type, task_link_id FROM tasks
      WHERE task_status IN (?) AND ((task_link_type = 'case' AND task_link_id IN (?)) OR (task_link_type = 'contact' AND task_link_id IN (?)))`,
    [OPEN_TASK, caseIds.length ? caseIds : [''], contactIds.length ? contactIds.map(String) : ['']]))[0] : [];

  // Render pass only: the party's phones / mail threads → the newest outbound rows, attributed as
  // F1 would. The rows are numbered FIRST and the via-app probes run only over the rows kept
  // (a window function keeps the derived table from being merged). The facts pass reads none
  // of this: its outbound fact is F1's own record, followup_items.last_outbound_at.
  const partyPhones = new Map();
  for (const it of items) {
    const ph = new Set();
    const pk = String(it.party_key);
    if (pk.startsWith('phone:')) ph.add(pk.slice(6));
    if (it.contact_id != null) { const ids = identsOf.get(Number(it.contact_id)); if (ids) for (const p of ids.phones) ph.add(p); }
    partyPhones.set(it.id, ph);
  }
  // Rows younger than F1's commit lag (both passes): a send's log row can land after the provider's
  // echo, so an item touching one waits a tick. Two index range reads (processed_at; mailbox_id +
  // ingested_at), whatever the item count.
  const recentPh = (await db.query(
    `SELECT id, other_party FROM phone_event_log WHERE processed_at > UTC_TIMESTAMP() - INTERVAL ${LAG_S} SECOND`))[0];
  const mbIds = (await db.query('SELECT id FROM mailboxes'))[0].map((r) => Number(r.id));
  const recentMail = mbIds.length ? (await db.query(
    `SELECT id, thread_key FROM mail_messages WHERE mailbox_id IN (?) AND ingested_at > UTC_TIMESTAMP() - INTERVAL ${LAG_S} SECOND`, [mbIds]))[0] : [];
  const recent = { phones: new Set(recentPh.map((r) => String(r.other_party))), phoneIds: new Set(recentPh.map((r) => Number(r.id))),
    threads: new Set(recentMail.map((r) => r.thread_key).filter(Boolean)), mailIds: new Set(recentMail.map((r) => Number(r.id))) };
  let outPhone = [], outMail = [];
  if (text) {
    const allPhones = [...new Set([...partyPhones.values()].flatMap((x) => [...x]))];
    const threadKeys = [...new Set([...mails.values()].map((m) => m.thread_key).filter(Boolean))];
    if (allPhones.length || threadKeys.length) {
      const cfg = await sweep.readConfig(db);
      const firm = await sweep.readFirm(db);
      outPhone = (await inQ(db,
        `SELECT p.*, ${sweep.VIA_APP_PHONE_SQL()} AS via_app, ${sweep.VIA_APP_PHONE_SQL('r.sent_by = 0')} AS via_auto
           FROM (SELECT id, event_type, direction, other_party, line_number, suppressed, processed_at, raw_extra, body,
                        ROW_NUMBER() OVER (PARTITION BY other_party ORDER BY id DESC) AS rn
                   FROM phone_event_log
                  WHERE direction = 'outgoing' AND other_party IN (?) AND event_type IN ('sms', 'call')) p
          WHERE p.rn <= ${OUTBOUND_SCAN}`, allPhones))
        .map((r) => ({ r, key: String(r.other_party), ...attribute(sweep, cfg, firm, r, false) }));
      if (threadKeys.length) {
        const { SENT_WHERE, SENT_LABEL, SENT_FOLDER_SQL_RE } = require('./mailbox/mailReadService'); // lazy require (convention)
        const [rows] = await db.query(
          `SELECT m.*, ${sweep.VIA_APP_MAIL_SQL()} AS via_app, ${sweep.VIA_APP_MAIL_SQL('e.sent_by = 0')} AS via_auto,
                  ${sweep.VIA_APP_MAIL_SQL('e.sent_by >= 1')} AS via_staff
             FROM (SELECT m.id, m.thread_key, m.from_addr, m.to_addrs, m.cc_addrs, m.gmail_labels, m.in_inbox, m.provider_id, m.message_id,
                          LEAST(COALESCE(m.date, m.ingested_at), m.ingested_at) AS at, m.date, m.ingested_at, m.subject, m.body_text, m.snippet,
                          ROW_NUMBER() OVER (PARTITION BY m.thread_key ORDER BY m.id DESC) AS rn
                     FROM mail_messages m WHERE m.thread_key IN (?) AND ${SENT_WHERE}) m
            WHERE m.rn <= ${OUTBOUND_SCAN}`,
          [threadKeys, SENT_LABEL, SENT_FOLDER_SQL_RE]);
        outMail = rows.map((r) => ({ r, key: r.thread_key, mail: true, ...attribute(sweep, cfg, firm, r, true) }));
      }
    }
  }

  const today = DateTime.fromJSDate(now, { zone: 'utc' }).setZone(firmTz()).startOf('day');
  const ctx = new Map();
  for (const it of items) {
    const refs = refsOf.get(it.id);
    const inboundRefs = refs.filter((r) => r.t === 'mail_messages' || r.t === 'phone_event_log').slice(0, limits.inboundShown);
    const calls = [];
    const trFact = (phoneId, t) => (t && SETTLED_TR.has(String(t.state))
      ? [phoneId, Number(t.id), String(t.state), Number(t.restricted) === 1 ? 1 : 0] : [phoneId, null, null, 0]);
    const itemCalls = new Set();
    for (const r of inboundRefs) {
      if (r.t !== 'phone_event_log') continue;
      const p = phones.get(Number(r.id));
      if (!p || p.event_type !== 'call') continue;
      itemCalls.add(Number(p.id));
      // one fact per transcript (T5 review D3) — a call with one transcript or none reads as it always did
      const trs = trByCall.get(Number(p.id)) || [];
      if (!trs.length) calls.push(trFact(Number(p.id), undefined));
      for (const t of trs) calls.push(trFact(Number(p.id), t));
    }
    // T5: what is not read yet — a recording of a shown call (pending or archived) without a settled
    // transcript, and the party's voicemail near a shown call that is not a recording of one of them
    // (nor a transcript the item refers to). A fact: the item is triaged again when it is read.
    // Each id → strong (1: stops a close) or weak (0: holds only an item with nothing readable).
    const unread = new Map();
    const steady = new Set();   // strong without the clock: an archived recording of a shown call (the nearby voicemail is an unknown number's only)
    for (const id of itemCalls) {
      const trs = trByCall.get(id) || [];
      const status = String((asJson(phones.get(id).raw_extra) || {}).provider_status || '');
      for (const m of mediaByCall.get(id) || []) {
        if (m.state !== 'pending' && m.state !== 'archived') continue;
        if (trs.some((x) => Number(x.media_id) === Number(m.id) && SETTLED_TR.has(String(x.state)))) continue;
        const at = m.captured_at ? new Date(m.captured_at).getTime() : (spans.get(id) || [NaN])[0];
        const strong = m.state === 'archived'
          || (m.kind === 'voicemail' && status === 'no-answer' && now.getTime() - at < limits.strongPendingMs);
        unread.set(Number(m.id), strong ? 1 : 0);
        if (m.state === 'archived') steady.add(Number(m.id));
      }
    }
    const refMedia = new Set(refs.filter((x) => x.t === 'comms_transcripts').map((x) => trById.get(Number(x.id))).filter(Boolean).map((t) => Number(t.media_id)));
    const myPhone = String(it.party_key).startsWith('phone:') ? String(it.party_key).slice(6) : null;
    const elsewhere = myPhone == null ? [] : nearVm.filter((v) => String(v.party) === myPhone
      && !(v.source_table === 'phone_event_log' && itemCalls.has(Number(v.source_id))) && !refMedia.has(Number(v.id))
      && [...itemCalls].some((id) => {
        const sp = spans.get(id);
        const at = new Date(v.captured_at).getTime();
        return sp && at >= sp[0] - limits.voicemailNearMs && at <= sp[1] + limits.voicemailNearMs;
      })).map((v) => Number(v.id));
    // T5c ruling B: of those, the ones that stop a close (content the model did not see, or may not
    // have); the fold veto above still stands for every one. Each holds the item for a person for good —
    // a nearby voicemail is never rendered to the model — counted by the eval's --folds.
    const nearOf = (v) => elsewhere.includes(Number(v.id));
    const elsewhereClose = nearVm.filter((v) => nearOf(v) && v.state !== 'purged'
      && (['archived', 'gone', 'failed'].includes(String(v.state)) || Number(v.settled) === 1)).map((v) => Number(v.id));
    // L1: the veto stands for any of them; only one still to be read (pending, or archived with no
    // settled transcript) is unread — strong when archived or an RC voicemail (a real message).
    for (const v of nearVm.filter((x) => elsewhere.includes(Number(x.id)))) {
      if (v.state === 'pending' || (v.state === 'archived' && !Number(v.settled))) {
        unread.set(Number(v.id), v.state === 'archived' || v.source_table === 'rc_message' ? 1 : 0);
      }
    }
    // Voicemail marks (transcript refs): a fact once settled; never content (the model is not shown them).
    for (const r of refs.filter((x) => x.t === 'comms_transcripts')) {
      const t = trRows.find((x) => Number(x.id) === Number(r.id));
      if (t && SETTLED_TR.has(String(t.state))) calls.push(trFact(t.phone_event_id == null ? null : Number(t.phone_event_id), t));
    }

    // Outbound fact: F1's own record of the newest send it counts as a person's answer to this
    // party (followup_items.last_outbound_at — after F1's commit lag, by F1's recipient rule). An
    // automated send never moves it, however many there are.
    const outFact = it.last_outbound_at ? new Date(it.last_outbound_at).toISOString() : null;

    // Party and matter.
    const cid = it.contact_id != null ? Number(it.contact_id) : null;
    const pk = String(it.party_key);
    const anchor = isoDate(it.last_inbound_at || it.opened_at);
    const caseRow = cid != null ? bestCase(casesOf.get(cid) || [], eventsOf, anchor) : null;
    let events = [], tasks = [];
    if (caseRow) {
      const hi = DateTime.fromISO(anchor, { zone: firmTz() }).plus({ days: limits.eventsHorizonDays }).toISODate();
      events = (eventsOf.get(caseRow.case_id) || [])
        .filter((e) => dateCol(e.event_date) >= anchor && dateCol(e.event_date) <= hi)
        .sort((a, b) => (dateCol(a.event_date) < dateCol(b.event_date) ? -1 : dateCol(a.event_date) > dateCol(b.event_date) ? 1 : a.event_id - b.event_id))
        .slice(0, limits.eventsShown);
    }
    if (cid != null) {
      tasks = taskRows.filter((t) => (t.task_link_type === 'case' && caseRow && t.task_link_id === caseRow.case_id)
        || (t.task_link_type === 'contact' && t.task_link_id === String(cid)))
        .sort((a, b) => b.task_id - a.task_id).slice(0, limits.tasksShown);
    }
    const facts = {
      party: pk, contact: cid,
      inbound: inboundRefs.map((r) => [r.t, Number(r.id)]),
      calls: calls.sort((a, b) => (a[1] || 0) - (b[1] || 0) || (a[0] || 0) - (b[0] || 0)),
      outbound: outFact,
      case: caseRow ? [caseRow.case_id, caseRow.case_stage] : null,
      events: events.map((e) => [Number(e.event_id), dateCol(e.event_date)]),
      tasks: tasks.map((t) => Number(t.task_id)).sort((a, b) => a - b),
    };
    const idents = new Set([pk]);
    if (cid != null) {
      idents.add(`contact:${cid}`);
      const ids = identsOf.get(cid);
      if (ids) { for (const p of ids.phones) idents.add(`phone:${p}`); for (const e of ids.emails) idents.add(`email:${e}`); }
    }
    const threads = new Set(inboundRefs.filter((r) => r.t === 'mail_messages' && mails.get(Number(r.id))).map((r) => mails.get(Number(r.id)).thread_key).filter(Boolean));
    const young = [...partyPhones.get(it.id)].some((p) => recent.phones.has(p)) || [...threads].some((t) => recent.threads.has(t))
      || inboundRefs.some((r) => (r.t === 'mail_messages' ? recent.mailIds : recent.phoneIds).has(Number(r.id)));
    // T5 (review D4): two facts, each present only where it matters. The prompt version, only on an
    // item of a phone: party with no contact (the items the no_message marker can fold; the number
    // becoming a contact removes it). A person's act is NOT a fact (re-review M1): it would re-send the
    // item and an ordinary verdict could close what the person just routed — the read model unfolds a
    // fold a person acted after. What is unread, with its strength, only while something is.
    const pe = personOf.get(it.id) || null;
    const person = pe ? pe.id : null;
    // the act is not older than the last inbound (the same second counts as after: fail closed)
    const personHold = !!pe && (it.last_inbound_at == null || new Date(pe.at).getTime() >= new Date(it.last_inbound_at).getTime());
    const unknownNumber = pk.startsWith('phone:') && cid == null;
    if (unknownNumber) facts.prompt = promptVersion();
    // Unread as a fact (third review B): on an unknown number every entry with its strength (the 24 h
    // flip re-sends it once — ruled); on any other item only the entries strong WITHOUT the clock
    // (an archived recording): a weak placeholder, or a no-answer voicemail's first 24 h, never
    // re-sends a client (at the deploy, when Quo's hold ends, at the 24 h mark).
    const hashedUnread = unknownNumber ? [...unread] : [...unread].filter(([id]) => steady.has(id)).map(([id]) => [id, 1]);
    if (hashedUnread.length) facts.unread = hashedUnread.sort((a, b) => a[0] - b[0]);
    const entry = { facts, hash: hashFacts(facts), idents, caseId: caseRow ? caseRow.case_id : null,
      eventDates: events.map((e) => dateCol(e.event_date)), young, unread: [...unread.keys()],
      strongUnread: [...unread].filter(([, s]) => s === 1).map(([id]) => id), elsewhere, elsewhereClose, person, personHold };
    ctx.set(it.id, entry);
    if (!text) continue;

    // What the model reads. Content = a row whose clipped text is non-empty, AND rendered:
    // an item with none is a bare call (decide() keeps it open).
    const inbound = [];
    let contentful = false;
    let withheld = false;
    let unheard = false;    // a shown call's recording (state not 'none') with no readable transcript of its own
    for (const r of inboundRefs) {
      if (r.t === 'mail_messages') {
        const m = mails.get(Number(r.id));
        if (!m) continue;
        const body = clip(stripQuoted(m.body_text || m.snippet || ''), limits.mailChars);
        const att = Array.isArray(asJson(m.attachments)) ? asJson(m.attachments).length : 0;
        const row = { channel: 'email', ...localWhen(r.at || m.date || m.ingested_at), from: m.from_addr ? clip(m.from_addr, 200) : null,
          subject: clip(m.subject, 300) };
        if (body) { row.text = body; contentful = true; } else row.no_text = true;
        if (att) row.attachments = att;
        inbound.push(row);
        continue;
      }
      const p = phones.get(Number(r.id));
      if (!p) continue;
      const extra = asJson(p.raw_extra) || {};
      if (p.event_type === 'sms') {
        const body = clip(p.body || extra.text || '', limits.smsChars);
        const row = { channel: 'text', ...localWhen(r.at || p.processed_at) };
        if (body) { row.text = body; contentful = true; } else row.no_text = true;
        inbound.push(row);
        continue;
      }
      const trs = trByCall.get(Number(p.id)) || [];
      const med = mediaByCall.get(Number(p.id)) || [];
      const started = extra.started_at ? new Date(extra.started_at) : null;
      const ended = extra.ended_at ? new Date(extra.ended_at) : null;
      const secs = started && ended && !isNaN(started) && !isNaN(ended) ? Math.max(0, Math.round((ended - started) / 1000)) : null;
      const call = { channel: 'call', ...localWhen(r.at || started || p.processed_at), status: clip(extra.provider_status || '', 40) || null, seconds: secs };
      if (trs.some((t) => Number(t.restricted) === 1) || med.some((m) => Number(m.restricted) === 1)) { call.content = 'withheld'; withheld = true; }
      else {
        // T5 (review D3): every transcript of the call — one reads as it always did, two or more as `recordings`
        const parts = trs.map(renderTranscript).filter(Boolean);
        if (med.some((m) => m.state !== 'none' && !trs.some((t) => Number(t.media_id) === Number(m.id) && renderTranscript(t)))) unheard = true;
        if (parts.length === 1) { const { kind, ...one } = parts[0]; Object.assign(call, one); }
        else if (parts.length > 1) call.recordings = parts;
        if (parts.length) contentful = true;
      }
      inbound.push(call);
    }

    // Outbound shown: sends that reached THIS party (a thread reply to someone else is not one),
    // newest first — the newest a person sent (if any in the rows read) and up to two newer
    // sends that are not one.
    const near = [
      ...outPhone.filter((o) => partyPhones.get(it.id).has(o.key)),
      ...outMail.filter((o) => threads.has(o.key)),
    ];
    const mine = near.filter((o) => o.to.some((k) => idents.has(String(k).toLowerCase())))
      .sort((a, b) => (b.at || 0) - (a.at || 0) || Number(b.r.id) - Number(a.r.id));
    const answer = mine.find((o) => o.out) || null;
    const shown = [];
    for (const o of mine) { if (o === answer) break; if (shown.length < 2) shown.push(o); }
    if (answer) shown.push(answer);
    // Every row carries its firm-local date and time (F1's clock); a send says whether it came after
    // the party's newest message (F1's last_inbound_at) — a send answers only what was sent before it.
    const lastIn = it.last_inbound_at ? new Date(it.last_inbound_at).getTime() : null;
    const outbound = shown.map((o) => {
      const at = o.at ? new Date(o.at) : null;
      const w = { ...localWhen(at), after_newest_inbound: at && lastIn != null ? at.getTime() > lastIn : null };
      if (o.mail) return { channel: 'email', ...w, by: o.by, subject: clip(o.r.subject, 200), text: clip(stripQuoted(o.r.body_text || o.r.snippet || ''), limits.outboundChars) };
      const ex = asJson(o.r.raw_extra) || {};
      if (o.r.event_type === 'sms') return { channel: 'text', ...w, by: o.by, text: clip(o.r.body || ex.text || '', limits.outboundChars) };
      const st = ex.started_at ? new Date(ex.started_at) : null;
      const en = ex.ended_at ? new Date(ex.ended_at) : null;
      return { channel: 'call', ...w, by: o.by, status: clip(ex.provider_status || '', 40) || null,
        seconds: st && en && !isNaN(st) && !isNaN(en) ? Math.max(0, Math.round((en - st) / 1000)) : null };
    });

    const c = cid != null ? contacts.get(cid) : null;
    const party = cid != null
      ? { kind: 'contact', name: clip(c ? (c.contact_name || [c.contact_fname, c.contact_lname].filter(Boolean).join(' ')) : '', 120) || null,
        matters: (casesOf.get(cid) || []).map((r) => ({ case_number: r.case_number_full || r.case_number || null, type: r.case_type, stage: r.case_stage, relation: r.rtype })).slice(0, 5) }
      : pk.startsWith('email:') ? { kind: 'email', address: clip(pk.slice(6), 254) } : { kind: 'unknown_number' };
    const matter = caseRow ? {
      case_number: caseRow.case_number_full || caseRow.case_number || null, type: caseRow.case_type, stage: caseRow.case_stage,
      upcoming_events: events.map((e) => {
        const d = dateCol(e.event_date);
        return { title: clip(e.event_title || e.event_type || '', 120), date: d, in_days: Math.round(DateTime.fromISO(d, { zone: firmTz() }).diff(today, 'days').days) };
      }),
      open_tasks: tasks.map((t) => clip(t.task_title, 100)),
    } : null;
    entry.render = { today: today.toISODate(), party, matter, channels: it.channels || '', inbound, last_outbound: outbound };
    entry.bareCall = !contentful;
    entry.unseen = closeUnseenWhy({ refs, phones, trById, elsewhereClose });   // T5c ruling B: stops a close
    entry.notShown = !contentful ? unseenWhy({ refs, trById, elsewhere }) : null;   // T5 (third review D): stops a fold
    entry.withheld = !contentful && withheld;    // T5: decide() keeps it open AND in Waiting
    entry.unreadHold = !contentful && unread.size > 0;   // T5: nothing readable and something to read (withheld is decided first)
    entry.unheardHold = !contentful && unheard;            // T5: nothing readable and a recording nobody could read
    entry.holdClose = entry.strongUnread.length > 0;      // T5: a strong unread recording stops a close
    // the report's measure: the most of a transcribed recording any segment leaves uncovered
    const gaps = [...itemCalls].flatMap((id) => (trByCall.get(id) || []).map(unheardOf)).filter((x) => x != null);
    entry.unheard = gaps.length ? Math.max(...gaps) : null;
    const said = { item: it, refs, phones, trByCall, trById, mediaByCall, shownOutbound: outbound, person, elsewhere };
    const ns = nothingSaid(said);
    entry.foldVeto = ns.why;
    entry.foldCall = ns.call;
    if (rawVeto) entry.foldVetoRaw = nothingSaidWhy(said, { raw: true });   // the scorecard's before / after
  }
  return ctx;
}

/**
 * The best linked matter, by facts only (no clock): an active case (stage not Closed / Concluded)
 * with the earliest Scheduled event on or after the item's anchor date; else the newest
 * case_open_date; else the highest case_id. Closed matters only when there is nothing active.
 */
function bestCase(rows, eventsOf, anchor) {
  if (!rows.length) return null;
  const active = rows.filter((r) => !['Closed', 'Concluded'].includes(r.case_stage));
  const pool = active.length ? active : rows;
  const nextEv = (r) => {
    const ds = (eventsOf.get(r.case_id) || []).map((e) => dateCol(e.event_date)).filter((d) => d >= anchor).sort();
    return ds[0] || null;
  };
  return [...pool].sort((a, b) => {
    const ea = nextEv(a), eb = nextEv(b);
    if (ea && eb && ea !== eb) return ea < eb ? -1 : 1;
    if (ea && !eb) return -1;
    if (!ea && eb) return 1;
    const oa = dateCol(a.case_open_date) || '', ob = dateCol(b.case_open_date) || '';
    if (oa !== ob) return oa > ob ? -1 : 1;
    return String(a.case_id) < String(b.case_id) ? 1 : -1;
  })[0];
}

/**
 * Party keys staff restored (followup_events 'restored', F4). Small by nature. An item is a
 * restored party when any of its identifiers is one: its own key, and for a contact
 * contact:<id> plus every active phone:/email: of the contact (loadContext idents).
 */
async function loadRestored(db) {
  const [rows] = await db.query(
    `SELECT DISTINCT i.party_key FROM followup_events e JOIN followup_items i ON i.id = e.item_id WHERE e.action = 'restored'`);
  return new Set(rows.map((r) => String(r.party_key)));
}
/**
 * A party's identifiers, the expansion the restore lookup uses (the party's key, its contact,
 * the contact's active phones and addresses), plus the contact that holds the key itself — a
 * closed phone:X / email:x item carries no contact_id when X was matched to a contact later.
 * → Map rowId → { idents: Set<party key>, contacts: Set<contact_id> }. Used by --retriage.
 */
async function partyIdents(db, rows) {
  const out = new Map();
  const keyVal = (pk, kind) => (String(pk).startsWith(`${kind}:`) ? String(pk).slice(kind.length + 1).toLowerCase() : null);
  const phones = [...new Set(rows.map((r) => keyVal(r.party_key, 'phone')).filter(Boolean))];
  const emails = [...new Set(rows.map((r) => keyVal(r.party_key, 'email')).filter(Boolean))];
  const byPhone = await inQ(db, 'SELECT contact_id, phone_active_uniq AS v FROM contact_phones WHERE phone_active_uniq IN (?)', phones);
  const byEmail = await inQ(db, 'SELECT contact_id, email_active_uniq AS v FROM contact_emails WHERE email_active_uniq IN (?)', emails);
  for (const r of rows) {
    const cs = new Set();
    if (r.contact_id != null) cs.add(Number(r.contact_id));
    const c = keyVal(r.party_key, 'contact');
    if (c && /^\d+$/.test(c)) cs.add(Number(c));
    const ph = keyVal(r.party_key, 'phone'), em = keyVal(r.party_key, 'email');
    for (const x of byPhone) if (ph && String(x.v).toLowerCase() === ph) cs.add(Number(x.contact_id));
    for (const x of byEmail) if (em && String(x.v).toLowerCase() === em) cs.add(Number(x.contact_id));
    out.set(r.id, { idents: new Set([String(r.party_key)]), contacts: cs });
  }
  const all = [...new Set([...out.values()].flatMap((x) => [...x.contacts]))];
  const cPhones = await inQ(db, 'SELECT contact_id, phone_active_uniq AS v FROM contact_phones WHERE contact_id IN (?) AND phone_active_uniq IS NOT NULL', all);
  const cEmails = await inQ(db, 'SELECT contact_id, email_active_uniq AS v FROM contact_emails WHERE contact_id IN (?) AND email_active_uniq IS NOT NULL', all);
  for (const x of out.values()) {
    for (const c of x.contacts) {
      x.idents.add(`contact:${c}`);
      for (const p of cPhones) if (Number(p.contact_id) === c) x.idents.add(`phone:${String(p.v).toLowerCase()}`);
      for (const e of cEmails) if (Number(e.contact_id) === c) x.idents.add(`email:${String(e.v).toLowerCase()}`);
    }
  }
  return out;
}

function isRestored(restored, c) {
  for (const k of c.idents) if (restored.has(k)) return true;
  return false;
}

/** Failures per (item, hash) under the CURRENT prompt version — a prompt change earns fresh tries. */
async function failuresByHash(db, ids) {
  const rows = await inQ(db,
    `SELECT item_id, JSON_UNQUOTE(JSON_EXTRACT(detail, '$.hash')) AS h, COUNT(*) AS n FROM followup_events
      WHERE action = 'triage_failed' AND item_id IN (?) AND JSON_UNQUOTE(JSON_EXTRACT(detail, '$.prompt_version')) = ?
      GROUP BY item_id, h`, ids, [promptVersion()]);
  return new Map(rows.map((r) => [`${r.item_id}:${r.h}`, Number(r.n)]));
}
const promptVersion = () => require('../lib/aiPrompts/followupTriage').version;

/** Calls started today (firm-local), every attempt: the daily cap's count. */
async function callsToday(db, now = new Date()) {
  const start = DateTime.fromJSDate(now, { zone: 'utc' }).setZone(firmTz()).startOf('day').toUTC().toJSDate();
  const [[r]] = await db.query('SELECT COUNT(*) AS n FROM ai_calls WHERE prompt_key = ? AND created_at >= ?', [PROMPT_KEY, start]);
  return Number(r.n);
}

/**
 * The crash alert's grade (CLAUDE.md's convention): a transient failure (a
 * timeout, a socket, a deadlock or lock wait, a 429 or 5xx) that is the first
 * of the firm-local day → warning; repeated that day, or not transient → error.
 * Never throws: a grade it cannot read is error (don't under-page).
 */
const CRASH_GROUP = 'followup_triage_error';
function isTransientCrash(err) {
  if (!err) return false;
  if (require('../lib/dbTransientRetry').isTransient(err)) return true; // lazy require (convention)
  if (err.code === 'ER_LOCK_DEADLOCK' || err.code === 'ER_LOCK_WAIT_TIMEOUT') return true;
  const st = Number(err.status || err.statusCode);
  if (st === 429 || (st >= 500 && st < 600)) return true;
  return /timed? ?out|socket|ECONNRESET|ETIMEDOUT|EPIPE|deadlock|lock wait|\b(?:HTTP|status) ?:? ?(?:429|5\d\d)\b/i.test(String(err.message || err));
}
async function crashGrade(db, err, now = new Date()) {
  const day = isoDate(now);
  try {
    if (!isTransientCrash(err)) return { severity: 'error', day };
    const start = DateTime.fromJSDate(now, { zone: 'utc' }).setZone(firmTz()).startOf('day').toUTC().toJSDate();
    const [[r]] = await db.query('SELECT 1 AS hit FROM system_alerts WHERE group_key = ? AND created_at >= ? LIMIT 1', [CRASH_GROUP, start]);
    return { severity: r ? 'error' : 'warning', day };
  } catch (_) {
    return { severity: 'error', day };
  }
}

/** Staff by role for the prompt's <staff> block (names from users; ids never leave the building). */
async function staffBlock(db, cfg) {
  const [users] = await db.query(
    // An AI user is on the list only when its row says "show as staff" (lib/userKind.js shownSql).
    "SELECT user, user_name FROM users WHERE user_auth LIKE 'authorized%' AND roles <> '' AND FIND_IN_SET('automation', roles) = 0"
      + ` AND ${require('../lib/userKind').shownSql()} ORDER BY user`);   // lazy require (convention)
  const name = new Map(users.map((u) => [Number(u.user), u.user_name]));
  const lines = [];
  for (const role of OWNER_ROLES) if (cfg.owners[role] != null && name.has(cfg.owners[role])) lines.push(`${role}: ${name.get(cfg.owners[role])}`);
  lines.push(`all staff: ${users.map((u) => u.user_name).filter(Boolean).join(', ')}`);
  return lines.join('\n');
}

// ─────────────────────────────────────────────────────────────
// Model call + write
// ─────────────────────────────────────────────────────────────

async function callModel(db, cfg, staff, item, c, { consumerRef } = {}) {
  const ai = require('./aiService'); // lazy require (convention)
  return ai.call(db, {
    promptKey: PROMPT_KEY,
    vars: { firm_context: escapeTrusted(cfg.firmContext), staff: escapeTrusted(staff) },
    userInput: safeJson(c.render),
    model: cfg.model,
    max_tokens: limits.maxTokens,
    outputType: 'json',
    timeout_ms: limits.timeoutMs,
    consumerRef: consumerRef || `followup_item:${item.id}`,
    noRetryOnStop: true,
    logContent: false,
  });
}

async function writeVerdict(db, item, c, verdict, d, { callId, cfg }) {
  const { withTransaction } = require('../lib/withTransaction'); // lazy require (convention)
  const personal = verdict.category === 'personal';
  const want = personal ? null : verdict.want;
  const action = personal ? null : verdict.suggested_action;
  const owner = cfg.owners[verdict.owner_role] != null ? cfg.owners[verdict.owner_role] : cfg.owners.office;
  // T5 (third review A): a person's act DURING the model call (an event newer than the one read at
  // context time) makes the write a race — the next tick re-sends the item with the person hold.
  // A person's reassignment sticks for the life of the item (Follow-ups F4 review, 2026-12-10): when the
  // item has a 'reassigned' event the routed owner is NOT written — decided in this one UPDATE, never by
  // a read-then-write that a click between the two could slip past.
  return withTransaction(db, async (conn) => {
    const [u] = await conn.query(
      `UPDATE followup_items
          SET category = ?, needs_reply = ?, want = ?, suggested_action = ?, priority = ?,
              owner_user_id = IF(EXISTS (SELECT 1 FROM followup_events e WHERE e.item_id = followup_items.id AND e.action = 'reassigned'),
                                 owner_user_id, ?),
              case_id = ?,
              ai_call_id = ?, triaged_at = UTC_TIMESTAMP(), triage_hash = ?,
              state = ?, closed_at = IF(? = 'open', NULL, UTC_TIMESTAMP()), closed_by = NULL, close_reason = ?
        WHERE id = ? AND state = 'open' AND last_inbound_at <=> ?
          AND NOT EXISTS (SELECT 1 FROM followup_events p WHERE p.item_id = followup_items.id
                            AND (p.actor LIKE 'user:%' OR p.actor = 'cta') AND p.id > ?)`,
      [verdict.category, verdict.needs_reply ? 1 : 0, want, action, verdict.priority, owner, c.caseId,
        callId || null, c.hash, d.state, d.state, d.close_reason, item.id, item.last_inbound_at, c.person || 0]);
    if (u.affectedRows !== 1) return false;
    await conn.query('INSERT INTO followup_events (item_id, actor, action, detail) VALUES (?, ?, ?, ?)', [item.id, 'system', d.action,
      JSON.stringify({ verdict: { ...verdict, want, suggested_action: action }, hash: c.hash, ai_call_id: callId || null, kept: d.kept,
        model: cfg.model, prompt_version: promptVersion() })]);
    return true;
  }, { retries: 1 });
}

/**
 * kept no_message folds only an unknown-category item (the read model's groupOf; T5c keeps the marker on
 * another category, which stays in Waiting): folded / kept_no_message count the folds, the rest
 * kept_no_message_unfolded.
 */
function countNoMessage(out, d, verdict, id) {
  if (d.kept !== 'no_message') return;
  if (verdict.category === 'unknown') { out.kept_no_message++; out.folded.push(id); } else out.kept_no_message_unfolded++;
}

/** The errors that mean writeVerdict's span lost a lock — rolled back whole, safe to re-run. */
const LOCK_LOST = new Set(['ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT']);

/**
 * writeVerdict, re-run ONCE when its span loses a lock. A person's click on the Follow-ups page
 * locks uk_followup_open then PRIMARY, the reverse of this UPDATE's PRIMARY then uk_followup_open
 * (Follow-ups F4), so either side can be the deadlock victim. The span is pure DB, so a re-run is
 * safe. A second loss answers false — counted as raced by the caller: the item's triage_hash is not
 * written, so the next tick re-sends it, and the batch goes on (the calls already made are kept).
 */
async function writeVerdictOrRace(db, ...args) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await writeVerdict(db, ...args);
    } catch (e) {
      if (!e || !LOCK_LOST.has(e.code)) throw e;
      if (attempt >= 2) return false;
    }
  }
}

async function writeFailure(db, item, hash, code, why) {
  await db.query('INSERT INTO followup_events (item_id, actor, action, detail) VALUES (?, ?, ?, ?)',
    [item.id, 'system', 'triage_failed', JSON.stringify({ hash, code, why: why || null, prompt_version: promptVersion() })]);
}

function newOut() {
  return { enabled: false, considered: 0, unchanged: 0, skipped_failures: 0, queued: 0, called: 0, triaged: 0, dismissed: 0,
    no_reply_needed: 0, kept_restored: 0, kept_bare_call: 0, kept_withheld: 0, kept_unread: 0, kept_unheard: 0, kept_person_acted: 0, kept_not_shown: 0, kept_no_message: 0, kept_no_message_unfolded: 0, failed: 0, raced: 0, deferred: 0, capped: false, budget_stop: false, stop: null,
    folded: [] };
}

/**
 * The stage. Called by runSweep with the tick's lock held.
 * opts.now (tests), opts.dryRun (print, write nothing), opts.ids (limit to these items), opts.log.
 */
async function runTriage(db, opts = {}) {
  const t0 = Date.now();
  const out = newOut();
  const common = require('./commsArchiveCommon'); // lazy require (convention)
  const now = opts.now || new Date();
  const cfg = await readTriageConfig(db);
  if (opts.model) {
    if (MODELS.includes(opts.model)) cfg.model = opts.model;
    else cfg.problems.push(`model ${JSON.stringify(String(opts.model).slice(0, 40))} is not one of ${MODELS.join(', ')}`);
  }
  out.enabled = cfg.enabled;
  if (!cfg.enabled && !opts.dryRun) return out;
  if (cfg.problems.length) {
    out.stop = 'config';
    out.problems = cfg.problems;
    if (opts.dryRun) return out;
    await common.alert(db, {
      kind: 'followup_triage_config', group_key: 'followup_triage_config', severity: 'error',
      title: 'Follow-ups triage: a setting is wrong',
      message: cfg.problems.join('\n') + '\n\nFollow-ups triage is stopped until it is fixed (the sweep keeps running).',
      context: { problems: cfg.problems },
      dedup_key: `followup_triage_config:${isoDate(now)}`,
    });
    return out;
  }
  const where = opts.ids && opts.ids.length ? 'AND id IN (?)' : '';
  const [items] = await db.query(
    `SELECT * FROM followup_items WHERE state = 'open' ${where}
      ORDER BY (triaged_at IS NULL) DESC, triaged_at, id LIMIT ?`,
    where ? [opts.ids, limits.scanLimit] : [limits.scanLimit]);
  out.considered = items.length;
  if (!items.length) return out;
  // Facts pass: every open item, no message bodies — only the hash decides who is sent.
  const facts = await loadContext(db, items, { now, text: false });
  const fails = await failuresByHash(db, items.map((i) => i.id));
  const queue = [];
  for (const it of items) {
    const h = facts.get(it.id).hash;
    if (!opts.dryRun && h === it.triage_hash) { out.unchanged++; continue; }
    if (!opts.dryRun && (fails.get(`${it.id}:${h}`) || 0) >= limits.maxFailures) { out.skipped_failures++; continue; }
    if (facts.get(it.id).young) { out.deferred++; continue; }   // F1's commit lag; filtered before the batch, so never a slot
    queue.push(it);
  }
  out.queued = queue.length;
  if (!queue.length) return out;
  // Render pass: the queued items only (the batch takes the first of them).
  const sendable = queue.slice(0, opts.limit || cfg.batch);
  const ctx = await loadContext(db, sendable, { now, text: true });
  const restored = await loadRestored(db);
  let used = await callsToday(db, now);
  const staff = await staffBlock(db, cfg);
  const budgetMs = cfg.budgetS * 1000;
  for (const it of sendable) {
    const c = ctx.get(it.id);
    if (Date.now() - t0 > budgetMs && !opts.dryRun) { out.budget_stop = true; break; }
    if (used >= cfg.dailyCap) {
      out.capped = true;
      if (opts.dryRun) break;
      await common.alert(db, {
        kind: 'followup_triage_cap', group_key: 'followup_triage_cap', severity: 'warning',
        title: 'Follow-ups triage reached its daily cap',
        message: `${used} triage calls today (followup_triage_daily_cap = ${cfg.dailyCap}); no more start until tomorrow. If this is not a busy day, an item may be re-sent on every tick — look at its triage_hash.`,
        context: { used, cap: cfg.dailyCap },
        dedup_key: `followup_triage_cap:${isoDate(now)}`,
      });
      break;
    }
    const r = await callModel(db, cfg, staff, it, c, opts.dryRun ? { consumerRef: `followup_dry:${it.id}` } : {});
    out.called++; used++;
    const v = r && r.ok ? validateVerdict(r.json) : { ok: false, why: (r && r.error) || 'no answer' };
    if (!v.ok) {
      out.failed++;
      if (opts.dryRun) { (opts.log || console.log)(`item ${it.id}: FAILED ${v.why}`); continue; }
      await writeFailure(db, it, c.hash, r && r.ok ? 'invalid' : ((r && r.error) || 'failed'), v.why);
      continue;
    }
    const d = decide(v.verdict, { restored: isRestored(restored, c), withheld: c.withheld, unread: c.unreadHold, unheard: c.unheardHold, personHold: c.personHold, notShown: !!c.notShown, holdClose: c.holdClose, unseen: !!c.unseen, bareCall: c.bareCall, dropSet: cfg.dropCategories, nothingSaid: c.foldVeto === null });
    if (opts.dryRun) {
      const veto = v.verdict.no_message && d.kept !== 'no_message' && c.foldVeto ? ` (no_message, not folded: ${c.foldVeto})` : '';
      (opts.log || console.log)(`item ${it.id} ${String(it.party_key).split(':')[0]} → ${d.action}${d.kept ? ` (kept: ${d.kept})` : ''}${veto} · ${v.verdict.category} · needs_reply ${v.verdict.needs_reply} · ${v.verdict.priority} · ${v.verdict.owner_role}${v.verdict.want ? ` · ${v.verdict.want}` : ''}`);
      out[d.action === 'triaged' ? 'triaged' : d.action]++;
      countNoMessage(out, d, v.verdict, it.id);
      continue;
    }
    const wrote = await writeVerdictOrRace(db, it, c, v.verdict, d, { callId: r.callId, cfg });
    if (!wrote) { out.raced++; continue; }
    if (d.kept === 'restored') out.kept_restored++;
    if (d.kept === 'bare_call') out.kept_bare_call++;
    if (d.kept === 'withheld') out.kept_withheld++;
    if (d.kept === 'unread') out.kept_unread++;
    if (d.kept === 'unheard') out.kept_unheard++;
    if (d.kept === 'person_acted') out.kept_person_acted++;
    if (d.kept === 'not_shown') out.kept_not_shown++;
    countNoMessage(out, d, v.verdict, it.id);
    out[d.action === 'triaged' ? 'triaged' : d.action]++;
  }
  out.duration_ms = Date.now() - t0;
  return out;
}

module.exports = {
  runTriage, readTriageConfig, loadContext, validateVerdict, decide, effectivePriority, hashFacts, bestCase, stripQuoted, safeJson,
  saidWhy, summaryWhy, callWhy, transcriptWhy, unseenWhy, closeUnseenWhy, unheardOf, nothingSaidWhy, nothingSaid, callerText, stripSystem, SYSTEM_SPANS, SAID_MAX_CONTENT,
  staffBlock, callsToday, crashGrade, partyIdents, loadRestored, isRestored, LAG_S, OUTBOUND_SCAN, isTransientCrash, CRASH_GROUP, limits, KEYS, CATEGORIES, PRIORITIES, OWNER_ROLES, MODELS, PROMPT_KEY, DEFAULTS, FIRM_CONTEXT_MAX,
};
