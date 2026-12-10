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
 *     HAPPENS: the item's inbound refs (table, id), each shown call's newest
 *     transcript id and state once SETTLED (transcribed, summarized, skipped,
 *     failed, purged — pending / transcribing are no fact yet), F1's own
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
 *     (the email_automations address first, then classifyPhone /
 *     classifyMail and sent_by 0) and after_newest_inbound (code: the send is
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
 *   bare call                 → stays open: nothing the model reads shows what
 *                               the party wanted — no readable text: no shown
 *                               mail or text whose clipped text is non-blank
 *                               (attachment-only, empty MMS count as none), no
 *                               shown call whose newest transcript has a non-
 *                               blank summary or text (restricted media, and
 *                               any transcript not shown, count as none);
 *   category in the dropped set (followup_triage_drop_categories)
 *                             → state dismissed, close_reason dismissed;
 *   needs_reply = false       → state done, close_reason no_reply_needed;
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
const VERDICT_KEYS = Object.freeze(['category', 'needs_reply', 'handled_live', 'want', 'suggested_action', 'priority', 'owner_role', 'ack_eligible']);
const DEFAULTS = Object.freeze({ batch: 8, budgetS: 30, dailyCap: 600 });
const FIRM_CONTEXT_MAX = 4000;
const OPEN_TASK = ['Pending', 'Due Today', 'Overdue'];
const FIRM_TZ = process.env.FIRM_TIMEZONE || 'America/Detroit';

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
};

const asJson = (v) => {
  if (v == null) return null;
  if (typeof v !== 'string') return v;
  try { return JSON.parse(v); } catch (_) { return null; }
};
/** Firm-local { date: 'YYYY-MM-DD', time: 'HH:mm' } of a UTC instant (rendered, never hashed). */
const localWhen = (d) => {
  if (!d) return { date: null, time: null };
  const t = DateTime.fromJSDate(d instanceof Date ? d : new Date(d), { zone: 'utc' }).setZone(FIRM_TZ);
  return t.isValid ? { date: t.toISODate(), time: t.toFormat('HH:mm') } : { date: null, time: null };
};
const isoDate = (d) => (d ? DateTime.fromJSDate(d instanceof Date ? d : new Date(d), { zone: 'utc' }).setZone(FIRM_TZ).toISODate() : null);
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
  for (const k of ['needs_reply', 'handled_live', 'ack_eligible']) if (typeof j[k] !== 'boolean') return { ok: false, why: k };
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
    priority: j.priority, owner_role: j.owner_role, ack_eligible: j.ack_eligible,
  } };
}

/** What code does with a valid verdict. */
function decide(verdict, { restored, bareCall, dropSet }) {
  if (restored) return { state: 'open', close_reason: null, action: 'triaged', kept: 'restored' };
  if (bareCall) return { state: 'open', close_reason: null, action: 'triaged', kept: 'bare_call' };
  if (dropSet.has(verdict.category)) return { state: 'dismissed', close_reason: 'dismissed', action: 'dismissed', kept: null };
  if (verdict.needs_reply === false) return { state: 'done', close_reason: 'no_reply_needed', action: 'no_reply_needed', kept: null };
  return { state: 'open', close_reason: null, action: 'triaged', kept: null };
}

/**
 * The priority a reader shows: 'high' when the linked case has a Scheduled event within `days`
 * firm-local days of `now`, else the stored one. Computed at READ time — the clock is not a fact.
 */
function effectivePriority(stored, eventDates, now = new Date(), days = 3) {
  const today = DateTime.fromJSDate(now, { zone: 'utc' }).setZone(FIRM_TZ).startOf('day');
  for (const d of eventDates || []) {
    const ev = DateTime.fromISO(String(d).slice(0, 10), { zone: FIRM_TZ });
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
 *   from the email_automations address → 'automation', whatever the log row says (F1's rule);
 *   F1 counts it as a person's send → 'staff' (out: true);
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
  if (isMail && firm.automations && sweep.bareAddress(r.from_addr) === firm.automations) return { by: 'automation', out: false, at: ev.at, to };
  if (ev.kind === 'out') return { by: 'staff', out: true, at: ev.at, to };
  return { by: Number(r.via_auto) === 1 ? 'automation' : 'unknown', out: false, at: ev.at, to };
}

/**
 * Everything the items need, one query per kind. Two passes, same facts:
 *   text: false — every open item, every tick: the FACTS and their hash only, no message bodies;
 *   text: true  — the queued items: the facts again plus what the model reads (render), the
 *                 bare-call verdict, the identities, the linked case.
 * → Map itemId → { facts, hash, render?, bareCall?, idents, caseId, eventDates }
 */
async function loadContext(db, items, { now = new Date(), text = true } = {}) {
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
      : 'SELECT id, event_type FROM phone_event_log WHERE id IN (?)',
    [...phoneIds])).map((r) => [Number(r.id), r]));
  const callIds = [...phones.values()].filter((p) => p.event_type === 'call').map((p) => Number(p.id));
  const trRows = callIds.length || trIds.size
    ? (await db.query(
      `SELECT t.id, t.phone_event_id, t.state, m.restricted, m.kind AS media_kind${text ? ', t.summary, t.summary_text, t.full_text' : ''}
         FROM comms_transcripts t JOIN comms_media m ON m.id = t.media_id
        WHERE t.phone_event_id IN (?) OR t.id IN (?)`, [callIds.length ? callIds : [0], trIds.size ? [...trIds] : [0]]))[0]
    : [];
  const trByCall = new Map();
  for (const t of trRows) if (t.phone_event_id != null) {
    const k = Number(t.phone_event_id);
    if (!trByCall.has(k) || Number(t.id) > Number(trByCall.get(k).id)) trByCall.set(k, t);
  }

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
          `SELECT m.*, ${sweep.VIA_APP_MAIL_SQL()} AS via_app, ${sweep.VIA_APP_MAIL_SQL('e.sent_by = 0')} AS via_auto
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

  const today = DateTime.fromJSDate(now, { zone: 'utc' }).setZone(FIRM_TZ).startOf('day');
  const ctx = new Map();
  for (const it of items) {
    const refs = refsOf.get(it.id);
    const inboundRefs = refs.filter((r) => r.t === 'mail_messages' || r.t === 'phone_event_log').slice(0, limits.inboundShown);
    const calls = [];
    const trFact = (phoneId, t) => (t && SETTLED_TR.has(String(t.state))
      ? [phoneId, Number(t.id), String(t.state), Number(t.restricted) === 1 ? 1 : 0] : [phoneId, null, null, 0]);
    for (const r of inboundRefs) {
      if (r.t !== 'phone_event_log') continue;
      const p = phones.get(Number(r.id));
      if (p && p.event_type === 'call') calls.push(trFact(Number(p.id), trByCall.get(Number(p.id))));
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
      const hi = DateTime.fromISO(anchor, { zone: FIRM_TZ }).plus({ days: limits.eventsHorizonDays }).toISODate();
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
    const entry = { facts, hash: hashFacts(facts), idents, caseId: caseRow ? caseRow.case_id : null,
      eventDates: events.map((e) => dateCol(e.event_date)), young };
    ctx.set(it.id, entry);
    if (!text) continue;

    // What the model reads. Content = a row whose clipped text is non-empty, AND rendered:
    // an item with none is a bare call (decide() keeps it open).
    const inbound = [];
    let contentful = false;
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
      const t = trByCall.get(Number(p.id));
      const started = extra.started_at ? new Date(extra.started_at) : null;
      const ended = extra.ended_at ? new Date(extra.ended_at) : null;
      const secs = started && ended && !isNaN(started) && !isNaN(ended) ? Math.max(0, Math.round((ended - started) / 1000)) : null;
      const call = { channel: 'call', ...localWhen(r.at || started || p.processed_at), status: clip(extra.provider_status || '', 40) || null, seconds: secs };
      const summary = t ? clip(t.summary_text, limits.transcriptChars) : '';
      const full = t && t.state !== 'purged' ? clip(t.full_text, limits.transcriptChars) : '';
      if (t && Number(t.restricted) === 1) call.content = 'withheld';
      else if (summary) {
        const s = asJson(t.summary) || {};
        call.summary = summary;
        call.reached_voicemail = s.reached_voicemail === true || t.media_kind === 'voicemail';
        contentful = true;
      } else if (full) {
        call.transcript = full;
        call.reached_voicemail = t.media_kind === 'voicemail' ? true : null;
        contentful = true;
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
        return { title: clip(e.event_title || e.event_type || '', 120), date: d, in_days: Math.round(DateTime.fromISO(d, { zone: FIRM_TZ }).diff(today, 'days').days) };
      }),
      open_tasks: tasks.map((t) => clip(t.task_title, 100)),
    } : null;
    entry.render = { today: today.toISODate(), party, matter, channels: it.channels || '', inbound, last_outbound: outbound };
    entry.bareCall = !contentful;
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
  const start = DateTime.fromJSDate(now, { zone: 'utc' }).setZone(FIRM_TZ).startOf('day').toUTC().toJSDate();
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
    const start = DateTime.fromJSDate(now, { zone: 'utc' }).setZone(FIRM_TZ).startOf('day').toUTC().toJSDate();
    const [[r]] = await db.query('SELECT 1 AS hit FROM system_alerts WHERE group_key = ? AND created_at >= ? LIMIT 1', [CRASH_GROUP, start]);
    return { severity: r ? 'error' : 'warning', day };
  } catch (_) {
    return { severity: 'error', day };
  }
}

/** Staff by role for the prompt's <staff> block (names from users; ids never leave the building). */
async function staffBlock(db, cfg) {
  const [users] = await db.query(
    "SELECT user, user_name FROM users WHERE user_auth LIKE 'authorized%' AND roles <> '' AND FIND_IN_SET('automation', roles) = 0 ORDER BY user");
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
        WHERE id = ? AND state = 'open' AND last_inbound_at <=> ?`,
      [verdict.category, verdict.needs_reply ? 1 : 0, want, action, verdict.priority, owner, c.caseId,
        callId || null, c.hash, d.state, d.state, d.close_reason, item.id, item.last_inbound_at]);
    if (u.affectedRows !== 1) return false;
    await conn.query('INSERT INTO followup_events (item_id, actor, action, detail) VALUES (?, ?, ?, ?)', [item.id, 'system', d.action,
      JSON.stringify({ verdict: { ...verdict, want, suggested_action: action }, hash: c.hash, ai_call_id: callId || null, kept: d.kept,
        model: cfg.model, prompt_version: promptVersion() })]);
    return true;
  }, { retries: 1 });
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
    no_reply_needed: 0, kept_restored: 0, kept_bare_call: 0, failed: 0, raced: 0, deferred: 0, capped: false, budget_stop: false, stop: null };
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
    const d = decide(v.verdict, { restored: isRestored(restored, c), bareCall: c.bareCall, dropSet: cfg.dropCategories });
    if (opts.dryRun) {
      (opts.log || console.log)(`item ${it.id} ${String(it.party_key).split(':')[0]} → ${d.action}${d.kept ? ` (kept: ${d.kept})` : ''} · ${v.verdict.category} · needs_reply ${v.verdict.needs_reply} · ${v.verdict.priority} · ${v.verdict.owner_role}${v.verdict.want ? ` · ${v.verdict.want}` : ''}`);
      out[d.action === 'triaged' ? 'triaged' : d.action]++;
      continue;
    }
    const wrote = await writeVerdictOrRace(db, it, c, v.verdict, d, { callId: r.callId, cfg });
    if (!wrote) { out.raced++; continue; }
    if (d.kept === 'restored') out.kept_restored++;
    if (d.kept === 'bare_call') out.kept_bare_call++;
    out[d.action === 'triaged' ? 'triaged' : d.action]++;
  }
  out.duration_ms = Date.now() - t0;
  return out;
}

module.exports = {
  runTriage, readTriageConfig, loadContext, validateVerdict, decide, effectivePriority, hashFacts, bestCase, stripQuoted, safeJson,
  callsToday, crashGrade, partyIdents, LAG_S, OUTBOUND_SCAN, isTransientCrash, CRASH_GROUP, limits, KEYS, CATEGORIES, PRIORITIES, OWNER_ROLES, MODELS, PROMPT_KEY, DEFAULTS, FIRM_CONTEXT_MAX,
};
